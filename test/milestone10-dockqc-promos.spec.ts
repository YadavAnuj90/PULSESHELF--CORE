import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m10-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "200";
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";

function isoDateDaysFromNow(days: number): string {
  return new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
}

describe("PulseShelf Deep Milestone 10 — Warehouse Dock QC Gatekeeper & Q-Comm Promo Co-Op ROI", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let opsToken = "";
  let orgId = "";
  let skuId = "";
  let batchId = "";
  let poId = "";
  let promoIdToDelete = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    db = app.get(DatabaseService);

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "M10 Founder",
        email: "m10founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Milestone10 Foods",
      })
      .expect(201);

    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    const inv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "m10ops@nutripulse.in", role: "ops" })
      .expect(201);
    const acc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: inv.body.invite.token,
        name: "M10 Ops",
        password: "Password123!",
      })
      .expect(201);
    opsToken = acc.body.token;

    // 1. Create SKU via API
    const skuRes = await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        internalSku: "NP-M10-CRUNCH",
        title: "Crunchy Peanut Butter 500g",
        mrp: 499,
        baseCogs: 150,
        hsnCode: "20081100",
        gstSlab: 12,
        shelfLifeDays: 240,
        supplyModel: "OUTRIGHT",
      })
      .expect(201);
    skuId = skuRes.body.sku.id;

    // 2. Insert Open PO
    const now = new Date().toISOString();
    poId = "po_m10_01";
    await db.insertOne("poRecords", {
      id: poId,
      organizationId: orgId,
      batchId: "bch_m10",
      platform: "Blinkit",
      poNumber: "BL-PO-1001",
      internalSku: "NP-M10-CRUNCH",
      skuTitle: "Crunchy Peanut Butter 500g",
      supplyModel: "OUTRIGHT",
      poQty: 200,
      unitLandingPriceInr: 320,
      fillRatePenaltyPct: 5,
      expiryDaysLeft: 180,
      creditDays: 15,
      status: "OPEN",
      createdAt: now,
    });

    // 3. Create passing shelf-life batch WITH mismatched MRP sticker (449 vs 499)
    const lotRes = await request(app.getHttpServer())
      .post("/api/simulator/batches")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        internalSku: "NP-M10-CRUNCH",
        batchNumber: "LOT-M10-A",
        warehouseLocation: "Bhiwandi FC",
        manufacturedDate: isoDateDaysFromNow(-10),
        expiryDate: isoDateDaysFromNow(230),
        qtyAvailable: 300,
        cartonCount: 15,
        mrpInr: 449,
      })
      .expect(201);
    batchId = lotRes.body.batch.id;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Audits EAN-13, FSSAI & MRP sticker mismatches, then stamps PO DOCK_READY & generates ASN PDF", async () => {
    const qcBefore = await request(app.getHttpServer())
      .get("/api/simulator/dock-qc")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);

    expect(qcBefore.body.summary.totalPosAudited).toBe(1);
    expect(qcBefore.body.summary.qcHoldRiskCount).toBe(1);
    expect(qcBefore.body.summary.mrpMismatchCount).toBe(1);
    expect(qcBefore.body.summary.missingBarcodeCount).toBe(1);
    expect(qcBefore.body.summary.missingFssaiCount).toBe(1);
    expect(qcBefore.body.poAudits[0].verdict).toBe("QC_HOLD_RISK");

    // Verify Dock QC & update barcode/FSSAI/MRP cleanly
    const qcAfter = await request(app.getHttpServer())
      .post("/api/simulator/dock-qc/verify")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        skuId,
        batchId,
        ean13Barcode: "8901234567890",
        fssaiLicense: "10018022000123",
        mrpInr: 499,
        ean13Verified: true,
        fssaiPrinted: true,
        mrpStickerVerified: true,
      })
      .expect(201);

    expect(qcAfter.body.summary.dockReadyCount).toBe(1);
    expect(qcAfter.body.summary.qcHoldRiskCount).toBe(0);
    expect(qcAfter.body.poAudits[0].readinessScore).toBe(100);
    expect(qcAfter.body.poAudits[0].verdict).toBe("DOCK_READY");

    const pdfRes = await request(app.getHttpServer())
      .get(`/api/simulator/po/${poId}/asn-pdf`)
      .set("Authorization", `Bearer ${opsToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect((pdfRes.body as Buffer).subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect((pdfRes.body as Buffer).length).toBeGreaterThan(1000);
  });

  it("2. Computes Promo Co-Op ROI, detects subsidy bleed & masks COGS/Profit for Ops", async () => {
    const start = isoDateDaysFromNow(-3);
    const end = isoDateDaysFromNow(0); // 4 days inclusive

    // Campaign 1: Healthy lift with Co-Op funding (ROI_POSITIVE)
    const p1 = await request(app.getHttpServer())
      .post("/api/profitability/promos")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        eventName: "Super Saver Weekend",
        internalSku: "NP-M10-CRUNCH",
        startDate: start,
        endDate: end,
        baselineDailyUnits: 50,
        eventDailyUnits: 150,
        regularSellingPriceInr: 499,
        promoSellingPriceInr: 449,
        platformFundingPct: 40,
        additionalAdSpendInr: 10000,
      })
      .expect(201);

    expect(p1.body.ok).toBe(true);
    expect(p1.body.promos[0].verdict).toBe("ROI_POSITIVE");
    expect(p1.body.promos[0].liftPct).toBe(200);
    expect(p1.body.promos[0].incrementalUnits).toBe(400);
    promoIdToDelete = p1.body.promos[0].id;

    // Campaign 2: Deep discount 0% Co-Op + massive ads => SUBSIDY_BLEED
    const p2 = await request(app.getHttpServer())
      .post("/api/profitability/promos")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Zepto",
        eventName: "Deep Flash Burn",
        internalSku: "NP-M10-CRUNCH",
        startDate: start,
        endDate: end,
        baselineDailyUnits: 50,
        eventDailyUnits: 80,
        regularSellingPriceInr: 499,
        promoSellingPriceInr: 229,
        platformFundingPct: 0,
        additionalAdSpendInr: 35000,
      })
      .expect(201);

    expect(p2.body.summary.bleedingPromosCount).toBe(1);

    // Ops sees lift & burn metrics, but netPromoContributionInr & promoRoiPct MUST be masked
    const opsPromos = await request(app.getHttpServer())
      .get("/api/profitability/promos")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);
    expect(opsPromos.body.canViewCogs).toBe(false);
    expect(opsPromos.body.summary.totalNetPromoProfitInr).toBeNull();
    for (const row of opsPromos.body.promos) {
      expect(row.netPromoContributionInr).toBeNull();
      expect(row.promoRoiPct).toBeNull();
      expect(row.verdict).toBe("COGS_MASKED");
    }

    await request(app.getHttpServer())
      .delete(`/api/profitability/promos/${promoIdToDelete}`)
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);
  });
});

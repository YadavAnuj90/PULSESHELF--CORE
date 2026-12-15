import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m67-"));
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

describe("PulseShelf Deep Milestones 6 & 7 — Rate-Card Drift, What-If Simulator, Webhooks & Audit Explorer", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let caToken = "";
  let opsToken = "";
  let orgId = "";
  let ingestEmail = "";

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
        name: "M67 Founder",
        email: "m67founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Milestone67 Foods",
      })
      .expect(201);

    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;
    ingestEmail = signup.body.activeOrganization.ingestEmail;

    const inviteAccept = async (
      email: string,
      role: "ca" | "ops",
      name: string
    ) => {
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({ email, role })
        .expect(201);
      const acc = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({
          token: inv.body.invite.token,
          name,
          password: "Password123!",
        })
        .expect(201);
      return acc.body.token as string;
    };

    caToken = await inviteAccept("m67ca@nutripulse.in", "ca", "M67 CA");
    opsToken = await inviteAccept("m67ops@nutripulse.in", "ops", "M67 Ops");

    const now = new Date().toISOString();

    await db.insertOne("skus", {
      id: "sku_m67_1",
      organizationId: orgId,
      internalSku: "NP-BAR-PRO60",
      title: "Protein Crunch Bar 60g",
      mrp: 499,
      baseCogs: 140,
      hsnCode: "21069099",
      gstSlab: 18,
      shelfLifeDays: 270,
      supplyModel: "OUTRIGHT",
      platformMappings: [{ platform: "Blinkit", platformSkuId: "BL-BAR-01" }],
      createdAt: now,
      updatedAt: now,
    });

    // Signed Rate Cards: Blinkit 16%, Zepto 15%, NO card for Instamart
    await db.insertOne("rateCards", {
      id: "rc_m67_bl",
      organizationId: orgId,
      platform: "Blinkit",
      categoryOrSku: "DEFAULT",
      commissionPct: 16,
      handlingFeePerUnitInr: 10,
      creditDays: 15,
      fillRateSlaPct: 90,
      dispatchSlaHours: 48,
      disputeWindowDays: 15,
      damageExpiryCapPct: 2,
      minShelfLifePct: 70,
      effectiveFrom: "2026-01-01",
      createdAt: now,
      updatedAt: now,
    });

    await db.insertOne("rateCards", {
      id: "rc_m67_zp",
      organizationId: orgId,
      platform: "Zepto",
      categoryOrSku: "DEFAULT",
      commissionPct: 15,
      handlingFeePerUnitInr: 8,
      creditDays: 15,
      fillRateSlaPct: 90,
      dispatchSlaHours: 48,
      disputeWindowDays: 15,
      damageExpiryCapPct: 2,
      minShelfLifePct: 65,
      effectiveFrom: "2026-01-01",
      createdAt: now,
      updatedAt: now,
    });

    // Blinkit payout charged 20% instead of 16% => ₹4,000 creep overcharge
    await db.insertOne("payoutRecords", {
      id: "pay_m67_bl",
      organizationId: orgId,
      batchId: "bch_m67",
      platform: "Blinkit",
      poNumber: "BL-PO-6701",
      internalSku: "NP-BAR-PRO60",
      grossSalesInr: 100000,
      commissionInr: 20000,
      adSpendInr: 10000,
      netPaidInr: 70000,
      expectedNetInr: 74000,
      payoutDate: "2026-12-01",
      createdAt: now,
    });

    // Zepto payout matches 15% contracted commission cleanly
    await db.insertOne("payoutRecords", {
      id: "pay_m67_zp",
      organizationId: orgId,
      batchId: "bch_m67",
      platform: "Zepto",
      poNumber: "ZP-PO-6702",
      internalSku: "NP-BAR-PRO60",
      grossSalesInr: 100000,
      commissionInr: 15000,
      adSpendInr: 8000,
      netPaidInr: 77000,
      expectedNetInr: 77000,
      payoutDate: "2026-12-02",
      createdAt: now,
    });

    // Instamart payout without any Rate Card => NO_RATE_CARD
    await db.insertOne("payoutRecords", {
      id: "pay_m67_im",
      organizationId: orgId,
      batchId: "bch_m67",
      platform: "Instamart",
      poNumber: "IM-PO-6703",
      internalSku: "NP-BAR-PRO60",
      grossSalesInr: 50000,
      commissionInr: 9500,
      adSpendInr: 4000,
      netPaidInr: 36500,
      expectedNetInr: 36500,
      payoutDate: "2026-12-03",
      createdAt: now,
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Audits settled payouts against signed Rate Cards and flags hidden commission creep", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/rate-cards/drift-audit")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.summary.auditedPayoutsCount).toBe(3);
    expect(res.body.summary.creepingRowsCount).toBe(1);
    expect(res.body.summary.noRateCardCount).toBe(1);
    expect(res.body.summary.totalOverchargeRecoverableInr).toBe(4000);
    expect(res.body.summary.avgDriftPct).toBe(4);

    const blRow = res.body.driftRows.find(
      (r: { poNumber: string }) => r.poNumber === "BL-PO-6701"
    );
    expect(blRow.driftStatus).toBe("COMMISSION_CREEP");
    expect(blRow.overchargeInr).toBe(4000);

    // Ops role must receive 403 on Rate-Card Drift Audit
    await request(app.getHttpServer())
      .get("/api/rate-cards/drift-audit")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(403);
  });

  it("2. Runs What-If Promo & Margin Sensitivity Simulator and masks stored SKU COGS for Ops", async () => {
    const founderSim = await request(app.getHttpServer())
      .post("/api/profitability/what-if")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        internalSku: "NP-BAR-PRO60",
        sellingPriceInr: 500,
        gstSlab: 18,
        commissionPct: 20,
        handlingFeePerUnitInr: 10,
        promoDiscountPct: 10,
        adAcosPct: 12,
        expectedLeakagePct: 2,
        monthlyUnits: 1000,
      })
      .expect(200);

    // Effective price = 500 * 0.9 = 450
    // Comm = 90, Handle = 10, Leakage = 9, COGS = 140 => Pre-ad = 201 (44.7% Breakeven ACOS)
    // Ad spend 12% = 54 => Net profit/unit = 147 (32.7%)
    expect(founderSim.body.canViewCogs).toBe(true);
    expect(founderSim.body.verdict).toBe("SCALE_WINNER");
    expect(founderSim.body.unitEconomics.effectiveSellingPriceInr).toBe(450);
    expect(founderSim.body.unitEconomics.netProfitPerUnitInr).toBe(147);
    expect(founderSim.body.unitEconomics.monthlyNetContributionInr).toBe(147000);
    expect(founderSim.body.sensitivityGrid.length).toBe(4);
    expect(founderSim.body.sensitivityGrid[0].cells.length).toBe(5);

    // Ops referencing internalSku without custom COGS cannot extract stored COGS
    const opsSim = await request(app.getHttpServer())
      .post("/api/profitability/what-if")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        internalSku: "NP-BAR-PRO60",
        sellingPriceInr: 500,
        commissionPct: 20,
        monthlyUnits: 1000,
      })
      .expect(200);

    expect(opsSim.body.canViewCogs).toBe(false);
    expect(opsSim.body.verdict).toBe("COGS_MASKED");
    expect(opsSim.body.unitEconomics.cogsInr).toBeNull();
    expect(opsSim.body.unitEconomics.netProfitPerUnitInr).toBeNull();
  });

  it("3. Accepts Postmark & SendGrid inbound email webhooks and exposes status telemetry", async () => {
    const grnCsv = [
      "PO Number,Item Code,Item Name,PO Qty,Invoiced Qty,GRN Accepted Qty,Debit Amount",
      "BL-PO-7701,BL-BAR-01,Protein Crunch Bar 60g,200,200,190,4500",
    ].join("\n");
    const b64 = Buffer.from(grnCsv, "utf8").toString("base64");

    const pmRes = await request(app.getHttpServer())
      .post("/api/webhooks/inbound-email/postmark")
      .send({
        FromFull: { Email: "reports@blinkit.com" },
        ToFull: [{ Email: ingestEmail }],
        Subject: "Blinkit Debit Note - Today",
        Attachments: [
          {
            Name: "Blinkit_DN_7701.csv",
            ContentType: "text/csv",
            Content: b64,
          },
        ],
      })
      .expect(201);
    expect(pmRes.body.ok).toBe(true);

    const sgRes = await request(app.getHttpServer())
      .post("/api/webhooks/inbound-email/sendgrid")
      .send({
        from: "settlements@zepto.co.in",
        to: `PulseShelf Vault <${ingestEmail}>`,
        subject: "Zepto GRN Summary",
        attachmentName: "Zepto_GRN_7702.csv",
        attachmentBase64: b64,
      })
      .expect(201);
    expect(sgRes.body.ok).toBe(true);

    const statusRes = await request(app.getHttpServer())
      .get("/api/webhooks/inbound-status")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(statusRes.body.ingestEmail).toBe(ingestEmail);
    expect(statusRes.body.endpoints.postmark).toBe("/api/webhooks/inbound-email/postmark");
    expect(statusRes.body.recentEvents.length).toBeGreaterThanOrEqual(2);
  });

  it("4. Filters searchable Compliance Audit Explorer & exports RFC 4180 CSV", async () => {
    const filtered = await request(app.getHttpServer())
      .get("/api/audit-logs?action=RATE_CARD_DRIFT_AUDITED&q=m67ca")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(filtered.body.ok).toBe(true);
    expect(filtered.body.logs.length).toBeGreaterThanOrEqual(1);
    expect(filtered.body.logs[0].action).toBe("RATE_CARD_DRIFT_AUDITED");
    expect(Array.isArray(filtered.body.actionSummary)).toBe(true);

    const exportRes = await request(app.getHttpServer())
      .get("/api/audit-logs/export")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    expect(exportRes.headers["content-type"]).toContain("text/csv");
    expect(exportRes.headers["content-disposition"]).toContain(
      "PulseShelf_Audit_Trail_"
    );
    expect(exportRes.text).toContain("RATE_CARD_DRIFT_AUDITED");
    expect(exportRes.text).toContain("INBOUND_EMAIL_INGESTED");

    await request(app.getHttpServer())
      .get("/api/audit-logs/export")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(403);
  });
});

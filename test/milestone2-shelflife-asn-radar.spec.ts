import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m2-"));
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

function isoDaysFromNow(days: number): string {
  return new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
}

describe("PulseShelf Deep Milestone 2 — Pre-Dispatch Shelf-Life Gatekeeper, ASN PDF & Dark-Store Ad-Waste Radar", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let opsToken = "";
  let agencyToken = "";
  let orgId = "";
  let poId = "";
  let staleBatchId = "";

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
        name: "Milestone2 Founder",
        email: "m2founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Milestone2 Nutrition",
      })
      .expect(201);

    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    // Create Ops + Agency Buyer users for RBAC validation
    const opsInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "m2ops@nutripulse.in", role: "ops" })
      .expect(201);
    const opsAcc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: opsInv.body.invite.token,
        name: "M2 Ops",
        password: "Password123!",
      })
      .expect(201);
    opsToken = opsAcc.body.token;

    const agInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "m2agency@nutripulse.in", role: "agency_buyer" })
      .expect(201);
    const agAcc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: agInv.body.invite.token,
        name: "M2 Agency",
        password: "Password123!",
      })
      .expect(201);
    agencyToken = agAcc.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Configures 75% Blinkit Shelf-Life Gate Rate Card, SKU Master & Open PO", async () => {
    await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        internalSku: "NP-BAR-PRO60",
        title: "Protein Crunch Bar 60g",
        mrp: 450,
        baseCogs: 150,
        hsnCode: "18069090",
        gstSlab: 18,
        shelfLifeDays: 200,
        supplyModel: "OUTRIGHT",
      })
      .expect(201);

    const rc = await request(app.getHttpServer())
      .post("/api/rate-cards")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        categoryOrSku: "DEFAULT",
        commissionPct: 19,
        creditDays: 15,
        disputeWindowDays: 15,
        minShelfLifePct: 75,
        brandStateGstin: "27AABCN1234F1Z5",
        platformStateGstin: "06AAACH1122K1Z8",
      })
      .expect(201);

    expect(rc.body.rateCard.minShelfLifePct).toBe(75);

    poId = "po_m2_blinkit_1";
    await db.insertOne("poRecords", {
      id: poId,
      organizationId: orgId,
      batchId: "bch_m2_po",
      platform: "Blinkit",
      poNumber: "BL-PO-99201",
      internalSku: "NP-BAR-PRO60",
      skuTitle: "Protein Crunch Bar 60g",
      supplyModel: "OUTRIGHT",
      poQty: 400,
      unitLandingPriceInr: 360,
      fillRatePenaltyPct: 5,
      expiryDaysLeft: 3,
      creditDays: 15,
      status: "OPEN",
      createdAt: new Date().toISOString(),
    });
  });

  it("2. Registers Warehouse Lots, enforces RBAC, holds below-threshold expiring lot, and exports ASN Manifest PDF", async () => {
    // Agency Buyer blocked from mutating warehouse batches
    await request(app.getHttpServer())
      .post("/api/simulator/batches")
      .set("Authorization", `Bearer ${agencyToken}`)
      .send({
        internalSku: "NP-BAR-PRO60",
        batchNumber: "LOT-FORBIDDEN",
        warehouseLocation: "Bhiwandi FC",
        manufacturedDate: isoDaysFromNow(-10),
        expiryDate: isoDaysFromNow(190),
        qtyAvailable: 100,
      })
      .expect(403);

    // Ops saves fresh passing lot (170/200 days remaining ~= 85% >= 75%) for 250 units
    const freshRes = await request(app.getHttpServer())
      .post("/api/simulator/batches")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        internalSku: "NP-BAR-PRO60",
        batchNumber: "LOT-FRESH-A1",
        warehouseLocation: "Bhiwandi FC",
        manufacturedDate: isoDaysFromNow(-29),
        expiryDate: isoDaysFromNow(171),
        qtyAvailable: 250,
        cartonCount: 10,
      })
      .expect(201);

    expect(freshRes.body.batch.remainingShelfLifePct).toBeGreaterThanOrEqual(84);
    expect(freshRes.body.batch.platformVerdicts.Blinkit.verdict).toBe("PASS");

    // Ops saves aging lot (100/200 days remaining ~= 50% < 75% Blinkit gate!) for 300 units
    const riskRes = await request(app.getHttpServer())
      .post("/api/simulator/batches")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        internalSku: "NP-BAR-PRO60",
        batchNumber: "LOT-AGING-R1",
        warehouseLocation: "Bhiwandi FC",
        manufacturedDate: isoDaysFromNow(-100),
        expiryDate: isoDaysFromNow(100),
        qtyAvailable: 300,
        cartonCount: 12,
      })
      .expect(201);

    expect(riskRes.body.batch.remainingShelfLifePct).toBeLessThan(60);
    expect(riskRes.body.batch.platformVerdicts.Blinkit.verdict).toBe("BLOCKED_GATE_RISK");
    staleBatchId = riskRes.body.batch.id;

    // Allocate with Shelf-Life Gate ON: only 250 units from fresh lot allowed, 150 units from aging lot blocked!
    const simOn = await request(app.getHttpServer())
      .post("/api/simulator/allocate")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        stockBySku: { "NP-BAR-PRO60": 550 },
        enforceShelfLifeGate: true,
      })
      .expect(201);

    expect(simOn.body.summary.enforceShelfLifeGate).toBe(true);
    expect(simOn.body.summary.gateBlockedUnits).toBe(150);
    expect(simOn.body.summary.estimatedRtvSavedInr).toBe(150 * 360);
    const poAlloc = simOn.body.allocations[0];
    expect(poAlloc.allocatedQty).toBe(250);
    expect(poAlloc.gateStatus).toBe("PARTIAL_RISK");
    expect(poAlloc.gateWarning).toContain("LOT-AGING-R1");

    // Agency Buyer has COGS masked in simulator margin output
    const simAg = await request(app.getHttpServer())
      .post("/api/simulator/allocate")
      .set("Authorization", `Bearer ${agencyToken}`)
      .send({ stockBySku: { "NP-BAR-PRO60": 550 }, enforceShelfLifeGate: true })
      .expect(201);
    expect(simAg.body.canViewCogs).toBe(false);
    expect(simAg.body.summary.projectedNetMarginInr).toBeNull();
    expect(simAg.body.allocations[0].projectedMarginInr).toBeNull();

    // Turning Shelf-Life Gate OFF allocates full 400 units with explicit warning
    const simOff = await request(app.getHttpServer())
      .post("/api/simulator/allocate")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ stockBySku: { "NP-BAR-PRO60": 550 }, enforceShelfLifeGate: false })
      .expect(201);
    expect(simOff.body.allocations[0].allocatedQty).toBe(400);
    expect(simOff.body.allocations[0].gateWarning).toContain("Shelf-Life Gate OFF");

    // Download 1-Click ASN Manifest PDF for PO
    const pdfRes = await request(app.getHttpServer())
      .get(`/api/simulator/po/${poId}/asn-pdf`)
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);

    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    expect(pdfRes.body.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(pdfRes.body.length).toBeGreaterThan(1000);

    // Delete aging batch works cleanly
    await request(app.getHttpServer())
      .delete(`/api/simulator/batches/${staleBatchId}`)
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);
  });

  it("3. Syncs Dark-Store Stockout Radar, trips Ad-Waste Circuit Breaker, and updates Overview & Monday Brief", async () => {
    const syncRes = await request(app.getHttpServer())
      .post("/api/simulator/dark-stores/sync")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        rows: [
          {
            platform: "Blinkit",
            city: "Mumbai",
            darkStoreCode: "BL-MUM-ANDHERI-01",
            internalSku: "NP-BAR-PRO60",
            onHandUnits: 0,
            dailyRunRate: 20,
            safetyStockDays: 4,
            dailyAdSpendInr: 4000,
          },
          {
            platform: "Zepto",
            city: "Bengaluru",
            darkStoreCode: "ZP-BLR-HSR-02",
            internalSku: "NP-CB-250ML",
            onHandUnits: 15,
            dailyRunRate: 10,
            safetyStockDays: 4,
            dailyAdSpendInr: 2000,
          },
          {
            platform: "Instamart",
            city: "Delhi NCR",
            darkStoreCode: "IM-DEL-SAKET-05",
            internalSku: "NP-EL-FIZZ20",
            onHandUnits: 120,
            dailyRunRate: 10,
            safetyStockDays: 4,
            dailyAdSpendInr: 1500,
          },
        ],
      })
      .expect(201);

    expect(syncRes.body.syncedCount).toBe(3);
    expect(syncRes.body.summary.oosCount).toBe(1);
    expect(syncRes.body.summary.lowDohCount).toBe(1);
    expect(syncRes.body.summary.healthyCount).toBe(1);
    // ₹4,000 (100% of OOS cluster) + ₹1,000 (50% of critical 1.5d DOH cluster) = ₹5,000/day
    expect(syncRes.body.summary.totalDailyAdWasteInr).toBe(5000);
    expect(syncRes.body.summary.monthlyAdWasteRunRateInr).toBe(150000);

    const oosRow = syncRes.body.darkStores.find(
      (d: { darkStoreCode: string }) => d.darkStoreCode === "BL-MUM-ANDHERI-01"
    );
    expect(oosRow.circuitBreakerState).toBe("TRIPPED_OOS");
    expect(oosRow.actionRecommendation).toContain("PAUSE ADS IMMEDIATELY");

    const overviewRes = await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(overviewRes.body.kpis.adWasteBleedDailyInr).toBe(5000);
    expect(overviewRes.body.kpis.oosClustersCount).toBe(2);

    const briefRes = await request(app.getHttpServer())
      .get("/api/notifications/brief-preview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(briefRes.body.previewText).toContain("Ad-Waste Circuit Breaker");
    expect(briefRes.body.previewText).toContain("2 dark-store clusters");
  });
});

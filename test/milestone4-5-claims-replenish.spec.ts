import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m45-"));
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

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86400_000).toISOString();
}

function isoDateDaysFromNow(days: number): string {
  return new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
}

describe("PulseShelf Deep Milestones 4 & 5 — Claims Engine, D+3/D+7 SLA Nudges & Dark-Store DRR Replenishment", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let opsToken = "";
  let agencyToken = "";
  let orgId = "";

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
        name: "M45 Founder",
        email: "m45founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Milestone45 Nutrition",
      })
      .expect(201);

    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    const inviteAccept = async (email: string, role: "ops" | "agency_buyer", name: string) => {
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

    opsToken = await inviteAccept("m45ops@nutripulse.in", "ops", "M45 Ops");
    agencyToken = await inviteAccept("m45agency@nutripulse.in", "agency_buyer", "M45 Agency");

    const now = new Date().toISOString();

    await db.insertOne("skus", {
      id: "sku_m45_bar",
      organizationId: orgId,
      internalSku: "NP-BAR-PRO60",
      title: "Protein Crunch Bar 60g",
      mrp: 499,
      baseCogs: 140,
      hsnCode: "21069099",
      gstSlab: 18,
      shelfLifeDays: 270,
      supplyModel: "OUTRIGHT",
      platformMappings: [
        { platform: "Blinkit", platformSkuId: "BL-BAR-01" },
        { platform: "Zepto", platformSkuId: "ZP-BAR-01" },
      ],
      createdAt: now,
      updatedAt: now,
    });

    await db.insertOne("inventoryBatches", {
      id: "lot_m45_pass",
      organizationId: orgId,
      internalSku: "NP-BAR-PRO60",
      batchNumber: "LOT-M45-FRESH",
      warehouseLocation: "Bhiwandi FC",
      manufacturedDate: isoDateDaysFromNow(-10),
      expiryDate: isoDateDaysFromNow(260),
      qtyAvailable: 120,
      cartonCount: 10,
      createdAt: now,
      updatedAt: now,
    });

    await db.insertOne("reconciliations", {
      id: "rec_m4_urgent",
      organizationId: orgId,
      batchId: "bch_m4_1",
      sourceRowNumber: 1,
      platform: "Blinkit",
      poNumber: "BL-PO-4001",
      debitNoteNumber: "DN-4001",
      sku: "Protein Crunch Bar 60g",
      internalSku: "NP-BAR-PRO60",
      model: "OUTRIGHT",
      issueType: "Double-Counted RTV Debit Note",
      poQty: 500,
      invoicedQty: 500,
      grnAcceptedQty: 500,
      expectedPayoutInr: 175000,
      actualPayoutInr: 125000,
      amountInr: 50000,
      deadlineHours: 14,
      parserVersion: "cross_batch_n2m_v3.1",
      status: "DISPUTE_READY",
      docDate: isoDaysAgo(1).slice(0, 10),
      createdAt: isoDaysAgo(1),
    });

    await db.insertOne("reconciliations", {
      id: "rec_m4_d5",
      organizationId: orgId,
      batchId: "bch_m4_2",
      sourceRowNumber: 2,
      platform: "Zepto",
      poNumber: "ZP-PO-4002",
      sku: "Protein Crunch Bar 60g",
      internalSku: "NP-BAR-PRO60",
      model: "OUTRIGHT",
      issueType: "GRN Short-Receipt (60 units)",
      poQty: 300,
      invoicedQty: 300,
      grnAcceptedQty: 240,
      expectedPayoutInr: 105000,
      actualPayoutInr: 84000,
      amountInr: 21000,
      deadlineHours: 96,
      slaExpiresAt: new Date(Date.now() + 96 * 3600000).toISOString(),
      parserVersion: "cross_batch_n2m_v3.1",
      status: "DISPUTE_SUBMITTED",
      claimTicketId: "CLM-ZE-901234",
      submittedAt: isoDaysAgo(5),
      docDate: isoDaysAgo(6).slice(0, 10),
      createdAt: isoDaysAgo(6),
    });

    await db.insertOne("reconciliations", {
      id: "rec_m4_open",
      organizationId: orgId,
      batchId: "bch_m4_3",
      sourceRowNumber: 3,
      platform: "Instamart",
      poNumber: "IM-SOR-4003",
      sku: "Protein Crunch Bar 60g",
      internalSku: "NP-BAR-PRO60",
      model: "SOR",
      issueType: "Unaccounted Closing Stock Shrinkage",
      poQty: 200,
      invoicedQty: 200,
      grnAcceptedQty: 200,
      expectedPayoutInr: 70000,
      actualPayoutInr: 55000,
      amountInr: 15000,
      deadlineHours: 72,
      parserVersion: "cross_batch_n2m_v3.1",
      status: "OPEN",
      docDate: isoDaysAgo(1).slice(0, 10),
      createdAt: isoDaysAgo(1),
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Returns Milestone 4 funnel, dispute reason mix, SLA counts & KAM directory", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/reconciliation")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(res.body.funnel.disputeReadyInr).toBe(50000);
    expect(res.body.funnel.disputeSubmittedInr).toBe(21000);
    expect(res.body.funnel.openInr).toBe(15000);
    expect(res.body.slaAlerts.critical24hCount).toBe(1);
    expect(res.body.slaAlerts.staleD3Count).toBe(1);
    expect(res.body.kamDirectory.Blinkit).toBe("vendor-claims@blinkit.com");
    expect(res.body.byReason.find((r: { reason: string }) => r.reason === "RTV")?.openInr).toBe(
      50000,
    );
  });

  it("2. Dispatches 1-click Dispute Claim + Proof ZIP and exports valid multipart .EML", async () => {
    const dispatchRes = await request(app.getHttpServer())
      .post("/api/reconciliation/rec_m4_urgent/dispatch-claim")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({ customNote: "Urgent SLA filing with POD + DN PDF" })
      .expect(200);

    expect(dispatchRes.body.ok).toBe(true);
    expect(dispatchRes.body.claimTicketId).toMatch(/^CLM-BL-/);
    expect(dispatchRes.body.kamEmail).toBe("vendor-claims@blinkit.com");
    expect(dispatchRes.body.item.status).toBe("DISPUTE_SUBMITTED");
    expect(dispatchRes.body.attachmentName).toContain(".zip");

    const emlRes = await request(app.getHttpServer())
      .get("/api/reconciliation/rec_m4_urgent/claim-eml")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);

    expect(emlRes.headers["content-type"]).toContain("message/rfc822");
    expect(emlRes.text).toContain("MIME-Version: 1.0");
    expect(emlRes.text).toContain("Content-Type: multipart/mixed");
    expect(emlRes.text).toContain(dispatchRes.body.claimTicketId);
    expect(emlRes.text).toContain("Content-Transfer-Encoding: base64");

    // Agency Buyer must receive 403 on write dispute actions
    await request(app.getHttpServer())
      .post("/api/reconciliation/rec_m4_urgent/dispatch-claim")
      .set("Authorization", `Bearer ${agencyToken}`)
      .send({})
      .expect(403);
  });

  it("3. Executes D+3/D+7 & <24h SLA nudges and bulk status recovery updates", async () => {
    const nudgeRes = await request(app.getHttpServer())
      .post("/api/reconciliation/run-nudges")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ minDaysSinceSubmit: 3, includeUrgent24h: true })
      .expect(200);

    // Expects rec_m4_urgent (<24h CRITICAL) + rec_m4_d5 (submitted 5d ago => D+3_FOLLOWUP)
    expect(nudgeRes.body.ok).toBe(true);
    expect(nudgeRes.body.nudgedCount).toBe(2);
    expect(nudgeRes.body.critical24hCount).toBe(1);
    expect(nudgeRes.body.d3Count).toBe(1);

    const bulkRes = await request(app.getHttpServer())
      .post("/api/reconciliation/bulk-status")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        ids: ["rec_m4_d5", "rec_m4_open"],
        status: "RECOVERED",
        note: "Settled via NEFT credit advice",
      })
      .expect(200);

    expect(bulkRes.body.updatedCount).toBe(2);

    const after = await request(app.getHttpServer())
      .get("/api/reconciliation")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(after.body.funnel.recoveredInr).toBe(36000); // 21,000 + 15,000
    expect(after.body.summary.totalRecoverableInr).toBe(50000); // Only rec_m4_urgent left
  });

  it("4. Computes Milestone 5 DRR replenishment plan, shelf-life FEFO checks, COGS masking & Pick-List CSV", async () => {
    await request(app.getHttpServer())
      .post("/api/simulator/dark-stores/sync")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        rows: [
          {
            platform: "Blinkit",
            city: "Mumbai",
            darkStoreCode: "BL-MUM-OOS",
            internalSku: "NP-BAR-PRO60",
            onHandUnits: 0,
            dailyRunRate: 20,
            safetyStockDays: 4,
            dailyAdSpendInr: 2500,
          },
          {
            platform: "Zepto",
            city: "Delhi NCR",
            darkStoreCode: "ZP-DEL-LOW",
            internalSku: "NP-BAR-PRO60",
            onHandUnits: 15,
            dailyRunRate: 10,
            safetyStockDays: 4,
            dailyAdSpendInr: 1200,
          },
          {
            platform: "Instamart",
            city: "Bengaluru",
            darkStoreCode: "IM-BLR-OVER",
            internalSku: "NP-BAR-PRO60",
            onHandUnits: 500,
            dailyRunRate: 10,
            safetyStockDays: 4,
            dailyAdSpendInr: 800,
          },
        ],
      })
      .expect(201);

    // Founder sees full replenishment plan + COGS cost estimate
    const planFounder = await request(app.getHttpServer())
      .get("/api/simulator/replenishment?targetDays=14")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(planFounder.body.canViewCogs).toBe(true);
    expect(planFounder.body.summary.stockoutRisk48hCount).toBe(2);
    expect(planFounder.body.summary.overstockRiskCount).toBe(1);
    expect(planFounder.body.summary.totalRecommendedDispatchUnits).toBe(405); // 280 + 125 + 0

    const blHub = planFounder.body.darkStores.find(
      (d: { darkStoreCode: string }) => d.darkStoreCode === "BL-MUM-OOS",
    );
    expect(blHub.replenishmentStatus).toBe("STOCKOUT_RISK_48H");
    expect(blHub.recommendedDispatchUnits).toBe(280);
    expect(blHub.passingWarehouseQty).toBe(120);
    expect(blHub.warehouseShortfallUnits).toBe(160);
    expect(blHub.recommendedBatchNumber).toBe("LOT-M45-FRESH");
    expect(blHub.estimatedReplenishmentCostInr).toBe(280 * 140);

    // Ops must have estimatedReplenishmentCostInr masked as null
    const planOps = await request(app.getHttpServer())
      .get("/api/simulator/replenishment?targetDays=14")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);
    expect(planOps.body.canViewCogs).toBe(false);
    for (const row of planOps.body.darkStores) {
      expect(row.estimatedReplenishmentCostInr).toBeNull();
    }

    // Pick-list CSV excludes OVERSTOCK_EXPIRY_RISK (0 dispatch units) and orders urgent hubs first
    const pickCsv = await request(app.getHttpServer())
      .get("/api/simulator/picklist-csv?targetDays=14")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);

    expect(pickCsv.headers["content-type"]).toContain("text/csv");
    expect(pickCsv.headers["content-disposition"]).toContain("PulseShelf_Replenishment_PickList_");
    expect(pickCsv.text).toContain("BL-MUM-OOS");
    expect(pickCsv.text).toContain("ZP-DEL-LOW");
    expect(pickCsv.text).toContain("LOT-M45-FRESH");
    expect(pickCsv.text).not.toContain("IM-BLR-OVER");
  });
});

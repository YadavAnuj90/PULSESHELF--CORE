import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m11-"));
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

describe("PulseShelf Deep Milestone 11 — Bank UTR Reconciliation API & 5-Step Onboarding Checklist", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let founderBToken = "";
  let buyerToken = "";
  let orgAId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    db = app.get(DatabaseService);

    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Milestone11 Founder",
        email: "m11founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Milestone11 Live Brand",
      })
      .expect(201);

    founderToken = signupA.body.token;
    orgAId = signupA.body.activeOrganization.id;

    // Fresh Org B for tenant isolation check
    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Milestone11 Org B",
        email: "m11orgb@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Org B Beverage Co",
      })
      .expect(201);
    founderBToken = signupB.body.token;

    // Invite restricted agency_buyer user in Org A
    const buyerInvite = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "m11buyer@nutripulse.in", role: "agency_buyer" })
      .expect(201);

    const buyerAccept = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: buyerInvite.body.invite.token,
        name: "Milestone11 Buyer",
        password: "Password123!",
      })
      .expect(201);
    buyerToken = buyerAccept.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Fresh live workspace starts with 0/5 (0%) onboardingChecklist and updates progressively across GSTIN, Rate Card, SKU, Imports, and Claim Dispatch", async () => {
    const startRes = await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(startRes.body.onboardingChecklist).toBeDefined();
    expect(startRes.body.onboardingChecklist.totalSteps).toBe(5);
    expect(startRes.body.onboardingChecklist.completedCount).toBe(0);
    expect(startRes.body.onboardingChecklist.progressPct).toBe(0);

    // Step 1: GSTIN
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ gstin: "27AAECN4821M1Z5" })
      .expect(200);

    // Step 2: Rate Card
    await request(app.getHttpServer())
      .post("/api/rate-cards")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        categoryOrSku: "DEFAULT",
        commissionPct: 19,
        creditDays: 15,
      })
      .expect(201);

    // Step 3: SKU Master
    await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        internalSku: "NP-M11-BAR",
        title: "Milestone 11 Protein Bar",
        mrp: 399,
        baseCogs: 120,
        hsnCode: "1904",
        gstSlab: 18,
      })
      .expect(201);

    const midRes = await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(midRes.body.onboardingChecklist.completedCount).toBe(3);
    expect(midRes.body.onboardingChecklist.progressPct).toBe(60);
  });

  it("2. Reconciles Bank UTR statements (MATCHED, SHORT_SETTLED, UNMATCHED), supports re-matching, and progresses checklist to 5/5 (100%)", async () => {
    const poCsv = [
      "PO Number,Internal SKU,Product Description,PO Qty,Expected Payout,Supply Model",
      "BL-PO-71001,NP-M11-BAR,Milestone 11 Protein Bar,100,100000,OUTRIGHT",
      "BL-PO-71002,NP-M11-BAR,Milestone 11 Protein Bar,100,95000,OUTRIGHT",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "PO")
      .attach("file", Buffer.from(poCsv, "utf8"), {
        filename: "m11_pos.csv",
        contentType: "text/csv",
      })
      .expect(201);

    const payoutCsv = [
      "PO Number,Internal SKU,Product Description,Expected Payout,Actual Payout,Commission Fee,Ad Spend",
      "BL-PO-71001,NP-M11-BAR,Milestone 11 Protein Bar,100000,100000,0,0",
      "BL-PO-71002,NP-M11-BAR,Milestone 11 Protein Bar,95000,95000,0,0",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "PAYOUT")
      .attach("file", Buffer.from(payoutCsv, "utf8"), {
        filename: "m11_payouts.csv",
        contentType: "text/csv",
      })
      .expect(201);

    // Seed 3 Bank UTR settlements directly (1 matched, 1 short-settled, 1 unlinked unmatched)
    const now = new Date().toISOString();
    await db.insertMany("bankSettlements", [
      {
        id: "utr_m11_match",
        organizationId: orgAId,
        batchId: "bch_m11",
        platform: "Blinkit",
        utrNumber: "UTR-HDFC-71001",
        settlementDate: now.slice(0, 10),
        bankCreditInr: 100000,
        expectedSettlementInr: 0,
        matchedPoNumbers: ["BL-PO-71001"],
        discrepancyInr: 0,
        status: "UNMATCHED",
        createdAt: now,
      },
      {
        id: "utr_m11_short",
        organizationId: orgAId,
        batchId: "bch_m11",
        platform: "Blinkit",
        utrNumber: "UTR-HDFC-71002",
        settlementDate: now.slice(0, 10),
        bankCreditInr: 88500,
        expectedSettlementInr: 0,
        matchedPoNumbers: ["BL-PO-71002"],
        discrepancyInr: 0,
        status: "UNMATCHED",
        createdAt: now,
      },
      {
        id: "utr_m11_unmatched",
        organizationId: orgAId,
        batchId: "bch_m11",
        platform: "Zepto",
        utrNumber: "UTR-ICIC-99999",
        settlementDate: now.slice(0, 10),
        bankCreditInr: 41250,
        expectedSettlementInr: 0,
        matchedPoNumbers: [],
        discrepancyInr: 0,
        status: "UNMATCHED",
        createdAt: now,
      },
    ]);

    // Restricted buyer cannot mutate Bank UTR matches
    await request(app.getHttpServer())
      .post("/api/reconciliation/bank-utrs/match")
      .set("Authorization", `Bearer ${buyerToken}`)
      .expect(403);

    // Founder executes Re-match Bank UTRs
    const matchRes = await request(app.getHttpServer())
      .post("/api/reconciliation/bank-utrs/match")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(matchRes.body.ok).toBe(true);
    expect(matchRes.body.processedCount).toBe(3);
    expect(matchRes.body.summary).toMatchObject({
      totalStatements: 3,
      totalBankCreditInr: 229750,
      totalShortfallInr: 6500,
      matchedCount: 1,
      shortSettledCount: 1,
      unmatchedCount: 1,
    });

    // Cross-match turns short-settled UTR into a formal Claim -> Dispatch Claim completes step 5
    await request(app.getHttpServer())
      .post("/api/reconciliation/run")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(201);

    const reconRes = await request(app.getHttpServer())
      .get("/api/reconciliation")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    const utrClaim = reconRes.body.items.find(
      (i: { debitNoteNumber?: string }) => i.debitNoteNumber === "UTR-HDFC-71002"
    );
    expect(utrClaim).toBeDefined();

    await request(app.getHttpServer())
      .post(`/api/reconciliation/${utrClaim.id}/dispatch-claim`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ portalTicketId: "CLM-UTR-M11" })
      .expect(200);

    const finalOverview = await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(finalOverview.body.onboardingChecklist.completedCount).toBe(5);
    expect(finalOverview.body.onboardingChecklist.progressPct).toBe(100);
  });

  it("3. Enforces strict tenant isolation on GET /api/reconciliation/bank-utrs", async () => {
    const orgBRes = await request(app.getHttpServer())
      .get("/api/reconciliation/bank-utrs")
      .set("Authorization", `Bearer ${founderBToken}`)
      .expect(200);

    expect(orgBRes.body.summary.totalStatements).toBe(0);
    expect(orgBRes.body.settlements).toHaveLength(0);
  });
});

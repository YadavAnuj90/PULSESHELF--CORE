import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m1415-"));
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

describe("PulseShelf Deep Milestones 14 & 15 — Ad Auto-Pause ROI, 1-to-Many Bank Statement Parser & CN Lifecycle", () => {
  let app: INestApplication;
  let founderToken = "";
  let buyerToken = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "M1415 Founder",
        email: "m1415@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "M1415 Scale Co",
      })
      .expect(201);
    founderToken = signup.body.token;

    const inv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "m1415buyer@nutripulse.in", role: "agency_buyer" })
      .expect(201);
    const acc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: inv.body.invite.token,
        name: "M1415 Buyer",
        password: "Password123!",
      })
      .expect(201);
    buyerToken = acc.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Milestone 14: Evaluates Ad Auto-Pause Guardrails on OOS dark stores, exports Bulk CSV, and auto-resumes when restocked", async () => {
    // Sync an OOS Blinkit dark store
    await request(app.getHttpServer())
      .post("/api/simulator/dark-stores/sync")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        rows: [
          {
            platform: "Blinkit",
            city: "Mumbai",
            darkStoreCode: "BL-MUM-AND04",
            internalSku: "NP-BAR-PRO60",
            onHandUnits: 0,
            dailyRunRate: 22,
            safetyStockDays: 4,
            dailyAdSpendInr: 2400,
          },
        ],
      })
      .expect(201);

    // Agency buyer blocked from mutating guardrails
    await request(app.getHttpServer())
      .post("/api/profitability/ad-guardrails")
      .set("Authorization", `Bearer ${buyerToken}`)
      .send({
        platform: "Blinkit",
        internalSku: "NP-BAR-PRO60",
        campaignName: "Unauthorized Campaign",
        dailyBudgetInr: 1000,
      })
      .expect(403);

    await request(app.getHttpServer())
      .post("/api/profitability/ad-guardrails")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        internalSku: "NP-BAR-PRO60",
        campaignName: "Blinkit Brand Search - Protein Bar",
        minDohThreshold: 1.5,
        maxAcosPct: 35,
        autoPauseOnOos: true,
        dailyBudgetInr: 2400,
      })
      .expect(201);

    const evalRes = await request(app.getHttpServer())
      .post("/api/profitability/ad-guardrails/evaluate")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ liveExecute: false })
      .expect(200);

    expect(evalRes.body.pauseRecommendations).toBe(1);
    expect(evalRes.body.pausedCount).toBe(0);
    expect(evalRes.body.summary.dailySavingsInr).toBe(0);
    expect(evalRes.body.summary.monthlySavingsInr).toBe(0);

    // Verify Bulk Pause Action Sheet CSV
    const csvRes = await request(app.getHttpServer())
      .get("/api/profitability/ad-guardrails/pause-sheet.csv")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(csvRes.text).toContain("Blinkit Brand Search - Protein Bar");
    expect(csvRes.text).toContain("PAUSE");

    // Verify Dashboard Overview rollup reflects Ad Savings
    const ovRes = await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(ovRes.body.kpis.adSavingsDailyInr).toBe(0);
    expect(ovRes.body.kpis.pausedCampaignsCount).toBe(0);

    // Restock dark store and verify recommendation clears
    await request(app.getHttpServer())
      .post("/api/simulator/dark-stores/sync")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        rows: [
          {
            platform: "Blinkit",
            city: "Mumbai",
            darkStoreCode: "BL-MUM-AND04",
            internalSku: "NP-BAR-PRO60",
            onHandUnits: 250,
            dailyRunRate: 22,
            safetyStockDays: 4,
            dailyAdSpendInr: 2400,
          },
        ],
      })
      .expect(201);

    const resumeRes = await request(app.getHttpServer())
      .post("/api/profitability/ad-guardrails/evaluate")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ liveExecute: false })
      .expect(200);
    expect(resumeRes.body.clearedRecommendations).toBe(1);
    expect(resumeRes.body.resumedCount).toBe(0);
    expect(resumeRes.body.summary.pausedCampaigns).toBe(0);
  });

  it("2. Milestone 15: Parses HDFC multi-PO bank statement (1-to-Many NEFT match) & tracks CN Reversal Lifecycle to GSTR-2B", async () => {
    const payoutCsv = [
      "PO Number,Internal SKU,Product Description,Expected Payout,Actual Payout,Commission Fee,Ad Spend",
      "BL-PO-M15-01,NP-BAR-PRO60,Protein Crunch Bar 60g,120000,120000,0,0",
      "BL-PO-M15-02,NP-BAR-PRO60,Protein Crunch Bar 60g,130000,130000,0,0",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "PAYOUT")
      .attach("file", Buffer.from(payoutCsv, "utf8"), {
        filename: "m15_payouts.csv",
        contentType: "text/csv",
      })
      .expect(201);

    // Single HDFC NEFT credit of ₹250,000 settling BOTH BL-PO-M15-01 & BL-PO-M15-02
    const hdfcCsv = [
      "Date,Narration,UTR,Credit Amount",
      "2026-12-10,NEFT CR-BLINKIT HANDS ON TRADES PVT LTD,UTR-HDFC-BATCH250K,250000",
    ].join("\n");

    const stmtRes = await request(app.getHttpServer())
      .post("/api/reconciliation/bank-utrs/parse-statement")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ bankFormat: "HDFC", csvText: hdfcCsv })
      .expect(200);

    expect(stmtRes.body.ok).toBe(true);
    expect(stmtRes.body.parsedCount).toBe(1);
    expect(stmtRes.body.multiPoMatchedCount).toBe(1);
    expect(stmtRes.body.settlements[0].status).toBe("MATCHED");
    expect(stmtRes.body.settlements[0].matchedPoNumbers).toEqual(
      expect.arrayContaining(["BL-PO-M15-01", "BL-PO-M15-02"])
    );

    // Upload a GRN dispute & advance its CN Lifecycle to TIED_GSTR2B
    const grnCsv = [
      "PO Number,Internal SKU,Product Description,PO Qty,Invoiced Qty,GRN Accepted Qty,Variance INR",
      "BL-PO-M15-DN,NP-BAR-PRO60,Protein Crunch Bar 60g,100,100,80,9600",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", Buffer.from(grnCsv, "utf8"), {
        filename: "m15_grn.csv",
        contentType: "text/csv",
      })
      .expect(201);

    const cnInit = await request(app.getHttpServer())
      .get("/api/reconciliation/cn-lifecycle")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    const targetClaim = cnInit.body.items.find(
      (i: { poNumber: string }) => i.poNumber === "BL-PO-M15-DN"
    );
    expect(targetClaim).toBeDefined();

    const patchRes = await request(app.getHttpServer())
      .patch(`/api/reconciliation/${targetClaim.id}/cn-lifecycle`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        cnLifecycleStage: "TIED_GSTR2B",
        cnReferenceNumber: "CN-BL-90441",
      })
      .expect(200);

    expect(patchRes.body.item.cnLifecycleStage).toBe("TIED_GSTR2B");
    expect(patchRes.body.item.status).toBe("RECOVERED");

    const ovFinal = await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(ovFinal.body.kpis.bankUtrMatchedCount).toBeGreaterThanOrEqual(1);
    expect(ovFinal.body.kpis.cnTiedGstr2bInr).toBeGreaterThanOrEqual(9600);
  });
});

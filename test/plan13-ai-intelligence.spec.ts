import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-plan13-ai-"));
process.env.DB_DRIVER = process.env.PS_TEST_REPLICA ? "mongodb" : "json";
process.env.MONGODB_URI = process.env.PS_TEST_REPLICA || "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "300";
process.env.RATE_LIMIT_GLOBAL_MAX = "2000";

import { peerDistribution } from "../src/modules/ai-intelligence/predictive.engine";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { AuditService } from "../src/modules/audit/audit.service";

describe("PLAN 13 — AI Financial Intelligence & Predictive Automation (Grounded, Explainable, Controlled)", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let auditService: AuditService;

  let founderToken = "";
  let caToken = "";
  let opsToken = "";
  let orgAId = "";

  let orgBToken = "";

  let openClaimId = "";
  let abnormalClaimId = "";
  let losingSkuId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 300, globalRateLimitMax: 2000 });
    await app.init();

    db = app.get(DatabaseService);
    auditService = app.get(AuditService);

    // 1. Signup Founder A (Org A)
    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder Plan13",
        email: "founder-p13@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "Plan13 FinOps Brand",
      })
      .expect(201);
    founderToken = signupA.body.token;
    orgAId = signupA.body.activeOrganization.id;

    // 2. Invite & accept CA and Ops inside Org A
    const inviteAndAccept = async (email: string, role: "ca" | "ops", name: string) => {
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
          password: "Password@123",
        })
        .expect(201);
      return acc.body.token as string;
    };

    caToken = await inviteAndAccept("ca-p13@pulseshelf.in", "ca", "CA Plan13");
    opsToken = await inviteAndAccept("ops-p13@pulseshelf.in", "ops", "Ops Plan13");

    // 3. Signup Founder B (Org B) for cross-tenant isolation proof
    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder OrgB",
        email: "founder-orgb-p13@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "Rival Brand B",
      })
      .expect(201);
    orgBToken = signupB.body.token;

    // 4. Seed realistic financial, inventory, batch, dark-store, and rate-card records into Org A
    expect(db.driverInfo.activeDriver).toBe(process.env.PS_TEST_REPLICA ? "mongodb" : "json");
    const now = new Date();
    const isoDays = (deltaDays: number) => {
      const d = new Date(now.getTime() + deltaDays * 86_400_000);
      return d.toISOString().slice(0, 10);
    };
    const date = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
    for (const [i, platform, kind, amount, due] of [
      [1, "BLINKIT", "SALE", 12000, isoDays(-2)],
      [2, "BLINKIT", "CREDIT", 2000, isoDays(-2)],
      [3, "ZEPTO", "SALE", 9000, isoDays(-1)],
      [4, "BLINKIT", "SALE", 7500, date],
    ] as const) {
      await db.insertOne("financeEvents", {
        id: "p13-fin-" + i,
        organizationId: orgAId,
        sequence: i,
        createdAt: now.toISOString(),
        actor: "test",
        authorId: "test",
        payload: {
          kind,
          amount,
          due,
          date,
          platform,
          po: "BL-PO-9001",
          invoice: "shared",
          gstin: i === 4 ? "GST2" : "GST1",
        } as import("../src/modules/tax/finance").Row,
      });
    }
    const isoHours = (deltaHours: number) =>
      new Date(now.getTime() + deltaHours * 3_600_000).toISOString();

    losingSkuId = "sku-p13-loss";
    await db.insertOne("skus", {
      id: losingSkuId,
      organizationId: orgAId,
      internalSku: "PS-BAR-LOSS",
      title: "High-Bleed Protein Bar 60g",
      mrp: 100,
      baseCogs: 68,
      hsnCode: "21069099",
      gstSlab: 18,
      shelfLifeDays: 180,
      supplyModel: "OUTRIGHT",
      platformMappings: [],
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    await db.insertOne("skus", {
      id: "sku-p13-win",
      organizationId: orgAId,
      internalSku: "PS-BREW-WIN",
      title: "Cold Brew Concentrate 250ml",
      mrp: 350,
      baseCogs: 95,
      hsnCode: "21011190",
      gstSlab: 18,
      shelfLifeDays: 180,
      supplyModel: "OUTRIGHT",
      platformMappings: [],
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    // Rate card expiring in 18 days (triggers renewal reminder)
    await db.insertOne("rateCards", {
      id: "rc-p13-blinkit",
      organizationId: orgAId,
      platform: "Blinkit",
      categoryOrSku: "Snacks",
      commissionPct: 19.5,
      handlingFeePerUnitInr: 12,
      creditDays: 15,
      fillRateSlaPct: 92,
      dispatchSlaHours: 24,
      disputeWindowDays: 10,
      damageExpiryCapPct: 2,
      minShelfLifePct: 70,
      effectiveFrom: isoDays(-347),
      effectiveTo: isoDays(18),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    // PO records (one open overdue, two settled)
    await db.insertOne("poRecords", {
      id: "po-p13-1",
      organizationId: orgAId,
      batchId: "batch-p13-1",
      platform: "Blinkit",
      poNumber: "BL-PO-9001",
      internalSku: "PS-BAR-LOSS",
      skuTitle: "High-Bleed Protein Bar 60g",
      supplyModel: "OUTRIGHT",
      poQty: 1000,
      unitLandingPriceInr: 100,
      fillRatePenaltyPct: 5,
      expiryDaysLeft: 3,
      creditDays: 15,
      status: "FULFILLED",
      createdAt: `${isoDays(-45)}T10:00:00.000Z`,
    });

    await db.insertOne("poRecords", {
      id: "po-p13-open",
      organizationId: orgAId,
      batchId: "batch-p13-1",
      platform: "Zepto",
      poNumber: "ZP-PO-9002",
      internalSku: "PS-BREW-WIN",
      skuTitle: "Cold Brew Concentrate 250ml",
      supplyModel: "OUTRIGHT",
      poQty: 200,
      unitLandingPriceInr: 250,
      fillRatePenaltyPct: 3,
      expiryDaysLeft: 5,
      creditDays: 15,
      status: "OPEN",
      createdAt: `${isoDays(-35)}T10:00:00.000Z`,
    });

    // Payout records across two months (prior month healthier, current month higher commission/ads)
    const prevMonthDate = isoDays(-40);
    const curMonthDate = isoDays(-5);

    await db.insertOne("payoutRecords", {
      id: "pay-p13-prev",
      organizationId: orgAId,
      batchId: "batch-p13-1",
      platform: "Blinkit",
      poNumber: "BL-PO-8900",
      internalSku: "PS-BREW-WIN",
      grossSalesInr: 200_000,
      commissionInr: 32_000,
      adSpendInr: 10_000,
      netPaidInr: 158_000,
      expectedNetInr: 158_000,
      payoutDate: prevMonthDate,
      createdAt: `${prevMonthDate}T12:00:00.000Z`,
    });

    await db.insertOne("payoutRecords", {
      id: "pay-p13-cur-loss",
      organizationId: orgAId,
      batchId: "batch-p13-1",
      platform: "Blinkit",
      poNumber: "BL-PO-9001",
      internalSku: "PS-BAR-LOSS",
      grossSalesInr: 100_000,
      commissionInr: 24_000,
      adSpendInr: 18_000,
      netPaidInr: 58_000,
      expectedNetInr: 72_000,
      payoutDate: curMonthDate,
      createdAt: `${curMonthDate}T12:00:00.000Z`,
    });

    // Reconciliations: 3 normal Blinkit claims (~₹5k-6k) + 1 HUGE MAD outlier (₹85k) + 1 overdue claim + 1 Zepto claim
    openClaimId = "rec-p13-urgent";
    abnormalClaimId = "rec-p13-outlier";

    const seedClaim = async (
      overrides: Partial<import("../src/database/database.types").ReconciliationItem> & {
        id: string;
      },
    ) => {
      const amountInr = overrides.amountInr ?? 5_000;
      await db.insertOne("reconciliations", {
        organizationId: orgAId,
        batchId: "batch-p13-1",
        sourceRowNumber: 1,
        platform: "Blinkit",
        poNumber: "BL-PO-9001",
        sku: "PS-BAR-LOSS",
        internalSku: "PS-BAR-LOSS",
        model: "OUTRIGHT",
        issueType: "GRN_SHORT_RECEIPT",
        poQty: 500,
        invoicedQty: 500,
        grnAcceptedQty: 450,
        expectedPayoutInr: 100_000,
        actualPayoutInr: 100_000 - amountInr,
        amountInr,
        deadlineHours: 18,
        parserVersion: "v1.1",
        status: "OPEN",
        slaExpiresAt: isoHours(18),
        sourceBatches: ["batch-p13-1"],
        debitNoteNumber: "DN-P13-101",
        docDate: curMonthDate,
        createdAt: now.toISOString(),
        ...overrides,
      });
    };

    await seedClaim({
      id: openClaimId,
      poNumber: "BL-PO-9001",
      amountInr: 5_500,
      deadlineHours: 16,
      slaExpiresAt: isoHours(16),
    });
    await seedClaim({
      id: "rec-p13-n2",
      poNumber: "BL-PO-9002",
      amountInr: 5_000,
      deadlineHours: 48,
      slaExpiresAt: isoHours(48),
    });
    await seedClaim({
      id: "rec-p13-n3",
      poNumber: "BL-PO-9003",
      amountInr: 5_200,
      deadlineHours: 72,
      slaExpiresAt: isoHours(72),
    });
    // Overdue SLA breach claim (expired 36 hours ago)
    await seedClaim({
      id: "rec-p13-overdue",
      poNumber: "BL-PO-8888",
      issueType: "DOUBLE_RTV_DEBIT",
      amountInr: 12_000,
      deadlineHours: 0,
      slaExpiresAt: isoHours(-36),
    });
    // Statistical MAD outlier (16x peer median of ~₹5,200)
    await seedClaim({
      id: abnormalClaimId,
      poNumber: "BL-PO-9099",
      issueType: "GRN_SHORT_RECEIPT",
      amountInr: 85_000,
      deadlineHours: 20,
      slaExpiresAt: isoHours(20),
    });
    // Smaller Zepto claim so Blinkit clearly leads deductions
    await seedClaim({
      id: "rec-p13-zepto",
      platform: "Zepto",
      poNumber: "ZP-PO-7001",
      sku: "PS-BREW-WIN",
      internalSku: "PS-BREW-WIN",
      amountInr: 3_000,
      deadlineHours: 96,
      slaExpiresAt: isoHours(96),
    });

    // Dark store stock with critical stockout risk (DOH < 2 days & burning ads)
    await db.insertOne("darkStoreStocks", {
      id: "ds-p13-1",
      organizationId: orgAId,
      platform: "Blinkit",
      city: "Mumbai",
      darkStoreCode: "BL-MUM-ANDHERI",
      internalSku: "PS-BREW-WIN",
      skuTitle: "Cold Brew Concentrate 250ml",
      onHandUnits: 12,
      dailyRunRate: 10,
      safetyStockDays: 4,
      dailyAdSpendInr: 3_200,
      lastSyncedAt: now.toISOString(),
      createdAt: now.toISOString(),
    });

    // Warehouse batch breaching 70% shelf-life gate soon
    await db.insertOne("inventoryBatches", {
      id: "inv-p13-exp",
      organizationId: orgAId,
      internalSku: "PS-BAR-LOSS",
      batchNumber: "LOT-EXP-99",
      warehouseLocation: "Bhiwandi-Mother-WH",
      manufacturedDate: isoDays(-70),
      expiryDate: isoDays(110), // 110/180 = 61.1% remaining (< 70% gate -> breached!)
      qtyAvailable: 400,
      cartonCount: 20,
      mrpInr: 100,
      ean13Verified: true,
      fssaiPrinted: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
  }, 120000);

  afterAll(async () => {
    if (app) await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("keeps platform, GSTIN and contractual balances isolated from expired claims", async () => {
    const ask = async (question: string) =>
      (
        await request(app.getHttpServer())
          .post("/api/ai/copilot/ask")
          .set("Authorization", "Bearer " + founderToken)
          .send({ question })
          .expect(200)
      ).body;
    expect((await ask("How much is overdue on Blinkit?")).keyMetrics[0].amountPaisa).toBe(10000);
    expect((await ask("How much is overdue on Zepto?")).keyMetrics[0].amountPaisa).toBe(9000);
    const dash = (
      await request(app.getHttpServer())
        .get("/api/ai/dashboard")
        .set("Authorization", "Bearer " + founderToken)
        .expect(200)
    ).body;
    expect(dash.cashFlowForecast.overdueReceivablesPaisa).toBe(19000);
    expect(dash.cashFlowForecast.buckets[0].totalProjectedInflowPaisa).toBe(7500);
    expect(dash.summary.projected30dCashInflowPaisa).toBe(7500);
  });

  it("serializes simultaneous audit appends even within one millisecond",async()=>{
    const actor=(await db.findOne("users",{email:"founder-p13@pulseshelf.in"}))!;
    const clock=jest.spyOn(Date,"now").mockReturnValue(Date.now());
    try{
      const logs=await Promise.all([1,2,3].map(i=>auditService.record({organizationId:orgAId,actor,action:"AI_COPILOT_QUERIED",resourceType:"test",details:{i}})));
      expect(new Set(logs.map(l=>l.createdAt)).size).toBe(3);
      expect((await auditService.verifyAuditChain(orgAId)).valid).toBe(true);
    }finally{clock.mockRestore()}
  });

  it("computes exact leave-one-out thresholds with ties and even or odd groups", () => {
    function median(xs: number[]) {
      xs.sort((a, b) => a - b);
      return Math.round((xs[Math.floor(xs.length / 2)] + xs[Math.floor((xs.length - 1) / 2)]) / 2);
    }
    for (let size = 3; size <= 50; size++) {
      const values = Array.from({ length: size }, (_, i) => (i * i + size) % 17);
      const calc = peerDistribution(values);
      for (const [i, n] of values.entries()) {
        const peers = values.filter((_, j) => j !== i);
        const med = median(peers);
        expect(calc(n)).toEqual({ med, mad: median(peers.map((x) => Math.abs(x - med))) });
      }
    }
  });

  it("13.1 — AI Finance Copilot answers all 6 executive questions grounded in real records & formulas", async () => {
    const promptsRes = await request(app.getHttpServer())
      .get("/api/ai/copilot/prompts")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(Array.isArray(promptsRes.body.prompts)).toBe(true);
    expect(promptsRes.body.prompts.length).toBeGreaterThanOrEqual(6);

    const cases: Array<{ question: string; expectedIntent: string }> = [
      {
        question: "Why did my Blinkit profitability decrease?",
        expectedIntent: "PLATFORM_PROFITABILITY_DECLINE",
      },
      { question: "Which deductions should I dispute today?", expectedIntent: "DISPUTE_TODAY" },
      { question: "How much money is overdue?", expectedIntent: "OVERDUE_MONEY" },
      { question: "Which SKUs are losing money?", expectedIntent: "LOSING_SKUS" },
      {
        question: "Which marketplace has the highest deductions?",
        expectedIntent: "HIGHEST_DEDUCTIONS_MARKETPLACE",
      },
      {
        question: "What caused last month's margin decline?",
        expectedIntent: "LAST_MONTH_MARGIN_DECLINE",
      },
    ];

    for (const tc of cases) {
      const res = await request(app.getHttpServer())
        .post("/api/ai/copilot/ask")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({ question: tc.question })
        .expect(200);

      expect(res.body.ok).toBe(true);
      expect(res.body.intent).toBe(tc.expectedIntent);
      expect(typeof res.body.answer).toBe("string");
      expect(res.body.answer.length).toBeGreaterThan(20);
      expect(typeof res.body.formula).toBe("string");
      expect(res.body.formula.length).toBeGreaterThan(5);
      expect(Array.isArray(res.body.evidenceRefs)).toBe(true);
      expect(res.body.evidenceRefs.length).toBeGreaterThan(0);
      expect(res.body.cogsRestricted).toBe(false);
    }

    // Specifically verify "Which SKUs are losing money?" cites our seeded losing SKU
    const losingRes = await request(app.getHttpServer())
      .post("/api/ai/copilot/ask")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ question: "Which SKUs are losing money?" })
      .expect(200);
    expect(losingRes.body.answer).toContain("PS-BAR-LOSS");
    expect(losingRes.body.evidenceRefs.some((r: { id: string }) => r.id === losingSkuId)).toBe(
      true,
    );

    // Specifically verify "Which marketplace has the highest deductions?" identifies Blinkit
    const mktRes = await request(app.getHttpServer())
      .post("/api/ai/copilot/ask")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ question: "Which marketplace has the highest deductions?" })
      .expect(200);
    expect(mktRes.body.answer).toContain("Blinkit");
  });

  it("13.1 RBAC Control — Ops user querying Copilot receives strict COGS redaction with zero cost leakage", async () => {
    const opsRes = await request(app.getHttpServer())
      .post("/api/ai/copilot/ask")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({ question: "Which SKUs are losing money?" })
      .expect(200);

    expect(opsRes.body.cogsRestricted).toBe(true);
    expect(opsRes.body.answer.toLowerCase()).toContain("restricted");
    expect(opsRes.body.answer).not.toContain("68");
  });

  it("13.2 — Predictive Intelligence runs all 9 integer-paisa forecasting & anomaly detection models", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/ai/predictive/overview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.cogsIncluded).toBe(true);

    // 1. Revenue leakage prediction
    expect(res.body.revenueLeakageForecast.length).toBeGreaterThan(0);
    expect(Number.isInteger(res.body.revenueLeakageForecast[0].predictedNext30dLeakagePaisa)).toBe(
      true,
    );

    // 2 & 3. Recovery probability + expected recovery amount
    expect(res.body.claimRecoveryPredictions.length).toBeGreaterThanOrEqual(5);
    const firstPred = res.body.claimRecoveryPredictions[0];
    expect(firstPred.recoveryProbabilityPct).toBeGreaterThanOrEqual(12);
    expect(firstPred.recoveryProbabilityPct).toBeLessThanOrEqual(96);
    expect(Number.isInteger(firstPred.expectedRecoveryPaisa)).toBe(true);

    // 4. Cash-flow forecast (7/14/30/60 days) + overdue receivables
    expect(
      res.body.cashFlowForecast.buckets.map((b: { horizonDays: number }) => b.horizonDays),
    ).toEqual([7, 14, 30, 60]);
    expect(res.body.cashFlowForecast.overdueReceivablesPaisa).toBeGreaterThan(0);

    // 5. Payment delay predictions
    expect(res.body.paymentDelayPredictions.length).toBeGreaterThan(0);

    // 6. Stockout predictions (our Mumbai Andheri hub with 1.2 DOH)
    expect(res.body.stockoutPredictions.length).toBeGreaterThan(0);
    expect(res.body.stockoutPredictions[0].riskTier).toBe("CRITICAL_48H");

    // 7. Expiry loss forecasting (our LOT-EXP-99 batch breaching 70% gate)
    expect(res.body.expiryLossForecasts.length).toBeGreaterThan(0);
    expect(res.body.expiryLossForecasts[0].batchNumber).toBe("LOT-EXP-99");
    expect(res.body.expiryLossForecasts[0].projectedExpiryLossPaisa).toBeGreaterThan(0);

    // 8. Margin deterioration alerts
    expect(res.body.marginDeteriorationAlerts.length).toBeGreaterThan(0);
    expect(res.body.marginDeteriorationAlerts[0].internalSku).toBe("PS-BAR-LOSS");

    // 9. Abnormal deduction detection (Median + 3 * 1.4826 * MAD catches ₹85,000 outlier)
    expect(res.body.abnormalDeductions.length).toBeGreaterThan(0);
    expect(
      res.body.abnormalDeductions.some((a: { claimId: string }) => a.claimId === abnormalClaimId),
    ).toBe(true);
  });

  it("13.3 — AI Agreement Intelligence extracts clauses, flags unfavorable terms, diffs versions & tracks renewals", async () => {
    const baseAgreement = [
      "BLINKIT COMMERCIAL AGREEMENT 2026-01-01 to 2026-12-31",
      "Marketplace Commission: 18.0% of MRP across packaged foods.",
      "Payment Cycle: Net 15 days from GRN acceptance.",
      "Dispute Window: Brand must raise GRN/RTV claims within 10 days of debit note.",
      "Minimum Shelf-Life Requirement: 65% remaining shelf life at inwarding.",
      "Promo Co-Op Contribution: 4% of monthly GMV.",
    ].join("\n");

    const harshRenewal = [
      "BLINKIT RENEWAL DRAFT 2027-01-01 to 2027-12-31",
      "Marketplace Commission: 22.5% of MRP across packaged foods.",
      "Payment Cycle: Net 30 days from GRN acceptance.",
      "Dispute Window: Brand must raise GRN/RTV claims within 5 days of debit note.",
      "Minimum Shelf-Life Requirement: 75% remaining shelf life at inwarding.",
      "Promo Co-Op Contribution: 8% of monthly GMV.",
      "Marketplace reserves the right to revise fees at its sole discretion with 7 days notice.",
      "RTV reverse logistics freight shall be 100% borne by brand.",
    ].join("\n");

    const analyzeRes = await request(app.getHttpServer())
      .post("/api/ai/agreements/analyze")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        title: "Blinkit FY27 Harsh Renewal Draft",
        text: harshRenewal,
        annualGmvInr: 20_000_000,
      })
      .expect(200);

    expect(analyzeRes.body.ok).toBe(true);
    expect(analyzeRes.body.analysis.extractedTerms.commissionPct).toBe(22.5);
    expect(analyzeRes.body.analysis.extractedTerms.creditDays).toBe(30);
    expect(analyzeRes.body.analysis.extractedTerms.disputeWindowDays).toBe(5);
    expect(analyzeRes.body.analysis.extractedTerms.minShelfLifePct).toBe(75);
    expect(analyzeRes.body.analysis.unfavorableClauses.length).toBeGreaterThanOrEqual(4);
    expect(analyzeRes.body.analysis.negotiationOpportunities.length).toBeGreaterThan(0);
    expect(analyzeRes.body.analysis.estimatedTotalNegotiableSavingsPaisa).toBeGreaterThan(0);

    // Compare Base vs Harsh Renewal
    const compareRes = await request(app.getHttpServer())
      .post("/api/ai/agreements/compare")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        baseTitle: "FY26 Contract",
        baseText: baseAgreement,
        candidateTitle: "FY27 Draft",
        candidateText: harshRenewal,
        annualGmvInr: 20_000_000,
      })
      .expect(200);

    expect(compareRes.body.ok).toBe(true);
    const changedDiffs = compareRes.body.comparison.diffs.filter(
      (d: { changeType: string }) => d.changeType !== "UNCHANGED",
    );
    const increasedCostDiffs = compareRes.body.comparison.diffs.filter(
      (d: { changeType: string }) => d.changeType === "INCREASED_COST",
    );
    expect(changedDiffs.length).toBeGreaterThanOrEqual(4);
    expect(increasedCostDiffs.length).toBeGreaterThanOrEqual(2);
    expect(compareRes.body.comparison.netAnnualizedImpactPaisa).toBeLessThan(0);

    // Ops user cannot analyze commercial agreements (Founder/CA only)
    await request(app.getHttpServer())
      .post("/api/ai/agreements/analyze")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({ platform: "Blinkit", title: "Test", text: harshRenewal })
      .expect(403);

    // Renewal reminders pick up our Blinkit rate card expiring in 18 days
    const renewalsRes = await request(app.getHttpServer())
      .get("/api/ai/agreements/renewals")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(renewalsRes.body.ok).toBe(true);
    expect(renewalsRes.body.renewals.length).toBeGreaterThan(0);
    expect(renewalsRes.body.renewals[0].platform).toBe("Blinkit");
    expect(["CRITICAL_15D", "UPCOMING_30D"]).toContain(renewalsRes.body.renewals[0].urgency);
  });

  it("blocks unprepared dispatch and invalidates approvals after claim amendments", async () => {
    const targetId = "rec-p13-n3";
    const propose = (actionType: string) =>
      request(app.getHttpServer())
        .post("/api/ai/automation/propose")
        .set("Authorization", "Bearer " + founderToken)
        .send({
          actionType,
          targetId,
          title: "Review claim",
          rationale: "Check evidence",
          formula: "outstanding",
          expectedImpactPaisa: 10,
          sourceRefs: [{ collection: "reconciliations", id: targetId, label: "check" }],
        });
    await propose("DISPATCH_CLAIM").expect(409);
    const decision = (await propose("PREPARE_EVIDENCE").expect(201)).body.decision;
    const path = "/api/ai/automation/" + decision.id;
    await request(app.getHttpServer())
      .post(path + "/decide")
      .set("Authorization", "Bearer " + caToken)
      .send({ decision: "APPROVE", note: "Approve review" })
      .expect(200);
    await db.updateOne(
      "reconciliations",
      { organizationId: orgAId, id: targetId },
      { revision: 3 },
    );
    await request(app.getHttpServer())
      .post(path + "/execute")
      .set("Authorization", "Bearer " + caToken)
      .send({})
      .expect(409);
    await propose("PREPARE_EVIDENCE").expect(201);
    expect((await db.findOne("aiDecisions", { id: decision.id }))?.status).toBe("REJECTED");
  });

  it("13.4 — Automated evidence prep, mandatory human approval gate, dual-control, executive brief, accuracy eval & cross-tenant isolation", async () => {
    // 1. Automated evidence preparation (non-mutating pre-flight dossier)
    const prepRes = await request(app.getHttpServer())
      .post(`/api/ai/automation/prepare-evidence/${openClaimId}`)
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(prepRes.body.ok).toBe(true);
    expect(prepRes.body.claimId).toBe(openClaimId);
    expect(Array.isArray(prepRes.body.checklist)).toBe(true);
    expect(prepRes.body.draftEmailSubject).toContain("BL-PO-9001");

    // 2. Get prioritized automation recommendations
    const recRes = await request(app.getHttpServer())
      .get("/api/ai/automation/recommendations")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(recRes.body.suggestions.length).toBeGreaterThan(0);

    // The case has no approved dispatch packet. Review evidence first.
    const proposeRes = await request(app.getHttpServer())
      .post("/api/ai/automation/propose")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        actionType: "PREPARE_EVIDENCE",
        targetId: openClaimId,
        platform: "Blinkit",
        title: "Dispatch GRN Shortage Claim BL-PO-9001",
        rationale: "16h SLA remaining with signed PO & debit note DN-P13-101.",
        formula: "ExpectedRecovery = 550000 × 0.72",
        confidencePct: 84,
        predictedProbabilityPct: 80,
        expectedImpactPaisa: 440_000,
        priorityScore: 92,
        sourceRefs: [
          {
            collection: "reconciliations",
            id: openClaimId,
            label: "Blinkit BL-PO-9001 · GRN_SHORT_RECEIPT",
            platform: "Blinkit",
            amountPaisa: 550_000,
            route: "/reconciliation",
          },
        ],
      })
      .expect(201);

    const decisionId = proposeRes.body.decision.id as string;
    expect(proposeRes.body.decision.status).toBe("PROPOSED");
    expect(proposeRes.body.decision.requiresHumanApproval).toBe(true);

    // 4. Financial Control: Executing BEFORE human approval MUST fail with 409 Conflict
    await request(app.getHttpServer())
      .post(`/api/ai/automation/${decisionId}/execute`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ kamEmail: "kam@blinkit.com" })
      .expect(409);

    // 5. Financial Control: Ops user CANNOT approve consequential AI actions (403)
    await request(app.getHttpServer())
      .post(`/api/ai/automation/${decisionId}/decide`)
      .set("Authorization", `Bearer ${opsToken}`)
      .send({ decision: "APPROVE", note: "Ops trying to self-approve" })
      .expect(403);

    // 6. Financial Control: Dual-control Maker-Checker blocks proposer self-approval (403)
    await request(app.getHttpServer())
      .post(`/api/ai/automation/${decisionId}/decide`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        decision: "APPROVE",
        note: "Self approval attempt",
        requireDualControl: false,
      })
      .expect(403);

    // 7. Independent CA approves under dual-control Maker-Checker (200)
    const approveRes = await request(app.getHttpServer())
      .post(`/api/ai/automation/${decisionId}/decide`)
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        decision: "APPROVE",
        note: "Verified debit note DN-P13-101 and GRN variance.",
        requireDualControl: false,
      })
      .expect(200);
    expect(approveRes.body.decision.status).toBe("APPROVED");

    const execute = () =>
      request(app.getHttpServer())
        .post("/api/ai/automation/" + decisionId + "/execute")
        .set("Authorization", "Bearer " + caToken)
        .send({});
    const results = await Promise.all([execute(), execute()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      results.find((r) => r.status === 200)?.body.executionResult.readinessPct,
    ).toBeGreaterThan(0);
    // 9. Personalized Executive Reports (Founder gets COGS, Ops gets COGS masked)
    const founderReport = await request(app.getHttpServer())
      .get("/api/ai/reports/executive")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(founderReport.body.report.cogsIncluded).toBe(true);
    expect(founderReport.body.report.markdownReport).toContain(
      "Executive Financial Intelligence Brief",
    );

    const opsReport = await request(app.getHttpServer())
      .get("/api/ai/reports/executive")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(200);
    expect(opsReport.body.report.cogsIncluded).toBe(false);

    // 10. AI Accuracy Evaluation (Brier score, calibration accuracy %, amount accuracy %, realized ₹)
    const evalRes = await request(app.getHttpServer())
      .post("/api/ai/accuracy/evaluate")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        decisionId,
        actualOutcomePaisa: 400_000,
        note: "Bank UTR credited ₹4,000 against ₹4,400 expected",
      })
      .expect(200);

    expect(evalRes.body.ok).toBe(true);
    expect(evalRes.body.metrics.evaluatedSampleCount).toBe(0);
    expect(evalRes.body.metrics.brierScore).toBeNull();
    expect(evalRes.body.metrics.manualOutcomePaisa).toBe(400000);
    expect(evalRes.body.metrics.verifiedValueRealizedPaisa).toBe(0);

    // 11. Tamper-Evident Audit Chain remains valid after all AI events
    const chain = await auditService.verifyAuditChain(orgAId);
    expect(chain.valid).toBe(true);
    expect(chain.checkedCount).toBeGreaterThanOrEqual(4);

    // 12. Strict Cross-Tenant Isolation: Org B gets 404 on Org A's claims & AI decisions
    await request(app.getHttpServer())
      .post(`/api/ai/automation/prepare-evidence/${openClaimId}`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(404);

    await request(app.getHttpServer())
      .post(`/api/ai/automation/${decisionId}/decide`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .send({ decision: "APPROVE", note: "Cross-tenant attack" })
      .expect(404);

    await request(app.getHttpServer())
      .post(`/api/ai/automation/${decisionId}/execute`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .send({})
      .expect(404);

    await request(app.getHttpServer())
      .post("/api/ai/accuracy/evaluate")
      .set("Authorization", `Bearer ${orgBToken}`)
      .send({ decisionId, actualOutcomePaisa: 100 })
      .expect(404);
  });
});

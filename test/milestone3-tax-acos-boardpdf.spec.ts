import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m3-"));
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

describe("PulseShelf Deep Milestone 3 — CA Tax Super-Moat (GSTR-2B / GSTR-8 / 26AS), Breakeven ACOS & Board P&L PDF", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let caToken = "";
  let opsToken = "";
  let agencyToken = "";
  let orgId = "";
  let savedCsvFilingId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    db = app.get(DatabaseService);

    // 1. Signup brand founder (creates LIVE workspace by default)
    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Milestone3 Founder",
        email: "m3founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Milestone3 Foods",
      })
      .expect(201);

    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    // 2. Invite & accept CA, Ops, and Agency Buyer teammates
    const inviteAndAccept = async (
      email: string,
      role: "ca" | "ops" | "agency_buyer",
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

    caToken = await inviteAndAccept("m3ca@nutripulse.in", "ca", "M3 CA");
    opsToken = await inviteAndAccept("m3ops@nutripulse.in", "ops", "M3 Ops");
    agencyToken = await inviteAndAccept(
      "m3agency@nutripulse.in",
      "agency_buyer",
      "M3 Agency"
    );

    // 3. Seed clean SKUs, GRNs & Payouts into DB for deterministic Breakeven ACOS & Tax math
    const now = new Date().toISOString();

    // SKU-HEALTHY-01: 18% GST, 1,000 units @ COGS 300 = 3,00,000; Gross 11,80,000 (taxable base = 10,00,000)
    // Comm 1,50,000 + Ads 1,20,000 (fees = 2,70,000 => 18% ITC = 48,600)
    // Pre-ad margin = 11,80,000 - 1,50,000 - 3,00,000 = 7,30,000 (61.9% Breakeven ACOS) vs 10.2% Actual ACOS => PROFITABLE
    await db.insertOne("skus", {
      id: "sku_m3_healthy",
      organizationId: orgId,
      internalSku: "SKU-HEALTHY-01",
      title: "High-Margin Whey Protein 1kg",
      mrp: 1599,
      baseCogs: 300,
      hsnCode: "21069099",
      gstSlab: 18,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 180,
      platformMappings: [{ platform: "Blinkit", platformSkuId: "BL-H-01" }],
      createdAt: now,
      updatedAt: now,
    });

    await db.insertOne("grnRecords", {
      id: "grn_m3_healthy",
      organizationId: orgId,
      batchId: "batch_m3_1",
      platform: "Blinkit",
      poNumber: "PO-M3-01",
      internalSku: "SKU-HEALTHY-01",
      grnDate: "2026-12-01",
      invoicedQty: 1000,
      grnAcceptedQty: 1000,
      grnRejectedQty: 0,
      createdAt: now,
    });

    await db.insertOne("payoutRecords", {
      id: "pay_m3_healthy",
      organizationId: orgId,
      batchId: "batch_m3_1",
      platform: "Blinkit",
      poNumber: "PO-M3-01",
      internalSku: "SKU-HEALTHY-01",
      grossSalesInr: 1180000,
      commissionInr: 150000,
      adSpendInr: 120000,
      netPaidInr: 904000,
      expectedNetInr: 910000,
      payoutDate: "2026-12-05",
      createdAt: now,
    });

    // SKU-BLEED-02: 18% GST, 500 units @ COGS 500 = 2,50,000; Gross 5,90,000 (taxable base = 5,00,000)
    // Comm 1,20,000 + Ads 2,60,000 (44.1% Actual ACOS)
    // Pre-ad margin = 5,90,000 - 1,20,000 - 2,50,000 = 2,20,000 (37.3% Breakeven ACOS < 44.1%) => BURNING_MARGIN
    await db.insertOne("skus", {
      id: "sku_m3_bleed",
      organizationId: orgId,
      internalSku: "SKU-BLEED-02",
      title: "Over-Spent Promo Electrolyte Box",
      mrp: 1299,
      baseCogs: 500,
      hsnCode: "21069099",
      gstSlab: 18,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 180,
      platformMappings: [{ platform: "Zepto", platformSkuId: "ZP-B-02" }],
      createdAt: now,
      updatedAt: now,
    });

    await db.insertOne("grnRecords", {
      id: "grn_m3_bleed",
      organizationId: orgId,
      batchId: "batch_m3_2",
      platform: "Zepto",
      poNumber: "PO-M3-02",
      internalSku: "SKU-BLEED-02",
      grnDate: "2026-12-02",
      invoicedQty: 500,
      grnAcceptedQty: 500,
      grnRejectedQty: 0,
      createdAt: now,
    });

    await db.insertOne("payoutRecords", {
      id: "pay_m3_bleed",
      organizationId: orgId,
      batchId: "batch_m3_2",
      platform: "Zepto",
      poNumber: "PO-M3-02",
      internalSku: "SKU-BLEED-02",
      grossSalesInr: 590000,
      commissionInr: 120000,
      adSpendInr: 260000,
      netPaidInr: 207000,
      expectedNetInr: 210000,
      payoutDate: "2026-12-06",
      createdAt: now,
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Detects unclaimed GSTR-2B ITC, GSTR-8 Sec 52 TCS & 26AS 194-O TDS gaps accurately", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/tax/reconcile")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    // Blinkit taxable sales = 10,00,000 (TCS 5,000, 194-O 1,000), fees+ads = 2,70,000 (18% ITC = 48,600)
    // Zepto taxable sales = 5,00,000 (TCS 2,500, 194-O 500), fees+ads = 3,80,000 (18% ITC = 68,400)
    // Total expected: ITC = 1,17,000 | TCS = 7,500 | TDS = 1,500 => Total unclaimed = 1,26,000
    expect(res.body.ok).toBe(true);
    expect(res.body.summary.totalExpectedItcInr).toBe(117000);
    expect(res.body.summary.totalExpectedTcsInr).toBe(7500);
    expect(res.body.summary.totalExpectedTdsInr).toBe(1500);
    expect(res.body.summary.totalUnclaimedStatutoryCashInr).toBe(126000);
    expect(res.body.summary.complianceScorePct).toBe(0);

    const blItc = res.body.platformMatrix.find(
      (r: { platform: string; filingType: string }) =>
        r.platform === "Blinkit" && r.filingType === "GSTR_2B"
    );
    expect(blItc?.status).toBe("ITC_SHORTFALL_CLAIMABLE");
    expect(blItc?.varianceInr).toBe(48600);
  });

  it("2. Ingests portal filings via CSV & JSON rows, reconciles MATCHED, and supports delete", async () => {
    // Upload Blinkit filings via CSV text (GSTR-2B + GSTR-8 + FORM_26AS)
    const csvRes = await request(app.getHttpServer())
      .post("/api/tax/filings")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        csvText: [
          "filingType,platform,period,taxableBaseInr,totalTaxCreditInr,counterpartyGstin,documentRef",
          "GSTR_2B,Blinkit,2026-12,270000,48600,06AABCB1234F1Z2,GSTR2B-BL-DEC26",
          "GSTR_8,Blinkit,2026-12,1000000,5000,06AABCB1234F1Z2,GSTR8-BL-DEC26",
          "FORM_26AS,Blinkit,2026-12,1000000,1000,BLINKTAN01A,26AS-BL-DEC26",
        ].join("\n"),
      })
      .expect(201);

    expect(csvRes.body.ok).toBe(true);
    expect(csvRes.body.savedCount).toBe(3);
    expect(csvRes.body.summary.complianceScorePct).toBe(50); // 3 of 6 matched (all 3 Blinkit matched, 3 Zepto unmatched)
    expect(csvRes.body.summary.totalUnclaimedStatutoryCashInr).toBe(71400); // Zepto 68400 + 2500 + 500
    savedCsvFilingId = csvRes.body.filings[0].id;

    // Upload Zepto GSTR-2B via structured JSON rows
    const jsonRes = await request(app.getHttpServer())
      .post("/api/tax/filings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        rows: [
          {
            filingType: "GSTR_2B",
            platform: "Zepto",
            period: "2026-12",
            taxableBaseInr: 380000,
            igstCreditInr: 68400,
            cgstCreditInr: 0,
            sgstCreditInr: 0,
            counterpartyGstin: "27AABCZ9876M1Z9",
            documentRef: "GSTR2B-ZP-DEC26",
          },
        ],
      })
      .expect(201);

    expect(jsonRes.body.summary.itcGapInr).toBe(0);
    expect(jsonRes.body.summary.totalUnclaimedStatutoryCashInr).toBe(3000); // Zepto TCS 2500 + TDS 500

    // Delete one saved filing and confirm gap re-appears
    await request(app.getHttpServer())
      .delete(`/api/tax/filings/${savedCsvFilingId}`)
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    const afterDelete = await request(app.getHttpServer())
      .get("/api/tax/reconcile")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);
    expect(afterDelete.body.filings.length).toBe(3);

    // Re-insert so compliance stays high for PDF export test
    await request(app.getHttpServer())
      .post("/api/tax/filings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        csvText:
          "filingType,platform,period,taxableBaseInr,totalTaxCreditInr,documentRef\nFORM_26AS,Blinkit,2026-12,1000000,1000,26AS-BL-DEC26\nGSTR_8,Blinkit,2026-12,1000000,5000,GSTR8-BL-DEC26\nGSTR_2B,Blinkit,2026-12,270000,48600,GSTR2B-BL-DEC26",
      })
      .expect(201);
  });

  it("3. Exports CA Statutory Working Paper CSV with book-vs-portal reconciliation rows", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/tax/export/working-paper")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toContain(
      "PulseShelf_CA_Statutory_Match_"
    );
    expect(res.text).toContain('"Platform","Return Type","Statutory Head"');
    expect(res.text).toContain('"Blinkit","GSTR_2B","18% Input GST ITC (Comm & Ads)"');
    expect(res.text).toContain('"Zepto","GSTR_8","0.5% Sec 52 GST TCS Cash Ledger"');
    expect(res.text).toContain('"TCS_MISSING_IN_GSTR8"');
  });

  it("4. Computes Per-SKU Breakeven ACOS & Min Target ROAS and masks COGS/guardrails for Ops & Agency", async () => {
    const founderRes = await request(app.getHttpServer())
      .get("/api/profitability")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(founderRes.body.canViewCogs).toBe(true);
    expect(founderRes.body.summary.burningAdSkusCount).toBe(1);
    expect(founderRes.body.summary.blendedAcosPct).toBeGreaterThan(20);

    const healthyRow = founderRes.body.rows.find(
      (r: { internalSku: string }) => r.internalSku === "SKU-HEALTHY-01"
    );
    const bleedRow = founderRes.body.rows.find(
      (r: { internalSku: string }) => r.internalSku === "SKU-BLEED-02"
    );

    expect(healthyRow.acosStatus).toBe("PROFITABLE");
    expect(healthyRow.breakevenAcosPct).toBeGreaterThan(healthyRow.actualAcosPct);
    expect(healthyRow.minTargetRoas).toBeGreaterThan(1);

    expect(bleedRow.acosStatus).toBe("BURNING_MARGIN");
    expect(bleedRow.actualAcosPct).toBeGreaterThan(bleedRow.breakevenAcosPct);
    expect(bleedRow.netMarginInr).toBeLessThan(0);

    // Ops & Agency Buyer must have COGS, Net Margin, and Breakeven ACOS strictly masked
    for (const token of [opsToken, agencyToken]) {
      const restricted = await request(app.getHttpServer())
        .get("/api/profitability")
        .set("Authorization", `Bearer ${token}`)
        .expect(200);

      expect(restricted.body.canViewCogs).toBe(false);
      expect(restricted.body.summary.totalNetMarginInr).toBeNull();
      expect(restricted.body.summary.burningAdSkusCount).toBe(0);

      for (const r of restricted.body.rows) {
        expect(r.cogsInr).toBeNull();
        expect(r.preAdMarginInr).toBeNull();
        expect(r.netMarginInr).toBeNull();
        expect(r.breakevenAcosPct).toBeNull();
        expect(r.minTargetRoas).toBeNull();
        expect(r.acosStatus).toBe("COGS_MASKED");
      }
    }
  });

  it("5. Generates Monthly CFO Board P&L PDF Pack for Founder/CA and enforces 403 RBAC for Ops/Agency", async () => {
    const pdfRes = await request(app.getHttpServer())
      .get("/api/profitability/board-pdf")
      .set("Authorization", `Bearer ${founderToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    expect(pdfRes.headers["content-disposition"]).toContain(
      "PulseShelf_CFO_Board_PnL_"
    );
    const pdfBuf = pdfRes.body as Buffer;
    expect(pdfBuf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(pdfBuf.length).toBeGreaterThan(1000);

    // CA should also download Board PDF cleanly
    await request(app.getHttpServer())
      .get("/api/profitability/board-pdf")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    // Ops and Agency Buyer must receive 403 on all Statutory Tax & Board PDF endpoints
    for (const token of [opsToken, agencyToken]) {
      await request(app.getHttpServer())
        .get("/api/tax/reconcile")
        .set("Authorization", `Bearer ${token}`)
        .expect(403);
      await request(app.getHttpServer())
        .post("/api/tax/filings")
        .set("Authorization", `Bearer ${token}`)
        .send({ csvText: "filingType,platform,period,taxableBaseInr,totalTaxCreditInr\nGSTR_2B,Blinkit,2026-12,1000,180" })
        .expect(403);
      await request(app.getHttpServer())
        .get("/api/tax/export/working-paper")
        .set("Authorization", `Bearer ${token}`)
        .expect(403);
      await request(app.getHttpServer())
        .get("/api/profitability/board-pdf")
        .set("Authorization", `Bearer ${token}`)
        .expect(403);
    }
  });
});

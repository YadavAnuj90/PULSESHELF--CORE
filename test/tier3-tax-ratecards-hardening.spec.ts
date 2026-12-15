import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import ExcelJS from "exceljs";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-t3-tax-"));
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
import { RateCardsService } from "../src/modules/rate-cards/rate-cards.service";
import { classifyStatutoryMatchPaisa } from "../src/modules/tax/tax.service";

describe("Tier 1.3 / Priority #3 Hardening — Tax & Rate-Cards Invariants", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let rateCardsService: RateCardsService;
  let founderToken = "";
  let caToken = "";
  let opsToken = "";
  let orgBToken = "";
  let orgAId = "";
  let savedFilingId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);
    rateCardsService = app.get(RateCardsService);

    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder Tax",
        email: "founder-t3@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "=CMD|' /C calc'!A0 Foods",
      })
      .expect(201);
    founderToken = signupA.body.token;
    orgAId = signupA.body.activeOrganization.id;

    // Invite CA & Ops seats
    const caInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "ca-t3@pulseshelf.in", role: "ca" })
      .expect(201);
    const caAccept = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: caInv.body.invite.token,
        name: "CA Tier3",
        password: "Password@123",
      })
      .expect(201);
    caToken = caAccept.body.token;

    const opsInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "ops-t3@pulseshelf.in", role: "ops" })
      .expect(201);
    const opsAccept = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: opsInv.body.invite.token,
        name: "Ops Tier3",
        password: "Password@123",
      })
      .expect(201);
    opsToken = opsAccept.body.token;

    // Org B for cross-tenant isolation
    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder B",
        email: "founder-t3-b@otherbrand.in",
        password: "Password@123",
        role: "brand",
        brandName: "Org B Brand",
      })
      .expect(201);
    orgBToken = signupB.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Rate-Card Overlap Rejection & Historical Effective-Date Resolution (zero false drift)", async () => {
    // Slab A: Sept 2026 at 15%
    await request(app.getHttpServer())
      .post("/api/rate-cards")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        categoryOrSku: "SKU-HIST-01",
        commissionPct: 15,
        effectiveFrom: "2026-09-01",
        effectiveTo: "2026-09-30",
      })
      .expect(201);

    // Overlapping slab (Sept 15 .. Oct 15) MUST fail 400
    const overlap = await request(app.getHttpServer())
      .post("/api/rate-cards")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        categoryOrSku: "SKU-HIST-01",
        commissionPct: 17,
        effectiveFrom: "2026-09-15",
        effectiveTo: "2026-10-15",
      })
      .expect(400);
    expect(overlap.body.error || overlap.body.message).toMatch(/Overlapping/i);

    // Slab B: Oct 2026 onwards (open-ended) at 18% -> 201
    await request(app.getHttpServer())
      .post("/api/rate-cards")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        categoryOrSku: "SKU-HIST-01",
        commissionPct: 18,
        effectiveFrom: "2026-10-01",
        effectiveTo: null,
      })
      .expect(201);

    // Resolve historical dates deterministically
    const sepSlab = await rateCardsService.resolveEffectiveRateCard({
      organizationId: orgAId,
      platform: "Blinkit",
      skuOrCategory: "SKU-HIST-01",
      transactionDate: "2026-09-15",
    });
    const octSlab = await rateCardsService.resolveEffectiveRateCard({
      organizationId: orgAId,
      platform: "Blinkit",
      skuOrCategory: "SKU-HIST-01",
      transactionDate: "2026-10-15",
    });

    expect(sepSlab?.commissionPct).toBe(15);
    expect(octSlab?.commissionPct).toBe(18);

    // Seed a Sept 15 payout billed at 15% and verify Drift Auditor reports 0 false drift
    await db.insertOne("payoutRecords", {
      id: "pay_hist_sep",
      organizationId: orgAId,
      batchId: "bch_hist",
      platform: "Blinkit",
      poNumber: "BL-PO-SEP-01",
      internalSku: "SKU-HIST-01",
      grossSalesInr: 100000,
      commissionInr: 15000,
      adSpendInr: 0,
      expectedNetInr: 85000,
      netPaidInr: 85000,
      payoutDate: "2026-09-15",
      createdAt: new Date().toISOString(),
    });

    const drift = await request(app.getHttpServer())
      .get("/api/rate-cards/drift-audit")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    const sepRow = drift.body.driftRows.find(
      (r: { poNumber: string }) => r.poNumber === "BL-PO-SEP-01"
    );
    expect(sepRow.contractedCommissionPct).toBe(15);
    expect(sepRow.overchargeInr).toBe(0);
  });

  it("2. IGST vs. CGST+SGST Head Mismatch & Paise Rounding Tolerance Classification", () => {
    // Books ₹180 IGST (18000p) vs Portal ₹90 CGST + ₹90 SGST (9000p + 9000p) -> TAX_HEAD_MISMATCH
    const headMismatch = classifyStatutoryMatchPaisa({
      expectedIgstPaisa: 18000,
      expectedCgstPaisa: 0,
      expectedSgstPaisa: 0,
      filedIgstPaisa: 0,
      filedCgstPaisa: 9000,
      filedSgstPaisa: 9000,
    });
    expect(headMismatch.classification).toBe("TAX_HEAD_MISMATCH");
    expect(headMismatch.claimableCreditPaisa).toBe(0);
    expect(headMismatch.igstDeltaPaisa).toBe(18000);
    expect(headMismatch.cgstDeltaPaisa).toBe(-9000);
    expect(headMismatch.sgstDeltaPaisa).toBe(-9000);

    // ₹1.50 (150p) variance on matching heads -> ROUNDING_TOLERANCE
    const rounding = classifyStatutoryMatchPaisa({
      expectedIgstPaisa: 18000,
      expectedCgstPaisa: 0,
      expectedSgstPaisa: 0,
      filedIgstPaisa: 17850,
      filedCgstPaisa: 0,
      filedSgstPaisa: 0,
      tolerancePaisa: 200,
    });
    expect(rounding.classification).toBe("ROUNDING_TOLERANCE");
    expect(rounding.variancePaisa).toBe(150);

    // ₹5.00 (500p) variance -> AMOUNT_MISMATCH
    const mismatch = classifyStatutoryMatchPaisa({
      expectedIgstPaisa: 18000,
      expectedCgstPaisa: 0,
      expectedSgstPaisa: 0,
      filedIgstPaisa: 17500,
      filedCgstPaisa: 0,
      filedSgstPaisa: 0,
      tolerancePaisa: 200,
    });
    expect(mismatch.classification).toBe("AMOUNT_MISMATCH");
    expect(mismatch.variancePaisa).toBe(500);
  });

  it("3. Rejects malformed Indian GSTIN and blocks Cross-Period Duplicate ITC with 0 extra credit", async () => {
    await request(app.getHttpServer())
      .post("/api/tax/filings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        rows: [
          {
            filingType: "GSTR_2B",
            platform: "Blinkit",
            period: "2026-09",
            counterpartyGstin: "BADGSTIN123",
            documentRef: "INV-BAD-01",
            taxableBaseInr: 10000,
            igstCreditInr: 1800,
          },
        ],
      })
      .expect(400);

    // Valid GSTR-2B in 2026-09
    const first = await request(app.getHttpServer())
      .post("/api/tax/filings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        rows: [
          {
            filingType: "GSTR_2B",
            platform: "Blinkit",
            period: "2026-09",
            counterpartyGstin: "06AAACH1122K1Z8",
            documentRef: "INV-2026-77",
            taxableBaseInr: 10000,
            igstCreditInr: 1800,
          },
        ],
      })
      .expect(201);

    expect(first.body.duplicateItcBlockedCount).toBe(0);
    savedFilingId = first.body.filings[0].id;

    // Exact same supplierGstin + documentRef + FY appearing again in 2026-10 -> DUPLICATE_ITC_BLOCKED
    const dup = await request(app.getHttpServer())
      .post("/api/tax/filings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        rows: [
          {
            filingType: "GSTR_2B",
            platform: "Blinkit",
            period: "2026-10",
            counterpartyGstin: "06AAACH1122K1Z8",
            documentRef: "INV-2026-77",
            taxableBaseInr: 10000,
            igstCreditInr: 1800,
          },
        ],
      })
      .expect(201);

    expect(dup.body.duplicateItcBlockedCount).toBe(1);
    const octFiling = dup.body.filings.find(
      (f: { period: string }) => f.period === "2026-10"
    );
    expect(octFiling.duplicateItcBlocked).toBe(true);
    expect(octFiling.totalTaxCreditInr).toBe(0);
  });

  it("4. Statutory Period Locking & RBAC (ops 403, ca lock 200, locked write 409, ca unlock 403, founder unlock 200)", async () => {
    // ops cannot lock
    await request(app.getHttpServer())
      .post("/api/tax/periods/2026-09/lock")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(403);

    // CA locks 2026-09
    const locked = await request(app.getHttpServer())
      .post("/api/tax/periods/2026-09/lock")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);
    expect(locked.body.period.status).toBe("LOCKED");

    // Any write to locked 2026-09 -> 409 Conflict
    await request(app.getHttpServer())
      .post("/api/tax/filings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        rows: [
          {
            filingType: "GSTR_8",
            platform: "Blinkit",
            period: "2026-09",
            taxableBaseInr: 50000,
            totalTaxCreditInr: 250,
          },
        ],
      })
      .expect(409);

    // CA cannot unlock -> 403
    await request(app.getHttpServer())
      .post("/api/tax/periods/2026-09/unlock")
      .set("Authorization", `Bearer ${caToken}`)
      .send({ reason: "Attempting CA unlock" })
      .expect(403);

    // Founder unlocks with reason -> 200
    const unlocked = await request(app.getHttpServer())
      .post("/api/tax/periods/2026-09/unlock")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ reason: "Post-audit GSTR-8 amendment approved by CFO" })
      .expect(200);
    expect(unlocked.body.period.status).toBe("UNLOCKED");

    // Write to 2026-09 now succeeds
    await request(app.getHttpServer())
      .post("/api/tax/filings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        rows: [
          {
            filingType: "GSTR_8",
            platform: "Blinkit",
            period: "2026-09",
            taxableBaseInr: 50000,
            totalTaxCreditInr: 250,
          },
        ],
      })
      .expect(201);
  });

  it("5. Neutralizes Excel Formula Injection in CA Audit Workbook (.xlsx) & enforces cross-tenant isolation", async () => {
    const xlsxRes = await request(app.getHttpServer())
      .get("/api/tax/export/audit-workbook.xlsx")
      .set("Authorization", `Bearer ${caToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRes.body as unknown as ArrayBuffer);
    const summarySheet = wb.getWorksheet("Executive Summary");
    expect(summarySheet).toBeTruthy();

    // Row 2 is Organization name ("=CMD|' /C calc'!A0 Foods") -> must be prefixed with '
    const orgCellVal = String(summarySheet!.getRow(2).getCell(2).value ?? "");
    expect(orgCellVal.startsWith("'=CMD|")).toBe(true);

    // Org B cannot see Org A's locked periods or delete Org A's filing
    const orgBPeriods = await request(app.getHttpServer())
      .get("/api/tax/periods")
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(200);
    expect(orgBPeriods.body.periods).toEqual([]);

    await request(app.getHttpServer())
      .delete(`/api/tax/filings/${savedFilingId}`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(404);
  });
});

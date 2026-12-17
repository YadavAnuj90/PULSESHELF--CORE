import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-p3-"));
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

function binaryParser(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  res: any,
  cb: (err: Error | null, data: Buffer) => void
) {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
  res.on("error", (err: Error) => cb(err, Buffer.alloc(0)));
}

describe("PulseShelf Phase 3 — Multi-Slab Tally Accounting, CA Ledger Config, 8-Way Classifier & PDF/ZIP Evidence Packs", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let orgId = "";
  let rivalToken = "";
  let claimId = "";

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
        name: "Phase3 CFO",
        email: "p3cfo@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Phase3 Brands",
      })
      .expect(201);

    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    const rival = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Phase3 Rival",
        email: "p3rival@rival.in",
        password: "Password123!",
        role: "brand",
        brandName: "Phase3 Rival Co",
      })
      .expect(201);
    rivalToken = rival.body.token;

    await request(app.getHttpServer())
      .post("/api/workspace/sandbox")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ action: "load" })
      .expect(200);
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("loads an empty reconciliation summary while still rejecting empty Tally exports", async () => {
    const client = request(app.getHttpServer());
    const auth = `Bearer ${rivalToken}`;
    const { body } = await client.get("/api/reconciliation/export/summary")
      .set("Authorization", auth).expect(200);
    expect(body.totals.totalDebitsInr).toBe(0);
    expect(body.totals.totalCreditsInr).toBe(0);
    await client.get("/api/reconciliation/export/tally")
      .set("Authorization", auth).expect(400);
  });

  it("retries a busy JSON file replacement without replaying the transaction", async () => {
    const io = require("node:fs/promises") as typeof import("node:fs/promises");
    const rename = jest.spyOn(io, "rename")
      .mockRejectedValueOnce(Object.assign(new Error("sharing violation"), { code: "EPERM" }));
    const operation = jest.fn(async () => "committed");
    try {
      await expect(db.runTransaction(operation)).resolves.toBe("committed");
      expect(operation).toHaveBeenCalledTimes(1);
      expect(rename.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      rename.mockRestore();
    }
  });

  it("1. Export Summary & Multi-Slab TallyPrime XML split GST slabs, CGST+SGST vs IGST, Sec 52 TCS & 194-O TDS with exact Dr === Cr", async () => {
    const summaryRes = await request(app.getHttpServer())
      .get("/api/reconciliation/export/summary")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(summaryRes.body.balanced).toBe(true);
    expect(summaryRes.body.totals.totalDebitsInr).toBe(
      summaryRes.body.totals.totalCreditsInr
    );
    expect(summaryRes.body.slabBreakdown.map((s: { gstSlab: number }) => s.gstSlab)).toEqual(
      expect.arrayContaining([12, 18])
    );
    // Blinkit & Instamart starter RateCards are inter-state (27 vs 06 / 29), Zepto is intra-state (27 vs 27)
    expect(summaryRes.body.totals.outputIgstInr).toBeGreaterThan(0);
    expect(summaryRes.body.totals.outputCgstInr).toBeGreaterThan(0);
    expect(
      Math.abs(
        summaryRes.body.totals.outputSgstInr -
          summaryRes.body.totals.outputCgstInr
      )
    ).toBeLessThanOrEqual(0.01);

    const xmlRes = await request(app.getHttpServer())
      .get("/api/reconciliation/export/tally-xml")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(xmlRes.text).toContain("Output CGST Payable");
    expect(xmlRes.text).toContain("Output IGST Payable");
    expect(xmlRes.text).toContain("CGST 0.25%");
    expect(xmlRes.text).toContain("IGST 0.50%");

    const amounts = [...xmlRes.text.matchAll(/<AMOUNT>(-?\d+\.\d+)<\/AMOUNT>/g)].map(
      (m) => Math.round(Number(m[1]) * 100)
    );
    expect(amounts.reduce((a, b) => a + b, 0)).toBe(0);
  });

  it("2. Custom CA Tally ledger heads propagate into Tally XML and CSV exports", async () => {
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        tallyLedgers: {
          claimsSuspenseLedger: "CA Audit - Blinkit/Zepto Receivable Suspense",
          sec52TcsLedger: "GSTR-8 Sec 52 Electronic Cash Ledger",
        },
      })
      .expect(200);

    const csvRes = await request(app.getHttpServer())
      .get("/api/reconciliation/export/tally")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(csvRes.text).toContain("CA Audit - Blinkit/Zepto Receivable Suspense");
    expect(csvRes.text).toContain("GSTR-8 Sec 52 Electronic Cash Ledger");
  });

  it("3. Tally voucher remains strictly Dr === Cr balanced even when claims exceed gross sales", async () => {
    // Inject a massive claim larger than gross payouts into org
    await db.insertOne("reconciliations", {
      id: "rec_huge_claim_test",
      organizationId: orgId,
      batchId: "bch_manual_test",
      sourceRowNumber: 1,
      platform: "Blinkit",
      poNumber: "BL-PO-99999",
      sku: "Test Bulk Claim",
      internalSku: "NP-BAR-PRO60",
      model: "OUTRIGHT",
      issueType: "Bulk Margin Dispute",
      poQty: 1000,
      invoicedQty: 1000,
      grnAcceptedQty: 0,
      expectedPayoutInr: 9000000,
      actualPayoutInr: 0,
      amountInr: 9000000,
      deadlineHours: 24,
      parserVersion: "test_v1",
      status: "DISPUTE_READY",
      createdAt: new Date().toISOString(),
    });

    const summary = await request(app.getHttpServer())
      .get("/api/reconciliation/export/summary")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(summary.body.balanced).toBe(true);
    expect(summary.body.totals.totalDebitsInr).toBe(
      summary.body.totals.totalCreditsInr
    );

    const xmlRes = await request(app.getHttpServer())
      .get("/api/reconciliation/export/tally-xml")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    const netPaisa = [...xmlRes.text.matchAll(/<AMOUNT>(-?\d+\.\d+)<\/AMOUNT>/g)]
      .map((m) => Math.round(Number(m[1]) * 100))
      .reduce((a, b) => a + b, 0);
    expect(netPaisa).toBe(0);
  });

  it("4. Generates valid PDF Claim Cover Sheet & ZIP Dispute Evidence Bundle with tenant isolation", async () => {
    const listRes = await request(app.getHttpServer())
      .get("/api/reconciliation")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    claimId = listRes.body.items[0].id;

    // Cross-tenant rejection
    await request(app.getHttpServer())
      .get(`/api/reconciliation/${claimId}/evidence-pdf`)
      .set("Authorization", `Bearer ${rivalToken}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/reconciliation/${claimId}/evidence-zip`)
      .set("Authorization", `Bearer ${rivalToken}`)
      .expect(404);

    // Valid PDF starts with %PDF-
    const pdfRes = await request(app.getHttpServer())
      .get(`/api/reconciliation/${claimId}/evidence-pdf`)
      .set("Authorization", `Bearer ${founderToken}`)
      .parse(binaryParser)
      .buffer(true)
      .expect(200);

    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    expect((pdfRes.body as Buffer).subarray(0, 5).toString("utf8")).toBe("%PDF-");

    // Valid ZIP starts with PK (0x50, 0x4B)
    const zipRes = await request(app.getHttpServer())
      .get(`/api/reconciliation/${claimId}/evidence-zip`)
      .set("Authorization", `Bearer ${founderToken}`)
      .parse(binaryParser)
      .buffer(true)
      .expect(200);

    expect(zipRes.headers["content-type"]).toContain("application/zip");
    const zipBuf = zipRes.body as Buffer;
    expect(zipBuf[0]).toBe(0x50);
    expect(zipBuf[1]).toBe(0x4b);
    expect(zipBuf.toString("latin1")).toContain("01_Claim_Cover_Sheet_");
    expect(zipBuf.toString("latin1")).toContain("04_SHA256_Chain_Of_Custody.txt");
  });

  it("5. Cross-batch 8-way engine detects excessive ad recovery & rate variance", async () => {
    await db.insertOne("poRecords", {
      id: "po_ad_overcharge_test",
      organizationId: orgId,
      batchId: "bch_ad_test",
      platform: "Zepto",
      poNumber: "ZP-PO-AD-901",
      internalSku: "NP-BAR-PRO60",
      skuTitle: "Protein Crunch Bar 60g",
      supplyModel: "OUTRIGHT",
      poQty: 100,
      unitLandingPriceInr: 300,
      fillRatePenaltyPct: 4,
      expiryDaysLeft: 10,
      creditDays: 21,
      status: "OPEN",
      createdAt: new Date().toISOString(),
    });
    await db.insertOne("payoutRecords", {
      id: "pay_ad_overcharge_test",
      organizationId: orgId,
      batchId: "bch_ad_test",
      platform: "Zepto",
      poNumber: "ZP-PO-AD-901",
      internalSku: "NP-BAR-PRO60",
      grossSalesInr: 40000,
      commissionInr: 7200, // exactly 18%
      adSpendInr: 12000, // 30% uncontracted ad deduction
      expectedNetInr: 28000,
      netPaidInr: 20800,
      payoutDate: new Date().toISOString().slice(0, 10),
      createdAt: new Date().toISOString(),
    });

    const matchRes = await request(app.getHttpServer())
      .post("/api/reconciliation/run")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(201);

    expect(matchRes.body.matchedExceptions).toBeGreaterThanOrEqual(3);

    const recs = await request(app.getHttpServer())
      .get("/api/reconciliation")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    const adIssue = recs.body.items.find(
      (i: { poNumber: string }) => i.poNumber === "ZP-PO-AD-901"
    );
    expect(adIssue).toBeDefined();
    expect(adIssue.issueType).toContain("Uncontracted Ad / Promo Recovery Deduction");
    expect(adIssue.amountInr).toBe(7200);
  });
});

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-t2-ing-"));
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
import { sanitizeCsvCell } from "../src/common/utils/csv-sanitize.util";
import { DatabaseService } from "../src/database/database.service";

describe("Tier 1.2 / Priority #2 Hardening — Ingestion, Queue & Storage Invariants", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let orgAToken = "";
  let orgBToken = "";
  let orgAId = "";
  let batch1Id = "";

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
        name: "Ops Lead A",
        email: "ops-t2-a@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "Tier2 Brand A",
      })
      .expect(201);
    orgAToken = signupA.body.token;
    orgAId = signupA.body.activeOrganization.id;

    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Ops Lead B",
        email: "ops-t2-b@otherbrand.in",
        password: "Password@123",
        role: "brand",
        brandName: "Tier2 Brand B",
      })
      .expect(201);
    orgBToken = signupB.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Spoofed Extension Attack: rejects MZ/binary bytes as .pdf/.xlsx and NUL bytes in .csv with 400", async () => {
    const mzBinary = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

    const fakePdf = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${orgAToken}`)
      .field("platform", "Blinkit")
      .field("docType", "DEBIT_NOTE")
      .attach("file", mzBinary, { filename: "spoofed_debit_note.pdf", contentType: "application/pdf" })
      .expect(400);
    expect(fakePdf.body.error || fakePdf.body.message).toMatch(/Invalid PDF/i);

    const fakeXlsx = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${orgAToken}`)
      .field("platform", "Zepto")
      .field("docType", "GRN")
      .attach("file", mzBinary, {
        filename: "spoofed_grn.xlsx",
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      })
      .expect(400);
    expect(fakeXlsx.body.error || fakeXlsx.body.message).toMatch(/Invalid XLSX/i);

    const nulCsv = Buffer.from("PO Number,SKU,Variance\nBL-1,SKU-1,\x00100\n", "binary");
    const fakeCsv = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${orgAToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", nulCsv, { filename: "poison.csv", contentType: "text/csv" })
      .expect(400);
    expect(fakeCsv.body.error || fakeCsv.body.message).toMatch(/NUL bytes/i);
  });

  it("2. Overlapping Date-Range Idempotency: skips duplicate line items (rows 4-5) and ingests only new rows (6-8)", async () => {
    const bomPrefix = "\uFEFF";
    const batch1Csv =
      bomPrefix +
      [
        "PO Number,Item Code,Item Name,PO Qty,Invoiced Qty,GRN Accepted Qty,Debit Amount",
        "BL-PO-101,SKU-A,Bar 60g,100,100,90,1000",
        "BL-PO-102,SKU-A,Bar 60g,100,100,85,1500",
        "BL-PO-103,SKU-A,Bar 60g,100,100,80,2000",
        "BL-PO-104,SKU-A,Bar 60g,100,100,75,2500",
        "BL-PO-105,SKU-A,Bar 60g,100,100,70,3000",
      ].join("\n");

    const res1 = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${orgAToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", Buffer.from(batch1Csv, "utf8"), {
        filename: "blinkit_week1.csv",
        contentType: "text/csv",
      })
      .expect(201);

    expect(res1.body.matchedExceptions).toBe(5);
    expect(res1.body.skippedDuplicateRows).toBe(0);
    batch1Id = res1.body.batch.batchId;

    // Batch 2 overlaps rows 4 & 5 (BL-PO-104, BL-PO-105) and adds 3 new rows (106, 107, 108)
    const batch2Csv = [
      "PO Number,Item Code,Item Name,PO Qty,Invoiced Qty,GRN Accepted Qty,Debit Amount",
      "BL-PO-104,SKU-A,Bar 60g,100,100,75,2500",
      "BL-PO-105,SKU-A,Bar 60g,100,100,70,3000",
      "BL-PO-106,SKU-A,Bar 60g,100,100,65,3500",
      "BL-PO-107,SKU-A,Bar 60g,100,100,60,4000",
      "BL-PO-108,SKU-A,Bar 60g,100,100,55,4500",
    ].join("\n");

    const res2 = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${orgAToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", Buffer.from(batch2Csv, "utf8"), {
        filename: "blinkit_week2_overlap.csv",
        contentType: "text/csv",
      })
      .expect(201);

    expect(res2.body.skippedDuplicateRows).toBe(2);
    expect(res2.body.matchedExceptions).toBe(3);
    expect(res2.body.batch.skippedDuplicateRows).toBe(2);

    const allRecs = await db.findMany("reconciliations", { organizationId: orgAId });
    expect(allRecs.length).toBe(8);
  });

  it("3. CSV Formula Injection Shield: neutralizes =, +, @ triggers in Failed Rows CSV while keeping negative numbers", async () => {
    expect(sanitizeCsvCell("-125.50")).toBe("-125.50");
    expect(sanitizeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(sanitizeCsvCell("+HYPERLINK(\"http://evil\")")).toBe("'+HYPERLINK(\"http://evil\")");
    expect(sanitizeCsvCell("@SUM(1+1)")).toBe("'@SUM(1+1)");

    const maliciousCsv = [
      "PO Number,Item Code,Item Name,PO Qty,Invoiced Qty,GRN Accepted Qty,Debit Amount",
      "BL-PO-901,=CMD|' /C calc'!A0,+HYPERLINK(evil),100,100,90,1200",
      "BL-PO-902,@SUM(1+1),Normal Bar,100,100,90,900",
    ].join("\n");

    const upload = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${orgAToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", Buffer.from(maliciousCsv, "utf8"), {
        filename: "formula_attack.csv",
        contentType: "text/csv",
      })
      .expect(201);

    const csvRes = await request(app.getHttpServer())
      .get(`/api/imports/${upload.body.batch.batchId}/failed-rows.csv`)
      .set("Authorization", `Bearer ${orgAToken}`)
      .expect(200);

    expect(csvRes.text).toContain('"\'=CMD|\' /C calc\'!A0"');
    expect(csvRes.text).toContain('"\'@SUM(1+1)"');
    expect(csvRes.text).not.toContain(',"=CMD|');
    expect(csvRes.text).not.toContain(',"@SUM(');
  });

  it("4. Deterministic Job Deduplication: concurrent reparse calls coalesce onto one active job", async () => {
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/imports/${batch1Id}/reparse`)
        .set("Authorization", `Bearer ${orgAToken}`)
        .expect(201),
      request(app.getHttpServer())
        .post(`/api/imports/${batch1Id}/reparse`)
        .set("Authorization", `Bearer ${orgAToken}`)
        .expect(201),
    ]);

    expect(r1.body.job.id).toBe(r2.body.job.id);
    expect(r1.body.job.dedupeKey).toBe(`reparse:${orgAId}:${batch1Id}`);
  });

  it("5. Terminal vs. Retryable Errors: corrupt truncated PDF immediately fails TERMINAL with 0 retries", async () => {
    // Valid %PDF- magic bytes so it passes extension spoof check, but truncated corrupt stream without %%EOF
    const corruptPdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Length 99999 >>\nstream\nCORRUPT_TRUNCATED", "utf8");

    const res = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${orgAToken}`)
      .field("platform", "Blinkit")
      .field("docType", "DEBIT_NOTE")
      .attach("file", corruptPdf, {
        filename: "corrupt_truncated.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBeGreaterThanOrEqual(400);

    const batches = await db.findMany("importBatches", {
      organizationId: orgAId,
      fileName: "corrupt_truncated.pdf",
    });
    expect(batches.length).toBe(1);
    expect(batches[0].status).toBe("FAILED");
    expect(batches[0].errorCategory).toBe("TERMINAL");

    const jobs = await db.findMany("jobs", { organizationId: orgAId });
    const failedJob = jobs.find(
      (j) => (j.payload as { batchId?: string }).batchId === batches[0].batchId
    );
    expect(failedJob?.status).toBe("FAILED");
    expect(failedJob?.errorCategory).toBe("TERMINAL");
    expect(failedJob?.attempts).toBe(1);
  });

  it("6. Cross-Tenant Isolation: Org B gets 404 on Org A's batch diagnostics, failed-rows CSV & reparse", async () => {
    await request(app.getHttpServer())
      .get(`/api/imports/${batch1Id}/failed-rows`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(404);

    await request(app.getHttpServer())
      .get(`/api/imports/${batch1Id}/failed-rows.csv`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(404);

    await request(app.getHttpServer())
      .post(`/api/imports/${batch1Id}/reparse`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(404);
  });
});

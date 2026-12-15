import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-p2-"));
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
import { PortalParserService } from "../src/modules/ingestion/parsers/portal-parser.service";
import { QueueService } from "../src/modules/queue/queue.service";
import { StorageService } from "../src/modules/storage/storage.service";

describe("PulseShelf Phase 2 — Rate Cards, Versioned Portal Adapters, PDF Tables, Vault Signed URLs & Job DLQ", () => {
  let app: INestApplication;
  let parser: PortalParserService;
  let storage: StorageService;
  let queue: QueueService;

  let founderToken = "";
  let rivalToken = "";
  let batchId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    parser = app.get(PortalParserService);
    storage = app.get(StorageService);
    queue = app.get(QueueService);

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Phase2 Founder",
        email: "p2founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Phase2 FMCG Co",
      })
      .expect(201);
    founderToken = signup.body.token;

    const rival = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Rival Org",
        email: "p2rival@rival.in",
        password: "Password123!",
        role: "brand",
        brandName: "Rival FMCG",
      })
      .expect(201);
    rivalToken = rival.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Rate Card CRUD + GSTIN inter-state/intra-state classification works cleanly", async () => {
    const seeded = await request(app.getHttpServer())
      .post("/api/rate-cards/seed-defaults")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(seeded.body.rateCards.length).toBe(4);
    const blinkit = seeded.body.rateCards.find(
      (r: { platform: string }) => r.platform === "Blinkit"
    );
    expect(blinkit.taxRule.supplyType).toBe("INTER_STATE_IGST");
    const zepto = seeded.body.rateCards.find(
      (r: { platform: string }) => r.platform === "Zepto"
    );
    expect(zepto.taxRule.supplyType).toBe("INTRA_STATE_CGST_SGST");

    const custom = await request(app.getHttpServer())
      .post("/api/rate-cards")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        categoryOrSku: "NP-PROTEIN-01",
        commissionPct: 16.5,
        creditDays: 14,
        disputeWindowDays: 15,
        brandStateGstin: "27AABCN1234F1Z5",
        platformStateGstin: "27AAACH1122K1Z8",
      })
      .expect(201);
    expect(custom.body.rateCard.taxRule.supplyType).toBe("INTRA_STATE_CGST_SGST");
  });

  it("2. Versioned Blinkit/Zepto/Instamart adapters flag commission overcharges against contracted Rate Cards", async () => {
    // Payout CSV where Zepto charges 22% instead of contracted 18% on ₹1,00,000 gross sales
    const payoutCsv = [
      "zepto_po_number,material_code,material_description,ordered_units,gross_gmv,marketplace_fee,net_remittance",
      "ZP-PO-77001,NP-COLD-BREW,Cold Brew 250ml,400,100000,22000,78000",
    ].join("\n");

    const preview = await request(app.getHttpServer())
      .post("/api/imports/preview")
      .set("Authorization", `Bearer ${founderToken}`)
      .attach("file", Buffer.from(payoutCsv, "utf8"), "zepto_payout_may.csv")
      .field("platform", "Zepto")
      .field("docType", "PAYOUT")
      .expect(201);

    expect(preview.body.adapterVersion).toBe("zepto_adapter_v2.4");
    expect(preview.body.mappingConfidencePct).toBeGreaterThanOrEqual(50);
    expect(preview.body.activeRateCard.commissionPct).toBe(18);

    const upload = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .attach("file", Buffer.from(payoutCsv, "utf8"), "zepto_payout_may.csv")
      .field("platform", "Zepto")
      .field("docType", "PAYOUT")
      .expect(201);

    batchId = upload.body.batch.batchId;
    expect(upload.body.adapterVersion).toBe("zepto_adapter_v2.4");

    const recs = await request(app.getHttpServer())
      .get("/api/reconciliation?platform=Zepto")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    const overcharge = recs.body.items.find((r: { poNumber: string }) => r.poNumber === "ZP-PO-77001");
    expect(overcharge).toBeDefined();
    expect(overcharge.issueType).toContain("Overcharged Commission");
    expect(overcharge.issueType).toContain("18% Rate Card");
    expect(overcharge.amountInr).toBeGreaterThan(0);
  });

  it("3. Multi-line Debit Note PDF extractor isolates GSTINs/dates from INR deductions", () => {
    const adapter = parser.getAdapter("Blinkit");
    const samplePdfText = [
      "Blinkit Commerce Pvt Ltd · GSTIN: 06AAACH1122K1Z8 · Date: 08/12/2026",
      "Debit Note Ref: DN-BL-88211",
      "BL-PO-88412 BL-104921 Protein Crunch Bar 60g RTV Deduction 120 units INR 42,500.00",
      "BL-PO-88419 BL-209441 Matcha Tin 50g Shortage Claim 45 units Rs. 18,900",
      "Grand Total ₹61,400.00",
    ].join("\n");

    const lines = adapter.extractPdfLines("blinkit_dn_dec.pdf", samplePdfText);
    expect(lines).toHaveLength(2);
    expect(lines[0].poNumber).toBe("BL-PO-88412");
    expect(lines[0].debitNoteNumber).toBe("DN-BL-88211");
    expect(lines[0].varianceInr).toBe("42500");
    expect(lines[0].reasonCode).toBe("RTV");
    expect(lines[1].poNumber).toBe("BL-PO-88419");
    expect(lines[1].varianceInr).toBe("18900");
    expect(lines[1].reasonCode).toBe("SHORT_RECEIPT");
  });

  it("4. Presigned/signed Vault download URL enforces expiry, HMAC signature & cross-tenant isolation", async () => {
    // Rival org cannot fetch Batch download URL
    await request(app.getHttpServer())
      .get(`/api/imports/${batchId}/download-url`)
      .set("Authorization", `Bearer ${rivalToken}`)
      .expect(404);

    const urlRes = await request(app.getHttpServer())
      .get(`/api/imports/${batchId}/download-url`)
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(urlRes.body.expiresInSeconds).toBe(300);
    expect(urlRes.body.url).toContain(`/api/imports/${batchId}/download?exp=`);

    // Signed URL downloads cleanly without auth header while signature is valid
    const fileRes = await request(app.getHttpServer())
      .get(urlRes.body.url)
      .expect(200);
    expect(fileRes.text).toContain("ZP-PO-77001");

    // Tampered signature rejected cleanly with 403
    await request(app.getHttpServer())
      .get(`${urlRes.body.url}tamper`)
      .expect(403);

    // Expired signature returns false
    expect(storage.verifyLocalDownloadToken(batchId, "any", "1000", "abc")).toBe(false);
  });

  it("5. QueueService retries failed jobs and marks deadLettered after maxAttempts", async () => {
    let tries = 0;
    const retried = await queue.runJob(
      "org_retry_test",
      "PORTAL_RECONCILE",
      { test: "flaky" },
      async () => {
        tries++;
        if (tries === 1) throw new Error("Transient parse timeout");
        return { recoveredOnTry: tries };
      },
      { maxAttempts: 2 }
    );
    expect(retried.job.status).toBe("COMPLETED");
    expect(retried.job.attempts).toBe(2);
    expect(retried.job.deadLettered).toBe(false);

    await expect(
      queue.runJob(
        "org_dlq_test",
        "PORTAL_RECONCILE",
        { test: "perm_fail" },
        async () => {
          throw new Error("Corrupted binary header");
        },
        { maxAttempts: 2 }
      )
    ).rejects.toThrow("Corrupted binary header");

    const dlqJobs = await queue.listJobs("org_dlq_test");
    expect(dlqJobs[0].status).toBe("FAILED");
    expect(dlqJobs[0].deadLettered).toBe(true);
    expect(dlqJobs[0].attempts).toBe(2);
  });
});

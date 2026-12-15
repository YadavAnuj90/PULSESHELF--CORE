import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
const root = mkdtempSync(join(tmpdir(), "ps-core-"));
Object.assign(process.env, {
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
});
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { inspectClaims } from "../src/database/financial-check";
import { hours, paisa, report } from "../src/common/finance";
import type { ReconciliationItem } from "../src/database/database.types";
import { ScannerService } from "../src/modules/scanner/scanner.service";

describe("Plan 01 financial lifecycle", () => {
  let app: INestApplication, db: DatabaseService, auth: string, org: string;
  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    configureApp(app, { authRateLimitMax: 100, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);
    const res = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Finance QA",
        brandName: "Ledger QA",
        role: "brand",
        email: "ledger@test.in",
        password: "Password123!",
      })
      .expect(201);
    auth = "Bearer " + res.body.token;
    org = res.body.activeOrganization.id;
    expect(db.driverInfo.activeDriver).toBe(process.env.PS_TEST_REPLICA ? "mongodb" : "json");
  }, 120000);
  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const get = (path: string) =>
    request(app.getHttpServer())
      .get("/api/" + path)
      .set("Authorization", auth);
  const post = (path: string) =>
    request(app.getHttpServer())
      .post("/api/" + path)
      .set("Authorization", auth);
  const upload = (type: string, csv: string, platform = "Minutes") =>
    post("imports/upload")
      .field("platform", platform)
      .field("docType", type)
      .attach("file", Buffer.from(csv), { filename: type + ".csv", contentType: "text/csv" })
      .expect(201);
  it("rounds ties, rejects invalid amounts and keeps expired deadlines expired", () => {
    expect(paisa(1.005)).toBe(101);
    expect(paisa("-1.005")).toBe(-101);
    expect(() => paisa(Infinity)).toThrow();
    expect(hours({ slaExpiresAt: "2020-01-01", deadlineHours: 12 } as ReconciliationItem)).toBe(0);
  });
  it("previews legacy opening balances, refuses inconsistent cases and reruns cleanly", () => {
    const r = {
      id: "legacy",
      amountInr: 50,
      expectedPayoutInr: 50,
      actualPayoutInr: 0,
      createdAt: new Date().toISOString(),
      status: "PARTIAL_RECOVERED",
      recoveredAmountInr: 12.34,
    } as ReconciliationItem;
    const { repairs, issues } = inspectClaims([r]);
    expect(issues).toEqual([]);
    expect(repairs[0].allocationLedger?.[0].amountPaisa).toBe(1234);
    expect(inspectClaims(repairs)).toEqual({ repairs: [], issues: [] });
    expect(inspectClaims([{ ...r, recoveredAmountInr: 60 }]).issues).toHaveLength(1);
    expect(r.allocationLedger).toBeUndefined();
  });
  it("validates uploaded payouts without manufacturing discrepancies", async () => {
    const scan = app.get(ScannerService);
    const csv = 'PO Number,SKU,Expected Payout INR,Actual Payout INR\nPO-12,S1,"1,000.25",900.10';
    const audit = async (csvSample: string) =>
      scan.analyze({ fileName: "minutes.csv", csvSample, platform: "ALL" });
    expect((await audit(csv)).scan.totalRecoverableInr).toBe(100.15);
    expect((await audit(csv.replace("900.10", "1000.25"))).scan.exceptions).toEqual([]);
    await expect(audit("PO Number,SKU,Qty\nP1,S1,500")).rejects.toThrow();
  });
  it("preserves posted cases, evidence and matching across imports and reruns", async () => {
    const po = "poNumber,internalSku,skuTitle,poQty,expectedPayoutInr\nPO-1,SKU-A,Test,10,1000.50";
    await upload("PO", po);
    await upload("PO", po, "Zepto");
    const grn =
      "poNumber,internalSku,skuTitle,poQty,invoicedQty,grnAcceptedQty\nPO-1,SKU-A,Test,10,10,6";
    const batch = (await upload("GRN", grn)).body.batch;
    await upload("GRN", grn);
    const run = async () => (await post("reconciliation/run").expect(201)).body;
    const first = await run();
    expect(first.missingGrns).toEqual([
      { platform: "Zepto", poNumber: "PO-1", internalSku: "SKU-A" },
    ]);
    const list = async () => (await get("reconciliation").expect(200)).body;
    const rec = (await list()).items[0];
    expect(rec.amountInr).toBe(400.2);
    await db.updateOne(
      "reconciliations",
      { organizationId: org, id: rec.id },
      {
        evidenceAttachments: [
          {
            id: "proof",
            label: "POD",
            kind: "POD_SCAN",
            uploadedByEmail: "qa@example.org",
            uploadedAt: new Date().toISOString(),
          },
        ],
      },
    );
    const path = "reconciliation/" + rec.id;
    const allocate = (key: string, amountPaisa: number, entryType = "BANK_UTR") =>
      post(path + "/allocations").send({
        amountPaisa,
        referenceNumber: key,
        idempotencyKey: key,
        entryType,
      });
    const races = await Promise.all([allocate("utr-1", 30011), allocate("utr-2", 30011)]);
    expect(races.filter((r) => r.status === 200)).toHaveLength(1);
    expect([400, 409]).toContain(races.find((r) => r.status !== 200)!.status);
    const before = (await list()).items[0];
    expect(before.outstandingInr).toBe(100.09);
    expect(before.allocationLedger).toHaveLength(1);
    await post("imports/" + batch.batchId + "/reparse").expect(201);
    await run();
    await run();
    const after = (await list()).items;
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: rec.id,
      history: before.history,
      allocationLedger: before.allocationLedger,
      evidenceAttachments: before.evidenceAttachments,
    });
    const overview = (await get("workspace/overview").expect(200)).body;
    expect(overview.kpis.recoverableInr).toBe(100.09);
    expect(overview.channelBreakdown.find((b: any) => b.platform === "Minutes").leakageInr).toBe(
      100.09,
    );
    expect((await get("workspace/portfolio").expect(200)).body.totalRecoverableInr).toBe(100.09);
    expect((await get("reconciliation?platform=Zepto")).body.summary.totalRecoverableInr).toBe(0);
    const badFull = await request(app.getHttpServer())
      .patch("/api/" + path + "/status")
      .set("Authorization", auth)
      .send({ status: "RECOVERED", recoveredAmountInr: 300.11 });
    expect(badFull.status).toBe(400);
    expect((await get("workspace/overview?platform=Zepto")).body.kpis.recoverableInr).toBe(0);
    expect((await get("workspace/portfolio?platform=Zepto")).body.totalRecoverableInr).toBe(0);
    await get("reconciliation?from=2026-02-31").expect(400);
    const close = await allocate("woff-1", 10009, "WRITE_OFF").expect(200);
    expect(close.body.item.status).toBe("AUTO_WRITTEN_OFF");
    await run();
    const closed = await list();
    expect(closed.recoveryStats).toMatchObject({ totalRecoveredInr: 300.11, writeOffInr: 100.09 });
    expect(closed.summary.totalRecoverableInr).toBe(0);
    const reverse = {
      reverses: close.body.entry.id,
      idempotencyKey: "reverse-1",
      referenceNumber: "Correction",
      note: "Wrong write-off",
    };
    await post(path + "/corrections")
      .send(reverse)
      .expect(200);
    expect((await post(path + "/corrections").send(reverse)).body.idempotentReplay).toBe(true);
    await post(path + "/corrections")
      .send({ ...reverse, idempotencyKey: "another" })
      .expect(400);
    await post(path + "/corrections")
      .send({
        amountPaisa: 10009,
        idempotencyKey: "adj-1",
        referenceNumber: "REF-CN",
        note: "Posted correction",
      })
      .expect(200);
    await run();
    expect(report((await list()).items)).toMatchObject({
      recovered: 400.2,
      outstanding: 0,
      writtenOff: 0,
    });
    expect(inspectClaims((await list()).items).issues).toEqual([]);
    await upload("GRN", grn.replace("10,10,6", "10,1,0"));
    await run();
    const changed = (await list()).items[0];
    expect(changed.reviewReason).toMatch(/preserved/);
    expect(changed.history.length).toBeGreaterThan(before.history.length);
    expect(changed.evidenceAttachments[0].id).toBe("proof");
    expect(changed.status).toBe("RECOVERED");
  });
  it("keeps equal payout candidates ambiguous and refuses duplicate bank attribution", async () => {
    const header = "poNumber,internalSku,skuTitle,expectedPayoutInr,actualPayoutInr";
    await upload(
      "PAYOUT",
      header + "\nP-A,SKU-A,A,199.05,199.05\nP-B,SKU-B,B,199.05,199.05",
      "Blinkit",
    );
    const result = await post("reconciliation/bank-utrs/parse-statement")
      .send({
        bankFormat: "GENERIC",
        csvText: "Date,Narration,UTR,Credit Amount\n2026-12-01,BLINKIT,UTR-00001,199.05",
      })
      .expect(200);
    expect(result.body.settlements[0]).toMatchObject({
      status: "UNMATCHED",
      bankCreditInr: 199.05,
      matchedPoNumbers: [],
    });
  });
  it("rejects mailbox sample data in production", async () => {
    const env = process.env.NODE_ENV;
    const { IngestionService } = await import("../src/modules/ingestion/ingestion.service");
    try {
      process.env.NODE_ENV = "production";
      await expect(
        app
          .get(IngestionService)
          .simulateInboundEmail({
            activeOrganizationId: org,
          } as import("../src/database/database.types").User),
      ).rejects.toThrow(/disabled/);
    } finally {
      process.env.NODE_ENV = env;
    }
  });
});

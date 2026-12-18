import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-t5-final-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "200";
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_tier5_test_secret_9988";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import {
  decryptSecret,
  encryptSecret,
  encryptSecretEnvelope,
} from "../src/common/utils/crypto.util";
import { DatabaseService } from "../src/database/database.service";
import { ConnectorsService } from "../src/modules/connectors/connectors.service";

function signRazorpay(payload: Record<string, unknown>, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(JSON.stringify(payload))
    .digest("hex");
}

describe("Tier 1.5 / Priority #5 (Final Tier) — Connectors, Billing, Simulator FEFO, Notifications, Health & Scanner", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let connectorsService: ConnectorsService;

  let orgAToken = "";
  let orgBToken = "";
  let orgAId = "";
  let orgAConnectorId = "";
  let orgABatchId = "";
  let orgAInvoiceId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);
    connectorsService = app.get(ConnectorsService);

    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder Tier5 A",
        email: "founder-t5-a@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "Tier5 Brand A",
      })
      .expect(201);
    orgAToken = signupA.body.token;
    orgAId = signupA.body.activeOrganization.id;

    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder Tier5 B",
        email: "founder-t5-b@otherbrand.in",
        password: "Password@123",
        role: "brand",
        brandName: "Tier5 Brand B",
      })
      .expect(201);
    orgBToken = signupB.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. OAuth Single-Flight Refresh Lock executes exactly once for 5 concurrent callers & stores keyVersion: 1", async () => {
    let refreshExecutions = 0;
    const refreshFn = async () => {
      refreshExecutions++;
      await new Promise((r) => setTimeout(r, 40));
      return "zoho_access_tok_refreshed_v2";
    };

    const tokens = await Promise.all([
      connectorsService.refreshOAuthTokenSingleFlight(orgAId, "ZOHO_BOOKS", refreshFn),
      connectorsService.refreshOAuthTokenSingleFlight(orgAId, "ZOHO_BOOKS", refreshFn),
      connectorsService.refreshOAuthTokenSingleFlight(orgAId, "ZOHO_BOOKS", refreshFn),
      connectorsService.refreshOAuthTokenSingleFlight(orgAId, "ZOHO_BOOKS", refreshFn),
      connectorsService.refreshOAuthTokenSingleFlight(orgAId, "ZOHO_BOOKS", refreshFn),
    ]);

    expect(refreshExecutions).toBe(1);
    expect(tokens).toEqual([
      "zoho_access_tok_refreshed_v2",
      "zoho_access_tok_refreshed_v2",
      "zoho_access_tok_refreshed_v2",
      "zoho_access_tok_refreshed_v2",
      "zoho_access_tok_refreshed_v2",
    ]);

    // Verify key-versioned AES-256-GCM envelope & versioned string format
    const envelope = encryptSecretEnvelope("my-zoho-secret-token", 1);
    expect(envelope.keyVersion).toBe(1);
    expect(envelope.iv).toBeTruthy();
    expect(envelope.authTag).toBeTruthy();
    expect(decryptSecret(JSON.stringify(envelope))).toBe("my-zoho-secret-token");

    const encrypted = encryptSecret("my-zoho-secret-token", 1);
    expect(encrypted.startsWith("kms-v2:")).toBe(true);
    expect(decryptSecret(encrypted)).toBe("my-zoho-secret-token");

    // Save a connector for cross-tenant test
    const savedConn = await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${orgAToken}`)
      .send({
        provider: "ZOHO_BOOKS",
        label: "Zoho Tier5",
        secretToken: "zoho_secret_123456",
      })
      .expect(201);
    orgAConnectorId = savedConn.body.connection.id;
  });

  it("2. Razorpay Webhook Replay, Constant-Time HMAC & Out-of-Order Stale Event Defense", async () => {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET!;
    orgAInvoiceId = "inv_t5_001";
    await db.insertOne("subscriptionInvoices", {
      id: orgAInvoiceId,
      organizationId: orgAId,
      plan: "scale",
      billingCycle: "monthly",
      baseAmountInr: 24999,
      gstAmountInr: 4500,
      totalAmountInr: 29499,
      razorpayOrderId: "order_t5_scale_001",
      invoiceNumber: "PS-2026-T501",
      status: "PENDING",
      issuedAt: new Date().toISOString(),
    });

    const payload = {
      event: "payment.captured",
      created_at: 1800000000,
      payload: {
        payment: {
          entity: {
            id: "pay_t5_001",
            order_id: "order_t5_scale_001",
          },
        },
      },
    };

    // Invalid HMAC signature -> 401 before any DB write
    await request(app.getHttpServer())
      .post("/api/webhooks/razorpay")
      .set("x-razorpay-signature", "deadbeef_invalid_sig")
      .set("x-razorpay-event-id", "evt_t5_001")
      .send(payload)
      .expect(401);

    const validSig = signRazorpay(payload, secret);

    // First valid delivery -> activates scale plan
    const first = await request(app.getHttpServer())
      .post("/api/webhooks/razorpay")
      .set("x-razorpay-signature", validSig)
      .set("x-razorpay-event-id", "evt_t5_001")
      .send(payload)
      .expect(200);
    expect(first.body.activated).toBe(true);
    expect(first.body.plan).toBe("scale");

    // Duplicate delivery with same X-Razorpay-Event-Id -> duplicate: true, 0 duplicate invoices
    const dup = await request(app.getHttpServer())
      .post("/api/webhooks/razorpay")
      .set("x-razorpay-signature", validSig)
      .set("x-razorpay-event-id", "evt_t5_001")
      .send(payload)
      .expect(200);
    expect(dup.body.duplicate).toBe(true);

    // Out-of-order stale event (older created_at) for an older pending order -> staleIgnored: true
    await db.insertOne("subscriptionInvoices", {
      id: "inv_t5_stale_002",
      organizationId: orgAId,
      plan: "growth",
      billingCycle: "monthly",
      baseAmountInr: 14999,
      gstAmountInr: 2700,
      totalAmountInr: 17699,
      razorpayOrderId: "order_t5_stale_002",
      invoiceNumber: "PS-2026-T502",
      status: "PENDING",
      issuedAt: new Date().toISOString(),
    });
    const stalePayload = {
      event: "payment.captured",
      created_at: 1700000000,
      payload: {
        payment: {
          entity: { id: "pay_t5_stale", order_id: "order_t5_stale_002" },
        },
      },
    };
    const staleRes = await request(app.getHttpServer())
      .post("/api/webhooks/razorpay")
      .set("x-razorpay-signature", signRazorpay(stalePayload, secret))
      .set("x-razorpay-event-id", "evt_t5_stale_002")
      .send(stalePayload)
      .expect(200);
    expect(staleRes.body.staleIgnored).toBe(true);

    // Org plan remains "scale" (not downgraded to "growth")
    const orgAfter = await db.findOne("organizations", { id: orgAId });
    expect(orgAfter?.plan).toBe("scale");
  });

  it("3. Concurrent FEFO Double-Spend Block & Hard Expiry Gate", async () => {
    const today = new Date();
    const mfgDate = new Date(today.getTime() - 10 * 86_400_000).toISOString().slice(0, 10);
    const futureExpiry = new Date(today.getTime() + 180 * 86_400_000)
      .toISOString()
      .slice(0, 10);

    const created = await request(app.getHttpServer())
      .post("/api/simulator/batches")
      .set("Authorization", `Bearer ${orgAToken}`)
      .send({
        internalSku: "SKU-FEFO-100",
        batchNumber: "LOT-FEFO-01",
        manufacturedDate: mfgDate,
        expiryDate: futureExpiry,
        qtyAvailable: 100,
      })
      .expect(201);
    orgABatchId = created.body.batch.id;

    // Fire two concurrent allocations of 70 units each on a 100-unit lot
    const [a1, a2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/simulator/batches/${orgABatchId}/allocate`)
        .set("Authorization", `Bearer ${orgAToken}`)
        .send({ qty: 70 }),
      request(app.getHttpServer())
        .post(`/api/simulator/batches/${orgABatchId}/allocate`)
        .set("Authorization", `Bearer ${orgAToken}`)
        .send({ qty: 70 }),
    ]);

    const statuses = [a1.status, a2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const batchAfter = await db.findOne("inventoryBatches", { id: orgABatchId });
    expect(batchAfter?.qtyAvailable).toBe(30);

    // Expired batch must be hard-blocked with 400
    const expiredCreated = await request(app.getHttpServer())
      .post("/api/simulator/batches")
      .set("Authorization", `Bearer ${orgAToken}`)
      .send({
        internalSku: "SKU-FEFO-EXP",
        batchNumber: "LOT-EXPIRED-01",
        manufacturedDate: "2020-01-01",
        expiryDate: "2020-06-01",
        qtyAvailable: 50,
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/simulator/batches/${expiredCreated.body.batch.id}/allocate`)
      .set("Authorization", `Bearer ${orgAToken}`)
      .send({ qty: 10 })
      .expect(400);
  });

  it("4. Exactly-Once Weekly Brief Dispatch prevents duplicate sends in same isoWeek", async () => {
    const first = await request(app.getHttpServer())
      .post("/api/notifications/run-scheduled")
      .set("Authorization", `Bearer ${orgAToken}`)
      .send({ isoWeek: "2026-W50" })
      .expect(201);
    expect(first.body.dispatchedCount).toBe(1);
    expect(first.body.skippedDuplicate).toBe(false);

    // Second run for same isoWeek -> skippedDuplicate: true, 0 sends
    const second = await request(app.getHttpServer())
      .post("/api/notifications/run-scheduled")
      .set("Authorization", `Bearer ${orgAToken}`)
      .send({ isoWeek: "2026-W50" })
      .expect(201);
    expect(second.body.dispatchedCount).toBe(0);
    expect(second.body.skippedDuplicate).toBe(true);
  });

  it("5. Health Endpoint Secret Safety & Public Scanner Spoof Block", async () => {
    const health = await request(app.getHttpServer()).get("/api/health").expect(200);
    expect(health.body.ok).toBe(true);
    expect(health.body.database).toBeDefined();
    expect(health.body.queue).toBeDefined();
    expect(health.body.storage).toBeDefined();
    expect(health.body.envReady).toBe(true);
    expect(typeof health.body.uptimeSec).toBe("number");

    // Must never leak secret values
    const serialized = JSON.stringify(health.body);
    expect(serialized).not.toContain("whsec_tier5_test_secret_9988");
    expect(serialized).not.toContain("pulseshelf-dev-secret");

    // Public scanner rejects spoofed PDF magic bytes with 400
    await request(app.getHttpServer())
      .post("/api/scanner/analyze")
      .send({
        fileName: "spoofed_debit_note.pdf",
        platform: "Blinkit",
        csvSample: "MZ_NOT_A_REAL_PDF_HEADER",
      })
      .expect(400);
  });

  it("6. Cross-Tenant Isolation on Connectors, FEFO Batches & Billing Invoices", async () => {
    await request(app.getHttpServer())
      .post(`/api/connectors/${orgAConnectorId}/test`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(404);

    await request(app.getHttpServer())
      .post(`/api/simulator/batches/${orgABatchId}/allocate`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .send({ qty: 5 })
      .expect(404);

    await request(app.getHttpServer())
      .get(`/api/billing/invoices/${orgAInvoiceId}/pdf`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(404);
  });
});

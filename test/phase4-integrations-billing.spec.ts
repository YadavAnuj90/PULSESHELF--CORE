import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-p4-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "200";
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";
process.env.RAZORPAY_WEBHOOK_SECRET = "test_rzp_wh_secret_2026";
process.env.INBOUND_WEBHOOK_SECRET = "test_inbound_hmac_secret_2026";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { ENV } from "../src/config/env.config";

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

describe("PulseShelf Phase 4 — Razorpay Checkout & Webhooks, GST Tax Invoice PDF, Plan Quotas, Signed Inbound Email & Notifications", () => {
  let app: INestApplication;
  let founderToken = "";
  let ingestEmail = "";
  let invoiceId = "";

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
        name: "Phase4 CEO",
        email: "p4ceo@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Phase4 Brands Ltd",
      })
      .expect(201);

    founderToken = signup.body.token;
    ingestEmail = signup.body.activeOrganization.ingestEmail;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Checkout creates pending invoice, HMAC payment verification activates plan & downloads 18% GST Tax Invoice PDF", async () => {
    const checkoutRes = await request(app.getHttpServer())
      .post("/api/billing/checkout")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        plan: "growth",
        billingCycle: "monthly",
        gstin: "27AABCN1234F1Z5",
      })
      .expect(201);

    expect(checkoutRes.body.invoice.status).toBe("PENDING");
    expect(checkoutRes.body.invoice.totalAmountInr).toBe(17698.82); // 14999 + 18% GST
    invoiceId = checkoutRes.body.invoice.id;
    const orderId = checkoutRes.body.orderId;
    const fakePaymentId = "pay_verified_991";

    // Invalid signature rejected with 401
    await request(app.getHttpServer())
      .post("/api/billing/verify-payment")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        invoiceId,
        razorpayOrderId: orderId,
        razorpayPaymentId: fakePaymentId,
        razorpaySignature: "invalid_sig",
      })
      .expect(401);

    // Valid HMAC-SHA256 signature activates plan cleanly
    const validSig = crypto
      .createHmac("sha256", ENV.razorpayKeySecret || ENV.jwtSecret)
      .update(`${orderId}|${fakePaymentId}`)
      .digest("hex");

    const verifyRes = await request(app.getHttpServer())
      .post("/api/billing/verify-payment")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        invoiceId,
        razorpayOrderId: orderId,
        razorpayPaymentId: fakePaymentId,
        razorpaySignature: validSig,
      })
      .expect(200);

    expect(verifyRes.body.invoice.status).toBe("PAID");
    expect(verifyRes.body.currentPlan).toBe("growth");

    // Download 18% GST Tax Invoice PDF (%PDF-)
    const pdfRes = await request(app.getHttpServer())
      .get(`/api/billing/invoices/${invoiceId}/pdf`)
      .set("Authorization", `Bearer ${founderToken}`)
      .parse(binaryParser)
      .buffer(true)
      .expect(200);

    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    expect((pdfRes.body as Buffer).subarray(0, 5).toString("utf8")).toBe("%PDF-");
  });

  it("2. Plan quota blocks 2nd brand on Growth plan (403), Razorpay webhook upgrades to Partner, then 2nd brand succeeds", async () => {
    // Growth allows maxBrands=1 -> creating 2nd brand rejected with 403
    await request(app.getHttpServer())
      .post("/api/workspace/organizations")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ name: "Blocked Child Brand" })
      .expect(403);

    // Checkout partner plan
    const partnerCheckout = await request(app.getHttpServer())
      .post("/api/billing/checkout")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        plan: "partner",
        billingCycle: "monthly",
        gstin: "27AABCN1234F1Z5",
      })
      .expect(201);

    const webhookBody = {
      event: "order.paid",
      payload: {
        payment: {
          entity: {
            id: "pay_wh_partner_1",
            order_id: partnerCheckout.body.orderId,
          },
        },
      },
    };

    // Missing/bad Razorpay webhook signature -> 401
    await request(app.getHttpServer())
      .post("/api/webhooks/razorpay")
      .set("x-razorpay-signature", "bad_signature")
      .send(webhookBody)
      .expect(401);

    // Valid webhook HMAC activates partner plan
    const validWhSig = crypto
      .createHmac("sha256", ENV.razorpayWebhookSecret)
      .update(JSON.stringify(webhookBody))
      .digest("hex");

    const whRes = await request(app.getHttpServer())
      .post("/api/webhooks/razorpay")
      .set("x-razorpay-signature", validWhSig)
      .send(webhookBody)
      .expect(200);
    expect(whRes.body.activated).toBe(true);
    expect(whRes.body.plan).toBe("partner");

    // Now Partner plan (maxBrands=20) creates 2nd brand cleanly!
    const created2 = await request(app.getHttpServer())
      .post("/api/workspace/organizations")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ name: "Second Client Brand" })
      .expect(201);
    expect(created2.body.organization.name).toBe("Second Client Brand");
  });

  it("3. Inbound email webhook verifies HMAC signature before ingesting portal CSV attachments", async () => {
    const csv = "PO Number,Item Code,Item Name,PO Qty,Invoiced Qty,GRN Accepted Qty,Debit Amount\nBL-PO-44011,BL-104921,Protein Crunch Bar 60g,200,200,175,14200\n";
    const payload = {
      to: ingestEmail,
      from: "vendor-settlements@blinkit.com",
      subject: "Blinkit Daily Debit Note",
      platform: "Blinkit",
      docType: "DEBIT_NOTE",
      attachments: [
        {
          name: "blinkit_dn.csv",
          contentType: "text/csv",
          contentBase64: Buffer.from(csv, "utf8").toString("base64"),
        },
      ],
    };

    // Missing/bad HMAC -> 401
    await request(app.getHttpServer())
      .post("/api/webhooks/inbound-email")
      .set("x-pulseshelf-signature", "sha256=deadbeef")
      .send(payload)
      .expect(401);

    // Valid HMAC -> 201 ingested & audited
    const sig = crypto
      .createHmac("sha256", ENV.inboundWebhookSecret)
      .update(JSON.stringify(payload))
      .digest("hex");

    const ingestRes = await request(app.getHttpServer())
      .post("/api/webhooks/inbound-email")
      .set("x-pulseshelf-signature", `sha256=${sig}`)
      .send(payload)
      .expect(201);

    expect(ingestRes.body.ok).toBe(true);
    expect(ingestRes.body.matchedExceptions).toBe(1);
  });

  it("4. Notifications test-brief & run-scheduled dispatch cleanly and record BriefLog + AuditLog", async () => {
    const testRes = await request(app.getHttpServer())
      .post("/api/notifications/test-brief")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ recipient: "+91 9876543210" })
      .expect(201);

    expect(testRes.body.log.channel).toBe("whatsapp");
    expect(testRes.body.log.status).toBe("SENT_SIMULATED");

    const sweepRes = await request(app.getHttpServer())
      .post("/api/notifications/run-scheduled")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(201);

    expect(sweepRes.body.ok).toBe(true);
    expect(sweepRes.body.dispatchedCount).toBeGreaterThanOrEqual(1);
  });
});

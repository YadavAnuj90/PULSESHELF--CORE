import { nextTerm, access, day, quote } from "../src/modules/billing/policy";
import JSZip from "jszip";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { TOTP } from "otpauth";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-billing-ind-"));
process.env.DB_DRIVER = process.env.PS_TEST_REPLICA ? "mongodb" : "json";
process.env.MONGODB_URI = process.env.PS_TEST_REPLICA || "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "500";
process.env.RATE_LIMIT_PLATFORM_AUTH_MAX = "500";
process.env.RATE_LIMIT_GLOBAL_MAX = "2000";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import {
  ENV,
  getPlatformCsrfCookieName,
  getPlatformSessionCookieName,
} from "../src/config/env.config";
import { hashArgon2id } from "../src/common/utils/crypto.util";
import { DatabaseService } from "../src/database/database.service";
import { BillingService } from "../src/modules/billing/billing.service";
import { inrAmountInWords } from "../src/modules/billing/invoice-pdf.util";

const ADMIN_ORIGIN = "http://admin.localhost:3000";
const PLATFORM_PASSWORD = "Admin!Strong#Billing2026";

function binaryParser(res: NodeJS.ReadableStream, cb: (err: Error | null, data: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
  res.on("error", (err: Error) => cb(err, Buffer.alloc(0)));
}

function parseSetCookies(res: request.Response): Record<string, string> {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  const map: Record<string, string> = {};
  for (const line of list) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return map;
}

describe("Industry-Ready SaaS Billing — Grace Period, Contracts, Partial Refunds, Credit Notes & Dunning", () => {
  let app: INestApplication;
  let db: DatabaseService;

  const sessionCookieName = getPlatformSessionCookieName(ENV.cookieSecure);
  const csrfCookieName = getPlatformCsrfCookieName(ENV.cookieSecure);

  let adminSessionCookie = "";
  let adminCsrf = "";
  let adminBackupCodes: string[] = [];

  let customerToken = "";
  let customerOrgId = "";
  let paidInvoiceId = "";

  async function getReauthToken(): Promise<string> {
    const code = adminBackupCodes.shift();
    if (!code) throw new Error("Out of admin backup codes");
    const res = await request(app.getHttpServer())
      .post("/api/platform/auth/reauth")
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${adminSessionCookie}`,
        `${csrfCookieName}=${adminCsrf}`,
      ])
      .set("X-CSRF-Token", adminCsrf)
      .send({ password: PLATFORM_PASSWORD, code });
    expect(res.status).toBe(200);
    return res.body.reauthToken as string;
  }

  function adminPost(url: string, body?: Record<string, unknown>, reauthToken?: string) {
    const req = request(app.getHttpServer())
      .post(url)
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${adminSessionCookie}`,
        `${csrfCookieName}=${adminCsrf}`,
      ])
      .set("X-CSRF-Token", adminCsrf);
    if (reauthToken) req.set("X-Platform-Reauth", reauthToken);
    if (body) req.send(body);
    return req;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    db = app.get(DatabaseService);

    // Seed and enroll super_admin
    const email = "billing-root@pulseshelf.in";
    await db.insertOne("platformUsers", {
      id: "pusr_billing_root",
      email,
      name: "Billing Root",
      passwordHash: await hashArgon2id(PLATFORM_PASSWORD),
      role: "super_admin",
      status: "ACTIVE",
      mfaEnabled: false,
      backupCodesHashed: [],
      tokenVersion: 1,
      createdBy: "test",
      createdAt: new Date().toISOString(),
      failedAttempts: 0,
    });

    const loginRes = await request(app.getHttpServer())
      .post("/api/platform/auth/login")
      .set("Origin", ADMIN_ORIGIN)
      .send({ email, password: PLATFORM_PASSWORD })
      .expect(200);

    const startRes = await request(app.getHttpServer())
      .post("/api/platform/auth/mfa/enroll/start")
      .set("Origin", ADMIN_ORIGIN)
      .send({ challengeToken: loginRes.body.challengeToken })
      .expect(200);

    const code = new TOTP({ secret: startRes.body.secret }).generate();
    const confirmRes = await request(app.getHttpServer())
      .post("/api/platform/auth/mfa/enroll/confirm")
      .set("Origin", ADMIN_ORIGIN)
      .send({ challengeToken: loginRes.body.challengeToken, code })
      .expect(200);

    const cookies = parseSetCookies(confirmRes);
    adminSessionCookie = cookies[sessionCookieName];
    adminCsrf = cookies[csrfCookieName];
    adminBackupCodes = confirmRes.body.backupCodes as string[];

    // Sign up customer workspace
    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder SaaS",
        email: "founder@saasbrand.in",
        password: "Password123!",
        role: "brand",
        brandName: "SaaS Brand Pvt Ltd",
      })
      .expect(201);

    customerToken = signup.body.token;
    customerOrgId = signup.body.activeOrganization.id;
  }, 60_000);

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Enforces 3-day default grace period, blocks writes when expired, and unlocks via admin graceDays contract extension", async () => {
    // 1 day past paidUntil -> inside 3-day grace period => writable: true
    const oneDayAgo = new Date(Date.now() - 86_400_000).toISOString();
    await db.updateOne(
      "organizations",
      { id: customerOrgId },
      { plan: "growth", paidUntil: oneDayAgo },
    );

    const meGrace = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${customerToken}`)
      .expect(200);
    expect(meGrace.body.billing.status).toBe("grace");
    expect(meGrace.body.billing.writable).toBe(true);
    expect(meGrace.body.billing.graceDays).toBe(3);

    await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        internalSku: "GRACE-SKU-1",
        title: "Grace SKU",
        mrp: 499,
        baseCogs: 180,
        hsnCode: "2106",
        gstSlab: 18,
        shelfLifeDays: 180,
        supplyModel: "OUTRIGHT",
      })
      .expect(201);

    // 5 days past paidUntil -> past 3-day grace => expired + read-only (403 on SKU write, billing still allowed)
    const fiveDaysAgo = new Date(Date.now() - 5 * 86_400_000).toISOString();
    await db.updateOne("organizations", { id: customerOrgId }, { paidUntil: fiveDaysAgo });

    const meExpired = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${customerToken}`)
      .expect(200);
    expect(meExpired.body.billing.status).toBe("expired");
    expect(meExpired.body.billing.writable).toBe(false);

    await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        internalSku: "EXPIRED-SKU-2",
        title: "Blocked SKU",
        mrp: 499,
        baseCogs: 180,
        hsnCode: "2106",
        gstSlab: 18,
        shelfLifeDays: 180,
        supplyModel: "OUTRIGHT",
      })
      .expect(403);

    // Platform Admin extends graceDays to 10 -> org immediately returns to writable grace period!
    const reauth = await getReauthToken();
    await adminPost(
      `/api/platform/billing/accounts/${customerOrgId}/contract`,
      {
        graceDays: 10,
        reason: "Customer NEFT settlement in transit #991",
      },
      reauth,
    ).expect(200);

    const meExtended = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${customerToken}`)
      .expect(200);
    expect(meExtended.body.billing.status).toBe("grace");
    expect(meExtended.body.billing.writable).toBe(true);
    expect(meExtended.body.billing.graceDays).toBe(10);

    await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        internalSku: "EXTENDED-SKU-3",
        title: "Extended Grace SKU",
        mrp: 499,
        baseCogs: 180,
        hsnCode: "2106",
        gstSlab: 18,
        shelfLifeDays: 180,
        supplyModel: "OUTRIGHT",
      })
      .expect(201);
  });

  it("2. Triggers idempotent daily dunning sweep for grace/trial-ending workspaces", async () => {
    const sweep1 = await adminPost("/api/platform/billing/dunning/run").expect(200);
    expect(sweep1.body.ok).toBe(true);
    expect(sweep1.body.sentCount).toBe(1);
    expect(sweep1.body.dispatches[0].status).toBe("GRACE_PERIOD");

    // Second run same day skips duplicate
    const sweep2 = await adminPost("/api/platform/billing/dunning/run").expect(200);
    expect(sweep2.body.sentCount).toBe(0);
    expect(sweep2.body.skippedDuplicateCount).toBeGreaterThanOrEqual(1);
  });

  it("3. Grants promo coupon + extra SKUs, previews quote, completes HMAC checkout, refunds partially, and downloads Sec 34 GST Credit Note PDF", async () => {
    const reauth1 = await getReauthToken();
    const expiresFuture = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

    await adminPost(
      `/api/platform/billing/accounts/${customerOrgId}/contract`,
      {
        promo: {
          code: "QCOMM20",
          type: "percent",
          value: 20,
          plan: "scale",
          cycle: "monthly",
          uses: 2,
          expires: expiresFuture,
        },
        extra: { skus: 50 },
        reason: "Approve 20% onboarding discount and extra SKUs",
      },
      reauth1,
    ).expect(200);

    // Save GST billing profile
    await request(app.getHttpServer())
      .post("/api/billing/manage")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        action: "details",
        email: "finance@saasbrand.in",
        address: "100 Indiranagar, Bengaluru",
        state: "29",
      })
      .expect(201);

    // Preview quote with coupon (Scale monthly ₹24,999 - 20% = ₹19,999.20 + 18% GST = ₹23,599.06)
    const quoteRes = await request(app.getHttpServer())
      .post("/api/billing/quote")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        plan: "scale",
        billingCycle: "monthly",
        gstin: "29AABCS1234F1Z5",
        coupon: "QCOMM20",
      })
      .expect(201);

    expect(quoteRes.body.terms.coupon).toBe("QCOMM20");
    expect(quoteRes.body.terms.discount).toBe(499980);
    expect(quoteRes.body.baseAmountInr).toBeCloseTo(19999.2, 1);

    // Checkout using quoteId & verify HMAC payment
    const checkoutRes = await request(app.getHttpServer())
      .post("/api/billing/checkout")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        plan: "scale",
        billingCycle: "monthly",
        gstin: "29AABCS1234F1Z5",
        coupon: "QCOMM20",
        quoteId: quoteRes.body.terms.quoteId,
      })
      .expect(201);

    paidInvoiceId = checkoutRes.body.invoice.id;
    const orderId = checkoutRes.body.orderId as string;
    const paymentId = "pay_ind_001";
    const sig = crypto
      .createHmac("sha256", ENV.razorpayKeySecret || ENV.jwtSecret)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    const verifyRes = await request(app.getHttpServer())
      .post("/api/billing/verify-payment")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        invoiceId: paidInvoiceId,
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: sig,
      })
      .expect(200);
    expect(verifyRes.body.invoice.status).toBe("PAID");

    // Partial refund (₹5,000 = 500000 paisa) with idempotent UUID requestId
    const reqId = crypto.randomUUID();
    const reauth2 = await getReauthToken();
    const partialRefund = await adminPost(
      `/api/platform/billing/invoices/${paidInvoiceId}/refund`,
      {
        reason: "Pro-rata partial SLA adjustment credit",
        amountPaisa: 500000,
        requestId: reqId,
      },
      reauth2,
    ).expect(200);
    expect(partialRefund.body.invoice.status).toBe("PAID");
    expect(partialRefund.body.invoice.refunds).toHaveLength(1);

    // Replay same requestId -> idempotent, zero duplicate refund entry
    const replayRefund = await adminPost(
      `/api/platform/billing/invoices/${paidInvoiceId}/refund`,
      {
        reason: "Pro-rata partial SLA adjustment credit",
        amountPaisa: 500000,
        requestId: reqId,
      },
      reauth2,
    ).expect(200);
    expect(replayRefund.body.invoice.refunds).toHaveLength(1);

    // Customer downloads Sec 34 GST Credit Note PDF (%PDF-)
    const cnRes = await request(app.getHttpServer())
      .get(`/api/billing/invoices/${paidInvoiceId}/credit-note/pdf`)
      .set("Authorization", `Bearer ${customerToken}`)
      .parse(
        binaryParser as unknown as (
          res: unknown,
          cb: (err: Error | null, body: unknown) => void,
        ) => void,
      )
      .buffer(true)
      .expect(200);

    expect(cnRes.headers["content-type"]).toContain("application/pdf");
    expect((cnRes.body as Buffer).subarray(0, 5).toString("utf8")).toBe("%PDF-");
  });

  it("anchors expiry to actual payment, extends early renewals once and restarts late renewals", async () => {
    const registered = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Billing Clock",
        brandName: "Expiry QA",
        email: "billing-clock@example.com",
        password: "PassWord@123",
        role: "agency",
      })
      .expect(201);
    const { token, activeOrganization: o } = registered.body;
    expect(o.plan).toBe("pilot");
    expect(Date.parse(o.trialEndsAt) - Date.parse(o.createdAt)).toBe(14 * day);
    const post = (path: string, body: object) =>
      request(app.getHttpServer())
        .post("/api/billing/" + path)
        .set("Authorization", "Bearer " + token)
        .send(body);
    const choice = { plan: "growth", billingCycle: "monthly" };
    const pair = await Promise.all([post("checkout", choice), post("checkout", choice)]);
    expect(pair.map((r) => r.status)).toEqual([201, 201]);
    expect(pair[0].body.orderId).toBe(pair[1].body.orderId);
    const order = pair[0].body.invoice;
    await db.updateOne(
      "subscriptionInvoices",
      { id: order.id },
      {
        terms: {
          ...order.terms,
          start: "2000-01-01T10:00:00.000Z",
          end: "2000-02-01T10:00:00.000Z",
        },
      },
    );
    const confirm = { ...choice, invoiceId: order.id };
    const first = (await post("subscribe", confirm).expect(201)).body.invoice;
    expect(first.terms.start).toBe(first.paidAt);
    expect(first.terms.end).toBe(nextTerm(first.paidAt, "monthly"));
    expect(first.totalAmountInr).toBe(17698.82);
    expect((await post("subscribe", confirm).expect(201)).body.invoice.terms.end).toBe(
      first.terms.end,
    );
    const active = await db.findOne("organizations", { id: o.id });
    const upgrade = { gstin: "", plan: "scale", billingCycle: "monthly" } as const;
    const when = Date.parse(first.paidAt) + 5 * day;
    const preview = quote(active!, upgrade, [first], when);
    const reviewed = { ...upgrade, quoteId: preview.terms.quoteId };
    expect(quote(active!, reviewed, [first], when + 899999).terms.credit).toBe(
      preview.terms.credit,
    );
    expect(() => quote(active!, reviewed, [first], when + 900000)).toThrow(/expired/);
    const second = (await post("subscribe", choice).expect(201)).body.invoice;
    expect(second.terms.start).toBe(first.terms.end);
    const workspace = await db.findOne("organizations", { id: o.id });
    const expiry = Date.parse(second.terms.end);
    expect(access(workspace!, expiry - 1).status).toBe("active");
    expect(access(workspace!, expiry).status).toBe("grace");
    expect(access(workspace!, expiry + 3 * day - 1).writable).toBe(true);
    expect(access(workspace!, expiry + 3 * day).writable).toBe(false);
    const reauth = await getReauthToken();
    const refundRequest = {requestId:"9b3808dc-00cf-420c-928f-bb44c67211a1",reason:"Reverse early renewal"};
    const refundPath = `/api/platform/billing/invoices/${second.id}/refund`;
    await adminPost(refundPath, {...refundRequest, amountPaisa:0}, reauth).expect(400);
    await adminPost(refundPath, refundRequest, reauth).expect(200);
    await adminPost(refundPath, refundRequest, reauth).expect(200);
    const restored = await db.findOne("organizations",{id:o.id});
    expect(restored?.paidUntil).toBe(first.terms.end);
    expect(restored?.billingProfile?.activeInvoice).toBe(first.id);
    await db.updateOne(
      "organizations",
      { id: o.id },
      { paidUntil: new Date(Date.now() - 5 * day).toISOString() },
    );
    const renewed = (await post("subscribe", { ...choice, billingCycle: "annual" }).expect(201))
      .body.invoice;
    expect(renewed.terms.start).toBe(renewed.paidAt);
    expect(renewed.terms.end).toBe(nextTerm(renewed.paidAt, "annual"));
    const bill = (
      await request(app.getHttpServer())
        .get("/api/billing")
        .set("Authorization", "Bearer " + token)
        .expect(200)
    ).body;
    expect(bill.state.end).toBe(renewed.terms.end);
    expect(bill.invoices).toHaveLength(3);
  });
  it("clamps month ends in IST and recovers the original anniversary", () => {
    expect(nextTerm("2028-01-30T19:00:00.000Z", "monthly")).toBe("2028-02-28T19:00:00.000Z");
    expect(nextTerm("2028-02-28T19:00:00.000Z", "monthly", 31)).toBe("2028-03-30T19:00:00.000Z");
    expect(nextTerm("2028-02-29T10:00:00.000Z", "annual")).toBe("2029-02-28T10:00:00.000Z");
  });

  it("renders Rule 46 GST Tax Invoice PDF, converts Indian words, emails PDF, syncs pending Razorpay payment, and gates admin PDF download", async () => {
    expect(inrAmountInWords(17698.82)).toBe(
      "Rupees Seventeen Thousand Six Hundred Ninety-Eight and Eighty-Two Paise Only",
    );
    expect(inrAmountInWords(0)).toBe("Rupees Zero Only");
    expect(inrAmountInWords(150000)).toBe("Rupees One Lakh Fifty Thousand Only");

    // Customer downloads Rule 46 Tax Invoice PDF (> 1 KB)
    const pdfRes = await request(app.getHttpServer())
      .get(`/api/billing/invoices/${paidInvoiceId}/pdf`)
      .set("Authorization", `Bearer ${customerToken}`)
      .parse(
        binaryParser as unknown as (
          res: unknown,
          cb: (err: Error | null, body: unknown) => void,
        ) => void,
      )
      .buffer(true)
      .expect(200);
    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    const pdfBuf = pdfRes.body as Buffer;
    expect(pdfBuf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(pdfBuf.length).toBeGreaterThan(1000);

    // Email PDF endpoint queues attachment and returns recipient/driver
    const emailRes = await request(app.getHttpServer())
      .post(`/api/billing/invoices/${paidInvoiceId}/email`)
      .set("Authorization", `Bearer ${customerToken}`)
      .send({ email: "accounts@saasbrand.in" })
      .expect(200);
    expect(emailRes.body.ok).toBe(true);
    expect(emailRes.body.recipient).toBe("accounts@saasbrand.in");
    expect(emailRes.body.driver).toBeDefined();

    // Admin PDF download works for super_admin (200 %PDF-) and denies support role (403)
    const adminPdfRes = await request(app.getHttpServer())
      .get(`/api/platform/billing/invoices/${paidInvoiceId}/pdf`)
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${adminSessionCookie}`,
        `${csrfCookieName}=${adminCsrf}`,
      ])
      .parse(
        binaryParser as unknown as (
          res: unknown,
          cb: (err: Error | null, body: unknown) => void,
        ) => void,
      )
      .buffer(true)
      .expect(200);
    expect((adminPdfRes.body as Buffer).subarray(0, 5).toString("utf8")).toBe("%PDF-");

    // Seed a support operator to confirm 403 on admin invoice PDF download
    await db.insertOne("platformUsers", {
      id: "pusr_support_pdf_test",
      email: "support-pdf@pulseshelf.in",
      name: "Support PDF Check",
      passwordHash: await hashArgon2id(PLATFORM_PASSWORD),
      role: "support",
      status: "ACTIVE",
      mfaEnabled: false,
      backupCodesHashed: [],
      tokenVersion: 1,
      createdBy: "test",
      createdAt: new Date().toISOString(),
      failedAttempts: 0,
    });
    const supLogin = await request(app.getHttpServer())
      .post("/api/platform/auth/login")
      .set("Origin", ADMIN_ORIGIN)
      .send({ email: "support-pdf@pulseshelf.in", password: PLATFORM_PASSWORD })
      .expect(200);
    const supStart = await request(app.getHttpServer())
      .post("/api/platform/auth/mfa/enroll/start")
      .set("Origin", ADMIN_ORIGIN)
      .send({ challengeToken: supLogin.body.challengeToken })
      .expect(200);
    const supConfirm = await request(app.getHttpServer())
      .post("/api/platform/auth/mfa/enroll/confirm")
      .set("Origin", ADMIN_ORIGIN)
      .send({
        challengeToken: supLogin.body.challengeToken,
        code: new TOTP({ secret: supStart.body.secret }).generate(),
      })
      .expect(200);
    const supCookies = parseSetCookies(supConfirm);
    await request(app.getHttpServer())
      .get(`/api/platform/billing/invoices/${paidInvoiceId}/pdf`)
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${supCookies[sessionCookieName]}`,
        `${csrfCookieName}=${supCookies[csrfCookieName]}`,
      ])
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/platform/billing/invoices/${paidInvoiceId}/credit-note/pdf`)
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${supCookies[sessionCookieName]}`,
        `${csrfCookieName}=${supCookies[csrfCookieName]}`,
      ])
      .expect(403);
    await request(app.getHttpServer())
      .get("/api/platform/billing/gstr1/export")
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${supCookies[sessionCookieName]}`,
        `${csrfCookieName}=${supCookies[csrfCookieName]}`,
      ])
      .expect(403);

    // Sync pending Razorpay invoice transitions PENDING -> PAID and unlocks PDF download
    const pendingInvId = "inv_sync_pending_1";
    const pendingOrderId = "order_LiveSync001";
    const nowIso = new Date().toISOString();
    await db.insertOne("subscriptionInvoices", {
      id: pendingInvId,
      organizationId: customerOrgId,
      plan: "growth",
      billingCycle: "monthly",
      baseAmountInr: 14999,
      gstAmountInr: 2699.82,
      totalAmountInr: 17698.82,
      gstin: "29AABCS1234F1Z5",
      razorpayOrderId: pendingOrderId,
      invoiceNumber: "PSSYNC001",
      status: "PENDING",
      issuedAt: nowIso,
    });

    const prevKeyId = ENV.razorpayKeyId;
    const prevKeySecret = ENV.razorpayKeySecret;
    (ENV as { razorpayKeyId: string; razorpayKeySecret: string }).razorpayKeyId = "rzp_test_sync";
    (ENV as { razorpayKeyId: string; razorpayKeySecret: string }).razorpayKeySecret = "secret_sync";
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "pay_synced_captured_001",
              status: "captured",
              currency: "INR",
              amount: 1769882,
            },
          ],
        }),
      ),
    );
    try {
      const syncRes = await request(app.getHttpServer())
        .post(`/api/billing/invoices/${pendingInvId}/sync`)
        .set("Authorization", `Bearer ${customerToken}`)
        .expect(200);
      expect(syncRes.body.synced).toBe(true);
      expect(syncRes.body.invoice.status).toBe("PAID");

      const unlockedPdf = await request(app.getHttpServer())
        .get(`/api/billing/invoices/${pendingInvId}/pdf`)
        .set("Authorization", `Bearer ${customerToken}`)
        .parse(
          binaryParser as unknown as (
            res: unknown,
            cb: (err: Error | null, body: unknown) => void,
          ) => void,
        )
        .buffer(true)
        .expect(200);
      expect((unlockedPdf.body as Buffer).subarray(0, 5).toString("utf8")).toBe("%PDF-");
    } finally {
      fetchSpy.mockRestore();
      (ENV as { razorpayKeyId: string; razorpayKeySecret: string }).razorpayKeyId = prevKeyId;
      (ENV as { razorpayKeyId: string; razorpayKeySecret: string }).razorpayKeySecret =
        prevKeySecret;
    }
  });

  it("5. Enforces CGST Rule 46(b) sequential FY numbering, immutable snapshots, stale PENDING expiry, FY ZIP, offline NEFT & GSTR-1 export", async () => {
    // Verify paid invoice from test 3 got sequential PS/YY-YY/NNNNN (<=16 chars) & frozen snapshot
    const inv3 = await db.findOne("subscriptionInvoices", { id: paidInvoiceId });
    expect(inv3).toBeTruthy();
    expect(inv3!.invoiceNumber).toMatch(/^PS\/\d{2}-\d{2}\/\d{5}$/);
    expect(inv3!.invoiceNumber.length).toBeLessThanOrEqual(16);
    expect(inv3!.draftReference).toMatch(/^DRF-/);
    expect(inv3!.creditNoteNumber).toMatch(/^CN\/\d{2}-\d{2}\/\d{5}$/);
    expect(inv3!.taxSnapshot?.buyerGstin).toBe("29AABCS1234F1Z5");
    expect(inv3!.taxSnapshot?.snapshotHash).toMatch(/^[a-f0-9]{64}$/);

    // Mutate org GSTIN after payment -> invoice taxSnapshot remains immutable
    await db.updateOne("organizations", { id: customerOrgId }, { gstin: "27ZZZZZ9999Z1Z9" });
    const inv3After = await db.findOne("subscriptionInvoices", { id: paidInvoiceId });
    expect(inv3After!.taxSnapshot!.buyerGstin).toBe("29AABCS1234F1Z5");
    await db.updateOne("organizations", { id: customerOrgId }, { gstin: "29AABCS1234F1Z5" });

    // Admin Credit Note PDF download (200 for super_admin)
    const adminCnRes = await request(app.getHttpServer())
      .get(`/api/platform/billing/invoices/${paidInvoiceId}/credit-note/pdf`)
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${adminSessionCookie}`,
        `${csrfCookieName}=${adminCsrf}`,
      ])
      .parse(
        binaryParser as unknown as (
          res: unknown,
          cb: (err: Error | null, body: unknown) => void,
        ) => void,
      )
      .buffer(true)
      .expect(200);
    expect((adminCnRes.body as Buffer).subarray(0, 5).toString("utf8")).toBe("%PDF-");

    // Seed a 26-hour-old abandoned PENDING order -> reconcilePendingInvoices marks it EXPIRED
    const staleId = "inv_stale_pending_26h";
    await db.insertOne("subscriptionInvoices", {
      id: staleId,
      organizationId: customerOrgId,
      plan: "growth",
      billingCycle: "monthly",
      baseAmountInr: 14999,
      gstAmountInr: 2699.82,
      totalAmountInr: 17698.82,
      razorpayOrderId: "order_rzp_stale26h",
      draftReference: "DRF-STALE1",
      invoiceNumber: "DRF-STALE1",
      status: "PENDING",
      issuedAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    });
    const billingSvc = app.get(BillingService);
    const recon = await billingSvc.reconcilePendingInvoices();
    expect(recon.expiredCount).toBeGreaterThanOrEqual(1);
    const staleAfter = await db.findOne("subscriptionInvoices", { id: staleId });
    expect(staleAfter?.status).toBe("EXPIRED");
    expect(staleAfter?.expiredAt).toBeTruthy();

    // Record offline NEFT/Wire settlement with reauth & confirm sequential numbering + duplicate UTR guard
    const reauthNeft = await getReauthToken();
    const neftRes = await adminPost(
      "/api/platform/billing/offline-invoice",
      {
        organizationId: customerOrgId,
        plan: "partner",
        billingCycle: "annual",
        utrNumber: "HDFCN261219998877",
        tdsDeductedInr: 7679.76,
        notes: "Annual enterprise PO #PO-9988",
        reason: "Received annual enterprise NEFT wire payment",
      },
      reauthNeft,
    ).expect(200);
    expect(neftRes.body.invoice.paymentMethod).toBe("NEFT");
    expect(neftRes.body.invoice.invoiceNumber).toMatch(/^PS\/\d{2}-\d{2}\/\d{5}$/);
    expect(neftRes.body.invoice.utrNumber).toBe("HDFCN261219998877");
    expect(neftRes.body.invoice.liveCapture).toBe(true);

    // Duplicate UTR rejected cleanly (400)
    await adminPost(
      "/api/platform/billing/offline-invoice",
      {
        organizationId: customerOrgId,
        plan: "partner",
        billingCycle: "annual",
        utrNumber: "HDFCN261219998877",
        reason: "Duplicate UTR attempt must be blocked",
      },
      reauthNeft,
    ).expect(400);

    // Customer FY Bulk Invoice ZIP export (Tax Invoice PDFs + Credit Note PDF + summary CSV)
    const zipRes = await request(app.getHttpServer())
      .get("/api/billing/invoices/export-zip?fy=ALL")
      .set("Authorization", `Bearer ${customerToken}`)
      .parse(
        binaryParser as unknown as (
          res: unknown,
          cb: (err: Error | null, body: unknown) => void,
        ) => void,
      )
      .buffer(true)
      .expect(200);
    const zipBuf = zipRes.body as Buffer;
    expect(zipBuf.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const parsedZip = await JSZip.loadAsync(zipBuf);
    const zipFiles = Object.keys(parsedZip.files);
    expect(zipFiles.some((f) => f === "GST_Invoices_Summary.csv")).toBe(true);
    expect(zipFiles.some((f) => f.startsWith("Tax_Invoices/") && f.endsWith(".pdf"))).toBe(true);
    expect(zipFiles.some((f) => f.startsWith("Credit_Notes/") && f.endsWith(".pdf"))).toBe(true);

    // Monthly GSTR-1 CA Sales Register CSV export on admin portal
    const gstrRes = await request(app.getHttpServer())
      .get("/api/platform/billing/gstr1/export?includeTest=true")
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${adminSessionCookie}`,
        `${csrfCookieName}=${adminCsrf}`,
      ])
      .expect(200);
    expect(gstrRes.headers["content-type"]).toContain("text/csv");
    expect(gstrRes.text).toContain("Doc Type");
    expect(gstrRes.text).toContain("INV");
    expect(gstrRes.text).toContain("CN");
    expect(gstrRes.text).toContain("HDFCN261219998877");

    // Default (includeTest=false) includes live NEFT row
    const gstrLiveRes = await request(app.getHttpServer())
      .get("/api/platform/billing/gstr1/export")
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${adminSessionCookie}`,
        `${csrfCookieName}=${adminCsrf}`,
      ])
      .expect(200);
    expect(gstrLiveRes.text).toContain("HDFCN261219998877");
  });

  it("6. Auto-completes pending test payment in dev/test mode and hard-blocks it in production", async () => {
    const statusRes = await request(app.getHttpServer())
      .get("/api/billing")
      .set("Authorization", `Bearer ${customerToken}`)
      .expect(200);
    expect(statusRes.body.isTestMode).toBe(true);

    // Seed a pending invoice created under test mode
    const testInvId = "inv_test_auto_complete_1";
    const nowIso = new Date().toISOString();
    await db.insertOne("subscriptionInvoices", {
      id: testInvId,
      organizationId: customerOrgId,
      plan: "scale",
      billingCycle: "monthly",
      baseAmountInr: 24999,
      gstAmountInr: 4499.82,
      totalAmountInr: 29498.82,
      gstin: "29AABCS1234F1Z5",
      razorpayOrderId: "order_test_auto_001",
      draftReference: "DRF-AUTO1",
      invoiceNumber: "DRF-AUTO1",
      status: "PENDING",
      issuedAt: nowIso,
    });

    const completeRes = await request(app.getHttpServer())
      .post(`/api/billing/invoices/${testInvId}/test-complete`)
      .set("Authorization", `Bearer ${customerToken}`)
      .expect(200);
    expect(completeRes.body.ok).toBe(true);
    expect(completeRes.body.autoCompleted).toBe(true);
    expect(completeRes.body.invoice.status).toBe("PAID");
    expect(completeRes.body.invoice.invoiceNumber).toMatch(/^PS\/\d{2}-\d{2}\/\d{5}$/);
    expect(completeRes.body.invoice.taxSnapshot?.snapshotHash).toMatch(/^[a-f0-9]{64}$/);

    // Verify Rule 46 GST PDF is unlocked right away
    const pdfRes = await request(app.getHttpServer())
      .get(`/api/billing/invoices/${testInvId}/pdf`)
      .set("Authorization", `Bearer ${customerToken}`)
      .parse(
        binaryParser as unknown as (
          res: unknown,
          cb: (err: Error | null, body: unknown) => void,
        ) => void,
      )
      .buffer(true)
      .expect(200);
    expect((pdfRes.body as Buffer).subarray(0, 5).toString("utf8")).toBe("%PDF-");

    // Hard production guard: must reject cleanly with 400 when NODE_ENV === "production"
    const prevEnv = ENV.nodeEnv;
    (ENV as { nodeEnv: string }).nodeEnv = "production";
    try {
      await request(app.getHttpServer())
        .post(`/api/billing/invoices/${testInvId}/test-complete`)
        .set("Authorization", `Bearer ${customerToken}`)
        .expect(400);
    } finally {
      (ENV as { nodeEnv: string }).nodeEnv = prevEnv;
    }
  });
});

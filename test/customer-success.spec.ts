import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
const root = mkdtempSync(join(tmpdir(), "ps-core-"));
Object.assign(process.env, {
  RAZORPAY_KEY_ID: "rzp_test_qa",
  RAZORPAY_KEY_SECRET: "test-only",
  RAZORPAY_WEBHOOK_SECRET: "test-webhook",
  RAZORPAY_PLANS_JSON: JSON.stringify([
    { id: "plan_1", plan: "growth", cycle: "monthly" },
    { id: "plan_2", plan: "scale", cycle: "annual" },
  ]),
  INBOUND_WEBHOOK_SECRET: "ps-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
});
import { TOTP } from "otpauth";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
describe("Customer success", () => {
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
        brandName: "Review QA",
        role: "brand",
        email: "successqa@test.in",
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

  it("tracks authorized onboarding, feedback and revocable permission without simulating results", async () => {
    const load = async () => (await get("success").expect(200)).body;
    const first = await load();
    expect(first.firstValueMinutes).toBeNull();
    const setup = {
      revision: 0,
      command: {
        kind: "setup",
        segment: "Brand",
        pilot: true,
        channels: ["Minutes"],
        history: true,
      },
    };
    const submit = () => post("success").send(setup);
    expect((await Promise.all([submit(), submit()])).map((r) => r.status).sort()).toEqual([
      201, 409,
    ]);
    expect((await load()).cohort).toMatchObject({ brands: 1, converted: 0 });
    await post("success")
      .send({ revision: 1, command: { kind: "timing", run: "absent", before: 20, after: 12 } })
      .expect(400);
    await post("success")
      .send({ revision: 1, command: { kind: "testimonial", quote: "Trial" } })
      .expect(400);
    await post("success")
      .send({ revision: 1, command: { kind: "testimonial", quote: "Trial", consent: true } })
      .expect(201);
    expect((await load()).testimonial).toBe("Trial");
    await post("success")
      .send({ revision: 2, command: { kind: "withdraw" } })
      .expect(201);
    expect((await load()).testimonial).toBeNull();
    await post("success")
      .send({ revision: 3, command: { kind: "feedback", note: "Testing", rating: 4 } })
      .expect(201);
    expect((await load()).feedback[0].payload.rating).toBe(4);
  });
  it("matches mandate price, credits signed captures once, schedules changes and cancels", async () => {
    const stub = jest.spyOn(global, "fetch");
    const reply = (body: object) => stub.mockResolvedValueOnce(new Response(JSON.stringify(body)));
    const start = () =>
      post("billing/renewal").send({ action: "start", planId: "plan_1", confirm: true });
    const plan = {
      id: "plan_1",
      period: "monthly",
      interval: 1,
      item: { currency: "INR", amount: 1769882 },
    };
    try {
      reply({ ...plan, interval: 2 });
      await start().expect(400);
      reply(plan);
      reply({ id: "sub_QA", plan_id: "plan_1", short_url: "https://rzp.io/qa" });
      await start().expect(201);
      await start().expect(400);
      reply({ id: "sub_QA", plan_id: "plan_1", short_url: "https://rzp.io/qa" });
      await post("billing/renewal").send({ action: "resume", confirm: true }).expect(201);
      const at = Math.floor(Date.now() / 1000);
      const webhook = (event: string, amount = 1769882) => {
        const msg = {
          event,
          created_at: at,
          payload: {
            subscription: {
              entity: {
                id: "sub_QA",
                plan_id: "plan_1",
                notes: { organizationId: org },
                current_end: at + 86400 * 30,
              },
            },
            ...(event === "subscription.charged"
              ? {
                  payment: {
                    entity: { id: "pay_QA", amount, currency: "INR", status: "captured" },
                  },
                }
              : {}),
          },
        };
        const mac = createHmac("sha256", "test-webhook").update(JSON.stringify(msg)).digest("hex");
        return post("webhooks/razorpay").set("x-razorpay-signature", mac).send(msg);
      };
      await webhook("subscription.pending").expect(200);
      expect((await get("success")).body.recurring.status).toBe("pending");
      await webhook("subscription.charged", 1).expect(400);
      await Promise.all([
        webhook("subscription.charged").expect(200),
        webhook("subscription.charged").expect(200),
      ]);
      expect(await db.count("subscriptionInvoices", { organizationId: org, status: "PAID" })).toBe(
        1,
      );
      expect((await get("success")).body.cohort.converted).toBe(0);
      const base = 19999 * 12;
      reply({
        id: "plan_2",
        period: "yearly",
        interval: 1,
        item: { currency: "INR", amount: base * 100 + Math.round(base * 18) },
      });
      reply({ id: "sub_QA" });
      await post("billing/renewal")
        .send({ action: "change", planId: "plan_2", confirm: true })
        .expect(201);
      expect((await get("success")).body.recurring.next.id).toBe("plan_2");
      reply({ id: "sub_QA", status: "active" });
      await post("billing/renewal").send({ action: "cancel", confirm: true }).expect(201);
      expect((await get("success")).body.recurring.cancelScheduled).toBe(true);
      await webhook("subscription.cancelled").expect(200);
      expect((await get("success")).body.recurring.status).toBe("cancelled");
      expect((await db.findOne("organizations", { id: org }))?.paidUntil).toBe(
        new Date((at + 86400 * 30) * 1000).toISOString(),
      );
    } finally {
      stub.mockRestore();
    }
  });
  it("handles unavailable checkout without activating or replaying an ambiguous payment", async () => {
    const { body } = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Checkout QA",
        brandName: "Network QA",
        role: "brand",
        email: "network@example.com",
        password: "Password@123",
      })
      .expect(201);
    const checkout = () =>
      request(app.getHttpServer())
        .post("/api/billing/checkout")
        .set("Authorization", "Bearer " + body.token)
        .send({ plan: "growth", billingCycle: "monthly" });
    const failure = (code: string) =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("private-message"), { code }),
      });
    const stub = jest.spyOn(global, "fetch").mockRejectedValue(failure("ECONNRESET"));
    const log = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await checkout().expect(503);
      expect(result.body.error).toContain("Razorpay checkout");
      expect(stub).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("ECONNRESET"));
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-message");
      const orgId = body.activeOrganization.id;
      expect((await db.findOne("organizations", { id: orgId }))?.paidUntil).toBeFalsy();
      expect((await db.findOne("subscriptionInvoices", { organizationId: orgId }))?.status).toBe(
        "FAILED",
      );
      stub
        .mockRejectedValueOnce(failure("EAI_AGAIN"))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: "order_network", amount: 1769882, currency: "INR" })),
        );
      const recovered = await checkout().expect(201);
      expect(recovered.body.orderId).toBe("order_network");
      expect(stub).toHaveBeenCalledTimes(3);
    } finally {
      stub.mockRestore();
      log.mockRestore();
    }
  });
});

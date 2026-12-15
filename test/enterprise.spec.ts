import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
const root = mkdtempSync(join(tmpdir(), "ps-core-"));
Object.assign(process.env, {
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
describe("Plan 10 enterprise", () => {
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
        email: "launchqa@test.in",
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

  it("tracks tickets, gates retention, controls permissions and isolates entities", async () => {
    await get("health/status").expect(200);
    await get("health/metrics").expect(403);
    await post("enterprise")
      .send({ kind: "create", subject: "Payout", details: "Check reference" })
      .expect(201);
    const view = (await get("enterprise").expect(200)).body;
    expect(view.tickets.length).toBe(1);
    await post("enterprise")
      .send({
        kind: "change",
        ids: [view.tickets[0].id],
        owner: view.owner,
        status: "Closed",
        note: "Verified",
      })
      .expect(201);
    await post("enterprise")
      .send({ kind: "purge", confirm: "DELETE CLOSED TICKETS" })
      .expect(201)
      .expect((r) => expect(r.body.count).toBe(0));
    const other = (
      await request(app.getHttpServer())
        .post("/api/auth/signup")
        .send({
          name: "Staff QA",
          email: "enterprise10@test.in",
          role: "ca",
          password: "Password123!",
        })
        .expect(201)
    ).body;
    const maker = auth;
    auth = "Bearer " + other.token;
    expect((await get("enterprise").expect(200)).body.tickets).toHaveLength(0);
    const o = (await db.findOne("organizations", { id: org }))!;
    const u = other.user;
    await db.updateOne(
      "organizations",
      { id: org },
      {
        memberIds: [...o.memberIds, u.id],
        members: [
          ...o.members!,
          {
            userId: u.id,
            email: u.email,
            name: u.name,
            role: "ca",
            joinedAt: new Date().toISOString(),
          },
        ],
      },
    );
    await db.updateOne("users", { id: u.id }, { activeOrganizationId: org });
    auth = maker;
    await post("enterprise")
      .send({
        kind: "policy",
        users: [u.id],
        profile: "Viewer",
        department: "Finance",
        read: ["enterprise"],
        write: [],
        approve: false,
        reset: false,
      })
      .expect(201);
    auth = "Bearer " + other.token;
    await get("enterprise").expect(200);
    await get("actions").expect(403);
    await post("enterprise").send({ kind: "create", subject: "X", details: "Test" }).expect(403);
    auth = maker;
  });
  it("ends a single session and handles failed then captured payment once", async () => {
    const fresh = (
      await post("auth/login")
        .send({ email: "launchqa@test.in", password: "Password123!" })
        .expect(200)
    ).body.token;
    await post("auth/logout").expect(200);
    await get("auth/me").expect(401);
    auth = "Bearer " + fresh;
    await get("auth/me").expect(200);
    const inv = {
      id: "invoice10",
      organizationId: org,
      plan: "growth" as const,
      billingCycle: "monthly" as const,
      baseAmountInr: 100,
      gstAmountInr: 18,
      totalAmountInr: 118,
      razorpayOrderId: "order10",
      invoiceNumber: "TEN",
      status: "PENDING" as const,
      issuedAt: new Date().toISOString(),
    };
    await db.insertOne("subscriptionInvoices", inv);
    const prev = process.env.RAZORPAY_WEBHOOK_SECRET;
    process.env.RAZORPAY_WEBHOOK_SECRET = "testkey";
    try {
      const hook = async (event: string) => {
        const raw = JSON.stringify(
          { event, payload: { payment: { entity: { order_id: "order10", id: "payment10" } } } },
          null,
          2,
        );
        await post("webhooks/razorpay")
          .set("Content-Type", "application/json")
          .set("x-razorpay-signature", createHmac("sha256", "testkey").update(raw).digest("hex"))
          .send(raw)
          .expect(200);
      };
      await hook("payment.failed");
      expect((await db.findOne("subscriptionInvoices", { id: inv.id }))?.status).toBe("FAILED");
      await hook("payment.captured");
      const until = (await db.findOne("organizations", { id: org }))?.paidUntil;
      expect(until).toBeTruthy();
      await hook("payment.captured");
      expect((await db.findOne("organizations", { id: org }))?.paidUntil).toBe(until);
    } finally {
      if (prev == null) delete process.env.RAZORPAY_WEBHOOK_SECRET;
      else process.env.RAZORPAY_WEBHOOK_SECRET = prev;
    }
  });
  it("requires fresh factors, consumes recovery codes and invalidates sessions", async () => {
    const password = "Password123!",
      email = "launchqa@test.in";
    const secret = (await post("auth/security").send({ kind: "start", password }).expect(201)).body
      .secret;
    const code = new TOTP({ secret }).generate();
    const enabled = (
      await post("auth/security").send({ kind: "enable", password, code }).expect(201)
    ).body;
    await get("auth/me").expect(401);
    await post("auth/login").send({ email, password }).expect(401);
    await post("auth/login").send({ email, password, code }).expect(401);
    const login = () => post("auth/login").send({ email, password, code: enabled.recovery[0] });
    const r = await login().expect(200);
    auth = "Bearer " + r.body.token;
    await login().expect(401);
    await get("auth/me").expect(200);
    await post("auth/security").send({ kind: "revoke", password }).expect(201);
    await get("auth/me").expect(401);
  });
});

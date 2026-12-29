import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";

const root = mkdtempSync(join(tmpdir(), "ps-plan47-"));
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-plan47-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
  RESEND_API_KEY: "",
  WHATSAPP_TOKEN: "",
  WHATSAPP_PHONE_ID: "",
  SMS_API_URL: "",
  WEB_PUSH_RELAY_URL: "",
});

import {
  forecastHeader,
  demandIndex,
  parseDemand,
} from "../src/modules/simulator/availability-forecast";
import { event } from "../src/modules/simulator/operations";
import { analyse } from "../src/modules/simulator/pin-intelligence";
import { StockoutAutomationController } from "../src/modules/simulator/stockout-automation.controller";
import { DEFAULT_ALERT_RULES } from "../src/modules/simulator/stockout-automation";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";

describe("PLAN 47 — Stockout Prevention & Alert Automation", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let auth: string;
  let orgId: string;
  let opsAuth: string;
  let agencyAuth: string;
  let otherAuth: string;

  const base = "/api/operations/stockout-alerts";
  const get = (path: string, token = auth) =>
    request(app.getHttpServer())
      .get(base + path)
      .set("Authorization", token);
  const post = (path: string, body: object = {}, token = auth) =>
    request(app.getHttpServer())
      .post(base + path)
      .set("Authorization", token)
      .send(body);
  beforeAll(async () => {
    jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("ok", { status: 200 }));
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 2000 });
    await app.init();
    db = app.get(DatabaseService);

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "founder47@pulseshelf.in",
        name: "Founder 47",
        brandName: "OatsCo QA",
        password: "Password123!",
      })
      .expect(201);
    auth = "Bearer " + signup.body.token;
    orgId = signup.body.activeOrganization.id;
    expect(db.driverInfo.activeDriver).toBe(process.env.PS_TEST_REPLICA ? "mongodb" : "json");

    // Seed SKU: Rolled Oats 1 kg at ₹247 MRP
    const nowIso = new Date().toISOString();
    await db.insertOne("skus", {
      id: "sku-oats-47",
      organizationId: orgId,
      internalSku: "OATS-1KG",
      title: "Rolled Oats 1 kg",
      mrp: 247,
      baseCogs: 110,
      ean13Barcode: "8901234567890",
      hsnCode: "1104",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 180,
      platformMappings: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Seed regional team members
    for (const [role, email] of [
      ["ops", "ops47@pulseshelf.in"],
      ["agency_buyer", "agency47@pulseshelf.in"],
    ] as const) {
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", auth)
        .send({ email, role })
        .expect(201);
      const accept = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: `${role} 47`, password: "Password123!" })
        .expect(201);
      if (role === "ops") opsAuth = "Bearer " + accept.body.token;
      else agencyAuth = "Bearer " + accept.body.token;
    }

    const other = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "other47@pulseshelf.in",
        name: "Other Brand",
        brandName: "Other Brand QA",
        password: "Password123!",
      })
      .expect(201);

    otherAuth = "Bearer " + other.body.token;
  }, 120000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("models weekday and weekend demand, compounds dated lifts and limits inbound-adjusted recommendations", () => {
    const day = 86400000,
      now = Date.parse("2026-05-02T00:00:00+05:30");
    const rows = parseDemand(
      [
        forecastHeader,
        ...Array.from({ length: 28 }, (_, i) => {
          const d = new Date(now + 19800000 - (i + 1) * day);
          return (
            "Zepto,A,SKU," +
            d.toISOString().slice(0, 10) +
            "," +
            ([0, 6].includes(d.getUTCDay()) ? 20 : 10) +
            ",0,0"
          );
        }),
        "Zepto,A,SKU,2026-05-02,,50,100",
      ].join("\n"),
      now,
    );
    const index = demandIndex(
      [
        event({ id: "test", email: "user@example.org", activeOrganizationId: "org" }, 1, {
          kind: "availabilityDemand",
          rows,
          evidence: "test",
        }),
      ],
      now,
    );
    const point = {
      platform: "Zepto" as const,
      store: "A",
      sku: "SKU",
      qty: 30,
      lead: 3,
      safety: 4,
      inbound: 13,
      rate: 1,
      cap: 50,
    };
    const f = index.forecast(point);
    expect(f).toMatchObject({
      confidence: "High",
      model: "Weekday pattern",
      observedDays: 28,
      week: 130,
      empty: now + day / 2,
      cover: 12,
      need: 87,
      recommend: 50,
      orderBy: now - 2.5 * day,
    });
    expect(f.month).toBe(440);
    expect(f.checkpoints.map((r) => r.out)).toEqual([false, true, true, true, true]);
    expect(f.backtest.days).toBe(21);
    expect(f.backtest.trials).toHaveLength(21);
    expect(f.backtest.trials[0].spread).toBeNull();
    expect(f.backtest.scored).toBe(11);
    expect(f.backtest.dailyRange![1]).toBeGreaterThanOrEqual(60);
    expect(index.historical("Zepto","A","SKU",now)).toMatchObject({rate:60,samples:28,basis:"Weekday history"});
    expect(index.historical("Zepto","A","SKU",now-27*day)).toBeNull();
    expect(f.backtest.last).toMatchObject({ date: "2026-05-01", expected: 10, actual: 10 });
    expect(f.uncertainty!.week[0]).toBeLessThanOrEqual(130);
    expect(f.uncertainty!.week[1]).toBeGreaterThanOrEqual(130);
    expect(index.forecast({ ...point, qty: null }).checkpoints.every((r) => r.out === null)).toBe(
      true,
    );
    expect(
      index.forecast({ ...point, store: "B", rate: 5 }).checkpoints.every((r) => r.out === null),
    ).toBe(true);
    expect(f.dailyPlan[0]).toMatchObject({ units: 60, weekend: true });
    expect(index.forecast({ ...point, store: "B", rate: 0 })).toMatchObject({
      empty: null,
      recommend: null,
      confidence: "Unavailable",
    });
    expect(index.forecast({ ...point, store: "B", qty: null })).toMatchObject({
      empty: null,
      recommend: null,
      confidence: "Low",
    });
    expect(() => parseDemand(forecastHeader + "\nZepto,A,SKU,2026-05-02,400,0,0", now)).toThrow();
    expect(() => parseDemand(forecastHeader + "\nZepto,A,SKU,2026-05-02,,0,301", now)).toThrow();
  });
  it("reports only priced intervals and never charges a stale gap", () => {
    const h = 3600000,
      now = Date.now();
    const r = analyse(
      [{ at: now - 12 * h, price: 12345, status: "OOS", source: "portal", ttl: 6 * h }],
      8,
      now,
      1,
    );
    expect(r.lost).toBe(24690);
    expect(r.intervals).toEqual([{ start: now - 12 * h, end: now - 6 * h, dailyPaisa: 98760 }]);
    expect(r.status).toBe("UNKNOWN");
  });
  it("keeps imports atomic, protects tenant data, creates a single task and closes only after verified recovery", async () => {
    const day = 86400000,
      now = Date.now();
    const f = { organizationId: orgId, id: "m47" };
    await db.insertOne("pinCodeMonitors", {
      ...f,
      platform: "Blinkit",
      city: "Delhi",
      pinCode: "110001",
      darkStoreCode: "A",
      internalSku: "OATS-1KG",
      dailyRunRate: 1,
      safetyStockDays: 2,
      dailyAdSpendInr: 0,
      enabled: true,
      createdAt: new Date(now).toISOString(),
      lastCheckedAt: new Date(now - 60000).toISOString(),
      lastStatus: "IN_STOCK",
      lastOnHandEstimate: 12,
      observationSource: "portal",
    });
    const csv = [
      forecastHeader,
      ...Array.from(
        { length: 21 },
        (_, i) =>
          "Blinkit,A,OATS-1KG," +
          new Date(now + 19800000 - day * (i + 1)).toISOString().slice(0, 10) +
          ",24,0,0",
      ),
    ].join("\n");
    const b = { csv, evidence: "portal daily report", revision: 0 };
    await post("/forecast", b, opsAuth).expect(403);
    await get("/forecast", agencyAuth).expect(403);
    await post("/forecast", b, otherAuth).expect(400);
    await post("/forecast", { ...b, csv: csv.replace("Blinkit,A", "Blinkit,B") }).expect(400);
    const rs = await Promise.all([post("/forecast", b), post("/forecast", b)]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    const snap = async () => (await get("/forecast").expect(200)).body;
    const result = await snap();
    expect(result.revision).toBe(1);
    expect(result.rows[0]).toMatchObject({
      model: "Weekday pattern",
      normal: 24,
      cover: 12,
      taskUnits: 156,
      confidence: "High",
      alert: "PREDICTED_OOS_12H",
    });
    const ops = (await get("/forecast", opsAuth).expect(200)).body;
    expect(ops.rows[0].risk).toBeNull();
    expect(ops.lastImport).toBeNull();
    expect((await get("/forecast", otherAuth)).body.rows).toHaveLength(0);
    const run = () => post("/evaluate", { dispatch: false }).expect(201);
    await post("/rules", { ...DEFAULT_ALERT_RULES, intervalMinutes: 15 }).expect(201);
    await run();
    await run();
    const worker = app.get(StockoutAutomationController);
    await worker.runScheduled();
    await worker.runScheduled();
    expect((await get("")).body.summary.unreadNotifications).toBe(1);
    const { tasks } = await snap();
    expect(tasks).toHaveLength(1);
    const base = "/incidents/" + tasks[0].id;
    await post(base + "/assign", { ownerName: "Delhi team" }).expect(201);
    await post(base + "/progress", { status: "REPLENISHMENT_ORDERED", note: "PO 47" }).expect(201);
    await post(base + "/escalate", { reason: "Supplier delay" }).expect(201);
    expect((await snap()).tasks[0]).toMatchObject({
      level: 1,
      owner: "Delhi team",
      status: "ESCALATED",
    });
    await db.updateOne("pinCodeMonitors", f, {
      lastOnHandEstimate: 200,
      lastCheckedAt: new Date(now - 2 * day).toISOString(),
    });
    await post(base + "/progress", { status: "CLOSED", note: "Older reading" }).expect(400);
    await db.updateOne("pinCodeMonitors", f, {
      lastOnHandEstimate: 200,
      lastCheckedAt: new Date().toISOString(),
    });
    await run();
    const closed = (await snap()).tasks[0];
    expect(closed.status).toBe("CLOSED");
    expect(closed.verified).toBeTruthy();
  });
});

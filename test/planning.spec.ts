import { today } from "../src/modules/tax/finance";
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
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { planning, scenario } from "../src/modules/simulator/planning";
import type { Data } from "../src/modules/simulator/supply";
describe("Inventory planning", () => {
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
        email: "planningqa@test.in",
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

  const date = (i: number) =>
    new Date(Date.parse(today()) + i * 86400000).toISOString().slice(0, 10);
  const sku = "TEA";
  const batch = {
    id: "lot17",
    internalSku: sku,
    batchNumber: "A",
    manufacturedDate: date(-10),
    expiryDate: date(100),
    warehouseLocation: "EAST",
    qtyAvailable: 10,
    cartonCount: 1,
    createdAt: today(),
    updatedAt: today(),
  };
  const store = {
    organizationId: "org",
    internalSku: sku,
    platform: "Minutes" as const,
    id: "ds17",
    city: "Pune",
    darkStoreCode: "D",
    onHandUnits: 0,
    dailyRunRate: 2,
    safetyStockDays: 0,
    lastSyncedAt: new Date().toISOString(),
    dailyAdSpendInr: 0,
    createdAt: today(),
  };
  const plan = {
    kind: "plan",
    sku,
    lead: 3,
    supplier: "Vendor",
    season: 1,
    festival: 2,
    promotion: 1,
    until: date(1),
  };
  const policy = { kind: "planning", sku, moq: 35, pack: 6, scale: 1 };
  const data = (events: object[] = [], extra: object = {}) =>
    ({
      skus: [{ internalSku: sku, baseCogs: 10, mrp: 30 }],
      inventoryBatches: [batch],
      supplyEvents: events.map((input) => ({ payload: { input, changes: [] } })),
      poRecords: [],
      grnRecords: [],
      rateCards: [],
      reconciliations: [],
      financeEvents: [],
      payoutRecords: [],
      ...extra,
    }) as unknown as Data;
  const q = scenario.parse({});
  it("scopes reports, persists policies once and rejects invalid or duplicate vendor receipts", async () => {
    await db.insertOne("inventoryBatches", { ...batch, organizationId: org });
    await db.insertOne("darkStoreStocks", { ...store, organizationId: "other" });
    const read = async () => (await get("supply/planning").expect(200)).body;
    expect((await read()).rows[0].forecast).toBeNull();
    await get("supply/planning?delay=-1").expect(400);
    const submit = async (action: object, revision?: string) =>
      post("supply").send({
        revision: revision ?? (await read()).revision,
        action: { ...action, evidence: "receipt" },
      });
    const r = (await read()).revision;
    expect(
      (await Promise.all([submit(policy, r), submit(policy, r)])).map((x) => x.status).sort(),
    ).toEqual([201, 409]);
    const receipt = {
      kind: "vendorReceipt",
      supplier: "Vendor",
      warehouse: "EAST",
      sku,
      receipt: "X",
      ordered: 10,
      received: 8,
      rejected: 2,
      due: date(-1),
      arrived: today(),
    };
    expect((await submit(receipt)).status).toBe(400);
    const line = { ...receipt, reason: "Damage" };
    expect((await submit(line)).status).toBe(201);
    expect((await submit(line)).status).toBe(400);
    const view = await read();
    expect(view.rows[0]).toMatchObject({ free: 10, moq: 35 });
    expect(view.vendors[0]).toMatchObject({
      fill: 60,
      rejection: 25,
      onTime: 0,
      reasons: [{ reason: "DAMAGE", units: 2, lines: 1 }],
    });
  });
  it("shares eligible stock without duplication, ignores stale feeds and routes transfers", () => {
    const d = data([plan, policy, { kind: "route", city: "PUNE", warehouse: "WEST" }]);
    const stores = [
      store,
      { ...store, platform: "Zepto" as const, id: "ds18" },
      { ...store, id: "stale", darkStoreCode: "X", lastSyncedAt: date(-3) },
    ];
    const v = planning(d, stores, true, q);
    expect(v.excluded).toBe(1);
    expect(v.cities[0]).toEqual({ name: "PUNE", forecast: 64, need: 64, assigned: 10 });
    expect(v.markets.map((x) => x.assigned)).toEqual([5, 5]);
    expect(v.rows[0].destinations[0].picks[0]).toMatchObject({ from: "EAST", qty: 5 });
    expect(v.rows[0].financial).toMatchObject({ capital: 10000, carry: 69, lost: 30000 });
    expect(v.rows[0].order! % 6).toBe(0);
    expect(planning(d, stores, false, q).rows[0].financial).toBeNull();
    expect(d.inventoryBatches[0].qtyAvailable).toBe(10);
  });
  it("respects shelf life, plan windows, MOQ and new SKU references", () => {
    const d = data([
      plan,
      policy,
      { kind: "demand", sku: "SIMILAR", date: today(), qty: 28 },
      { ...policy, analog: "SIMILAR", scale: 1 },
    ]);
    const x = planning(d, [], true, q).rows.find((x) => x.sku === sku)!;
    expect(x).toMatchObject({
      forecast: 16,
      baseline: 14,
      festivalLift: 2,
      source: "Reference SIMILAR",
      order: 36,
    });
    const short = data([plan], { inventoryBatches: [{ ...batch, expiryDate: date(1) }] });
    const y = planning(short, [store], true, q).rows[0];
    expect(y.destinations[0].assigned).toBe(0);
    expect(y.financial?.expiry).toBe(6000);
    expect(planning(short, [store], true, { ...q, delay: 4 }).rows[0].gap).toBeGreaterThan(y.gap!);
  });
  it("requires a full observed zero window for dead stock and excludes expired and recalled stock", () => {
    const dead = Array.from({ length: 28 }, (_, i) => ({
      kind: "demand",
      date: date(-i),
      qty: 0,
      sku,
    }));
    expect(planning(data(dead), [], true, q).rows[0].status).toBe("Dead stock");
    expect(planning(data(dead.slice(1)), [], true, q).rows[0].status).toBe("Check inactivity");
    const d = data([{ kind: "recall", lot: batch.id }], {
      inventoryBatches: [batch, { ...batch, id: "exp", expiryDate: today() }],
    });
    expect(planning(d, [store], true, q).rows[0]).toMatchObject({
      free: 0,
      physical: 20,
      destinations: [{ assigned: 0 }],
    });
  });

  it("replaces the same IST business day after midnight and retains earlier orders", () => {
    const po = {
      internalSku: sku,
      poQty: 5,
      platform: "Zepto",
      unitLandingPriceInr: 10,
      expiryDaysLeft: 100,
    };
    const d = data([{ kind: "demand", date: today(), qty: 28, sku }], {
      poRecords: [
        { ...po, id: "a", poNumber: "a", createdAt: date(-1) + "T18:30:00Z" },
        { ...po, id: "b", poNumber: "b", createdAt: date(-1) + "T18:29:59Z" },
      ],
    });
    expect(planning(d, [], true, q).rows[0]).toMatchObject({ observed: 2, rate: 1.18 });
  });
});

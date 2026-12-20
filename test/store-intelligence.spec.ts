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
import Papa from "papaparse";
import {
  buildStoreExportCsv,
  template,
  parseStock,
  storeReport,
} from "../src/modules/simulator/store-intelligence";
import { day } from "../src/modules/simulator/pin-intelligence";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";

describe("Dark stores", () => {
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
        email: "stores39@test.in",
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

  const path = "/api/operations/stores";
  const get = (suffix = "", token = auth) =>
    request(app.getHttpServer())
      .get(path + suffix)
      .set("Authorization", token);
  const post = (input: object, token = auth) =>
    request(app.getHttpServer()).post(path).set("Authorization", token).send(input);

  const read = async () => (await get().expect(200)).body as ReturnType<typeof storeReport>;
  const radar = async () =>
    (
      await request(app.getHttpServer())
        .get("/api/simulator/dark-stores")
        .set("Authorization", auth)
        .expect(200)
    ).body.darkStores as { darkStoreCode: string; recommendedDispatchUnits: number }[];
  const at = new Date(Date.now() - 60000).toISOString(),
    future = new Date(Date.now() + 100 * day).toISOString().slice(0, 10);
  const profile = (store: string, platform = "Blinkit", capacity = 500, verified = true) => ({
    store,
    platform,
    capacity,
    verified,
    city: "Gurugram",
    leadDays: 2,
    safetyDays: 4,
    pins: ["122001", "122002"],
    active: true,
    evidence: "PO-39",
  });
  const save = async (value: ReturnType<typeof profile>) =>
    post({ kind: "profile", value, revision: (await read()).revision });
  const line = (
    store: string,
    physical = 0,
    platform = "Blinkit",
    sku = "OATS",
    date = at,
    expiry = future,
  ) => [platform, store, sku, date, physical, 0, 0, 0, 70, 7, 100, 80, expiry].join(",");
  const report = (lines: string[], revision: number) => ({
    kind: "report",
    csv: [template, ...lines].join("\n"),
    revision,
    evidence: "Stock-39",
  });
  it("rejects impossible balances, future observations and duplicate keys", () => {
    for (const row of [
      line("A1").replace(",0,0,0,0,", ",0,1,0,0,"),
      line("A1").replace(",100,80,", ",100,101,"),
      line("A1", 2, "Blinkit", "OATS", new Date(Date.now() + day).toISOString()),
      line("A1") + "\n" + line("A1"),
    ])
      expect(() => parseStock(template + "\n" + row)).toThrow();
  });
  it("separates platform codes, supports overlapping service areas and rejects stale revisions", async () => {
    await db.insertOne("skus", {
      organizationId: org,
      id: "store39sku",
      internalSku: "OATS",
      title: "Oats",
      mrp: 100,
      baseCogs: 12,
      hsnCode: "1234",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 120,
      platformMappings: [],
      createdAt: at,
      updatedAt: at,
    });
    await post({ kind: "profile", value: { ...profile("AA"), pins: ["999999"] }, revision: 0 }).expect(
      400,
    );
    const a = await save(profile("AA"));
    expect(a.status).toBe(201);
    await post({ kind: "profile", value: profile("AA"), revision: 0 }).expect(409);
    for (const p of [
      profile("BB", "Blinkit", 50),
      profile("CC"),
      profile("AA", "Zepto"),
      profile("DD", "Blinkit", 500, false),
    ])
      expect((await save(p)).status).toBe(201);
    const { stores } = await read();
    expect(stores).toHaveLength(5);
    expect(stores.filter((s) => s.profile?.pins.includes("122001"))).toHaveLength(5);
  });
  it("rolls back bad batches, records one copy under concurrency and respects capacity and inbound", async () => {
    const revision = (await read()).revision;
    await post(report([line("AA", 120), line("BB", 0, "Blinkit", "MISSING")], revision)).expect(400);
    expect(await db.count("darkStoreStocks", { organizationId: org })).toBe(0);
    const payload = report(
      [
        line("AA", 150).replace(",150,0,0,0,", ",150,10,10,0,"),
        line("BB").replace(",0,0,0,0,", ",0,0,0,10,"),
        line("CC", 10),
        line("AA", 200, "Zepto"),
        line("DD", 100),
      ],
      revision,
    );
    const responses = await Promise.all([post(payload).expect(201), post(payload).expect(201)]);
    expect(responses.map((r) => r.body.count).sort()).toEqual([0, 5]);
    const result = await read();
    expect(result.stores.find((s) => s.id === "Blinkit/AA")!.lines[0]).toMatchObject({
      available: 130,
      cover: 13,
      forecast: 70,
      excess: 60,
      fill: 80,
    });
    const dispatch = await radar();
    expect(dispatch.find((x) => x.darkStoreCode === "BB")?.recommendedDispatchUnits).toBe(0);
    expect(dispatch.find((x) => x.darkStoreCode === "CC")?.recommendedDispatchUnits).toBe(40);
    expect(result.priorities).toHaveLength(2);
    const plan = result.priorities[1];
    const exported = buildStoreExportCsv(
      {
        ...result,
        priorities: [
          {
            ...plan,
            city: 'Gurugram, "West"',
            donorDetails: [
              ...plan.donorDetails,
              { ...plan.donorDetails[0], from: "Blinkit/EE", qty: 10 },
            ],
            buy: 30,
          },
        ],
      },
      "transfers",
    );
    const parsed = Papa.parse<Record<string, string>>(exported.csv, { header: true });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data.map((r) => r.City)).toEqual(['Gurugram, "West"', 'Gurugram, "West"']);
    expect(parsed.data.reduce((n, r) => n + Number(r["Buy Qty"]), 0)).toBe(30);
    expect(result.priorities[0]).toMatchObject({
      id: "Blinkit/BB",
      allowed: 40,
      needed: 60,
      held: 20,
      buy: 0,
      transfers: [{ from: "Blinkit/AA", qty: 40 }],
    });
    expect(result.priorities[1]).toMatchObject({
      id: "Blinkit/CC",
      allowed: 60,
      buy: 40,
      transfers: [{ from: "Blinkit/AA", qty: 20 }],
    });
    expect(await db.count("darkStoreStocks", { organizationId: org })).toBe(5);
  });
  it("prevents stale and expiring donor stock from being counted", async () => {
    const revision = (await read()).revision;
    await post(
      report(
        [line("AA", 80, "Blinkit", "OATS", new Date(Date.now() - 2 * day).toISOString())],
        revision,
      ),
    ).expect(400);
    await post(
      report(
        [
          line(
            "AA",
            100,
            "Blinkit",
            "OATS",
            new Date().toISOString(),
            new Date(Date.now() + day).toISOString().slice(0, 10),
          ),
        ],
        revision,
      ),
    ).expect(201);
    const d = await read();
    expect(d.stores.find((s) => s.id === "Blinkit/AA")!.lines[0].shelfRisk).toBe(true);
    expect(d.priorities.every((x) => x.buy === x.allowed)).toBe(true);
  });
  it("preserves closure history and rejects new stock for closed stores", async () => {
    expect((await save({ ...profile("CC"), active: false })).status).toBe(201);
    const d = await read();
    expect(d.stores.find((s) => s.id === "Blinkit/CC")!.history).toHaveLength(2);
    expect(d.priorities.some((x) => x.id === "Blinkit/CC")).toBe(false);
    expect((await radar()).some((x) => x.darkStoreCode === "CC")).toBe(false);
    await post(report([line("CC", 5)], d.revision)).expect(400);
    expect((await save(profile("CC"))).status).toBe(201);
  });
  it("does not reuse stale or expired stock, while expired units still occupy space", async () => {
    const events = await db.findMany(
      "operationsEvents",
      { organizationId: org },
      { sort: { sequence: 1 } },
    );
    const stale = storeReport(events, [], [], [], Date.now() + 2 * day);
    expect(stale.priorities).toHaveLength(0);
    expect(stale.summary.totalAvailableUnits).toBe(0);
    const rows = parseStock(
      report([line("CC", 12, "Blinkit", "OATS", new Date().toISOString(), "2020-01-01")], 0).csv,
    );
    const held = storeReport(
      [
        ...events.filter((e) => e.payload.kind === "storeProfile"),
        { ...events[0], payload: { kind: "storeReport", digest: "test", evidence: "test", rows } },
      ],
      [],
      [],
      [],
    );
    expect(held.stores.find((x) => x.id === "Blinkit/CC")).toMatchObject({
      room: 488,
      availableTotal: 0,
      lines: [{ status: "Expiry hold", available: null }],
    });
  });
  it("counts shared PIN observations once and identifies repeat outages", () => {
    const lines = [0, 5, 0].flatMap((qty, i) =>
      ["122001", "122002"].map((pin) => ({
        sku: "OATS",
        store: "DL1",
        pin,
        qty,
        status: qty ? "IN_STOCK" : "OOS",
        observed: new Date(Date.parse(at) + i * 1000).toISOString(),
      })),
    );
    const feed = { platform: "Blinkit", payload: { status: "Success", lines } } as Parameters<
      typeof storeReport
    >[1][number];
    const result = storeReport([], [feed], [], []);
    expect(result.stores).toHaveLength(1);
    expect(result.stores[0]).toMatchObject({
      recurring: 1,
      inferred: ["122001", "122002"],
      lines: [{ episodes: 2, observations: 3, available: 0, confidence: "LOW" }],
    });
    expect(result.priorities).toHaveLength(0);
  });
  it("isolates tenants and enforces roles", async () => {
    const other = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "otherstores@example.com",
        name: "Other Test",
        brandName: "Other Test",
        password: "Password123!",
      })
      .expect(201);
    expect((await get("", "Bearer " + other.body.token)).body.stores).toHaveLength(0);
    for (const role of ["ops", "agency_buyer"]) {
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", auth)
        .send({ email: role + "39@example.com", role })
        .expect(201);
      const member = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: "Role QA", password: "Password123!" })
        .expect(201);
      const token = "Bearer " + member.body.token;
      const view = await get("", token).expect(role === "ops" ? 200 : 403);
      if (role === "ops") expect(view.body.canWrite).toBe(false);
      await get("/export?type=transfers", token).expect(role === "ops" ? 200 : 403);
      await post({ kind: "profile", value: profile("ZZ"), revision: 0 }, token).expect(403);
    }
  });

  it("exposes PLAN 39 summary, many-to-many PIN coverage, uncertainty flags, imbalances, forecasts, performance & CSV exports", async () => {
    const result = await read();
    // 1. Summary KPIs
    expect(result.summary.totalStores).toBe(5);
    expect(result.summary.openVerifiedStores).toBe(4);
    expect(result.summary.unverifiedStores).toBe(1);
    expect(result.summary.overlapPinCount).toBeGreaterThanOrEqual(2);
    expect(result.summary.totalInboundUnits).toBeGreaterThanOrEqual(10);

    // 2. Many-to-many PIN coverage lookup
    const pin122001 = result.pinCoverage.find((p) => p.pin === "122001");
    expect(pin122001).toBeDefined();
    expect(pin122001!.isManyToMany).toBe(true);
    expect(pin122001!.verifiedCount).toBe(4);
    expect(pin122001!.declaredCount).toBe(1);

    // 3. Explicit uncertainty & forecast range bounds
    const unverified = result.stores.find((s) => s.id === "Blinkit/DD")!;
    expect(unverified.uncertaintyReasons.some((r) => /not yet verified|unverified/i.test(r))).toBe(true);
    const aaLine = result.stores.find((s) => s.id === "Blinkit/AA")!.lines[0];
    expect(aaLine.forecast).toBe(70);
    expect(aaLine.forecast14d).toBe(140);
    expect(aaLine.forecast30d).toBe(300);
    expect(aaLine.forecast7dLow).toBeLessThanOrEqual(aaLine.forecast!);
    expect(aaLine.forecast7dHigh).toBeGreaterThanOrEqual(aaLine.forecast!);
    expect(aaLine.expiryStatus).toBe("CRITICAL_7D");

    // 4. Lifecycle transitions on CC (opened -> closed -> reopened)
    const cc = result.stores.find((s) => s.id === "Blinkit/CC")!;
    expect(cc.lastLifecycleAction).toBe("REOPENED");
    expect(cc.openedAt).toBeTruthy();
    expect(cc.closedAt).toBeNull();
    expect(cc.lines[0].status).toBe("Stale");
    expect(cc.room).toBeNull();

    // 5. Performance summary (best / worst)
    expect(result.performance.bestStores.length).toBeGreaterThan(0);
    expect(result.performance.worstStores.length).toBeGreaterThan(0);

    // 6. Enriched priorities metadata
    expect(result.priorities.length).toBeGreaterThan(0);
    expect(["CRITICAL", "HIGH", "MEDIUM", "LOW"]).toContain(result.priorities[0].priorityLevel);
    expect(result.priorities[0].urgencyScore).toBeGreaterThanOrEqual(0);
    expect(result.priorities[0].priorityReason).toBeTruthy();

    // 7. Formula-safe CSV exports for network, inventory, and transfers
    for (const exportType of ["network", "inventory", "transfers"] as const) {
      const csvRes = await get(`/export?type=${exportType}`).expect(200);
      expect(csvRes.headers["content-type"]).toContain("text/csv");
      expect(csvRes.text.split("\n").length).toBeGreaterThan(1);
    }
  });
});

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
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { formats, report, append, type MarketEvent } from "../src/modules/profitability/market";
describe("Plan 08 market", () => {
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
        email: "marketqa@test.in",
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

  const hour = 3600000;
  const now = Date.now(),
    ago = (h: number) => new Date(now - h * hour).toISOString();
  const place = "Minutes,Pune,411001,FC1,S7";
  const shelf = (h: number, units: string) =>
    [ago(h), place, "own,A,P1,Food", units, "4,100,125,500,g,Item,2,yes,4.1,22"].join(",");
  const rival = [ago(1), place, "rival,B,P2,Food,15,,45,50,250,g,Other,1,no,4.3,10"].join(",");
  const ads = ago(1) + "," + place + ",CAMP,coffee,500,200,1000,30,4,400,150,250";
  const read = async () => (await get("market").expect(200)).body;
  const data = (kind: keyof typeof formats, csv: string) => ({
    kind,
    csv: formats[kind] + "\n" + csv,
  });
  const save = async (input: object, status = 201) => {
    const rev = (await read()).revision;
    const res = await post("market").send({
      data: input,
      revision: rev,
      source: "QA exporter",
      authorized: true,
    });
    if (res.status !== status) throw Error(JSON.stringify(res.body));
    return res.body;
  };
  const secret = "test-campaign-secret-long-enough-for-a-signed-feed";
  function send(payload: object, code = 201) {
    const content = JSON.stringify(payload),
      timestamp = String(Date.now());
    const signature = createHmac("sha256", secret)
      .update(org + "\n" + timestamp + "\n" + content)
      .digest("hex");
    return request(app.getHttpServer())
      .post("/api/market-feed")
      .send({ organizationId: org, timestamp, content, signature })
      .expect(code);
  }
  it("does not extrapolate missing days or manufacture availability", () => {
    const events = append([], data("shelf", shelf(72, "0") + "\n" + shelf(30, "5")), {
      organizationId: "a",
      actor: "qa",
      authorId: "u",
      source: "X",
      signed: false,
    });
    const p = report(events, now).products[0];
    expect(p).toMatchObject({
      hours: 48,
      outHours: 24,
      availability: 50,
      stock: null,
      fresh: false,
      loss: 40000,
    });
    expect(report([], now).geography).toHaveLength(0);
  });
  it("rejects duplicate and invalid batches atomically, compares per-unit prices and exposes provenance", async () => {
    await save(data("shelf", shelf(4, "2") + "\n" + shelf(4, "2")), 400);
    await save(data("shelf", shelf(-2, "0")), 400);
    expect((await read()).revision).toBe(0);
    await save(data("shelf", [shelf(4, "4"), shelf(2, "0"), rival].join("\n")));
    const d = await read();
    expect(d.products.find((x: any) => x.product === "P1")).toMatchObject({
      availability: expect.any(Number),
      reliability: "Workspace declared",
      source: "QA exporter",
      stock: 0,
      discount: 20,
      suggested: 16,
    });
    expect(d.comparisons[0]).toMatchObject({ unitDelta: 11.11, ownStock: 0, rivalStock: 15 });
    expect(d.geography[0].available).toBe(0);
    expect(d.alerts.some((a: any) => a.type === "Availability gap")).toBe(true);
    await post("market")
      .send({ revision: 0, authorized: true, source: "QA", data: data("shelf", rival) })
      .expect(409);
  });
  it("separates paid and organic snapshots and rejects duplicate rank positions", async () => {
    const q = ago(0.5) + "," + place + ",coffee,";
    await save(data("search", q + "P1,organic,1,5\n" + q + "P2,organic,1,5"), 400);
    await save(
      data("search", q + "P1,organic,1,5\n" + q + "P2,organic,2,5\n" + q + "P2,sponsored,1,2"),
    );
    const d = await read();
    expect(d.visibility.map((x: any) => x.share).sort()).toEqual([0, 20]);
  });
  it("requires provider confirmation and non-overlapping evidence before crediting savings", async () => {
    process.env.MARKET_FEEDS_JSON = JSON.stringify({ [org]: { source: "Partner", secret } });
    await request(app.getHttpServer()).post("/api/market-feed").send({}).expect(401);
    await send(data("ads", ads));
    await send(data("ads", ads), 400);
    const d = await read();
    expect(d.campaigns[0]).toMatchObject({
      profit: -5000,
      pacing: 40,
      paid: 40000,
      organic: 15000,
      recommendation: "Review stockout",
    });
    const a = {
      kind: "request",
      action: "PAUSE",
      reason: "No stock",
      target: d.campaigns[0].target,
    };
    const id = (await save(a)).ids[0];
    await save(a, 400);
    expect((await send({ kind: "pending" })).body.pending[0].request).toBe(id);
    const pause = {
      kind: "receipt",
      request: id,
      state: "PAUSED",
      at: new Date().toISOString(),
      ref: "ACK-1",
    };
    await save(pause, 400);
    await send(pause);
    expect((await read()).audit[0].saved).toBeNull();
    const end = new Date().toISOString();
    const evidence = {
      kind: "saving",
      ref: "STMT-1",
      request: id,
      at: end,
      from: pause.at,
      to: end,
      baseline: "50",
      actual: "12.34",
    };
    await send(evidence);
    await send({ ...evidence, ref: "STMT-2" }, 400);
    expect((await read()).audit[0].saved).toBe(3766);
    const resume = (await save({ ...a, action: "RESUME" })).ids[0];
    await send({
      ...pause,
      request: resume,
      state: "ACTIVE",
      ref: "ACK-2",
      at: new Date().toISOString(),
    });
    expect((await read()).campaigns[0].status).toBe("ACTIVE");
    expect((await get("profitability/ad-guardrails")).body.summary.cumulativeSavedInr).toBe(37.66);
    delete process.env.MARKET_FEEDS_JSON;
  });
  it("maps scoped observations, estimates profitable stock gaps and expires stale data", () => {
    const ctx = {
      organizationId: org,
      actor: "test",
      authorId: "tester",
      source: "authorised file",
      signed: false,
    };
    const events = append(
      [],
      data("shelf", [shelf(50, "8"), shelf(26, "4"), shelf(2, "0"), rival].join("\n")),
      ctx,
    );
    for (const [kind, line] of [
      ["geo", ago(1) + ",Minutes,Pune,411001,FC1,18.52,73.85"],
      ["economics", ago(1) + "," + place + ",80.50,60"],
      ["promotion", ago(0.5) + "," + place + ",P2,Weekend offer," + ago(-12)],
    ] as const)
      events.push(...append(events, data(kind, line), ctx));
    const d = report(events, now);
    expect(d.coverage[0]).toMatchObject({
      known: 2,
      inStock: 1,
      latitude: 18.52,
      longitude: 73.85,
    });
    expect(d.growth[0]).toMatchObject({
      days: 3,
      demand: 28,
      units: 28,
      margin: 2050,
      contribution: 57400,
      action: "Restore availability",
    });
    expect(d.benchmarks[0].rival).toMatchObject({ items: 1, available: 100, discount: 10 });
    expect(d.offers[0].active).toBe(true);
    const stale = report(events, now + 25 * hour);
    expect(stale.growth).toHaveLength(0);
    expect(stale.coverage[0].known).toBe(0);
    expect(stale.health.every((x) => !x.fresh)).toBe(true);
    expect(stale.offers[0].active).toBe(false);
    expect(() =>
      append(events, data("geo", ago(0) + ",Minutes,Pune,411001,FC1,91,75"), ctx),
    ).toThrow();
    const unserved = report(append([], data("shelf", rival), ctx), now);
    expect(unserved.growth[0]).toMatchObject({
      action: "Investigate marketplace",
      demand: null,
      contribution: null,
      stock: null,
    });
  });

  it("checks provider scope and expiry and attributes holdout sales against matched spend", async () => {
    const config = {
      secret,
      source: "Panel",
      licenseRef: "licensed-14",
      platforms: ["Minutes"],
      expiresAt: ago(-48),
    };
    const configure = (expiresAt: string) =>
      (process.env.MARKET_FEEDS_JSON = JSON.stringify({ [org]: { ...config, expiresAt } }));
    try {
      const payload = data("ads", ads.replace("CAMP", "STUDY14"));
      configure(ago(1));
      await send(payload, 401);
      configure(ago(-48));
      await send(data("ads", payload.csv.split("\n")[1].replace("Minutes", "Blinkit")), 400);
      await send(payload);
      const line = ago(1) + "," + place + ",STUDY14,TRIAL,100,50,500,300";
      await send(data("lift", line.replace(",50,", ",0,")), 400);
      await send(data("lift", line));
      await send(data("lift", line), 400);
      const d = await read();
      expect(d.studies[0]).toMatchObject({
        baseline: 60000,
        incremental: -10000,
        spend: 20000,
        iroas: -0.5,
      });
      expect(d.license.reference).toBe(config.licenseRef);
      expect(JSON.stringify(d)).not.toContain(secret);
      expect(d.campaigns.find((x: any) => x.campaign === "STUDY14")).toMatchObject({
        flaggedSpend: 20000,
        marginPct: -12.5,
        headroom: 30000,
      });
    } finally {
      delete process.env.MARKET_FEEDS_JSON;
    }
  });

  it("fails closed on missing telemetry and invalid signed observations", async () => {
    const provider = process.env.PINCODE_TELEMETRY_API_URL;
    delete process.env.PINCODE_TELEMETRY_API_URL;
    try {
      await post("simulator/pincode-monitors")
        .send({
          platform: "Minutes",
          city: "Pune",
          pinCode: "411001",
          internalSku: "S7",
          dailyRunRate: 2,
        })
        .expect(201);
      await post("simulator/pincode-monitors/poll").send({ liveProbe: false }).expect(400);
      await post("simulator/pincode-monitors/poll").send({ liveProbe: true }).expect(400);
      expect(await db.findMany("darkStoreStocks", { organizationId: org })).toHaveLength(0);
      process.env.MARKET_FEEDS_JSON = JSON.stringify({ [org]: { source: "Provider", secret } });
      await request(app.getHttpServer())
        .post("/api/market-feed")
        .send({
          organizationId: org,
          timestamp: String(Date.now()),
          content: "{}",
          signature: "0".repeat(64),
        })
        .expect(401);
    } finally {
      if (provider) process.env.PINCODE_TELEMETRY_API_URL = provider;
      delete process.env.MARKET_FEEDS_JSON;
    }
  });

 it("checks seller permission as of the observed timestamp",()=>{
 const ctx={organizationId:org,actor:"Test",authorId:"seller",signed:false,source:"test"};
 const products=append([],data("shelf",shelf(6,"4")),ctx);
 const seller=[ago(5)+","+place+",P1,T1,approved,D1",ago(4)+","+place+",P1,T1,observed,D2",ago(3)+","+place+",P1,T1,revoked,D3"];
 const events=[...products,...append(products,data("seller",seller.join("\n")),ctx)];
 expect(report(events).sellers[0].status).toBe("Approved");
 events.push(...append(events,data("seller",ago(1)+","+place+",P1,T1,observed,D4"),ctx));
 expect(report(events).sellers[0].status).toBe("Revoked");
 expect(report(events).alerts.some(x=>x.type==="Check seller")).toBe(true);
 });
});

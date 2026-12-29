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
import { MarketplaceController } from "../src/modules/connectors/marketplace.controller";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { platforms } from "../src/modules/connectors/marketplace";
import { defaults, istDay } from "../src/modules/connectors/coverage";
describe("Automated marketplace collection", () => {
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
        email: "feed46qa@test.in",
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
  const path = "/api/connectors/marketplace/collection";
  const post = (data: object, token = auth) =>
    request(app.getHttpServer())
      .post(path)
      .set("Authorization", token)
      .send({ platform: "Blinkit", ...data });
  const read = async () =>
    (await request(app.getHttpServer()).get(path).set("Authorization", auth).expect(200)).body;
  const platform = "Blinkit";
  const base = {
    platform,
    city: "Delhi",
    pinCode: "110001",
    skuCode: "OATS",
    brandName: "Review QA",
    isOwnBrand: true,
    productTitle: "Classic oats",
    mrpInr: 120,
    sellingPriceInr: 92,
    observedAt: new Date(Date.now() - 60000).toISOString(),
  };
  const rank = { ...base, keyword: "oats", slotPosition: 1, organicRank: 1 };
  const price = { ...base, packSizeValue: 500, packSizeUnit: "g" };
  const ad = {
    city: "Delhi",
    date: istDay(Date.now()),
    sku: "OATS",
    campaign: "Spring",
    spend: 12.15,
    total_sales: 53,
    orders: 3,
  };
  const source = (name: string) => ({
    url: "https://partner.invalid/" + name,
    token: "private-key",
  });
  const sync = { action: "sync", stream: "shelf" };
  const get = async () =>
    (await read()).markets.find((m: { platform: string }) => m.platform === platform);
  const f = () => ({ organizationId: org });
  beforeEach(() => {
    process.env.MARKETPLACE_FEEDS_JSON = "{}";
    process.env.MARKETPLACE_GROWTH_FEEDS_JSON = JSON.stringify({
      [org]: { Blinkit: { shelf: source("shelf"), ads: source("ads") } },
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.MARKETPLACE_GROWTH_FEEDS_JSON;
    delete process.env.MARKETPLACE_FEEDS_JSON;
  });
  it("blocks expired credentials before network access and exposes only renewal metadata", async () => {
    const prev = process.env.MARKETPLACE_GROWTH_FEEDS_JSON;
    const spy = jest.spyOn(global, "fetch").mockRejectedValue(new Error("Unexpected request"));
    try {
      const config = {
        url: "https://seller.invalid/secret",
        token: "never-expose",
        provider: "Licensed provider",
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      };
      process.env.MARKETPLACE_GROWTH_FEEDS_JSON = JSON.stringify({
        [org]: { Blinkit: { shelf: config } },
      });
      const report = await read(),
        market = report.markets.find((m: any) => m.platform === "Blinkit");
      expect(market.sources.find((s: any) => s.stream === "shelf")).toMatchObject({
        credential: "Expired",
        connected: false,
        nextAt: null,
      });
      expect(market.quality.issues.some((i: any) => i.key === "access-shelf")).toBe(true);
      expect(JSON.stringify(report)).not.toMatch(/never-expose|seller\.invalid/);
      await post({ action: "sync", stream: "shelf" }).expect(400);
      expect(spy).not.toHaveBeenCalled();
      config.expiresAt = new Date(Date.now() + 86400000).toISOString();
      process.env.MARKETPLACE_GROWTH_FEEDS_JSON = JSON.stringify({
        [org]: { Blinkit: { shelf: config } },
      });
      expect(
        (await read()).markets
          .find((m: any) => m.platform === "Blinkit")
          .sources.find((s: any) => s.stream === "shelf"),
      ).toMatchObject({ credential: "Renew soon", connected: true });
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env.MARKETPLACE_GROWTH_FEEDS_JSON;
      else process.env.MARKETPLACE_GROWTH_FEEDS_JSON = prev;
    }
  });
  it("validates dimensions and duplicate targets, prevents lost updates and leaves unconfigured coverage unscored", async () => {
    const m = await get();
    expect(m.byKind.every((k: { meets: boolean | null }) => k.meets === null)).toBe(true);
    const rules = (rows: string) => ({
      action: "rules",
      revision: m.revision,
      rules: { ...defaults, csv: defaults.csv + "\n" + rows },
    });
    for (const invalid of [
      "stock,OATS,,,",
      "ads,OATS,,110001,",
      "price,A,,000000,",
      "rank,Oats,Delhi,,\nrank,oats,Delhi,,",
    ])
      await post(rules(invalid)).expect(400);
    await post(
      rules("rank,oats,Delhi,110001,\nprice,OATS,Delhi,,\nads,OATS,Delhi,,\nstock,OATS,,110002,"),
    ).expect(201);
    await post(rules("price,OLD,,,")).expect(409);
    expect((await get()).gaps).toBe(4);
    await post({ ...sync, platform: "Zepto" }).expect(400);
  });
  it("collects paginated shelf and daily ads once per interval, masks secrets and rolls up coverage", async () => {
    const owner = (await db.findOne("organizations", { id: org }))!.ownerUserId;
    process.env.MARKETPLACE_GROWTH_FEEDS_JSON = JSON.stringify({
      [org]: {
        Blinkit: {
          shelf: { ...source("shelf"), minutes: 60, owner },
          ads: { ...source("ads"), minutes: 1440, owner },
        },
      },
    });
    const mock = jest.spyOn(global, "fetch").mockImplementation(async (url) => {
      const u = new URL(String(url));
      return Response.json(
        u.pathname === "/ads"
          ? { platform, rows: [ad] }
          : u.searchParams.get("cursor") === "page-two"
            ? { platform, priceObservations: [price], cursor: "secret-cursor" }
            : { platform, rankObservations: [rank], cursor: "page-two", hasMore: true },
      );
    });
    const worker = app.get(MarketplaceController);
    await Promise.all([worker.tick(), worker.tick()]);
    await worker.tick();
    const m = await get();
    expect(mock).toHaveBeenCalledTimes(3);
    expect(m.history.slice(0, 2).map((r: { action: string }) => r.action)).toEqual([
      "Success",
      "Success",
    ]);
    expect(m.gaps).toBe(1);
    expect(m.checks).toEqual([
      expect.objectContaining({ expected: 4, gaps: 1, below: true, failed: 0 }),
    ]);
    expect(m.rows.filter((r: { status: string }) => r.status === "Missing")[0].pin).toBe("110002");
    expect(JSON.stringify(m)).not.toMatch(/private-key|secret-cursor|partner.invalid/);
    expect(await db.count("growthPriceObservations", f())).toBe(1);
    expect(await db.findOne("growthAdRecords", f())).toMatchObject({
      sourceKind: "AUTHORIZED_FEED",
      spendPaise: 1215,
      totalSalesPaise: 5300,
      orders: 3,
    });
    const overview = await request(app.getHttpServer())
      .get("/api/growth/overview")
      .set("Authorization", auth)
      .expect(200);
    expect(overview.body.dataHealth).toMatchObject({ gaps: 1, expected: 4, failed: 0 });
  });
  it("acknowledges a coverage incident once and rechecks it without manufacturing recovery", async () => {
    const market = await get();
    expect(market.quality.state).toBe("Critical");
    expect(market.quality.issues).toEqual([
      expect.objectContaining({ key: "coverage-stock", severity: "Critical" }),
    ]);
    const input = {
      action: "acknowledge",
      signature: market.quality.signature,
      revision: market.revision,
      key: "coverage-stock",
      note: "Requested an inventory export",
    };
    await post({ ...input, note: " " }).expect(400);
    const results = await Promise.all([post(input), post(input)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const current = await get();
    expect(current.quality.issues[0].acknowledged.note).toBe(input.note);
    await post({
      action: "verify",
      signature: current.quality.signature,
      revision: current.revision,
    }).expect(201);
    const report = await get();
    expect(report.quality.issues[0].opened).toBe(market.quality.issues[0].opened);
    expect(report.quality.archive).toHaveLength(0);
    expect(report.gaps).toBe(1);
  });
  it("rejects conflicting runs, invalid second pages and future timestamps without losing the checkpoint", async () => {
    const last = (await get()).sources[1].lastSuccess;
    const mock = jest
      .spyOn(global, "fetch")
      .mockImplementationOnce(async () => {
        await new Promise((r) => setTimeout(r, 180));
        return Response.json({
          platform,
          rankObservations: [{ ...rank, keyword: "bad" }],
          hasMore: true,
          cursor: "next",
        });
      })
      .mockResolvedValueOnce(Response.json({ platform: "Zepto", priceObservations: [price] }))
      .mockResolvedValueOnce(
        Response.json({
          platform,
          priceObservations: [
            { ...price, observedAt: new Date(Date.now() + 600000).toISOString() },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          platform,
          rankObservations: [rank],
          priceObservations: [price],
          cursor: "finished",
        }),
      );
    const rs = await Promise.all([post(sync), post(sync)]);
    expect(rs.map((r) => r.status).sort()).toEqual([400, 409]);
    await post(sync).expect(400);
    expect((await get()).sources[1]).toMatchObject({
      lastSuccess: last,
      failures: 2,
      outcome: "Failed",
    });
    await post(sync).expect(201);
    expect(String(mock.mock.calls[3][0])).toContain("cursor=secret-cursor");
    expect(await db.count("growthRankObservations", f())).toBe(1);
    expect(await db.count("growthPriceObservations", f())).toBe(1);
  });
  it("retains stale evidence, pauses schedules and honours retry-after", async () => {
    const m = await get();
    await post({
      action: "rules",
      revision: m.revision,
      rules: { ...m.policy, csv: m.policy.csv + "\nprice,OLD,,110001," },
    }).expect(201);
    const mock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          platform,
          priceObservations: [{ ...price, skuCode: "OLD", observedAt: "2021-01-01T01:00:00.000Z" }],
        }),
      )
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "60" } }));
    await post(sync).expect(201);
    expect((await get()).rows).toEqual(
      expect.arrayContaining([expect.objectContaining({ subject: "OLD", status: "Stale" })]),
    );
    await post({
      ...sync,
      action: "schedule",
      enabled: false,
      minutes: 5,
      revision: m.revision + 1,
    }).expect(201);
    expect((await get()).sources[1].enabled).toBe(false);
    await post(sync).expect(503);
    await post(sync).expect(503);
    expect(mock).toHaveBeenCalledTimes(2);
    expect((await get()).sources[1].retryAt).toBeGreaterThan(Date.now());
  });
  it("keeps restricted roles read-only or excluded", async () => {
    for (const role of ["ops", "agency_buyer"]) {
      const invite = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", auth)
        .send({ email: role + "-health@test.in", role })
        .expect(201);
      const res = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: invite.body.invite.token, name: "QA Member", password: "Password123!" })
        .expect(201);
      const token = "Bearer " + res.body.token;
      const view = await request(app.getHttpServer())
        .get(path)
        .set("Authorization", token)
        .expect(role === "ops" ? 200 : 403);
      if (role === "ops") {
        expect(view.body.canWrite).toBe(false);
        const member = await db.findOne("users", { email: role + "-health@test.in" });
        const profile = {
          kind: "policy",
          users: [member!.id],
          department: "Supply",
          profile: "Health",
          read: ["connectors", "connectors/marketplace", "skus", "operations", "growth"],
          write: [],
          approve: false,
          reset: false,
        };
        await request(app.getHttpServer())
          .post("/api/enterprise")
          .set("Authorization", auth)
          .send(profile)
          .expect(201);
        await request(app.getHttpServer()).get(path).set("Authorization", token).expect(403);
        profile.read.push("growth/ads");
        await request(app.getHttpServer())
          .post("/api/enterprise")
          .set("Authorization", auth)
          .send(profile)
          .expect(201);
        await request(app.getHttpServer()).get(path).set("Authorization", token).expect(200);
      }
      await post(sync, token).expect(403);
      await post({ action: "verify", signature: "1".repeat(64), revision: 0 }, token).expect(403);
    }
  });
  it("keeps a second tenant isolated and collects five shelf feeds and four ad feeds only for its current owner", async () => {
    const second = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Second Account",
        brandName: "Other tenant",
        role: "brand",
        email: "tenant46@example.com",
        password: "Password123!",
      })
      .expect(201);
    const token = "Bearer " + second.body.token;
    const id = second.body.activeOrganization.id;
    const owner = (await db.findOne("organizations", { id }))!.ownerUserId;
    const worker = app.get(MarketplaceController);
    const configure = (owner: string) => {
      const feed = (name: string) => ({ ...source(name), minutes: 30, owner });
      process.env.MARKETPLACE_GROWTH_FEEDS_JSON = JSON.stringify({
        [id]: Object.fromEntries(
          platforms.map((p) => [p, { shelf: feed("shelf"), ads: feed("ads") }]),
        ),
      });
    };
    const mock = jest.spyOn(global, "fetch").mockImplementation(async (url) => {
      const u = new URL(String(url));
      const platform = u.searchParams.get("platform");
      return Response.json(
        u.pathname === "/ads"
          ? { platform, rows: [ad] }
          : {
              platform,
              rankObservations: [{ ...rank, platform }],
              priceObservations: [{ ...price, platform }],
            },
      );
    });
    configure("different-owner");
    await worker.tick();
    await post(sync, token).expect(400);
    expect(mock).not.toHaveBeenCalled();
    configure(owner);
    await post(sync).expect(400);
    await worker.tick();
    await worker.tick();
    expect(mock).toHaveBeenCalledTimes(9);
    const f = { organizationId: id };
    expect(await db.count("growthAdRecords", f)).toBe(4);
    expect(await db.count("growthRankObservations", f)).toBe(5);
    expect(await db.count("growthPriceObservations", f)).toBe(5);
    const report = await request(app.getHttpServer())
      .get(path)
      .set("Authorization", token)
      .expect(200);
    for (const market of report.body.markets) {
      expect(market.rows).toEqual([]);
      expect(
        market.sources.every(
          (s: { stream: string; outcome: string }) =>
            s.stream === "stock" || s.outcome === "Success",
        ),
      ).toBe(true);
    }
  });
});

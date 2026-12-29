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
import { header, platforms } from "../src/modules/connectors/marketplace";
describe("Marketplace data", () => {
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
        email: "feed37qa@test.in",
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
  const path = "/api/connectors/marketplace";
  const post = (data: object, token = auth) =>
    request(app.getHttpServer())
      .post(path)
      .set("Authorization", token)
      .send({ platform: "Blinkit", ...data });
  const read = async () =>
    (await request(app.getHttpServer()).get(path).set("Authorization", auth).expect(200)).body;
  const at = new Date(Date.now() - 100000).toISOString();
  const line = (fields: Record<string, string | undefined> = {}) => ({
    listing: "A1",
    ean: "4006381333931",
    pack: "1kg",
    variant: "Classic",
    title: "Oats",
    pin: "122001",
    store: "DL1",
    status: "OOS",
    qty: "0",
    eta: "35",
    price: "40.25",
    mrp: "50",
    observed: at,
    po: "",
    units: "",
    cost: "",
    days: "",
    ...fields,
  });
  const csv = (fields: Record<string, string | undefined> = {}) =>
    header + "\n" + Object.values(line(fields)).join(",");
  it("validates five platforms and writes a stock transition and PO only once under concurrent replay", async () => {
    await db.insertOne("skus", {
      organizationId: org,
      id: "feed37sku",
      internalSku: "OATS",
      title: "Classic Oats 1kg",
      mrp: 50,
      baseCogs: 10,
      ean13Barcode: "4006381333931",
      hsnCode: "1234",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 100,
      platformMappings: [],
      createdAt: at,
      updatedAt: at,
    });
    await db.insertOne("pinCodeMonitors", {
      organizationId: org,
      id: "feed37pin",
      platform: "Blinkit",
      internalSku: "OATS",
      pinCode: "122001",
      city: "Delhi",
      darkStoreCode: "DL1",
      dailyRunRate: 3,
      safetyStockDays: 5,
      dailyAdSpendInr: 50,
      enabled: true,
      createdAt: at,
    });
    const payload = {
      kind: "csv",
      csv: csv({ po: "P37", units: "10", cost: "30.25", days: "30" }),
    };
    const result = await Promise.all([post(payload).expect(201), post(payload).expect(201)]);
    expect(result.map((x) => x.body.orders).sort()).toEqual([0, 1]);
    expect(await db.count("poRecords", { organizationId: org })).toBe(1);
    expect((await db.findOne("pinCodeMonitors", { id: "feed37pin" }))?.lastStatus).toBe("OOS");
    expect((await db.findOne("darkStoreStocks", { organizationId: org }))?.onHandUnits).toBe(0);
    for (const platform of platforms.slice(1))
      await post({ kind: "csv", csv: csv(), platform }).expect(201);
    const d = await read();
    expect(d.rows).toHaveLength(5);
    expect(d.rows[0].price).toBe(4025);
    expect(JSON.stringify(d)).not.toContain("baseCogs");
  });
  it("compares matched inventory, conflicting prices and missing evidence without modifying imports", async () => {
    const before = await read();
    const compare = (csv: string) =>
      request(app.getHttpServer())
        .post(path + "/collection/compare")
        .set("Authorization", auth)
        .send({ platform: "Blinkit", csv });
    const result = await compare(csv({ pack: "1000 g" })).expect(201);
    expect(result.body.rows[0]).toMatchObject({ outcome: "Matched" });
    expect((await compare(csv({ price: "41" }))).body.rows[0]).toMatchObject({
      outcome: "Mismatch",
      different: ["price"],
    });
    expect((await compare(csv({ store: "TEST2" }))).body.rows[0].outcome).toBe("Missing");
    expect((await read()).rows).toEqual(before.rows);
  });
  it("preserves data on conflicting stock, EAN checksum, future time and altered PO", async () => {
    for (const fields of [
      { qty: "5" },
      { ean: "4006381333932" },
      { observed: new Date(Date.now() + 300000).toISOString() },
      { qty: "5", status: "IN_STOCK" },
      { po: "P37", units: "5", cost: "30", days: "30", observed: new Date().toISOString() },
    ])
      await post({ kind: "csv", csv: csv(fields) }).expect(400);
    expect(
      (await read()).runs.filter((r: { status: string }) => r.status === "Failed"),
    ).toHaveLength(5);
    expect((await db.findOne("pinCodeMonitors", { id: "feed37pin" }))?.lastStatus).toBe("OOS");
  });
  it("queues unknown variants, isolates tenants, binds the platform listing and replays once", async () => {
    const pending = {
      kind: "csv",
      csv: csv({ listing: "Q2", variant: "Original", ean: "", pin: "122002", store: "DL2" }),
    };
    await post(pending).expect(201);
    await post(pending).expect(201);
    const reviews = (await read()).review;
    expect(reviews).toHaveLength(1);
    const id = reviews[0].id;
    const second = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Other QA",
        brandName: "Other Feed",
        role: "brand",
        email: "otherfeed@example.com",
        password: "Password123!",
      })
      .expect(201);
    await post({ kind: "replay", id }, "Bearer " + second.body.token).expect(400);
    await post({ kind: "replay", id }).expect(400);
    await post({ kind: "map", id, listing: "Q2", sku: "feed37sku" }).expect(201);
    await post({ kind: "replay", id }).expect(201);
    await post({ kind: "replay", id }).expect(400);
    expect((await read()).review).toHaveLength(0);
  });
  it("retries transient outages, checkpoints only on success, respects rate limits and masks grants", async () => {
    process.env.MARKETPLACE_FEEDS_JSON = JSON.stringify({
      [org]: {
        Zepto: { kind: "partner", url: "https://example.invalid/feed", token: "private-token" },
      },
    });
    const stub = jest.spyOn(global, "fetch").mockRejectedValue(new Error("offline"));
    try {
      stub.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(
        Response.json({
          platform: "Zepto",
          cursor: "cursor1",
          rows: [
            line({
              listing: "P2",
              pin: "122003",
              observed: new Date(Date.now() - 2 * 86400000).toISOString(),
            }),
          ],
        }),
      );
      const sync = () => post({ kind: "pull", platform: "Zepto" });
      await sync().expect(201);
      expect(stub).toHaveBeenCalledTimes(2);
      await sync().expect(503);
      expect(stub).toHaveBeenCalledTimes(5);
      expect(String(stub.mock.calls[4][0])).toContain("cursor=cursor1");
      stub.mockResolvedValueOnce(
        new Response("", { status: 429, headers: { "retry-after": "120" } }),
      );
      await sync().expect(503);
      await sync().expect(503);
      expect(stub).toHaveBeenCalledTimes(6);
      const d = await read();
      expect(d.rows.find((r: { listing: string }) => r.listing === "P2").status).toBe("UNKNOWN");
      expect(JSON.stringify(d)).not.toMatch(/cursor1|private-token/);
    } finally {
      stub.mockRestore();
      delete process.env.MARKETPLACE_FEEDS_JSON;
    }
  });
  it("reads platform Sheets without exposing the refresh token", async () => {
    process.env.ORDER_SHEETS_JSON = JSON.stringify({
      [org]: { sheetId: "sheet", refreshToken: "secret", clientId: "test", clientSecret: "test" },
    });
    const stub = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(Response.json({ access_token: "token" }))
      .mockResolvedValueOnce(
        Response.json({
          values: [
            header.split(","),
            Object.values(line({ listing: "S1", pin: "122005", store: "DL5" })).slice(0, 13),
          ],
        }),
      );
    try {
      await post({ kind: "sheet", platform: "Minutes" }).expect(201);
      expect(String(stub.mock.calls[1][0])).toContain("Minutes!A1:Q502");
    } finally {
      stub.mockRestore();
      delete process.env.ORDER_SHEETS_JSON;
    }
  });
  it("prevents substring matches and disallows changes by operations staff", async () => {
    await post({
      kind: "csv",
      csv: csv({ listing: "BADPACK", pack: "1g", variant: "lassic" }),
    }).expect(201);
    expect((await read()).review[0].items[0].listing).toBe("BADPACK");
    for (const role of ["agency_buyer", "ops"]) {
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", auth)
        .send({ email: role + "-feed@test.in", role })
        .expect(201);
      const res = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: "Feed User", password: "Password123!" })
        .expect(201);
      const token = "Bearer " + res.body.token;
      const view = await request(app.getHttpServer())
        .get(path)
        .set("Authorization", token)
        .expect(role === "ops" ? 200 : 403);
      if (role === "ops") {
        expect(view.body.canWrite).toBe(false);
        expect(view.body.rows[0].cost).toBeUndefined();
      }
      await post({ kind: "csv", csv: csv() }, token).expect(403);
    }
  });
  it("schedules a single authorized pull and maps partner fields", async () => {
    const owner = (await db.findOne("organizations", { id: org }))!.ownerUserId;
    process.env.MARKETPLACE_FEEDS_JSON = JSON.stringify({
      [org]: {
        BigBasket: {
          kind: "api",
          url: "https://partner.invalid/",
          token: "unused",
          minutes: 15,
          owner,
          fields: { productId: "listing" },
          statuses: { unavailable: "OOS" },
        },
      },
    });
    const { listing, ...fields } = line({ pin: "122099", store: "S99", status: "unavailable" });
    const stub = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(
        Response.json({ platform: "BigBasket", rows: [{ ...fields, productId: listing }] }),
      );
    try {
      const worker = app.get(MarketplaceController);
      await Promise.all([worker.tick(), worker.tick()]);
      await worker.tick();
      expect(stub).toHaveBeenCalledTimes(1);
      expect((await read()).rows.find((r: { pin: string }) => r.pin === "122099").status).toBe(
        "OOS",
      );
    } finally {
      stub.mockRestore();
      delete process.env.MARKETPLACE_FEEDS_JSON;
    }
  });
  it("processes 500 rows, reports missing locations and rejects oversized batches", async () => {
    const lines = Array.from({ length: 500 }, (_, i) =>
      Object.values(line({ listing: "BULK", pin: String(200000 + i), store: "DC" + i })).join(","),
    );
    const report = (rows: string[]) =>
      post({ kind: "csv", supplier: true, platform: "Minutes", csv: [header, ...rows].join("\n") });
    await report(lines).expect(201);
    await report(lines.slice(0, 499)).expect(201);
    const view = await read();
    expect(view.runs[0].missing).toBe(1);
    expect(view.rows.filter((r: { listing: string }) => r.listing === "BULK")).toHaveLength(500);
    await report([...lines, lines[0]]).expect(400);
  });
  it("rejects an incompatible marketplace and never sends a token without a workspace grant", async () => {
    const stub = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(Response.json({ platform: "Zepto", rows: [line()] }));
    try {
      await post({ kind: "pull" }).expect(400);
      expect(stub).not.toHaveBeenCalled();
      process.env.MARKETPLACE_FEEDS_JSON = JSON.stringify({
        [org]: {
          Blinkit: { kind: "intelligence", url: "https://source.invalid/", token: "private-token" },
        },
      });
      await post({ kind: "pull" }).expect(400);
      expect(stub).toHaveBeenCalledTimes(1);
      expect(stub.mock.calls[0][1]?.redirect).toBe("error");
    } finally {
      stub.mockRestore();
      delete process.env.MARKETPLACE_FEEDS_JSON;
    }
  });
  it("keeps previous monitor evidence when the feed only knows listing availability", async () => {
    const time = new Date().toISOString();
    await post({
      kind: "csv",
      csv: csv({ observed: time, status: "DELISTED", qty: "", eta: "" }),
    }).expect(201);
    const view = await read();
    const row = view.rows.find(
      (r: { platform: string; listing: string }) => r.platform === "Blinkit" && r.listing === "A1",
    );
    expect(row.status).toBe("DELISTED");
    expect(row.qty).toBeUndefined();
    expect((await db.findOne("pinCodeMonitors", { id: "feed37pin" }))?.lastCheckedAt).toBe(at);
    await post({ kind: "csv", csv: csv() }).expect(201);
    expect(
      (await read()).rows.find(
        (r: { platform: string; listing: string }) =>
          r.platform === "Blinkit" && r.listing === "A1",
      ).observed,
    ).toBe(time);
  });
  it("collects authorized spreadsheet tabs on a schedule, avoids duplicate pulls and never returns secrets", async () => {
    const prev = process.env.ORDER_SHEETS_JSON;
    const owner = (await db.findOne("organizations", { id: org }))!.ownerUserId;
    const config = {
      owner,
      sheetId: "test",
      clientId: "test",
      refreshToken: "secret-sheet",
      clientSecret: "private",
      platforms: ["Instamart"],
      minutes: 10,
    };
    process.env.ORDER_SHEETS_JSON = JSON.stringify({ [org]: config });
    const spy = jest.spyOn(global, "fetch").mockImplementation(async (url) => {
      if (String(url).startsWith("https://oauth2.googleapis.com/"))
        return Response.json({ access_token: "temp" });
      expect(String(url)).toContain("Instamart!A1:Q502");
      return Response.json({
        values: [
          header.split(","),
          Object.values(line({ listing: "SHEET", observed: new Date().toISOString() })),
        ],
      });
    });
    try {
      const controller = app.get(MarketplaceController);
      await controller.tick();
      await controller.tick();
      const report = (
        await request(app.getHttpServer())
          .get(path + "/collection")
          .set("Authorization", auth)
          .expect(200)
      ).body;
      const s = report.markets
        .find((m: any) => m.platform === "Instamart")
        .sources.find((s: any) => s.stream === "stock");
      await post({ kind: "sheet", platform: "Minutes" }).expect(400);
      expect(spy.mock.calls.some(([url]) => String(url).includes("Minutes!"))).toBe(false);
      expect(s.provider).toBe("Seller spreadsheet");
      expect(s.lastAttempt).toBeTruthy();
      expect(s.performance.attempts).toBe(1);
      expect(s.outcome).not.toBe("Failed");
      expect(spy.mock.calls.filter(([url]) => String(url).includes("Instamart!")).length).toBe(1);
      expect(JSON.stringify(report)).not.toContain("secret-sheet");
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env.ORDER_SHEETS_JSON;
      else process.env.ORDER_SHEETS_JSON = prev;
    }
  });
  it("versions a closed seller reading once without mutating current inventory, POs or the source", async () => {
    const data = { listing: "HIST", store: "HIST1", pin: "122002" };
    const observed = new Date(Date.now() - 7200000).toISOString();
    const later = new Date(Date.now() - 3600000).toISOString();
    await post({ kind: "csv", csv: csv({ ...data, observed }) }).expect(201);
    const compare = async (at: string) =>
      (
        await request(app.getHttpServer())
          .post(path + "/collection/compare")
          .set("Authorization", auth)
          .send({ platform: "Blinkit", csv: csv({ ...data, observed: at, price: "41" }) })
          .expect(201)
      ).body.rows[0];
    expect((await compare(observed)).correctable).toBe(false);
    await post({
      kind: "csv",
      csv: csv({ ...data, observed: later, status: "IN_STOCK", qty: "5" }),
    }).expect(201);
    const row = await compare(observed);
    expect(row.correctable).toBe(true);
    const correct = (version: string) =>
      request(app.getHttpServer())
        .post(path + "/collection/correct")
        .set("Authorization", auth)
        .send({
          platform: "Blinkit",
          row: 0,
          version,
          reason: "Seller evidence EXPORT-1",
          csv: csv({ ...data, observed, price: "41" }),
        });
    const before = await read();
    const results = await Promise.all([correct(row.version), correct(row.version)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    expect((await compare(observed)).outcome).toBe("Matched");
    expect((await read()).rows).toEqual(before.rows);
    const original = await db.findOne("marketplaceRuns", { organizationId: org, id: row.run });
    expect(original?.payload.lines[0].price).toBe(4025);
    expect((await compare(later)).correctable).toBe(false);
  });
});

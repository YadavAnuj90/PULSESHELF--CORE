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
import {
  analyse,
  parsePins,
  summary,
  template,
  directory,
  day,
} from "../src/modules/simulator/pin-intelligence";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { header } from "../src/modules/connectors/marketplace";
describe("PIN intelligence", () => {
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
        email: "pin38qa@test.in",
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

  const path = "/api/operations/pins";
  const get = (suffix = "", token = auth) =>
    request(app.getHttpServer())
      .get(path + suffix)
      .set("Authorization", token);
  const post = (input: object, token = auth) =>
    request(app.getHttpServer()).post(path).set("Authorization", token).send(input);
  const csv = template + "\n122001,Gurugram,Blinkit,OATS,DL1,12,4";
  const n = Date.now(),
    h = 3600000;
  const reading = (hours: number, status: string, qty: number) => ({
    at: n - hours * h,
    status,
    qty,
    price: 5000,
    source: "test",
    ttl: day,
  });
  it("checks directory coverage and representative points", async () => {
    const map = (await get("/directory?map=1").expect(200)).body;
    expect(map.total).toBeGreaterThan(19000);
    expect(map.points.length).toBeGreaterThan(19000);
    expect(map.states).toHaveLength(36);
    for (const [pin, [state, district, , lat, lng]] of Object.entries(directory())) {
      if (
        !/^[1-9]\d{5}$/.test(pin) ||
        !state ||
        !district ||
        (lat !== null && !(lat > 6 && lat < 38 && lng && lng > 67 && lng < 99))
      )
        throw Error("Invalid directory entry " + pin);
    }
    const lookup = (await get("/directory?state=Haryana&district=Gurugram&q=122001").expect(200)).body;
    expect(lookup.rows[0].pin).toBe("122001");
    expect(lookup.rows[0].lat).toBeCloseTo(28.46, 1);
    expect((await get("/directory?q=Noida").expect(200)).body.count).toBeGreaterThan(0);
    await get("?days=4").expect(400);
  });
  it("calculates outages, restocks, exposure and 48h risk without double counting", () => {
    const rows = [
      reading(20, "OOS", 0),
      reading(20, "OOS", 0),
      reading(16, "OOS", 0),
      reading(14, "IN_STOCK", 35),
      reading(7, "OOS", 0),
    ];
    expect(analyse(rows, 12, n, 7)).toMatchObject({
      oos: 13 * h,
      episodes: 2,
      restocked: 1,
      meanRestock: 6 * h,
      lost: 32500,
      exposure: 60000,
    });
    expect(analyse([...rows, reading(1, "IN_STOCK", 24)], 12, n, 7).status).toBe("AT_RISK");
    expect(analyse([reading(1, "IN_STOCK", 25)], 12, n, 7).status).toBe("IN_STOCK");
    expect(analyse([reading(1, "IN_STOCK", 12), reading(1, "OOS", 0)], 12, n, 7).status).toBe("UNKNOWN");
    expect(analyse([reading(1, "LOW_STOCK", 2)], 12, n, 7).status).toBe("LOW_STOCK");
  });
  it("excludes gaps, stale observations and unavailable price evidence", () => {
    expect(analyse([reading(49, "OOS", 0)], undefined, n, 7)).toMatchObject({
      status: "UNKNOWN",
      stale: true,
      oos: day,
      lost: null,
    });
    expect(analyse([reading(49, "OOS", 0), reading(1, "IN_STOCK", 5)], 4, n, 7).restocked).toBe(0);
    expect(analyse([reading(25, "OOS", 0), reading(18, "IN_STOCK", 15)], 4, n, 1)).toMatchObject({
      previous: "OOS",
      oos: 6 * h,
      episodes: 0,
    });
    expect(
      summary(
        ["NON_SERVICEABLE", "DELISTED", "UNKNOWN", "AT_RISK", "LOW_STOCK", "OOS", "IN_STOCK"].map(
          (status) => ({ status }),
        ),
      ),
    ).toMatchObject({ known: 4, availability: 75 });
  });
  it("persists scoped territories, rejects stale updates and unknown PINs", async () => {
    const payload = {
      kind: "territory",
      pins: ["122001", "122001", "560001"],
      name: "Key markets",
      revision: 0,
    };
    await post({ ...payload, pins: ["000000"] }).expect(400);
    await post(payload).expect(201);
    await post(payload).expect(409);
    const r = (await get().expect(200)).body;
    expect(r.territories[0].pins).toHaveLength(2);
    const id = r.territories[0].id;
    await post({ ...payload, id, name: "Priority", revision: r.revision }).expect(201);
    const other = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "otherpin@example.com",
        name: "Other Test",
        brandName: "Other Test",
        password: "Password123!",
      })
      .expect(201);
    expect((await get("", "Bearer " + other.body.token)).body.territories).toHaveLength(0);
    await post({ kind: "remove", revision: 2, id }).expect(201);
    expect((await get()).body.territories).toHaveLength(0);
  });
  it("enforces quotas, rolls back invalid batches and deduplicates concurrent imports", async () => {
    const at = new Date().toISOString();
    await db.insertOne("skus", {
      organizationId: org,
      id: "pin38",
      internalSku: "OATS",
      title: "Oats",
      mrp: 60,
      baseCogs: 30,
      supplyModel: "OUTRIGHT",
      hsnCode: "1234",
      gstSlab: 5,
      shelfLifeDays: 30,
      platformMappings: [{ platform: "Blinkit", platformSkuId: "A1" }],
      createdAt: at,
      updatedAt: at,
    });
    const batch = Object.keys(directory())
      .slice(0, 500)
      .map((pin, i) => pin + ",City,Blinkit,OATS,DL" + i + ",12,4");
    const bulk = template + "\n" + batch.join("\n");
    expect(parsePins(bulk)).toHaveLength(500);
    expect(() => parsePins(bulk + "\n" + batch[0])).toThrow();
    await post({ kind: "bulk", csv: bulk }).expect(403);
    await post({ kind: "bulk", csv: csv + "\n560001,Bengaluru,Zepto,BAD,KA1,1,3" }).expect(400);
    expect(await db.count("pinCodeMonitors", { organizationId: org })).toBe(0);
    const concurrent = await Promise.all([
      post({ kind: "bulk", csv }).expect(201),
      post({ kind: "bulk", csv }).expect(201),
    ]);
    expect(concurrent.map((r) => r.body.count).sort()).toEqual([0, 1]);
    expect((await get()).body.rows[0].status).toBe("UNKNOWN");
    await post({ kind: "bulk", csv: csv.replace("DL1", "OTHER") }).expect(400);
  });
  it("merges feed and monitor evidence and restricts commercial data", async () => {
    const record = [
      "A1",
      "",
      "",
      "",
      "Oats",
      "122001",
      "DL1",
      "OOS",
      0,
      30,
      50,
      60,
      new Date(n - h).toISOString(),
      "",
      "",
      "",
      "",
    ];
    await request(app.getHttpServer())
      .post("/api/connectors/marketplace")
      .set("Authorization", auth)
      .send({ kind: "csv", platform: "Blinkit", csv: header + "\n" + record.join(",") })
      .expect(201);
    const res = (await get().expect(200)).body;
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ exposure: 60000, status: "OOS", city: "Gurugram" });
    expect(res.rows[0].history).toHaveLength(1);
    for (const role of ["ops", "agency_buyer"]) {
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", auth)
        .send({ email: role + "38@example.com", role })
        .expect(201);
      const member = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: "Role QA", password: "Password123!" })
        .expect(201);
      const token = "Bearer " + member.body.token;
      const view = await get("", token).expect(role === "ops" ? 200 : 403);
      if (role === "ops") {
        expect(view.body.rows[0].exposure).toBeNull();
        expect(view.body.rows[0].price).toBeUndefined();
      }
      await post({ kind: "bulk", csv }, token).expect(403);
    }
  });
});

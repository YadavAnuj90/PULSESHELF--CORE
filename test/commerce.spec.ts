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
  channels,
  parseCommerce,
  header,
  reconcile,
  type CommerceEvent,
} from "../src/modules/connectors/commerce";
import { templates } from "../src/modules/tax/finance";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
describe("India commerce", () => {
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
        email: "commerceqa@test.in",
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

  const read = async () => (await get("commerce").expect(200)).body;
  const act = async (command: object, status = 201) =>
    (
      await post("commerce")
        .send({ revision: (await read()).revision, ...command })
        .expect(status)
    ).body;
  const d = "2025-01-02",
    gst = "27ABCDE1234F1Z5",
    base = d + ",Amazon India," + gst + ",A1,";
  const csv = [
    header,
    base + "ORDER,INV-A,118.01,,,2025-01-15,18,0,0,1234",
    base + "FEE_ALLOWED,TERM,10,,,,,,,",
    base + "FEE_CHARGED,C1,12,,,,,,,",
    base + "PAYOUT,P1,106.01,,UTR1,,,,,",
  ].join("\n");
  const file = { kind: "stage", source: "Jan India", csv };
  const normal = "date,channel,gstin,order,event,reference,amount,provider,utr";
  const pure = (rows: string[]) => {
    const entries = parseCommerce([normal, ...rows].join("\n"));
    const ev: CommerceEvent[] = [
      {
        id: "b",
        organizationId: org,
        sequence: 1,
        createdAt: d,
        actor: "test",
        payload: { kind: "batch", source: "test", hash: "test", rows: entries },
      },
      {
        id: "a",
        organizationId: org,
        sequence: 2,
        createdAt: d,
        actor: "test",
        payload: { kind: "accept", target: "b", note: "approved" },
      },
    ];
    return reconcile(ev, []);
  };
  it("keeps staged evidence separate, serializes reviewers and posts once through Finance", async () => {
    const { id } = await act(file);
    expect((await read()).orders).toHaveLength(0);
    expect((await act(file)).duplicate).toBe(true);
    const review = { revision: 1, kind: "accept", target: id, note: "Checked original" };
    const send = () => post("commerce").send(review);
    expect((await Promise.all([send(), send()])).map((x) => x.status).sort()).toEqual([201, 409]);
    const state = await read();
    expect(state.overview).toMatchObject({ orders: 1, short: 200, verified: 0, disputed: 200 });
    const cmd = { kind: "post", key: state.orders[0].key, books: 0 };
    await act(cmd);
    await act(cmd, 409);
    await act({ kind: "void", target: id, note: "Remove batch" }, 400);
    const sale = (await db.findMany("financeEvents", { organizationId: org }))[0].payload;
    expect(sale).toMatchObject({
      kind: "SALE",
      gstin: gst,
      invoice: "INV-A",
      amount: 11801,
      igst: 1800,
    });
    const finance = async (kind: keyof typeof templates, row: string, revision: number) =>
      post("finance")
        .send({ kind, revision, csv: templates[kind] + "\n" + row })
        .expect(201);
    await finance("BANK", d + ",HDFC,UTR1,106.01,Amazon India", 1);
    expect((await read()).overview.verified).toBe(0);
    await finance("ADVICE", d + ",Amazon India," + gst + ",INV-A,UTR1,ADV1,106.01,0,0,", 2);
    expect((await read()).overview.verified).toBe(10601);
    await finance("RETURN", d + ",UTR1,R1,Bank return", 3);
    expect((await read()).overview.verified).toBe(0);
  });
  it("keeps marketplace, regional and GSTIN keys separate and rejects conflicting shipments", () => {
    const names = [
      ...Object.values(channels).flat(),
      "Distributor:West",
      "Retail:South",
      "Quick:Local",
    ];
    const lines = names.map((n) => [d, n, gst, "A", "ORDER", "INV", 10, "", ""].join(","));
    expect(pure([...lines, lines[0].replace("27ABCDE", "29ABCDE")]).orders).toHaveLength(
      names.length + 1,
    );
    expect(() => pure([...lines, lines[0].replace("INV", "I2")])).toThrow();
    expect(() =>
      pure([base + "DELIVERED,AWB,0,Delhivery,", base + "RTO,RT,0,Shiprocket,"]),
    ).toThrow();
    expect(() => parseCommerce(csv.replace("118.01", "118.001"))).toThrow();
    expect(() => parseCommerce(csv.replace("UTR1", ""))).toThrow();
  });
  it("checks COD, RTO, promotion allowances and gateway remittances", () => {
    const a = base.replace("Amazon India", "Shopify");
    const order = a + "COD_ORDER,I1,500,,";
    expect(pure([order]).orders[0].due).toBeNull();
    expect(pure([order, a + "RTO,A1,0,Shiprocket,"]).overview.short).toBe(0);
    const r = pure([
      order,
      a + "DELIVERED,D1,0,Shiprocket,",
      a + "COD_COLLECTION,C1,480,Delhivery,",
      a + "PAYOUT,S1,450,Shiprocket,U1",
    ]);
    expect(r.orders[0].issues).toContain("COD collection differs from order");
    expect(r.overview.short).toBe(5000);
    const retail = base.replace("Amazon India", "Distributor:Delhi");
    const trade = pure([
      retail + "ORDER,I1,1000,,",
      retail + "PROMO_ALLOWED,P1,100,,",
      retail + "PROMO_CHARGED,C1,150,,",
      retail + "PAYOUT,S1,850,Razorpay,U1",
    ]);
    expect(trade.overview).toMatchObject({ short: 5000, disputed: 5000 });
  });
  it("restricts commerce submissions to review, isolates sandboxes and supports revocation", async () => {
    const platform = async (command: object) => {
      const state = (await get("enterprise/group").expect(200)).body;
      return (await post("enterprise/group").send({ command, revision: state.revision }).expect(201)).body;
    };
    const issue = (sandbox: boolean) =>
      platform({
        kind: "client",
        mode: "key",
        name: "Importer",
        scope: "commerce:submit",
        sandbox,
      });
    const submit = (x: { id: string; secret: string }) =>
      request(app.getHttpServer())
        .post("/api/v1/commerce")
        .set("X-API-Key", x.id + "." + x.secret)
        .send({ source: "Import", csv: csv.replaceAll("Amazon India", "Myntra") });
    const prior = await read();
    expect((await submit(await issue(true)).expect(201)).body.sandbox).toBe(true);
    expect((await read()).revision).toBe(prior.revision);
    const key = await issue(false);
    const pending = (await submit(key).expect(201)).body.id;
    expect((await read()).orders).toHaveLength(1);
    await request(app.getHttpServer())
      .get("/api/v1/summary")
      .set("X-API-Key", key.id + "." + key.secret)
      .expect(403);
    await platform({ kind: "revoke", target: key.id });
    await submit(key).expect(401);
    await act({ kind: "reject", target: pending, note: "Bad statement" });
    await act({ kind: "accept", target: pending, note: "Already rejected" }, 400);
  });
  it("prevents stale data, isolated workspaces and finance lock bypass", async () => {
    const x = await act({ ...file, csv: csv.replaceAll("Amazon India", "AJIO") });
    await act({ kind: "accept", target: x.id, note: "Verified" });
    const before = await read();
    const item = before.orders.find((o: any) => o.channel === "AJIO");

    await db.updateOne(
      "organizations",
      { id: org },
      { lockedTaxPeriods: [{ taxPeriod: "2025-01", status: "LOCKED" }] },
    );
    await act({ kind: "post", key: item.key, books: before.books }, 400);
    await db.updateOne("organizations", { id: org }, { lockedTaxPeriods: [] });
    await act({ kind: "void", target: x.id, note: "Source correction" });
    expect((await read()).orders).toHaveLength(1);
    await db.updateOne("organizations", { id: org }, { workspaceMode: "SANDBOX" });
    await get("commerce").expect(400);
  });
});

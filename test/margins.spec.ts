import { allocate } from "../src/modules/profitability/margins";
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
import { templates } from "../src/modules/tax/finance";
describe("Plan 06 margins", () => {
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
        email: "marginsqa@test.in",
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

  let revision = 0;
  const send = async (kind: keyof typeof templates, rows: string, status = 201) => {
    const result = await post("finance").send({
      revision,
      kind,
      csv: templates[kind] + "\n" + rows,
    });
    if (result.status !== status)
      throw Error(kind + " " + result.status + " " + JSON.stringify(result.body));
    if (status === 201) revision = result.body.revision;
  };

  const read = async (m = "2025-01") => (await get("margins?month=" + m).expect(200)).body;
  let seq = 0;
  const add = async (command: unknown, status = 201) => {
    const res = await post("margins").send({ command, revision: seq, financeRevision: revision });
    if (res.status !== status) throw Error(JSON.stringify(res.body));
    if (status === 201) seq++;
    return res.body;
  };
  const a = "2025-01-10,Minutes,27ABCDE1234F1Z5,";
  const cost = {
    kind: "rate",
    from: "2025-01-01",
    sku: "S",
    product: "20",
    packaging: "1",
    evidence: "COGS1",
  };
  const item = {
    sku: "S",
    units: 1,
    amount: "50",
    city: "Delhi",
    warehouse: "A",
    store: "D",
    category: "Food",
    brand: "K",
    campaign: "C",
  };
  const month = "2025-01",
    rule = { scope: "all", value: "", basis: "units" };
  it("preserves residual paise, even for signed amounts and large products", () => {
    expect(allocate(1, [1, 1])).toEqual([1, 0]);
    expect(allocate(-7, [2, 1])).toEqual([-5, -2]);
    expect(allocate(8000000000001, [4000000000000, 4000000000000])).toEqual([
      4000000000001, 4000000000000,
    ]);
  });
  it("withholds incomplete reports and ties all dimensions to the ledger", async () => {
    await send("SALE", a + "INV,P1,2025-01-20,118,18,0,0,1234");
    await send("FEE", a + "F1,11.80,1.80,0,0,9876");
    const r = await read();
    expect(r.total).toBeNull();
    await get("margins/board.pdf?month=2025-01").expect(400);
    const sale = r.documents[0].id;
    await add({ kind: "split", sale, evidence: "order", items: [item] }, 400);
    await add({
      kind: "split",
      sale,
      evidence: "order",
      items: [item, { ...item, city: "Pune", store: "B" }],
    });
    await add({ ...cost, from: "2025-02-01", product: "100" });
    expect((await read()).issues.join()).toContain("Missing cost");
    await add(cost);
    await add({ ...rule, kind: "fee", fee: r.documents[1].id, category: "commission" });
    await add({
      ...rule,
      kind: "expense",
      category: "overhead",
      month,
      amount: "0.01",
      evidence: "Rent1",
    });
    const d = await read();
    expect(d.total).toMatchObject({
      revenue: 10000,
      product: 4000,
      packaging: 200,
      commission: 1000,
      overhead: 1,
      realization: 9000,
      gross: 5000,
      contribution: 4799,
    });
    for (const k of d.dimensions)
      expect(d.groups[k].reduce((s: number, v: any) => s + v.contribution, 0)).toBe(4799);
    expect(d.rows[0].trace.find((x: any) => x.role === "overhead")).toMatchObject({
      amount: 1,
      weight: 1,
      base: 2,
    });
    const budget = Object.fromEntries(d.costs.map((k: string) => [k, "0"]));
    await add({
      ...budget,
      kind: "budget",
      month,
      revenue: "100",
      product: "40",
      evidence: "plan",
    });
    const b = await read();
    expect(b.variance.reduce((s: number, v: any) => s + v.impact, 0)).toBe(b.gap);
    expect(b.gap).toBe(-1201);
    await add({ kind: "review", month, digest: b.digest, evidence: "self" }, 400);
    await get("margins/board.pdf?month=2025-01").expect("Content-Type", /pdf/).expect(200);
  });
  it("serializes changes, preserves void history and applies credit notes in posting month", async () => {
    const command = {
      kind: "expense",
      ...rule,
      month,
      scope: "city",
      value: "Unknown",
      amount: "1",
      category: "advertising",
      evidence: "AD01",
    };
    const results = await Promise.all(
      [1, 2].map(() => post("margins").send({ revision: seq, financeRevision: revision, command })),
    );
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    seq++;
    expect((await read()).total).toBeNull();
    await add({
      kind: "void",
      target: results.find((x) => x.status === 201)!.body.id,
      evidence: "mistake",
    });
    await send("CREDIT", a.replace("01-10", "02-10") + "INV,N1,11.80,1.80,0,0,1234");
    const feb = await read("2025-02");
    expect(feb.total.contribution).toBe(-1000);
    expect(feb.quarters[0].total.contribution).toBe(3799);
    expect((await read()).total.contribution).toBe(4799);
  });
  it("isolates workspaces and replays a signed management report after a cost correction", async () => {
    const o = (await db.findOne("organizations", { id: org }))!,
      maker = auth,
      now = new Date().toISOString();
    let checker: string;
    const reviewer = (
      await request(app.getHttpServer())
        .post("/api/auth/signup")
        .send({
          name: "Desk Reviewer",
          brandName: "Desk Other",
          role: "ca",
          email: "margins-review06@test.in",
          password: "Password123!",
        })
        .expect(201)
    ).body;
    checker = "Bearer " + reviewer.token;
    auth = checker;
    await get("margins?month=2025-01")
      .expect(200)
      .expect((r) => expect(r.body.revision).toBe(0));
    const u = (await db.findOne("users", { email: "margins-review06@test.in" }))!;
    await db.updateOne(
      "organizations",
      { id: org },
      {
        memberIds: [...o.memberIds, u.id],
        members: [
          ...(o.members || []),
          { userId: u.id, email: u.email, name: u.name, role: "ca", joinedAt: now },
        ],
      },
    );
    await db.updateOne("users", { id: u.id }, { activeOrganizationId: org });

    const initial = await read();
    const signed = await add({
      kind: "review",
      month,
      digest: initial.digest,
      evidence: "Independent checks complete",
    });
    expect((await read()).review.id).toBe(signed.id);
    auth = maker;
    await add({ ...cost, from: "2025-01-09", product: "22", evidence: "correction" });
    const revised = await read();
    expect(revised.review).toBeUndefined();
    expect(revised.total.contribution).toBe(4399);
    const replay = (await get("margins/reviews/" + signed.id).expect(200)).body;
    expect(replay.total.contribution).toBe(4799);
    expect(replay.digest).toBe(initial.digest);
  });
  it("models launch break-even with cent precision and no writes", async () => {
    const base = {
      price: "100",
      units: 10,
      sku: "NEW",
      platform: "Minutes",
      discount: "10",
      trade: "20",
      product: "50",
      packaging: "2",
      fulfilment: "3",
      advertising: "100",
      fixed: "70",
    };
    const res = await post("margins/scenarios")
      .send({ base, best: { ...base, trade: "0" }, worst: { ...base, trade: "100" } })
      .expect(201);
    expect(res.body.base).toMatchObject({
      contribution: 0,
      breakEvenPrice: 10000,
      breakEvenAcos: 10,
    });
    expect(res.body.worst.breakEvenPrice).toBeNull();
    expect(res.body.best.contribution).toBeGreaterThan(0);
    expect((await read()).revision).toBe(seq);
  });
});

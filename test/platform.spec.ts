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
describe("Enterprise platform", () => {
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
        email: "platformqa@test.in",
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

  const read = async () => (await get("enterprise/group").expect(200)).body;
  const write = async (command: object, expected = 201) =>
    (
      await post("enterprise/group")
        .send({ revision: (await read()).revision, command })
        .expect(expected)
    ).body;
  it("restricts group members, partitions GSTINs, tracks transfers and conserves balances", async () => {
    const o = (await db.findOne("organizations", { id: org }))!;
    const entity = {
      kind: "entity",
      id: "child18",
      brand: "Tea",
      region: "West",
      department: "Retail",
      enabled: true,
    };
    await write(entity, 400);
    await db.insertOne("organizations", {
      ...o,
      id: entity.id,
      name: "Tea",
      slug: "ps-child18",
      ingestEmail: "child18@test.in",
    });
    await write(entity);
    const gstin = "27ABCDE1234F1Z5";
    await write({
      ...entity,
      kind: "registration",
      entity: entity.id,
      gstin,
      department: "Wholesale",
    });
    await db.insertOne("financeEvents", {
      id: "f18",
      sequence: 1,
      organizationId: entity.id,
      actor: "qa",
      authorId: o.ownerUserId,
      createdAt: new Date().toISOString(),
      payload: {
        date: "2026-01-01",
        gstin,
        kind: "SALE",
        lines: [
          { code: "SALES", ledger: "Sales", credit: 12345, debit: 0 },
          { code: "AR", ledger: "Receivables", debit: 12345, credit: 0 },
        ],
      },
    } as any);
    await write({
      kind: "report",
      group: "department",
      name: "Departments",
      columns: ["sales"],
      pinned: true,
    });
    const x = await read();
    expect(x.consolidated.sales).toBe(12345);
    expect(x.values.sales).toBe(0);
    expect(x.reports[0].rows.find((r: any) => r.name === "Wholesale").values.sales).toBe(12345);
    const move = { kind: "transfer", ref: "PO-A", from: org, to: entity.id, amount: 5000 };
    const id = (await write(move)).id;
    await write(move, 400);
    await write({ kind: "settle", target: id, ref: "bank" });
    expect((await read()).transfers[0].settled).toBe(true);
    await db.updateOne("organizations", { id: entity.id }, { memberIds: [] });
    expect((await read()).consolidated.sales).toBe(0);
  });
  it("requires a fresh rule version and a named approver and rejects duplicate writes", async () => {
    const d = await read();
    const command = {
      kind: "rule",
      name: "Check",
      left: "sales",
      op: "-",
      right: "fees",
      compare: ">=",
      threshold: 0,
      approvers: [d.user],
      enabled: true,
    };
    await write({ ...command, op: "eval" }, 400);
    await write({ ...command, approvers: ["other"] }, 400);
    await write(command);
    const x = await read(),
      f = x.flows[0];
    expect(f.status).toBe("Pending");
    const decision = {
      kind: "decision",
      target: f.id,
      version: f.version,
      approve: true,
      note: "Checked",
    };
    await write({ ...decision, version: "stale" }, 409);
    const save = () => post("enterprise/group").send({ revision: x.revision, command: decision });
    expect((await Promise.all([save(), save()])).map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await read()).flows[0].status).toBe("Approved");
    await write({ ...command, op: "%" });
    expect((await read()).flows[0].status).toBe("Undefined");
  });
  it("issues scoped developer keys and separates fixtures from real balances", async () => {
    const data = { kind: "client", name: "QA", mode: "key", scope: "summary", sandbox: true };
    const { id, secret } = await write(data);
    const key = id + "." + secret;
    const call = (path = "summary") =>
      request(app.getHttpServer())
        .get("/api/v1/" + path)
        .set("x-api-key", key);
    await request(app.getHttpServer()).get("/api/v1/summary").expect(401);
    expect((await call().expect(200)).body.sandbox).toBe(true);
    await call("audit").expect(403);
    const state = await read();
    expect(state.clients[0].calls).toBe(1);
    expect(JSON.stringify(state)).not.toContain(secret);
    await write({ kind: "revoke", target: id });
    await call().expect(401);
  });
  it("exchanges OAuth client credentials and invalidates issued bearer tokens", async () => {
    const { id, secret } = await write({
      kind: "client",
      mode: "oauth",
      scope: "summary",
      name: "CI",
      sandbox: false,
    });
    const token = () =>
      request(app.getHttpServer())
        .post("/api/v1/oauth/token")
        .auth(id, secret)
        .type("form")
        .send({ grant_type: "client_credentials" });
    const bearer = (await token().expect(200)).body.access_token;
    const call = () =>
      request(app.getHttpServer())
        .get("/api/v1/summary")
        .set("Authorization", "Bearer " + bearer);
    expect((await call().expect(200)).body.values.sales).toBe(0);
    await write({ kind: "revoke", target: id });
    await call().expect(401);
    await token().expect(401);
  });
  it("restricts outbound destinations, signs changes, retries failures and stops on revocation", async () => {
    const { PlatformWorker } = await import("../src/modules/auth/developer.controller");
    const destination = "https://events.example.invalid/inbox";
    const command = { kind: "hook", name: "QA", scope: "summary", destination };
    await write(command, 400);
    process.env.PLATFORM_WEBHOOK_URLS = destination;
    const mock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 204 }));
    try {
      const { id, secret } = await write(command);
      const worker = app.get(PlatformWorker);
      await worker.tick();
      await worker.tick();
      await worker.tick();
      expect(mock).toHaveBeenCalledTimes(2);
      const init = mock.mock.calls[0][1]!,
        headers = init.headers as Record<string, string>;
      expect(headers["x-ps-signature"]).toBe(
        createHmac("sha256", secret)
          .update(headers["x-ps-time"] + "." + init.body)
          .digest("hex"),
      );
      expect((await read()).hooks[0].last).toBe(true);
      await write({ kind: "revoke", target: id });
      await worker.tick();
      expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      mock.mockRestore();
      delete process.env.PLATFORM_WEBHOOK_URLS;
    }
  });
  it("persists partner training results and distinguishes service requests from actual infrastructure", async () => {
    await write({ kind: "assessment", answers: [1, 1, 1, 1] });
    expect((await read()).certificate).toBeNull();
    await write({ kind: "assessment", answers: [0, 1, 2, 1] });
    await write({
      kind: "service",
      tier: "Dedicated",
      region: "ap-south-2",
      availability: "99.9",
      rpo: 60,
      rto: 120,
    });
    const d = await read();
    expect(d.certificate.id).toBeTruthy();
    expect(d.service.region).toBe("ap-south-2");
    expect(d.environment.tier).toBe(process.env.PLATFORM_TIER || "Unverified");
  });
});

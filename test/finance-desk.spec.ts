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
import { templates } from "../src/modules/tax/finance";
describe("Plan 05 finance", () => {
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
        email: "booksqa@test.in",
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
  const read = async () => (await get("finance?period=2025-01").expect(200)).body;
  const d = "2025-01-05",
    a = d + ",Minutes,27ABCDE1234F1Z5,",
    sale = a + "INV,P1,2025-01-10,118.01,18,0,0,1234",
    bank = d + ",HDFC,X1,100,Minutes";
  it("rejects duplicate UTRs across banks atomically, stale revisions and bad tax heads", async () => {
    await send("BANK", bank + "\n" + d + ",ICICI,x1,30,", 400);
    expect((await read()).revision).toBe(0);
    await send("SALE", sale.replace("18,0", "18,1"), 400);
    const res = await Promise.all(
      [1, 2].map(() =>
        post("finance").send({ kind: "SALE", revision, csv: templates.SALE + "\n" + sale }),
      ),
    );
    expect(res.map((x) => x.status).sort()).toEqual([201, 409]);
    revision = 1;
    await send("SALE", sale, 400);
    await send("BANK", bank);
    await send("ADVICE", a + "INV,X1,R,100,1,1,");
    const b = await read();
    expect([b.outstanding, b.overdue, b.unapplied]).toEqual([1601, 1601, 0]);
    expect(b.comparisons).toHaveLength(3);
    await send("REVERSE", d + "," + b.events[1].id + ",in use", 400);
  });
  it("preserves split and consolidated allocations, overpayments, voids and history", async () => {
    await send("BANK", d + ",ICICI,X2,20,");
    await send("ADVICE", a + "INV,X2,S,17,0,0,", 400);
    await send("OPENING", a + "I2,P2,2024-12-21,3.99");
    await send("ADVICE", a + "INV,X2,S,16.01,0,0,\n" + a + "I2,X2,S,3.99,0,0,");
    const b = await read();
    expect(b.outstanding).toBe(0);
    expect(b.ledger[0]).toMatchObject({ opening: 399, closing: 0 });
    await send("REVERSE", d + "," + b.events.at(-1).id + ",recheck");
    expect((await read()).outstanding).toBe(399);
    await send("ADVICE", a + "I2,X2,S,3.99,0,0,");
    expect((await get("finance?period=2025-02")).body.ledger[0].opening).toBe(0);
  });
  it("reconciles filings, requires independent signoff and freezes closed books", async () => {
    await send("GSTR1", a + "INV,118.01,18,0,0,1234");
    await send("GSTR8", a + "R,1");
    await send("FORM26AS", a + "R,1");
    await send("FEE", a + "F,59,0,4.5,4.5,9876");
    await send("GSTR2B", a + "F,59,0,4.5,4.5");
    const b = await read();
    expect(b.gstr3b[0]).toMatchObject({ output: 1800, matchedInput: 900 });
    expect(b.comparisons.every((x: { status: string }) => x.status === "Matched")).toBe(true);
    await send(
      "ERP",
      b.events
        .filter((e: any) => e.payload.lines.length)
        .map((e: any) => d + "," + e.id + ",V" + e.sequence)
        .join("\n"),
    );
    await send("REVIEW", d + ",OK", 400);
    await send("LOCK", d + ",OK", 400);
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
          email: "finance-review05@test.in",
          password: "Password123!",
        })
        .expect(201)
    ).body;
    checker = "Bearer " + reviewer.token;
    auth = checker;
    await get("finance?period=2025-01")
      .expect(200)
      .expect((r) => expect(r.body.revision).toBe(0));
    const u = (await db.findOne("users", { email: "finance-review05@test.in" }))!;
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

    await send("REVIEW", d + ",Approved");
    auth = maker;
    await send("LOCK", d + ",Finished");
    await send("BANK", d + ",ICICI,X3,3,", 400);
    expect((await read()).closedThrough).toBe("2025-01");
    await send("RETURN", "2025-02-01,X2,BACK-2,Bank reversal");
    await send("RETURN", "2025-02-01,X2,BACK-3,Repeat", 400);
    const feb = (await get("finance?period=2025-02")).body;
    expect(feb.outstanding).toBe(2000);
    expect(feb.receipts[1].status).toBe("Returned");
    expect(feb.checklist[2].ok).toBe(true);
    expect((await read()).outstanding).toBe(0);
    await send("OFFSET", "2025-02-01,Minutes,27ABCDE1234F1Z5,INV,F,16.01");
    expect((await get("finance?period=2025-02")).body.outstanding).toBe(399);
    await send("REOPEN", d + ",Correction");
    expect((await read()).closedThrough).toBeNull();
  });
});

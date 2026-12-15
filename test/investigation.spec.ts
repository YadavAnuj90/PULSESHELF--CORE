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
import { investigate } from "../src/modules/reconciliation/investigate";
import {
  parseSource,
  extract,
  agreement,
  selectPolicy,
  type Sources,
  type Draft,
} from "../src/modules/reconciliation/intelligence";
describe("Plan 03 investigations", () => {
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
        email: "investigate@test.in",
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

  const csv = [
    "kind,po,sku,ref,date,category,amount,qty,lineId,commission,damage",
    "Invoice,P1,A,I1,2026-02-01,Food,60,3,1,,",
    "Invoice,P1,A,I1,2026-02-01,Food,40,2,2,,",
    "ERP,P1,A,ERP-1,2026-02-12,,90,,1,,",
    "Charges,P1,A,PAY,2026-02-12,Food,100,5,1,10.01,1.50",
  ].join("\n");
  const submit = (revision: number) =>
    post("investigations/source")
      .field("revision", revision)
      .field("platform", "Minutes")
      .attach("file", Buffer.from(csv), "items.csv");
  const state = async () => (await get("investigations").expect(200)).body;
  const act = (revision: number, command: unknown, fingerprints = {}) =>
    post("investigations/action").send({ revision, command, fingerprints });
  it("rejects invalid fields and duplicate split IDs", () => {
    expect(() => parseSource(csv.replace("40,2,2", "40,2,1"), "Minutes", "id")).toThrow();
    expect(() => parseSource(csv.replace("10.01", "NaN"), "Minutes", "id")).toThrow();
    expect(extract("Handling 2.50 per unit\nCommission 5%").suggestions).toHaveLength(2);
  });
  it("imports traceable rows with one winner under concurrent retries", async () => {
    const results = await Promise.all([submit(0), submit(0)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    await submit(1).expect(409);
    const s = await state();
    expect(s.rows[0].docs).toHaveLength(4);
    expect(s.rows[0].warnings).toContain("GRN missing");
  });
  it("previews, isolates and approves exact agreement clauses with a second reviewer", async () => {
    const text = "Commission 8%\nCredit 10 days\n2026-01-01 through 2026-12-31";
    const t = (
      await post("investigations/extract")
        .attach("file", Buffer.from(text), "terms.txt")
        .expect(201)
    ).body;
    expect(t.creditDays).toBe(10);
    const policy = {
      ...t,
      rules: t.suggestions,
      start: t.dates[0],
      end: t.dates[1],
      platform: "Minutes",
      category: "Food",
      tolerance: 0.01,
      name: "Food agreement",
    };
    await post("investigations/draft")
      .send({
        revision: 1,
        policy: { ...policy, rules: [{ ...t.suggestions[0], clause: "Not present" }] },
      })
      .expect(400);
    const id = (await post("investigations/draft").send({ revision: 1, policy }).expect(201)).body
      .id;
    const preview = (await get("investigations/preview/" + id).expect(200)).body;
    expect(preview.rows[0].changed).toBe(true);
    expect(preview.rows[0].checks).toContainEqual(
      expect.objectContaining({
        source: id,
        clause: "Commission 8%",
        expected: 800,
        actual: 1001,
        difference: 201,
        flag: true,
      }),
    );
    expect((await state()).rows[0].checks).not.toContainEqual(
      expect.objectContaining({ source: id }),
    );
    const command = { kind: "approve", target: id };
    await act(2, command).expect(400);
    const other = (
      await request(app.getHttpServer())
        .post("/api/auth/signup")
        .send({
          name: "Reviewer",
          brandName: "Review Other",
          role: "ca",
          email: "reviewer03@test.in",
          password: "Password123!",
        })
        .expect(201)
    ).body;
    const first = auth;
    auth = "Bearer " + other.token;
    expect((await state()).revision).toBe(0);
    await get("investigations/agreement/" + id).expect(404);
    const u = (await db.findOne("users", { email: "reviewer03@test.in" }))!;
    const o = (await db.findOne("organizations", { id: org }))!;
    await db.updateOne(
      "organizations",
      { id: org },
      {
        memberIds: [...o.memberIds, u.id],
        members: [
          ...(o.members || []),
          {
            userId: u.id,
            email: u.email,
            role: "ca",
            name: u.name,
            joinedAt: new Date().toISOString(),
          },
        ],
      },
    );
    await db.updateOne("users", { id: u.id }, { activeOrganizationId: org });
    const refreshed = await request(app.getHttpServer())
      .post("/api/auth/login")
      .send({ email: u.email, password: "Password123!" })
      .expect(200);
    auth = "Bearer " + refreshed.body.token;
    const decisions = await Promise.all([act(2, command), act(2, command)]);
    expect(decisions.map((r) => r.status).sort()).toEqual([201, 409]);
    auth = first;
    expect((await state()).rows[0].checks).toEqual(preview.rows[0].checks);
  });
  it("saves a review, reopens on evidence change, and reverses manual overrides", async () => {
    const s = await state(),
      r = s.rows[0];
    const command = { kind: "review", keys: [r.key], state: "Reviewed", note: "Checked source" };
    await act(s.revision, command).expect(409);
    await act(s.revision, command, { [r.key]: r.fingerprint }).expect(201);
    expect((await state()).rows[0].state).toBe("Reviewed");
    const edit = { kind: "match", mode: "unlink", ids: [r.docs[0].id], reason: "Wrong invoice" };
    await act(s.revision + 1, edit).expect(201);
    const changed = await state();
    expect(changed.rows).toHaveLength(2);
    expect(changed.rows.every((g: { state: string }) => g.state === "Open")).toBe(true);
    await act(changed.revision, { ...edit, mode: "link", po: "P1", sku: "A" }).expect(201);
    expect((await state()).rows[0].confidence).toBe("Manual");
    await act(changed.revision + 1, { ...edit, mode: "reset" }).expect(201);
    expect((await state()).rows).toHaveLength(1);
    expect(await db.findMany("reconciliations", { organizationId: org })).toHaveLength(0);
  });
  it("combines connected bank transfers once with independent platform groups", () => {
    const base = {
      platform: "Minutes" as const,
      organizationId: "o",
      batchId: "b",
      createdAt: "2026-02-01",
      internalSku: "A",
      payoutDate: "2026-02-01",
      adSpendInr: 0,
      commissionInr: 0,
      grossSalesInr: 50,
      netPaidInr: 50,
      expectedNetInr: 50,
    };
    const src: Sources = {
      poRecords: [],
      grnRecords: [],
      payoutRecords: [
        { ...base, id: "a", poNumber: "P1" },
        { ...base, id: "b", poNumber: "P2" },
        { ...base, id: "c", poNumber: "P2", platform: "Blinkit" },
      ],
      bankSettlements: [["P1", "P2"], ["P2"]].map((matchedPoNumbers, i) => ({
        ...base,
        id: "bank" + i,
        utrNumber: "UTR" + i,
        matchedPoNumbers,
        settlementDate: base.createdAt,
        bankCreditInr: i ? 19.99 : 80,
        status: "MATCHED",
        discrepancyInr: 0,
      })),
      sorSnapshots: [],
      reconciliations: [],
      rateCards: [],
      creditNotes: [],
      debitNotes: [],
    };
    const checks = investigate(src, [], "2026-02-15")
      .flatMap((r) => r.checks)
      .filter((c) => c.label === "Settlement vs bank");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ expected: 10000, actual: 9999, difference: -1 });
  });

  it("resolves version, effective date, match priority, scope and fee conditions", () => {
    const text = "Commission 8%";
    const policy = agreement.parse({
      text,
      hash: "a".repeat(64),
      fileName: "contract.txt",
      creditDays: 30,
      tolerance: 0.01,
      name: "Contract",
      platform: "Minutes",
      start: "2026-01-01",
      end: "2026-02-01",
      rules: extract(text).suggestions,
    });
    const version = (
      id: string,
      n: number,
      sku: string,
      category: string,
      matchPriority: number,
    ): Draft => ({
      id,
      sequence: n,
      actor: "a",
      authorId: "u",
      organizationId: "o",
      createdAt: "2026-01-01",
      payload: { kind: "draft", version: n, policy: { ...policy, sku, category, matchPriority } },
    });
    const invoice = parseSource(csv, "Minutes", "a")[0];
    const versions = [
      version("sku", 1, "A", "", 0),
      version("category", 1, "", "Food", 0),
      version("all", 1, "", "", 0),
    ];
    expect(selectPolicy(versions, invoice, "Food")?.id).toBe("sku");
    expect(
      selectPolicy([...versions, version("food2", 2, "", "Food", 1)], invoice, "Food")?.id,
    ).toBe("food2");
    expect(selectPolicy(versions, { ...invoice, date: "2026-02-02" }, "Food")).toBeUndefined();
    expect(selectPolicy(versions, { ...invoice, platform: "Zepto" }, "Food")).toBeUndefined();
  });
  it("carries an imported credit reference through to evidence and leaves original cases untouched", async () => {
    const upload = (docType: string, content: string) =>
      post("imports/upload")
        .send({ platform: "Minutes", fileName: "notes.csv", docType, content })
        .expect(201);
    await upload("DEBIT_NOTE", "poNumber,internalSku,debitNoteNumber,varianceInr\nP1,A,DN77,20.12");
    await upload(
      "CREDIT_NOTE",
      "poNumber,internalSku,creditNoteNumber,linkedDebitNoteNumber,varianceInr\nP1,A,CN77,DN77,10.11",
    );
    const before = await db.findMany("reconciliations", { organizationId: org });
    const r = (await state()).rows.find((v: { po: string }) => v.po === "P1");
    expect(r.docs).toContainEqual(expect.objectContaining({ ref: "CN77", linked: "DN77" }));
    expect(r.checks).toContainEqual(
      expect.objectContaining({ label: "Credit allocation DN77", difference: -1001 }),
    );
    expect(await db.findMany("reconciliations", { organizationId: org })).toEqual(before);
  });

  it("evaluates fee conditions, tolerance, partial receipts, FIFO coverage and SOR stock", () => {
    const text = "Commission 8%";
    const policy = agreement.parse({
      text,
      hash: "a".repeat(64),
      fileName: "contract.txt",
      creditDays: 10,
      tolerance: 0.01,
      name: "Contract",
      platform: "Minutes",
      start: "2026-02-01",
      end: "2026-12-31",
      rules: [
        ...extract(text).suggestions,
        { ...extract(text).suggestions[0], priority: 2, minGross: 100, value: 10 },
      ],
    });
    const preview: Draft = {
      id: "draft",
      sequence: 1,
      actor: "a",
      authorId: "u",
      organizationId: "o",
      createdAt: "2026-01-01",
      payload: { kind: "draft", version: 1, policy },
    };
    const base = {
      platform: "Minutes" as const,
      organizationId: "o",
      poNumber: "P1",
      batchId: "b",
      createdAt: "2026-02-01",
      internalSku: "A",
    };
    const src: Sources = {
      poRecords: [],
      grnRecords: [2, 3].map((qty, i) => ({
        ...base,
        id: "grn" + i,
        grnDate: base.createdAt,
        invoicedQty: qty,
        grnAcceptedQty: qty,
        grnRejectedQty: 0,
      })),
      payoutRecords: [
        {
          ...base,
          id: "pay",
          payoutDate: "2026-02-05",
          grossSalesInr: 60,
          netPaidInr: 50,
          expectedNetInr: 60,
          commissionInr: 10,
          adSpendInr: 0,
        },
      ],
      bankSettlements: [],
      sorSnapshots: [
        {
          ...base,
          id: "sor",
          openingStock: 10,
          grnIn: 5,
          soldUnits: 3,
          rtvUnits: 2,
          reportedClosingStock: 8,
          unitValueInr: 5,
        },
      ],
      reconciliations: [],
      rateCards: [],
      creditNotes: [],
      debitNotes: [],
    };
    const docs = parseSource(csv.replace("2026-02-01", "2026-01-31"), "Minutes", "s");
    const [row] = investigate(
      src,
      [{ ...preview, payload: { kind: "source", fileName: "lines.csv", hash: "test", docs } }],
      "2026-02-14",
      preview,
    );
    expect(row.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "SOR inventory", difference: -2 }),
        expect.objectContaining({ label: "Invoice vs GRN", difference: 0 }),
        expect.objectContaining({ label: "Settlement delay I1", actual: 13, flag: true }),
        expect.objectContaining({ expected: 1000, actual: 1001, flag: false }),
      ]),
    );
  });
});

import { randomUUID } from "node:crypto";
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
  quarters,
  version,
  releases,
  publish,
  categories,
  mature,
  type BenchmarkEvent,
} from "../src/modules/profitability/benchmarks";
import { settlementDurations } from "../src/modules/tax/finance";
import type { Organization } from "../src/database/database.types";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
describe("Industry benchmarks", () => {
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
        email: "benchmarkqa@test.in",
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

  const q = quarters()[2],
    category = categories[0];
  const day = q.slice(0, 4) + "-" + String(Number(q.at(-1)) * 3 - 2).padStart(2, "0") + "-01";
  const load = async () => (await get("benchmarks?quarter=" + q + "&target=750").expect(200)).body;
  const payout = {
    platform: "Minutes" as const,
    poNumber: "privateRef",
    internalSku: "TEA",
    batchId: "b",
    grossSalesInr: 100,
    commissionInr: 10,
    netPaidInr: 78,
    expectedNetInr: 80,
    adSpendInr: 2,
    payoutDate: day,
    createdAt: day,
  };
  const publicView = async () =>
    (await request(app.getHttpServer()).get("/api/research").expect(200)).body;
  it("keeps workspace observations private and detects stale authorization, duplicates and withdrawal", async () => {
    await request(app.getHttpServer()).get("/api/benchmarks").expect(401);
    await db.insertOne("payoutRecords", { ...payout, id: "p19", organizationId: org });
    await db.insertOne("payoutRecords", {
      ...payout,
      commissionInr: 70,
      id: "p19other",
      organizationId: "other",
    });
    const state = await load();
    expect(state.markets[0]).toMatchObject({
      values: { commission: 10, deductions: 22 },
      scenario: 250,
      gap: null,
    });
    expect(state.dependency).toBe(100);
    expect(state.log).toEqual([]);
    expect((await publicView()).reports).toEqual([]);
    const command = {
      kind: "authorize",
      version,
      quarter: q,
      category,
      confirm: true,
      digest: state.snapshot.digest,
      revision: 0,
    };
    await post("benchmarks")
      .send({ ...command, confirm: false })
      .expect(400);
    await db.updateOne("payoutRecords", { id: "p19", organizationId: org }, { commissionInr: 8 });
    await post("benchmarks").send(command).expect(409);
    command.digest = (await load()).snapshot.digest;
    const send = () => post("benchmarks").send(command);
    const results = await Promise.all([send(), send()]);
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    const authorized = (await load()).log[0];
    const stored = await db.findOne("benchmarkEvents", { organizationId: org });
    expect(JSON.stringify(stored)).not.toContain("privateRef");
    expect(authorized.active).toBe(true);
    await db.updateOne("organizations", { id: org }, { paidUntil: "2020-01-01" });
    await post("benchmarks")
      .send({ kind: "withdraw", revision: 1, target: authorized.id })
      .expect(201);
    expect((await load()).log[0].active).toBe(false);
    await db.updateOne(
      "organizations",
      { id: org },
      { paidUntil: "2099-01-01", workspaceMode: "SANDBOX" },
    );
    await post("benchmarks")
      .send({ ...command, revision: 2 })
      .expect(400);
  });
  it("requires two review references, ten independent groups and a mature quarter", () => {
    const contributions = Array.from({ length: 10 }, (_, i) => ({
      id: randomUUID(),
      group: "g" + i,
    }));
    const approval = {
      version,
      quarter: q,
      privacyReview: "privacy-internal-test",
      competitionReview: "competition-internal-test",
      contributions,
    };
    const parsed = (a: object) => releases(JSON.stringify([a]));
    expect(mature("2025-Q4", "2026-03-31")).toBe(false);
    expect(mature("2025-Q4", "2026-04-01")).toBe(true);
    expect(parsed({ ...approval, competitionReview: "" })).toHaveLength(0);
    expect(parsed({ ...approval, contributions: contributions.slice(1) })).toHaveLength(0);
    expect(
      parsed({ ...approval, contributions: contributions.map((x) => ({ ...x, group: "same" })) }),
    ).toHaveLength(0);
    expect(releases("{")).toEqual([]);
    const manifest = parsed(approval)[0];
    const orgs = contributions.map(
      (_, i) => ({ id: "tenant" + i, ownerUserId: "u" + i, memberIds: ["u" + i] }) as Organization,
    );
    const events: BenchmarkEvent[] = contributions.map(({ id }, i) => ({
      id,
      actor: "u" + i,
      organizationId: "tenant" + i,
      sequence: 1,
      createdAt: day,
      payload: {
        kind: "authorize",
        snapshot: {
          quarter: q,
          version,
          category,
          digest: "private",
          points: [
            { platform: "Minutes", values: { commission: i + 1, recovery: i ? 33 : undefined } },
            { platform: "Zepto", city: i ? "PUNE" : "DELHI", values: { availability: 100 } },
          ],
        },
      },
    }));
    const report = publish(manifest, events, orgs);
    expect(report).toEqual([
      { quarter: q, category, platform: "Minutes", values: { commission: 6 } },
    ]);
    expect(JSON.stringify(report)).not.toContain("tenant");
    expect(publish(manifest, events, [...orgs.slice(1)])).toEqual([]);
    expect(
      publish(
        manifest,
        [
          ...events,
          {
            ...events[0],
            id: randomUUID(),
            sequence: 2,
            payload: { kind: "withdraw", target: events[0].id },
          },
        ],
        orgs,
      ),
    ).toEqual([]);
    expect(
      publish(
        manifest,
        events,
        orgs.map((x) => ({ ...x, ownerUserId: "u1" })),
      ),
    ).toEqual([]);
  });
  it("uses signed postings for settlement time and drops returned and reversed advice", () => {
    const row = (id: string, kind: string, date: string, amount: number, extra = {}) => ({
      id,
      payload: {
        platform: "Minutes",
        invoice: "X",
        gstin: "G",
        kind,
        date,
        amount,
        tds: 0,
        tcs: 0,
        ...extra,
      },
    });
    const booked = [
      row("s", "SALE", "2026-01-01", 1000),
      row("a", "ADVICE", "2026-01-05", 700),
      row("b", "ADVICE", "2026-01-11", 300),
    ];
    const calc = (items: unknown[]) =>
      settlementDurations(items as Parameters<typeof settlementDurations>[0], "2026-03-01");
    expect(calc(booked)[0].days).toBe(10);
    expect(calc([...booked, row("r", "REVERSE", "2026-01-15", 0, { target: "a" })])).toHaveLength(
      0,
    );
    expect(
      calc([
        ...booked,
        row("r", "RETURN", "2026-01-15", 0, { restored: [{ invoice: "X", amount: 300 }] }),
      ]),
    ).toHaveLength(0);
  });
  it("distinguishes observed zeroes from missing metrics and excludes competitor shelf data", () => {
    const data = {
      payoutRecords: [payout],
      marketEvents: [
        {
          payload: {
            record: {
              kind: "shelf",
              owner: "rival",
              platform: "Minutes",
              city: "DELHI",
              at: day,
              stock: 9,
            },
          },
        },
        {
          payload: { record: { kind: "ads", platform: "Minutes", at: day, paid: 400, spend: 100 } },
        },
      ],
      financeEvents: [],
      marginEvents: [],
      grnRecords: [{ platform: "Minutes", grnDate: day, grnRejectedQty: 0, invoicedQty: 4 }],
      reconciliations: [
        { platform: "Minutes", docDate: day, amountInr: 10, recoveredAmountInr: 4 },
      ],
      sorSnapshots: [{ platform: "Minutes", createdAt: day, soldUnits: 8, rtvUnits: 2 }],
      rateCards: [],
      supplyEvents: [],
    };
    const view = analyse(data as unknown as Parameters<typeof analyse>[0], q, category);
    expect(view.snapshot.points).toHaveLength(1);
    expect(view.markets[0].values).toMatchObject({
      returns: 20,
      roas: 4,
      leakage: 10,
      recovery: 40,
      rejection: 0,
    });
    expect(view.markets[0].values.onTime).toBeUndefined();
    expect(view.operations).toBe(90);
  });

  it("publishes only frozen approved medians and removes the full release after a withdrawal", async () => {
    const root = (await db.findOne("organizations", { id: org }))!;
    const refs = [];
    const prev = process.env.BENCHMARK_APPROVALS_JSON;
    try {
      for (let i = 0; i < 10; i++) {
        const id = randomUUID(),
          actor = randomUUID(),
          organizationId = randomUUID();
        await db.insertOne("organizations", {
          ...root,
          id: organizationId,
          slug: "tenant-" + organizationId,
          ingestEmail: organizationId + "@test.in",
          memberIds: [actor],
          ownerUserId: actor,
          workspaceMode: "LIVE",
        });
        const entry: BenchmarkEvent = {
          id,
          organizationId,
          actor,
          sequence: 1,
          createdAt: day,
          payload: {
            kind: "authorize",
            snapshot: {
              quarter: q,
              category,
              version,
              digest: "internal",
              points: [{ platform: "Minutes", values: { commission: 10.18, roas: 1.74 } }],
            },
          },
        };
        await db.insertOne("benchmarkEvents", entry);
        refs.push({ id, group: "distinct" + i });
      }
      process.env.BENCHMARK_APPROVALS_JSON = JSON.stringify([
        {
          quarter: q,
          version,
          privacyReview: "test-privacy",
          competitionReview: "test-competition",
          contributions: refs,
        },
      ]);
      const report = await publicView();
      expect(report.reports).toEqual([
        { quarter: q, category, platform: "Minutes", values: { commission: 10, roas: 1.5 } },
      ]);
      const first = (await db.findOne("benchmarkEvents", { id: refs[0].id }))!;
      await db.insertOne("benchmarkEvents", {
        ...first,
        id: randomUUID(),
        sequence: 2,
        payload: { kind: "withdraw", target: first.id },
      });
      expect((await publicView()).reports).toHaveLength(0);
    } finally {
      if (prev == null) delete process.env.BENCHMARK_APPROVALS_JSON;
      else process.env.BENCHMARK_APPROVALS_JSON = prev;
    }
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
const root = mkdtempSync(join(tmpdir(), "ps-core-"));
Object.assign(process.env, {
  RAZORPAY_KEY_ID: "rzp_test_qa",
  RAZORPAY_KEY_SECRET: "test-only",
  RAZORPAY_WEBHOOK_SECRET: "test-webhook",
  RAZORPAY_PLANS_JSON: JSON.stringify([
    { id: "plan_1", plan: "growth", cycle: "monthly" },
    { id: "plan_2", plan: "scale", cycle: "annual" },
  ]),
  INBOUND_WEBHOOK_SECRET: "ps-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
});
import { assess } from "../src/modules/reconciliation/revenue";
import { dailyRevenue } from "../src/modules/reconciliation/revenue.controller";
import { today } from "../src/modules/tax/finance";
const po = {
  platform: "Minutes",
  id: "po16",
  batchId: "b",
  poNumber: "PO1",
  internalSku: "S",
  skuTitle: "Tea",
  supplyModel: "OUTRIGHT",
  poQty: 10,
  unitLandingPriceInr: 10,
  fillRatePenaltyPct: 0,
  expiryDaysLeft: 15,
  creditDays: 30,
  status: "OPEN",
  createdAt: "2026-05-01",
} as const;
const data = (overrides: object) =>
  ({
    poRecords: [],
    grnRecords: [],
    debitNotes: [],
    creditNotes: [],
    payoutRecords: [],
    bankSettlements: [],
    sorSnapshots: [],
    rateCards: [],
    reconciliations: [],
    supplyEvents: [],
    investigations: [],
    financeEvents: [],
    ...overrides,
  }) as unknown as Parameters<typeof assess>[0];

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
describe("Revenue assurance", () => {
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
        email: "revenueqa@test.in",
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

  it("isolates tenants, serializes reviews, reopens changed evidence and snapshots once", async () => {
    const load = async () => (await get("revenue").expect(200)).body;
    await db.insertOne("poRecords", { ...po, organizationId: "other", id: "other16" });
    expect((await load()).summary.health).toBeNull();
    await db.insertOne("poRecords", { ...po, organizationId: org });
    const d = await load();
    const { key, fingerprint } = d.cases[0];
    const x = {
      key,
      fingerprint,
      owner: d.members[0].userId,
      note: "Checked with supplier",
      status: "Cleared",
      revision: d.revision,
    };
    await post("revenue")
      .send({ ...x, owner: "other" })
      .expect(400);
    const send = () => post("revenue").send(x);
    expect((await Promise.all([send(), send()])).map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await load()).summary.count).toBe(0);
    await db.updateOne("poRecords", { organizationId: org, id: po.id }, { poQty: 20 });
    await post("revenue")
      .send({ ...x, revision: 1 })
      .expect(409);
    expect((await load()).cases[0].status).toBe("Open");
    await dailyRevenue(db, org, today());
    await dailyRevenue(db, org, today());
    const after = await load();
    expect(after.trend).toEqual([after.summary]);
    expect(after.reviews).toHaveLength(1);
    const fresh = { ...x, revision: after.revision, fingerprint: after.cases[0].fingerprint };
    await db.updateOne(
      "organizations",
      { id: org },
      {
        accessRules: [
          {
            userId: x.owner,
            department: "Finance",
            profile: "Analyst",
            read: ["revenue"],
            write: ["revenue"],
            approve: false,
          },
        ],
      },
    );
    await post("revenue").send(fresh).expect(403);
    await db.updateOne("organizations", { id: org }, { accessRules: [], paidUntil: "2020-01-01" });
    await post("revenue").send(fresh).expect(403);
    expect((await load()).reviews).toHaveLength(1);
    await db.updateOne("organizations", { id: org }, { workspaceMode: "SANDBOX" });
    await get("revenue").expect(400);
  });
  it("uses shared terms and counts only outstanding claim paise once", () => {
    const r = assess(
      data({
        poRecords: [po],
        rateCards: [
          {
            platform: po.platform,
            id: "rate",
            categoryOrSku: "S",
            commissionPct: 2.5,
            handlingFeePerUnitInr: 0.1,
            creditDays: 30,
          },
        ],
        payoutRecords: [
          {
            ...po,
            id: "pay",
            payoutDate: "2026-05-04",
            grossSalesInr: 100,
            netPaidInr: 85,
            commissionInr: 10,
            adSpendInr: 5,
          },
        ],
        reconciliations: [
          {
            ...po,
            id: "claim",
            expectedPayoutInr: 100,
            actualPayoutInr: 85,
            amountInr: 15,
            recoveredAmountInr: 5.25,
          },
        ],
      }),
      "2026-05-10",
    );
    expect(r.previews[0].fees).toBe(350);
    expect(r.summary).toMatchObject({ outstanding: 975, preventable: 750, count: 2 });
  });
  it("distinguishes duplicate invoices from split lines, platforms and financial years", () => {
    const doc = {
      kind: "Invoice",
      ref: "INV",
      date: "2026-05-10",
      platform: "Minutes",
      sku: "S",
      po: "PO1",
      amount: 1000,
      batch: "b",
    };
    const run = (list: object[]) =>
      assess(
        data({
          investigations: [
            {
              payload: {
                kind: "source",
                docs: list.map((x, i) => ({ ...doc, id: String(i), ...x })),
              },
            },
          ],
        }),
        "2026-05-12",
      );
    expect(
      run([{}, { platform: "Zepto" }, { date: "2026-03-01" }, { raw: { lineId: "2" } }]).cases,
    ).toHaveLength(0);
    expect(run([{}, {}]).cases[0].rule).toBe("Repeated invoice");
  });
  it("counts latest received shipments and separates overdue balances", () => {
    const ship = (asn: string) => ({
      payload: {
        delivery: {
          asn,
          state: "Received",
          po,
          picks: [{ warehouse: "Delhi", qty: 10 }],
          accepted: [8],
          dispatch: "2026-05-02",
        },
      },
    });
    const financeEvents = [
      {
        id: "sale",
        payload: {
          kind: "SALE",
          platform: "MINUTES",
          invoice: "SALE1",
          gstin: "G",
          amount: 1020,
          due: "2026-05-10",
          date: "2026-05-02",
        },
      },
    ];
    const r = assess(
      data({ supplyEvents: [ship("A"), ship("A"), ship("B")], financeEvents }),
      "2026-05-12",
    );
    expect(r.warehouses[0]).toMatchObject({ risk: 20, count: 2, total: 20 });
    expect(r.summary).toMatchObject({ overdue: 1020, outstanding: 0, count: 2 });
  });

  it("compares like orders, finds excess credits and retains period reversal evidence", () => {
    const orders = [1, 2, 3, 4].map((i) => ({
      ...po,
      poNumber: "PO" + i,
      id: "o" + i,
      status: "FULFILLED",
    }));
    const payouts = orders.map((o, i) => ({
      ...o,
      id: "pay" + i,
      grossSalesInr: 100,
      netPaidInr: i === 3 ? 60 : 95,
      commissionInr: 0,
      adSpendInr: 0,
      payoutDate: "2026-05-02",
    }));
    const debitNotes = [
      {
        ...orders[3],
        id: "dn",
        debitNoteNumber: "D1",
        reason: "RTV",
        qtyDeducted: 5,
        amountInr: 10,
      },
    ];
    const creditNotes = [
      {
        ...orders[3],
        id: "cn",
        creditNoteNumber: "C1",
        linkedDebitNoteNumber: "D1",
        amountInr: 20,
        issueDate: "2026-05-10",
      },
    ];
    const item = {
      ...orders[3],
      id: "claim",
      amountInr: 50,
      expectedPayoutInr: 100,
      actualPayoutInr: 50,
      allocationLedger: [
        { id: "a", entryType: "BANK_UTR", amountPaisa: 2000, recordedAt: "2026-05-01" },
        {
          id: "b",
          entryType: "REVERSAL",
          amountPaisa: -2000,
          reverses: "a",
          recordedAt: "2026-06-01",
        },
      ],
    };
    const report = assess(
      data({
        poRecords: orders,
        payoutRecords: payouts,
        debitNotes,
        creditNotes,
        reconciliations: [item],
      }),
      "2026-06-02",
    );
    expect(report.cases.map((x) => x.rule).sort()).toEqual([
      "Credit mismatch",
      "Cross-period reversal",
      "Return spike",
      "Unusual deduction",
    ]);
    expect(report.summary.outstanding).toBe(5000);
  });

  it("uses approved credit days and flags debits above the invoice", () => {
    const invoice = {
      id: "inv",
      platform: "Minutes",
      kind: "Invoice",
      date: "2026-05-01",
      amount: 1000,
      ref: "INV-1",
      po: "PO1",
      sku: "S",
      batch: "b",
    };
    const investigations = [
      { payload: { kind: "source", docs: [invoice] } },
      {
        id: "p",
        payload: {
          kind: "draft",
          version: 1,
          policy: {
            platform: "Minutes",
            start: "2026-01-01",
            end: "2026-12-31",
            creditDays: 7,
            tolerance: 0,
            rules: [],
          },
        },
      },
      { payload: { kind: "approve", target: "p" } },
    ];
    const r = assess(
      data({
        investigations,
        debitNotes: [{ ...po, id: "d", debitNoteNumber: "DN", amountInr: 15, qtyDeducted: 1 }],
      }),
      "2026-05-10",
    );
    expect(r.cases.map((x) => x.rule).sort()).toEqual(["Contract delay", "Excess debit"]);
  });
});

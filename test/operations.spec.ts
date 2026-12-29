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
import { today } from "../src/modules/tax/finance";
import { commissionReview } from "../src/modules/rate-cards/commission";
import { OperationsController } from "../src/modules/simulator/operations.controller";
describe("Orders and availability", () => {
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
        email: "ops25qa@test.in",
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
  const read = async () => (await get("operations").expect(200)).body;
  const act = async (action: object, token = auth, expected = 201) => {
    const res = await post("operations")
      .set("Authorization", token)
      .send({ version: (await read()).version, action });
    if (res.status !== expected) throw new Error(res.status + JSON.stringify(res.body));
    return res.body;
  };
  const evidence = "doc-1";
  let ca: string;
  it("loads dated cards and rounds commission once", () => {
    const row = {
      platform: "Blinkit" as const,
      internalSku: sku,
      payoutDate: "2026-04-01",
      commissionInr: 200,
      grossSalesInr: 1000.05,
    };
    const card = {
      id: "current",
      platform: "Blinkit",
      categoryOrSku: "DEFAULT",
      commissionPct: 10,
    };
    const r = commissionReview(row, [
      card,
      { ...card, categoryOrSku: sku, effectiveTo: "2026-01-01", commissionPct: 18 },
    ] as any);
    expect(r.expectedCommissionInr).toBe(100.01);
    expect(r.overchargeInr).toBe(99.99);
  });
  const sku = "SKU7",
    warehouse = "NORTH",
    ean = "4006381333931";
  it("imports a PO once under contention", async () => {
    const meta = { organizationId: org, internalSku: sku, createdAt: new Date().toISOString() };
    await db.insertOne("skus", {
      ...meta,
      id: "ops25sku7",
      title: "Supply",
      mrp: 50,
      baseCogs: 10,
      ean13Barcode: ean,
      hsnCode: "1234",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 100,
      platformMappings: [],
      updatedAt: meta.createdAt,
    });
    const { orderHeader, version } = await read();
    const action = {
      kind: "orders",
      csv: orderHeader + "\nBlinkit,P1,SKU7,10,12.50,OUTRIGHT,7",
      evidence,
    };
    const res = await Promise.all([1, 2].map(() => post("operations").send({ version, action })));
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    await act(action, auth, 400);
    expect((await read()).orders[0].value).toBe(12500);
    const inv = await post("team/invite")
      .send({ email: "ops25-ca@example.com", role: "ca" })
      .expect(201);
    ca =
      "Bearer " +
      (
        await request(app.getHttpServer())
          .post("/api/team/accept")
          .send({ token: inv.body.invite.token, name: "Review CA", password: "Password123!" })
          .expect(201)
      ).body.token;
  });
  it("assigns an active order exception with forward-dated follow-up", async () => {
    const [item] = (await read()).exceptions;
    expect(item.reasons).toContain("Awaiting acceptance");
    const follow = { kind: "exception", line: item.id, due: today(), owner: "Manager", evidence };
    await act({ ...follow, due: "2001-01-01" }, auth, 400);
    await act({ ...follow, line: "unknown" }, auth, 400);
    await act(follow);
    expect((await read()).orders[0].owner).toBe("Manager");
    expect((await read()).exceptions[0].notes[0].note).toBe(evidence);
  });
  it("requires separate approval for receipts and counts", async () => {
    const { id } = await act({
      kind: "requisition",
      supplier: "Vendor",
      sku,
      warehouse,
      qty: 10,
      rate: "6.00",
      due: today(),
      evidence,
    });
    const approve = { kind: "approve", id, evidence };
    await act(approve, auth, 400);
    await act(approve, ca);
    const receipt = {
      kind: "receive",
      id,
      qty: 10,
      batch: "A1",
      manufactured: today(),
      expiry: "2099-01-01",
      evidence,
    };
    await act(receipt);
    await act(receipt, auth, 400);
    const lot = (await read()).batches[0].bins[0].lot;
    const count = await act({ kind: "count", lot, warehouse, counted: 8, evidence });
    await act({ ...approve, id: count.id }, ca);
    expect((await read()).batches[0].bins[0].free).toBe(8);
  });
  it("tracks stockout, ownership and restock without repeating incidents", async () => {
    await post("simulator/pincode-monitors").send({
      internalSku: sku,
      platform: "Blinkit",
      pinCode: "560001",
      city: "Bengaluru",
      dailyRunRate: 4,
      safetyStockDays: 3,
    });
    const monitor = (await read()).alerts[0].id;
    const poll = async (qty: number) => {
      const r = await post("simulator/pincode-monitors/poll").send({
        overrides: [
          {
            monitorId: monitor,
            status: qty ? "IN_STOCK" : "OOS",
            onHandEstimate: qty,
            etaMinutes: 12,
          },
        ],
      });
      expect(r.status).toBeLessThan(300);
      return (await read()).alerts[0];
    };
    const alert = await poll(0);
    expect(alert.suggested).toBe(12);
    await act({ kind: "ack", monitor, incident: alert.incident, owner: "Lead", evidence });
    expect((await poll(0)).owner).toBe("Lead");
    const progress = {
      kind: "progress",
      monitor,
      incident: alert.incident,
      stage: "Escalated",
      evidence,
    };
    await act(progress);
    await act(progress, auth, 400);
    const dashboard = await read();
    expect(dashboard.replenishment[0]).toMatchObject({ demand: 12, buy: 4, gap: 4 });
    expect(dashboard.suppliers[0]).toMatchObject({ fill: 100, otif: 100, received: 10 });
    const buy = {
      kind: "requisition",
      replenishment: true,
      sku,
      warehouse,
      supplier: "Vendor",
      due: today(),
      qty: 4,
      rate: "6",
      evidence: "restock",
    };
    await act({ ...buy, qty: 5 }, auth, 400);
    await act(buy);
    expect((await read()).replenishment[0]).toMatchObject({ pending: 4, buy: 0, gap: 4 });
    await act({ ...buy, evidence: "other" }, auth, 400);
    await post("simulator/pincode-monitors/poll")
      .send({
        monitorId: monitor,
        overrides: [{ monitorId: monitor, status: "LOW_STOCK", onHandEstimate: 1, etaMinutes: 12 }],
      })
      .expect(201);
    expect((await read()).alerts[0]).toMatchObject({ owner: "Lead", incident: alert.incident });
    expect((await poll(12)).incident).toBe("");
    expect((await read()).incidents[0]).toMatchObject({
      end: expect.any(String),
      updates: [{ stage: "Escalated" }, { stage: "Assigned" }],
    });
    await act({ ...progress, stage: "Investigating" }, auth, 400);
    expect((await read()).replenishment).toEqual([]);
  });

  it("compares all six amounts and rechecks independent approval", async () => {
    await db.insertOne("reconciliations", {
      id: "case7",
      organizationId: org,
      batchId: "ref",
      sourceRowNumber: 1,
      platform: "Blinkit",
      poNumber: "P1",
      sku,
      internalSku: sku,
      model: "OUTRIGHT",
      issueType: "GRN Short-Receipt",
      poQty: 10,
      invoicedQty: 10,
      grnAcceptedQty: 5,
      expectedPayoutInr: 125,
      actualPayoutInr: 25,
      amountInr: 100,
      deadlineHours: 10,
      parserVersion: "test",
      status: "PARTIAL_RECOVERED",
      recoveredAmountInr: 30,
      createdAt: new Date().toISOString(),
    });
    const { claims, referenceHeader } = await read();
    expect(claims[0]).toMatchObject({ short: 5, outstandingPaisa: 7000 });
    const reference = {
      kind: "reference",
      csv: referenceHeader + "\ncase7,125,25,100,30,0,70",
      evidence,
    };
    const bad = await act({ ...reference, csv: reference.csv + ".01" });
    const review = { kind: "review", id: bad.id, approved: true, evidence };
    await act(review, ca, 400);
    const good = await act(reference);
    await act({ ...review, id: good.id }, auth, 400);
    await act({ ...review, id: good.id }, ca);
    await act({ ...review, id: good.id }, ca, 400);
  });
  it("isolates stale readings and claims each scheduled run once", async () => {
    const url = process.env.PINCODE_TELEMETRY_API_URL;
    process.env.PINCODE_TELEMETRY_API_URL = "https://test.invalid";
    await post("simulator/pincode-monitors")
      .send({
        internalSku: sku,
        platform: "Blinkit",
        pinCode: "560002",
        city: "Bengaluru",
        dailyRunRate: 5,
        safetyStockDays: 3,
      })
      .expect(201);
    await act({ kind: "schedule", minutes: 15, email: false });
    const mock = jest.spyOn(global, "fetch").mockImplementation(async (_, init) => {
      const m = JSON.parse(String(init!.body)).monitors[0];
      return new Response(
        JSON.stringify({
          results: [
            {
              monitorId: m.monitorId,
              status: "OOS",
              onHandEstimate: 0,
              etaMinutes: 15,
              observedAt: new Date(m.pinCode === "560001" ? Date.now() : 0).toISOString(),
            },
          ],
        }),
      );
    });
    try {
      const controller = app.get(OperationsController);
      await Promise.all([controller.tick(), controller.tick()]);
      const data = await read();
      expect(data.quality).toContainEqual(
        expect.objectContaining({ area: "PIN", record: expect.stringContaining("560002") }),
      );
      expect(data.lastProbe.payload).toMatchObject({ checked: 1, failed: 1 });
      expect(mock).toHaveBeenCalledTimes(2);
      expect(data.alerts.find((a: { pinCode: string }) => a.pinCode === "560002").status).toBe(
        "UNKNOWN",
      );
    } finally {
      mock.mockRestore();
      if (url === undefined) delete process.env.PINCODE_TELEMETRY_API_URL;
      else process.env.PINCODE_TELEMETRY_API_URL = url;
    }
  });
  it("blocks agency access and prevents commercial imports by operations staff", async () => {
    for (const role of ["agency_buyer", "ops"]) {
      const inv = await post("team/invite")
        .send({ email: role + "25@example.com", role })
        .expect(201);
      const token =
        "Bearer " +
        (
          await request(app.getHttpServer())
            .post("/api/team/accept")
            .send({ token: inv.body.invite.token, name: "Review User", password: "Password123!" })
            .expect(201)
        ).body.token;
      const res = await request(app.getHttpServer())
        .get("/api/operations")
        .set("Authorization", token)
        .expect(role === "ops" ? 200 : 403);
      if (role === "ops") {
        expect(res.body.claims).toEqual([]);
        expect(res.body.orders[0].value).toBeNull();
        await act({ kind: "orders", csv: "junk", evidence }, token, 400);
      }
    }
  });

  it("reads authorized sheets incrementally, rejects changed terms and preserves rows on outage", async () => {
    const prior = process.env.ORDER_SHEETS_JSON;
    process.env.ORDER_SHEETS_JSON = JSON.stringify({
      [org]: {
        clientId: "test",
        clientSecret: "test",
        refreshToken: "test",
        sheetId: "allowlisted",
      },
    });
    const header = (await read()).orderHeader.split(",");
    let qty = 7;
    const mock = jest
      .spyOn(global, "fetch")
      .mockImplementation(async (url) =>
        String(url).includes("oauth2.")
          ? new Response(JSON.stringify({ access_token: "test" }))
          : new Response(
              JSON.stringify({ values: [header, ["Zepto", "P1", sku, qty, 50, "SOR", 10]] }),
            ),
      );
    try {
      const a = { kind: "sheet", evidence };
      const originalGrant = process.env.ORDER_SHEETS_JSON!;
      const scopes = JSON.parse(originalGrant);
      scopes[org].owner = "different-owner";
      process.env.ORDER_SHEETS_JSON = JSON.stringify(scopes);
      expect((await read()).sheet).toBe(false);
      await act(a, auth, 400);
      expect(mock).not.toHaveBeenCalled();
      process.env.ORDER_SHEETS_JSON = originalGrant;
      expect((await act(a)).imported).toBe(1);
      expect((await act(a)).imported).toBe(0);
      qty = 9;
      await act(a, auth, 400);
      mock.mockResolvedValueOnce(new Response(null, { status: 500 }));
      await act(a, auth, 503);
      expect(
        (await read()).orders.find((x: { platform: string }) => x.platform === "Zepto").qty,
      ).toBe(7);
    } finally {
      mock.mockRestore();
      if (prior === undefined) delete process.env.ORDER_SHEETS_JSON;
      else process.env.ORDER_SHEETS_JSON = prior;
    }
  });

  it("accepts distinct orders together and rejects replay or missing IDs", async () => {
    const before = await read();
    const lines = before.orders.map((x: { id: string }) => x.id);
    expect(lines.length).toBe(2);
    const action = { kind: "bulk", decision: "accept", lines, due: today(), evidence };
    await act({ ...action, lines: [lines[0], "foreign"] }, auth, 400);
    expect((await read()).version).toBe(before.version);
    await act(action);
    expect((await read()).orders.map((x: { state: string }) => x.state)).toEqual([
      "Accepted",
      "Accepted",
    ]);
    await act(action, auth, 400);
  });
  it("debits supplier stock once and reconciles partial credits before closing", async () => {
    const lot = (await read()).batches[0].id;
    const rma = {
      kind: "rma",
      lot,
      warehouse,
      source: "free",
      party: "vendor",
      direction: "Supplier",
      reason: "Quality",
      expected: "30.05",
      qty: 2,
      evidence: "RMA1",
    };
    const { id } = await act(rma);
    await act(rma, auth, 400);
    const step = { kind: "returnStep", id, stage: "In transit", evidence: "AWB1" };
    await act(step);
    await act(step, auth, 400);
    expect((await read()).batches[0].bins[0].free).toBe(6);
    await act({ ...step, stage: "Received" });
    const credit = { ...step, stage: "Credit", amount: "10.00", evidence: "CN1" };
    await act(credit);
    await act(credit, auth, 400);
    await act({ ...step, stage: "Closed" }, auth, 400);
    await act({ ...credit, evidence: "CN2", amount: "20.06" }, auth, 400);
    await act({ ...credit, evidence: "CN2", amount: "20.05" });
    await act({ ...step, stage: "Closed" });
    expect((await read()).returns[0]).toMatchObject({ stage: "Closed", settled: 3005 });
  });
});

import { forecast } from "../src/modules/simulator/fulfilment";
it("backtests only prior weekdays, excludes gaps and applies expiring seasonal factors", () => {
  const stamp = Date.parse("2027-04-01");
  const history = Array.from({ length: 100 }, (_, i) => [
    new Date(stamp - i * 86400000).toISOString().slice(0, 10),
    i ? 2 : 999,
  ]);
  const f = {
    history,
    available: 10,
    plan: { until: "2027-04-02", festival: 2, promotion: 1, season: 1 },
  } as unknown as Parameters<typeof forecast>[0];
  const out = forecast(f, "2027-04-01");
  expect(out.wape).toBe(0);
  expect(out.projections.map((x) => x.units)).toEqual([18, 34, 64, 184]);
  expect(out.projections[0].risk).toBe(100);
  expect(out.projections[3].risk).toBeNull();
  expect(forecast({ ...f, history: [] }, "2027-04-01").projections[0].units).toBeNull();
});
import { replenishment, suppliers } from "../src/modules/simulator/operations-review";
import type { OperationsEvent } from "../src/modules/simulator/operations";
describe("Operations review calculations", () => {
  it("covers each dark store once, excludes stale, recalled and expired units, and picks earliest expiry first", () => {
    const a = {
      internalSku: "S",
      platform: "Blinkit",
      darkStoreCode: "BL1",
      status: "OOS",
      suggested: 7,
    };
    const lot = {
      sku: "S",
      eligible: true,
      expiry: "2027-12-01",
      batch: "late",
      bins: [{ warehouse: "W", free: 20 }],
    };
    const [row] = replenishment(
      [
        a,
        { ...a, suggested: 5 },
        { ...a, platform: "Zepto", suggested: 3 },
        { ...a, status: "UNKNOWN", darkStoreCode: "OTHER" },
      ] as Parameters<typeof replenishment>[0],
      [
        lot,
        { ...lot, batch: "recalled", eligible: false, expiry: "2027-03-01" },
        { ...lot, batch: "expired", expiry: "2027-01-01" },
        { ...lot, batch: "early", expiry: "2027-04-10", bins: [{ warehouse: "W", free: 4 }] },
      ] as Parameters<typeof replenishment>[1],
      [],
      "2027-01-01",
    );
    expect(row).toMatchObject({
      demand: 10,
      stores: 2,
      buy: 0,
      picks: [
        { batch: "early", qty: 4 },
        { batch: "late", qty: 6 },
      ],
    });
  });
  it("scores overdue partial and late receipts using India dates, excluding future unfilled lines", () => {
    const journal: OperationsEvent[] = [];
    for (const [id, due, qty] of [
      ["on", "2027-01-02", 10],
      ["late", "2027-01-01", 10],
      ["partial", "2027-01-01", 4],
      ["future", "2027-01-05", 0],
    ] as const) {
      const e = (payload: OperationsEvent["payload"]) =>
        journal.push({
          id,
          createdAt: "2027-01-01T19:00:00Z",
          organizationId: "org",
          actor: "review",
          authorId: "id",
          sequence: journal.length + 1,
          payload,
        });
      e({
        kind: "requisition",
        sku: "S",
        supplier: "V",
        warehouse: "W",
        qty: 10,
        due,
        evidence: id,
        rate: "10",
      });
      e({ kind: "approve", id, evidence: id });
      if (qty)
        e({
          kind: "receive",
          id,
          qty,
          batch: id,
          manufactured: "2026-12-01",
          expiry: "2028-01-01",
          evidence: id,
        });
    }
    expect(suppliers(journal, "2027-01-03")[0]).toMatchObject({
      fill: 60,
      overdue: 6,
      scored: 3,
      onTime: 1,
      otif: 33.3,
    });
  });
});

import { intake, orderHeader } from "../src/modules/simulator/operations";
it("validates maximum-size PO files before persisting rows", () => {
  const rows = Array.from({ length: 500 }, (_, i) =>
    ["Blinkit", "P" + i, "S", 1, "4.65", "OUTRIGHT", 14].join(","),
  );
  const parse = (lines: string[]) =>
    intake(
      [orderHeader, ...lines].join("\n"),
      { skus: [{ internalSku: "S", title: "Oats" }], poRecords: [] } as unknown as Parameters<
        typeof intake
      >[1],
      { activeOrganizationId: "org" } as Parameters<typeof intake>[2],
      "test",
    );
  expect(parse(rows)).toHaveLength(500);
  expect(() => parse([...rows, rows[0]])).toThrow(/500/);
  expect(() => parse([...rows.slice(0, 499), rows[0]])).toThrow(/Duplicate/);
});

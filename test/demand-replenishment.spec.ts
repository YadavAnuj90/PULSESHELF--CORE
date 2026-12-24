import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";

const root = mkdtempSync(join(tmpdir(), "ps-plan43-"));
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-plan43-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
  RESEND_API_KEY: "",
});

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { EmailService } from "../src/modules/email/email.service";
import { today } from "../src/modules/tax/finance";

describe("PLAN 43 — Predictive Demand & Automated Replenishment", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderAuth: string;
  let caAuth: string;
  let opsAuth: string;
  let agencyAuth: string;
  let otherAuth: string;
  let orgId: string;

  const base = "/api/operations/replenishment";
  const req = (method: "get" | "post" | "delete", path: string, token = founderAuth, body?: object) => {
    const r = request(app.getHttpServer())[method](path).set("Authorization", token);
    return body ? r.send(body) : r;
  };
  const dateOffset = (d: number) =>
    new Date(Date.parse(today() + "T00:00:00Z") + d * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 2000 });
    await app.init();
    db = app.get(DatabaseService);
    expect(db.driverInfo.activeDriver).toBe(process.env.PS_TEST_REPLICA ? "mongodb" : "json");

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "founder43@pulseshelf.in",
        name: "Founder 43",
        brandName: "DemandCo QA",
        password: "Password123!",
      })
      .expect(201);
    founderAuth = "Bearer " + signup.body.token;
    orgId = signup.body.activeOrganization.id;

    const nowIso = new Date().toISOString();
    await db.insertOne("skus", {
      id: "sku_mature",
      organizationId: orgId,
      internalSku: "MATURE-1",
      title: "Mature Coffee 500g",
      mrp: 500,
      baseCogs: 250,
      hsnCode: "0901",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 180,
      unitsPerCarton: 10,
      platformMappings: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await db.insertOne("skus", {
      id: "sku_cold",
      organizationId: orgId,
      internalSku: "NEW-SKU",
      title: "New Cold Start Tea",
      mrp: 300,
      baseCogs: 120,
      hsnCode: "0902",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 180,
      unitsPerCarton: 12,
      platformMappings: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Seed 28 days of demand history for MATURE-1 with weekend spike + upward drift in last 7d
    for (let i = 28; i >= 1; i--) {
      const dt = dateOffset(-i);
      const dow = new Date(dt + "T00:00:00Z").getUTCDay();
      const baseQty = i <= 7 ? 32 : 16; // +100% drift in last 7d
      const qty = dow === 0 || dow === 6 ? baseQty + 10 : baseQty;
      await db.insertOne("supplyEvents", {
        id: `se_d_${i}`,
        organizationId: orgId,
        sequence: 29 - i,
        actor: "founder43@pulseshelf.in",
        authorId: signup.body.user.id,
        createdAt: nowIso,
        payload: {
          input: { kind: "demand", sku: "MATURE-1", date: dt, qty, evidence: "hist" },
          changes: [],
        },
      });
    }
    // Add supplier plan for MATURE-1 so lead/ROP/target/recommendedQty compute
    await db.insertOne("supplyEvents", {
      id: "se_plan_1",
      organizationId: orgId,
      sequence: 29,
      actor: "founder43@pulseshelf.in",
      authorId: signup.body.user.id,
      createdAt: nowIso,
      payload: {
        input: {
          kind: "plan",
          sku: "MATURE-1",
          supplier: "RoastMill",
          lead: 5,
          season: 1,
          festival: 1.2,
          promotion: 1,
          until: dateOffset(10),
          evidence: "plan",
        },
        changes: [],
      },
    });
    // Add PIN monitor for PIN-level demand
    await db.insertOne("pinCodeMonitors", {
      id: "pm_43",
      organizationId: orgId,
      platform: "Blinkit",
      pinCode: "122001",
      city: "Gurugram",
      darkStoreCode: "GGN-1",
      internalSku: "MATURE-1",
      skuTitle: "Mature Coffee 500g",
      dailyRunRate: 20,
      safetyStockDays: 4,
      dailyAdSpendInr: 500,
      enabled: true,
      lastStatus: "LOW_STOCK",
      lastOnHandEstimate: 10,
      lastCheckedAt: nowIso,
      observationSource: "QA",
      createdAt: nowIso,
    });

    for (const [role, email] of [
      ["ca", "ca43@pulseshelf.in"],
      ["ops", "ops43@pulseshelf.in"],
      ["agency_buyer", "agency43@pulseshelf.in"],
    ] as const) {
      const inv = await req("post", "/api/team/invite", founderAuth, { email, role }).expect(201);
      const accept = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: `${role} 43`, password: "Password123!" })
        .expect(201);
      if (role === "ca") caAuth = "Bearer " + accept.body.token;
      else if (role === "ops") opsAuth = "Bearer " + accept.body.token;
      else agencyAuth = "Bearer " + accept.body.token;
    }

    const other = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "other43@pulseshelf.in",
        name: "Other 43",
        brandName: "Other Brand 43",
        password: "Password123!",
      })
      .expect(201);
    otherAuth = "Bearer " + other.body.token;
  }, 120000);

  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("computes multi-model backtest, WAPE/bias, weekend lift, drift, confidence intervals, EOQ & working-capital cap", async () => {
    // Tight working capital budget (₹50,000 -> at ₹250 COGS max 200 units!)
    await req("post", `${base}/config`, founderAuth, {
      orderingCostInr: 2000,
      carryingRatePct: 20,
      workingCapitalBudgetInr: 50000,
      serviceLevelZ: 1.65,
      driftThresholdPct: 25,
    }).expect(201);

    const snap = await req("get", `${base}?horizon=14`, founderAuth).expect(200);
    const mature = snap.body.rows.find((r: { sku: string }) => r.sku === "MATURE-1");
    expect(mature).toBeDefined();
    expect(mature.isColdStart).toBe(false);
    expect(mature.backtestModels).toHaveLength(3);
    expect(mature.backtestModels[0].wapePct).toBeGreaterThanOrEqual(0);
    expect(mature.weekendLiftPct).toBeGreaterThan(0);
    expect(mature.driftStatus).toBe("DRIFT_UP");
    expect(mature.forecastLow).toBeLessThanOrEqual(mature.forecastMean);
    expect(mature.forecastHigh).toBeGreaterThanOrEqual(mature.forecastMean);
    expect(mature.eoqQty).toBeGreaterThan(0);
    expect(mature.capitalConstrainedQty).toBeLessThanOrEqual(200);
    expect(mature.capitalDeferredQty).toBeGreaterThan(0);
    expect(snap.body.pinDemand.length).toBeGreaterThanOrEqual(1);

    // Cold-start detection
    const coldCheck = await req("post", `${base}/overrides`, founderAuth, {
      sku: "NEW-SKU",
      overrideDailyRate: 12,
      horizonDays: 14,
      reason: "Launch campaign baseline",
      expiresOn: dateOffset(30),
    }).expect(201);
    expect(coldCheck.body.override.sku).toBe("NEW-SKU");

    // Persist model version history snapshot
    const ev = await req("post", `${base}/evaluate-models`, founderAuth, {}).expect(201);
    expect(ev.body.evaluatedCount).toBeGreaterThanOrEqual(1);

    const after = await req("get", base, founderAuth).expect(200);
    expect(after.body.modelVersions.length).toBeGreaterThanOrEqual(1);
    const newSku = after.body.rows.find((r: { sku: string }) => r.sku === "NEW-SKU");
    expect(newSku.modelUsed).toBe("HUMAN_OVERRIDE");

    await req("delete", `${base}/overrides/NEW-SKU`, founderAuth).expect(200);
  });

  it("enforces Maker-Checker PO approval, supplier notify, dispatch, restock verify, RBAC, tenant isolation & CSVs", async () => {
    const pRes = await req("post", `${base}/proposals`, founderAuth, {
      sku: "MATURE-1",
      supplier: "RoastMill",
      recommendedQty: 180,
      supplierEmail: "orders@roastmill.in",
    }).expect(201);
    const id = pRes.body.proposal.id;

    // Self-approval blocked
    await req("post", `${base}/proposals/${id}/decision`, founderAuth, {
      decision: "APPROVED",
      note: "Self approve attempt",
    }).expect(400);

    // Independent CA approves
    await req("post", `${base}/proposals/${id}/decision`, caAuth, {
      decision: "APPROVED",
      note: "Approved within Q4 capital limit",
    }).expect(201);

    // Supplier notification
    const nRes = await req("post", `${base}/proposals/${id}/notify-supplier`, caAuth, {
      supplierEmail: "orders@roastmill.in",
    }).expect(201);
    expect(nRes.body.proposal.status).toBe("APPROVED");
    expect(nRes.body.proposal.supplierNotificationStatus).toBe("SIMULATED");
    expect(nRes.body.ok).toBe(false);

    // Dispatch tracking
    const dRes = await req("post", `${base}/proposals/${id}/dispatch`, opsAuth, {
      carrier: "Delhivery",
      trackingRef: "DLV-9911",
      dispatchedQty: 180,
      etaDate: dateOffset(4),
    }).expect(201);
    expect(dRes.body.proposal.status).toBe("DISPATCHED");

    // Verified restock
    const vRes = await req("post", `${base}/proposals/${id}/verify-restock`, opsAuth, {
      receivedQty: 175,
      grnRef: "GRN-441",
      batchNumber: "RM-B01",
      warehouse: "NORTH",
      manufacturedDate: dateOffset(-10),
      expiryDate: dateOffset(150),
      closeShort: true,
      shortReason: "Supplier confirmed final shortage",
    }).expect(201);
    expect(vRes.body.proposal.status).toBe("VERIFIED_RESTOCKED");
    expect(vRes.body.proposal.restock.varianceQty).toBe(-5);
    expect(vRes.body.proposal.estimatedSpendPaisa).toBeNull();
    expect(
      (await db.findOne("inventoryBatches", { organizationId: orgId, batchNumber: "RM-B01" }))?.qtyAvailable,
    ).toBe(175);

    // RBAC & Tenant isolation
    const opsSnap = await req("get", base, opsAuth).expect(200);
    expect(opsSnap.body.config).toBeNull();
    expect(opsSnap.body.summary.workingCapitalBudgetInr).toBeNull();
    expect(opsSnap.body.summary.totalEstimatedSpendInr).toBeNull();
    await req("post", `${base}/config`, opsAuth, {
      orderingCostInr: 100,
      carryingRatePct: 10,
      workingCapitalBudgetInr: 1000,
    }).expect(403);
    await req("get", base, agencyAuth).expect(403);
    expect((await req("get", base, otherAuth).expect(200)).body.rows).toHaveLength(0);

    // Formula-safe CSV exports
    for (const t of ["forecasts", "proposals", "backtest"] as const) {
      const csv = await req("get", `${base}/export?type=${t}`, founderAuth).expect(200);
      expect(csv.headers["content-type"]).toContain("text/csv");
    }
  });

  const snap = async (query = "") => (await req("get", base + query, founderAuth).expect(200)).body;
  const post = (path: string, body: object, status = 201, auth = founderAuth) =>
    req("post", base + path, auth, body).expect(status);
  const settings = {
    orderingCostInr: 1000,
    carryingRatePct: 20,
    workingCapitalBudgetInr: 50000,
    serviceLevelZ: 1.65,
    driftThresholdPct: 25,
  };
  const sku = "MATURE-1";
  const proposal = { sku, supplier: "RoastMill", recommendedQty: 20 };
  const row = async (query = "") => (await snap(query)).rows.find((x: { sku: string }) => x.sku === sku);

  it("43.1 changes forecasts, safety stock and exports together and rejects invalid scenarios", async () => {
    for (const query of ["?horizon=oops", "?horizon=0", "?demand=-1", "?delay=91", "/export?horizon=100"]) {
      await req("get", base + query, founderAuth).expect(400);
    }
    const regular = await row();
    expect(regular.freeStock).toBe(175);
    const zero = await row("?demand=0");
    expect(zero).toMatchObject({
      recommendedQty: 0,
      forecastMean: 0,
      reorderPoint: 0,
      safetyStock: 0,
      eoqQty: 0,
    });
    const scenario = await row("?horizon=30&delay=3&demand=125");
    expect(scenario.forecastMean).toBeGreaterThan(regular.forecastMean);
    expect(scenario.leadDays).toBe(8);
    const csv = (
      await req("get", base + "/export?type=forecasts&horizon=30&delay=3&demand=125", founderAuth).expect(200)
    ).text;
    expect(csv).toContain(`"MATURE-1","${scenario.modelUsed}","NO","${scenario.forecastMean}"`);
    await post("/config", { ...settings, driftThresholdPct: 200, serviceLevelZ: 3 });
    const changed = await row();
    expect(changed.driftStatus).toBe("STABLE");
    expect(changed.safetyStock).toBeGreaterThan(regular.safetyStock);
    const override = {
      sku,
      overrideDailyRate: 0,
      reason: "Pause production",
      expiresOn: dateOffset(30),
      horizonDays: 30,
    };
    await post("/overrides", { ...override, expiresOn: dateOffset(-2) }, 400);
    await post("/overrides", { ...override, sku: "UNKNOWN" }, 400);
    await post("/overrides", override);
    expect(await row()).toMatchObject({
      recommendedQty: 0,
      forecastMean: 0,
      confidencePct: null,
      modelUsed: "HUMAN_OVERRIDE",
    });
    await post("/overrides", { ...override, horizonDays: 2, overrideDailyRate: 5 });
    expect((await row("?horizon=2")).forecastMean).toBe(10);
    expect((await row("?horizon=7")).forecastMean).toBeGreaterThan(10);
    await req("delete", base + "/overrides/" + sku, caAuth).expect(200);
    await post("/config", settings);
  });

  it("43.2 enforces funded packs, zero budgets, stale approvals and atomic batch proposals", async () => {
    await post("/config", { ...settings, workingCapitalBudgetInr: 0 });
    expect((await row()).capitalConstrainedQty).toBe(0);
    await post("/proposals", proposal, 400);
    await post("/config", settings);
    const plan = await snap();
    expect(plan.summary.totalEstimatedSpendInr).toBe(plan.summary.totalCapitalConstrainedUnits * 250);
    expect(plan.summary.totalEstimatedSpendInr).toBeLessThanOrEqual(50000);
    await post("/proposals", { ...proposal, recommendedQty: 21 }, 400);
    await post("/proposals", { ...proposal, recommendedQty: 210 }, 400);
    await post("/proposals", { ...proposal, scenario: { demand: 0 } }, 400);
    await post("/proposals/batch", { items: [proposal, proposal], scenario: {} }, 400);
    expect((await snap()).summary.pendingProposals).toBe(0);
    const batch = await post("/proposals/batch", { items: [proposal], scenario: {} }, 201, opsAuth);
    const p = batch.body.proposals[0];
    expect(p.unitCostInr).toBeNull();
    expect(p.estimatedSpendPaisa).toBeNull();
    expect((await snap()).summary.committedInr).toBe(5000);
    expect((await row()).recommendedQty).toBe(0);
    await post("/config", { ...settings, workingCapitalBudgetInr: 100 });
    await post(
      "/proposals/" + p.id + "/decision",
      { decision: "APPROVED", note: "Check budget" },
      400,
      caAuth,
    );
    await post(
      "/proposals/" + p.id + "/decision",
      { decision: "REJECTED", note: "Budget decreased" },
      201,
      caAuth,
    );
    expect((await snap()).summary.committedInr).toBe(0);
    await post("/config", settings);
  });

  it("43.3 serializes competing requests, masks costs and records only successful supplier delivery", async () => {
    const results = await Promise.all([1, 2].map(() => req("post", base + "/proposals", opsAuth, proposal)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    const p = results.find((r) => r.status === 201)!.body.proposal;
    const path = "/proposals/" + p.id;
    const version = (await req("get", "/api/operations", founderAuth)).body.version;
    await req("post", "/api/operations", founderAuth, {
      version,
      action: {
        kind: "requisition",
        sku,
        warehouse: "NORTH",
        supplier: "RoastMill",
        qty: 10,
        rate: "25",
        due: today(),
        evidence: "DUP43",
      },
    }).expect(400);
    await post(path + "/decision", { decision: "APPROVED", note: "Budget checked" }, 201, caAuth);
    const delivery = jest
      .spyOn(app.get(EmailService), "sendTransactional")
      .mockResolvedValueOnce({ driver: "resend", delivered: false, error: "Test rejection" })
      .mockResolvedValue({ driver: "resend", delivered: true, messageId: "local-mock" });
    try {
      const recipient = { supplierEmail: "mock@example.invalid" };
      const failed = await post(path + "/notify-supplier", recipient);
      expect(failed.body.ok).toBe(false);
      expect(failed.body.proposal).toMatchObject({
        status: "APPROVED",
        supplierNotificationStatus: "FAILED",
      });
      expect(failed.body.proposal.supplierNotifiedAt).toBeUndefined();
      const sent = await post(path + "/notify-supplier", recipient);
      expect(sent.body.proposal.status).toBe("SUPPLIER_NOTIFIED");
      await post(path + "/notify-supplier", recipient, 400);
      expect(delivery).toHaveBeenCalledTimes(2);
      expect(delivery.mock.calls[0][0].idempotencyKey).toBe(delivery.mock.calls[1][0].idempotencyKey);
    } finally {
      delivery.mockRestore();
    }
    await post(
      path + "/dispatch",
      { carrier: "Courier", trackingRef: "TRK", dispatchedQty: 21, etaDate: dateOffset(1) },
      400,
      opsAuth,
    );
    await post(
      path + "/dispatch",
      { carrier: "Courier", trackingRef: "TRK", dispatchedQty: 20, etaDate: dateOffset(1) },
      201,
      opsAuth,
    );
    const receipt = {
      warehouse: "NORTH",
      receivedQty: 10,
      grnRef: "GRN-442",
      batchNumber: "PART1",
      manufacturedDate: dateOffset(-4),
      expiryDate: dateOffset(155),
    };
    await post(path + "/verify-restock", { ...receipt, receivedQty: 21 }, 400, opsAuth);
    const first = await post(path + "/verify-restock", receipt, 201, opsAuth);
    expect(first.body.proposal.status).toBe("DISPATCHED");
    await post(path + "/verify-restock", { ...receipt, batchNumber: "PART2" }, 400, opsAuth);
    expect(await db.count("inventoryBatches", { organizationId: orgId, batchNumber: "PART2" })).toBe(0);
    const last = await post(
      path + "/verify-restock",
      { ...receipt, batchNumber: "PART2", grnRef: "GRN-443" },
      201,
      opsAuth,
    );
    expect(last.body.proposal.restock).toMatchObject({ receivedQty: 20, varianceQty: 0 });
    expect(last.body.proposal.receipts).toHaveLength(2);
    expect((await row()).freeStock).toBe(195);
    await post(path + "/verify-restock", receipt, 400, opsAuth);
    expect((await snap()).summary.committedInr).toBe(0);
  });
  it("43.4 retains model versions and treats stale PIN availability as unknown", async () => {
    await db.updateOne(
      "pinCodeMonitors",
      { organizationId: orgId, id: "pm_43" },
      { lastCheckedAt: dateOffset(-3) + "T00:00:00Z" },
    );
    const version = await post("/evaluate-models?horizon=7", {});
    expect(version.body.version).toMatch(/^v2[.]/);
    const data = await snap();
    expect(data.modelVersions[0].horizon).toBe(7);
    expect(data.pinDemand[0]).toMatchObject({ need: null, onHand: null });
    const p = await post("/proposals", proposal);
    const path = "/proposals/" + p.body.proposal.id;
    await post(path + "/decision", { decision: "APPROVED", note: "Valid order" }, 201, caAuth);
    await post(path + "/cancel", { note: "Approved supplier unavailable" }, 201, caAuth);
    expect((await snap()).summary.committedInr).toBe(0);
  });

  it("shares commitments with Orders and excludes stale demand from procurement", async () => {
    const version = (await req("get", "/api/operations", founderAuth)).body.version;
    const manual = {
      kind: "requisition",
      sku,
      warehouse: "NORTH",
      supplier: "RoastMill",
      qty: 10,
      rate: "25.01",
      due: today(),
      evidence: "PUR43",
    };
    await req("post", "/api/operations", founderAuth, { version, action: { ...manual, qty: 3000 } }).expect(
      400,
    );
    await req("post", "/api/operations", founderAuth, { version, action: manual }).expect(201);
    expect((await snap()).summary.committedInr).toBe(250.1);
    expect((await row()).recommendedQty).toBe(0);
    await post("/proposals", proposal, 400);
    const sequence = await db.count("supplyEvents", { organizationId: orgId });
    await db.insertOne("supplyEvents", {
      id: "old-demand",
      organizationId: orgId,
      sequence: sequence + 1,
      actor: "founder43@pulseshelf.in",
      authorId: "founder",
      createdAt: new Date().toISOString(),
      payload: {
        input: { kind: "demand", sku: "NEW-SKU", date: dateOffset(-15), qty: 400, evidence: "Old launch" },
        changes: [],
      },
    });
    const cold = (await snap()).rows.find((r: { sku: string }) => r.sku === "NEW-SKU");
    expect(cold).toMatchObject({ hasDemand: false, recommendedQty: 0, confidencePct: null });
  });
});

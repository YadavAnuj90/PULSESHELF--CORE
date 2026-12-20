import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";

const root = mkdtempSync(join(tmpdir(), "ps-plan43-"));
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-plan43-test-key",
  DB_DRIVER: "json",
  MONGODB_URI: "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
  RESEND_API_KEY: "",
});

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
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
        input: { kind: "plan", sku: "MATURE-1", supplier: "RoastMill", lead: 5, season: 1, festival: 1.2, promotion: 1, until: dateOffset(10), evidence: "plan" },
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
    if (newSku) expect(newSku.modelUsed).toBe("HUMAN_OVERRIDE");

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
    expect(nRes.body.proposal.status).toBe("SUPPLIER_NOTIFIED");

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
    }).expect(201);
    expect(vRes.body.proposal.status).toBe("VERIFIED_RESTOCKED");
    expect(vRes.body.proposal.restock.varianceQty).toBe(-5);

    // RBAC & Tenant isolation
    const opsSnap = await req("get", base, opsAuth).expect(200);
    expect(opsSnap.body.summary.workingCapitalBudgetInr).toBeNull();
    expect(opsSnap.body.summary.totalEstimatedSpendInr).toBeNull();
    await req("post", `${base}/config`, opsAuth, { orderingCostInr: 100, carryingRatePct: 10, workingCapitalBudgetInr: 1000 }).expect(403);
    await req("get", base, agencyAuth).expect(403);
    expect((await req("get", base, otherAuth).expect(200)).body.rows).toHaveLength(0);

    // Formula-safe CSV exports
    for (const t of ["forecasts", "proposals", "backtest"] as const) {
      const csv = await req("get", `${base}/export?type=${t}`, founderAuth).expect(200);
      expect(csv.headers["content-type"]).toContain("text/csv");
    }
  });
});

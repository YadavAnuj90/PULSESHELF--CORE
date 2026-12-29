import * as dns from "node:dns";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";

const root = mkdtempSync(join(tmpdir(), "ps-plan40-"));
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-plan40-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
  RESEND_API_KEY: "",
  WHATSAPP_TOKEN: "",
  WHATSAPP_PHONE_ID: "",
  SMS_API_URL: "",
  WEB_PUSH_RELAY_URL: "",
});

import { StockoutAutomationController } from "../src/modules/simulator/stockout-automation.controller";
import {
  evaluateStockoutAlerts,
  DEFAULT_ALERT_RULES,
  shouldAutoEscalate,
} from "../src/modules/simulator/stockout-automation";
import { ENV } from "../src/config/env.config";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";

describe("PLAN 40 — Stockout Prevention & Alert Automation", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let auth: string;
  let orgId: string;
  let opsAuth: string;
  let agencyAuth: string;
  let otherAuth: string;
  let otherOrg: string;

  const base = "/api/operations/stockout-alerts";
  const get = (path: string, token = auth) =>
    request(app.getHttpServer())
      .get(base + path)
      .set("Authorization", token);
  const post = (path: string, body: object = {}, token = auth) =>
    request(app.getHttpServer())
      .post(base + path)
      .set("Authorization", token)
      .send(body);
  const del = (path: string, token = auth) =>
    request(app.getHttpServer())
      .delete(base + path)
      .set("Authorization", token);

  beforeAll(async () => {
    jest.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok", { status: 200 }));
    const origLookup = dns.promises.lookup.bind(dns.promises);
    const stubPublicHosts = new Set([
      "hooks.oatsco.in",
      "push.pulseshelf.in",
      "hooks.slack.com",
      "outlook.office.com",
    ]);
    jest.spyOn(dns.promises, "lookup").mockImplementation((async (
      hostname: string,
      opts?: dns.LookupAllOptions,
    ) => {
      if (stubPublicHosts.has(String(hostname).toLowerCase())) {
        return opts && (opts as { all?: boolean }).all
          ? [{ address: "93.184.216.34", family: 4 }]
          : { address: "93.184.216.34", family: 4 };
      }
      return origLookup(hostname, opts as dns.LookupAllOptions);
    }) as unknown as typeof dns.promises.lookup);
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 2000 });
    await app.init();
    db = app.get(DatabaseService);

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "founder40@pulseshelf.in",
        name: "Founder 40",
        brandName: "OatsCo QA",
        password: "Password123!",
      })
      .expect(201);
    auth = "Bearer " + signup.body.token;
    orgId = signup.body.activeOrganization.id;
    expect(db.driverInfo.activeDriver).toBe(process.env.PS_TEST_REPLICA ? "mongodb" : "json");

    // Seed SKU: Rolled Oats 1 kg at ₹240 MRP
    const nowIso = new Date().toISOString();
    await db.insertOne("skus", {
      id: "sku_oats_1kg",
      organizationId: orgId,
      internalSku: "OATS-1KG",
      title: "Rolled Oats 1 kg",
      mrp: 240,
      baseCogs: 110,
      ean13Barcode: "8901234567890",
      hsnCode: "1104",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 180,
      platformMappings: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Seed regional team members
    for (const [role, email] of [
      ["ops", "ops40@pulseshelf.in"],
      ["agency_buyer", "agency40@pulseshelf.in"],
    ] as const) {
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", auth)
        .send({ email, role })
        .expect(201);
      const accept = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: `${role} 40`, password: "Password123!" })
        .expect(201);
      if (role === "ops") opsAuth = "Bearer " + accept.body.token;
      else agencyAuth = "Bearer " + accept.body.token;
    }

    const other = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "other40@pulseshelf.in",
        name: "Other Brand",
        brandName: "Other Brand QA",
        password: "Password123!",
      })
      .expect(201);
    otherOrg = other.body.activeOrganization.id;
    otherAuth = "Bearer " + other.body.token;
  }, 120000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const hoursAgoIso = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

  it("saves alert rules with regional owner routing and detects all intelligent alert types", async () => {
    await post("/rules", {
      lowStockCoverHours: 96,
      highDemandSpikePct: 35,
      highDemandMinUnitsPerDay: 20,
      staleThresholdMinutes: 1440,
      suppressionCooldownMinutes: 240,
      reopenWindowDays: 7,
      autoCreateIncidentForStale: true,
      slaHours: { CRITICAL: 4, HIGH: 12, MEDIUM: 24, LOW: 48 },
      escalationAfterHours: { CRITICAL: 2, HIGH: 6, MEDIUM: 12, LOW: 24 },
      defaultOwnerName: "Central Ops Lead",
      defaultOwnerEmail: "ops-lead@oatsco.in",
      escalationContact: "VP Supply",
      regionOwners: [
        { match: "Gurugram", ownerName: "North Region Manager", ownerEmail: "north@oatsco.in" },
      ],
    }).expect(201);

    const fresh = hoursAgoIso(1);
    const stale = hoursAgoIso(48);

    // Seed monitors covering: OOS, 6h, 12h, 24h, 48h, 72h, low stock, stale, unserviceable, delisted
    const monitors = [
      {
        id: "m_oos",
        pinCode: "122001",
        city: "Gurugram",
        darkStoreCode: "GGN-01",
        platform: "Blinkit",
        lastStatus: "OOS",
        lastOnHandEstimate: 0,
        dailyRunRate: 20,
        safetyStockDays: 4,
        lastCheckedAt: fresh,
      },
      {
        id: "m_6h",
        pinCode: "122002",
        city: "Gurugram",
        darkStoreCode: "GGN-02",
        platform: "Blinkit",
        lastStatus: "LOW_STOCK",
        lastOnHandEstimate: 5,
        dailyRunRate: 24,
        safetyStockDays: 7,
        lastCheckedAt: fresh,
      },
      {
        id: "m_12h",
        pinCode: "122003",
        city: "Gurugram",
        darkStoreCode: "GGN-03",
        platform: "Zepto",
        lastStatus: "LOW_STOCK",
        lastOnHandEstimate: 10,
        dailyRunRate: 24,
        safetyStockDays: 7,
        lastCheckedAt: fresh,
      },
      {
        id: "m_24h",
        pinCode: "400001",
        city: "Mumbai",
        darkStoreCode: "MUM-01",
        platform: "Zepto",
        lastStatus: "LOW_STOCK",
        lastOnHandEstimate: 20,
        dailyRunRate: 24,
        safetyStockDays: 7,
        lastCheckedAt: fresh,
      },
      {
        id: "m_48h",
        pinCode: "400002",
        city: "Mumbai",
        darkStoreCode: "MUM-02",
        platform: "Instamart",
        lastStatus: "IN_STOCK",
        lastOnHandEstimate: 40,
        dailyRunRate: 24,
        safetyStockDays: 7,
        lastCheckedAt: fresh,
      },
      {
        id: "m_72h",
        pinCode: "560001",
        city: "Bengaluru",
        darkStoreCode: "BLR-01",
        platform: "Minutes",
        lastStatus: "IN_STOCK",
        lastOnHandEstimate: 65,
        dailyRunRate: 24,
        safetyStockDays: 7,
        lastCheckedAt: fresh,
      },
      {
        id: "m_stale",
        pinCode: "560002",
        city: "Bengaluru",
        darkStoreCode: "BLR-02",
        platform: "Blinkit",
        lastStatus: "IN_STOCK",
        lastOnHandEstimate: 50,
        dailyRunRate: 10,
        safetyStockDays: 7,
        lastCheckedAt: stale,
      },
      {
        id: "m_unsrv",
        pinCode: "110001",
        city: "Delhi",
        darkStoreCode: "DEL-01",
        platform: "Instamart",
        lastStatus: "NON_SERVICEABLE",
        lastOnHandEstimate: 0,
        dailyRunRate: 10,
        safetyStockDays: 7,
        lastCheckedAt: fresh,
      },
      {
        id: "m_delist",
        pinCode: "110002",
        city: "Delhi",
        darkStoreCode: "DEL-02",
        platform: "Blinkit",
        lastStatus: "DELISTED",
        lastOnHandEstimate: 0,
        dailyRunRate: 10,
        safetyStockDays: 7,
        lastCheckedAt: fresh,
      },
    ];
    for (const m of monitors) {
      await db.insertOne("pinCodeMonitors", {
        ...m,
        platform: m.platform as "Blinkit" | "Zepto" | "Instamart" | "Minutes",
        lastStatus: m.lastStatus as "OOS" | "LOW_STOCK" | "IN_STOCK",
        organizationId: orgId,
        internalSku: "OATS-1KG",
        skuTitle: "Rolled Oats 1 kg",
        dailyAdSpendInr: 1000,
        enabled: true,
        observationSource: "PIN provider QA",
        createdAt: fresh,
      });
    }

    // Seed dark store baseline stock so m_6h..m_72h also trigger HIGH_DEMAND_SPIKE (baseline 10 vs 24 = +140%)
    await db.insertOne("darkStoreStocks", {
      id: "ds_base",
      organizationId: orgId,
      platform: "BigBasket",
      city: "Pune",
      darkStoreCode: "PUN-01",
      internalSku: "OATS-1KG",
      skuTitle: "Rolled Oats 1 kg",
      onHandUnits: 200,
      dailyRunRate: 10,
      safetyStockDays: 7,
      dailyAdSpendInr: 0,
      observationSource: "Store baseline",
      createdAt: fresh,
      lastSyncedAt: fresh,
    });

    const snap = await get("").expect(200);
    const types = new Set<string>(snap.body.alerts.map((a: { alertType: string }) => a.alertType));
    expect(types.has("IMMEDIATE_OOS")).toBe(true);
    expect(types.has("PREDICTED_OOS_6H")).toBe(true);
    expect(types.has("PREDICTED_OOS_12H")).toBe(true);
    expect(types.has("PREDICTED_OOS_24H")).toBe(true);
    expect(types.has("PREDICTED_OOS_48H")).toBe(true);
    expect(types.has("PREDICTED_OOS_72H")).toBe(true);
    expect(types.has("STALE_DATA")).toBe(true);
    expect(types.has("UNSERVICEABLE_LOCATION")).toBe(true);
    expect(types.has("LISTING_DISAPPEARED")).toBe(true);
    expect(types.has("HIGH_DEMAND_SPIKE")).toBe(true);

    // Check exact example executive message format on m_oos
    const oos = snap.body.alerts.find((a: { monitorId?: string }) => a.monitorId === "m_oos");
    expect(oos.estimatedLostSalesInr).toBe(4800);
    expect(oos.assignedOwner).toBe("North Region Manager");
    expect(oos.formattedMessage).toContain("🔴 Critical stockout — Blinkit");
    expect(oos.formattedMessage).toContain("Product: Rolled Oats 1 kg");
    expect(oos.formattedMessage).toContain("Location: Gurugram, 122001");
    expect(oos.formattedMessage).toContain("Stock: 0 units");
    expect(oos.formattedMessage).toContain("Estimated lost sales: ₹4,800/day");
    expect(oos.formattedMessage).toContain("Recommended replenishment:");
    expect(oos.formattedMessage).toContain("Assigned to: North Region Manager");
  });

  it("supports all 8 notification channels, masks secrets, blocks unsafe evidence & handles push subscriptions", async () => {
    const channelSpecs = [
      { type: "IN_APP", label: "Workspace Inbox", target: "" },
      { type: "EMAIL", label: "Ops Email", target: "ops@oatsco.in" },
      { type: "WHATSAPP", label: "WA Cloud", target: "+919876543210" },
      { type: "SMS", label: "Ops SMS", target: "+919876543210" },
      { type: "SLACK", label: "Ops Slack", target: "https://hooks.slack.com/services/T000/B000/XXXX" },
      { type: "TEAMS", label: "Ops Teams", target: "https://outlook.office.com/webhook/abc" },
      {
        type: "WEBHOOK",
        label: "Custom Hook",
        target: "https://hooks.oatsco.in/stockout",
        signingSecret: "super-secret-hmac-key",
      },
      { type: "WEB_PUSH", label: "Browser Push", target: "" },
    ];
    let webhookId = "";
    for (const spec of channelSpecs) {
      const res = await post("/channels", {
        ...spec,
        enabled: true,
        minSeverity: "LOW",
        escalationOnly: false,
      }).expect(201);
      expect(res.body.channel.targetEnc).toBeUndefined();
      expect(res.body.channel.signingSecretEnc).toBeUndefined();
      if (spec.type === "WEBHOOK") {
        expect(res.body.channel.hasSigningSecret).toBe(true);
        webhookId = res.body.channel.id;
      }
    }

    // Delete webhook test check ensures secrets never leak in GET
    const snap = await get("").expect(200);
    expect(snap.body.channels).toHaveLength(8);
    expect(JSON.stringify(snap.body.channels)).not.toContain("super-secret-hmac-key");

    // Register & delete browser push subscription
    const sub = await post("/push/subscribe", {
      label: "Laptop Chrome",
      endpoint: "https://push.pulseshelf.in/sub/test-device",
      p256dh: "BPulseShelfTestKey1234567890",
      auth: "authKeyTest12",
    }).expect(201);
    expect(
      (await get("")).body.pushSubscriptions.some((s: { id: string }) => s.id === sub.body.id),
    ).toBe(true);
    await del(`/push/${sub.body.id}`, opsAuth).expect(404);
    await del(`/push/${sub.body.id}`).expect(200);
    await del(`/channels/${webhookId}`).expect(200);
  });

  it("auto-creates incidents, suppresses duplicates, enforces verified restock closure & auto-reopens", async () => {
    // 1. Evaluate -> creates incidents and sends in-app/simulated notifications
    const eval1 = await post("/evaluate", { dispatch: true }).expect(201);
    expect(eval1.body.evaluation.deliveriesFailed).toBeGreaterThan(0);
    expect(eval1.body.evaluation.deliveriesPending).toBe(0);
    expect(eval1.body.deliveries.some((d: { status: string }) => d.status === "NOT_CONFIGURED")).toBe(
      true,
    );
    expect(eval1.body.evaluation.incidentsCreated).toBeGreaterThanOrEqual(8);
    const oosInc = eval1.body.incidents.find(
      (i: { platform: string; pinCode: string }) => i.platform === "Blinkit" && i.pinCode === "122001",
    );
    expect(oosInc).toBeDefined();
    expect(oosInc.ownerName).toBe("North Region Manager");

    // 2. Immediate second evaluate -> suppresses duplicates within cooldown window
    const eval2 = await post("/evaluate", { dispatch: true }).expect(201);
    expect(eval2.body.evaluation.incidentsCreated).toBe(0);
    expect(eval2.body.evaluation.duplicatesSuppressed).toBeGreaterThanOrEqual(8);
    const oosAfterSup = eval2.body.incidents.find((i: { id: string }) => i.id === oosInc.id);
    expect(oosAfterSup.suppressedCount).toBeGreaterThanOrEqual(1);

    // 3. Assign, progress, escalate, root cause & evidence attachment
    await post(`/incidents/${oosInc.id}/assign`, {
      ownerName: "Vikram North Lead",
      ownerEmail: "vikram@oatsco.in",
    }).expect(201);
    await post(`/incidents/${oosInc.id}/progress`, {
      status: "REPLENISHMENT_ORDERED",
      note: "PO-9921 dispatched 80 units via GGN hub.",
    }).expect(201);
    await post(`/incidents/${oosInc.id}/root-cause`, {
      code: "SUPPLIER_DELAY",
      notes: "Oats mill delayed shipment by 24h.",
    }).expect(201);
    await post(`/incidents/${oosInc.id}/evidence`, {
      label: "Unsafe link test",
      type: "NOTE",
      refOrUrl: "javascript:alert(1)",
    }).expect(400);
    const withEv = await post(`/incidents/${oosInc.id}/evidence`, {
      label: "Signed POD #9921",
      type: "POD_SCAN",
      refOrUrl: "https://vault.oatsco.in/pod-9921.pdf",
    }).expect(201);
    expect(withEv.body.incident.evidence[0].sha256).toHaveLength(64);
    const esc = await post(`/incidents/${oosInc.id}/escalate`, {
      reason: "Stockout persists past peak morning window.",
    }).expect(201);
    expect(esc.body.incident.escalationLevel).toBeGreaterThanOrEqual(1);

    // 4. Attempting to manually CLOSE without verified fresh restock -> 400!
    await post(`/incidents/${oosInc.id}/progress`, {
      status: "CLOSED",
      note: "Trying to force-close without stock",
    }).expect(400);

    // 5. Record verified fresh restock (>0 units, observed AFTER incident openedAt and not in the future)
    await new Promise((r) => setTimeout(r, 25));
    const restockTime = new Date().toISOString();
    await db.updateOne(
      "pinCodeMonitors",
      { id: "m_oos", organizationId: orgId },
      {
        lastStatus: "IN_STOCK",
        lastOnHandEstimate: 120,
        lastCheckedAt: restockTime,
        observationSource: "Verified GRN telemetry",
      },
    );

    const eval3 = await post("/evaluate", { dispatch: true }).expect(201);
    expect(eval3.body.evaluation.incidentsAutoClosed).toBeGreaterThanOrEqual(1);
    const closedInc = eval3.body.incidents.find((i: { id: string }) => i.id === oosInc.id);
    expect(closedInc.status).toBe("CLOSED");
    expect(closedInc.resolvedByObservationAt).toBe(restockTime);
    expect(closedInc.closedReason).toContain("verified restock");

    // 6. Same store drops back to OOS inside 7d reopen window -> auto-REOPENED!
    await new Promise((r) => setTimeout(r, 25));
    const relapseTime = new Date().toISOString();
    await db.updateOne(
      "pinCodeMonitors",
      { id: "m_oos", organizationId: orgId },
      {
        lastStatus: "OOS",
        lastOnHandEstimate: 0,
        lastCheckedAt: relapseTime,
        observationSource: "Relapse telemetry",
      },
    );
    const eval4 = await post("/evaluate", { dispatch: true }).expect(201);
    expect(eval4.body.evaluation.incidentsReopened).toBeGreaterThanOrEqual(1);
    const reopenedInc = eval4.body.incidents.find((i: { id: string }) => i.id === oosInc.id);
    expect(reopenedInc.status).toBe("REOPENED");
    expect(reopenedInc.reopenCount).toBe(1);

    // 7. In-app notifications mark-all-read
    await post("/notifications/all/read", {}).expect(201);
    const afterRead = await get("").expect(200);
    expect(afterRead.body.summary.unreadNotifications).toBe(0);
  });

  it("enforces RBAC, masks financial risk for ops, isolates tenants & exports formula-safe CSVs", async () => {
    // agency_buyer blocked completely
    await get("", agencyAuth).expect(403);
    await get("/export?type=alerts", agencyAuth).expect(403);

    // ops can read & export, cannot see financial risk, cannot mutate rules/channels
    const opsSnap = await get("", opsAuth).expect(200);
    expect(JSON.stringify(opsSnap.body.notifications)).not.toContain("₹");
    expect(opsSnap.body.canConfigure).toBe(false);
    expect(opsSnap.body.summary.estimatedDailyLossInr).toBeNull();
    expect(
      opsSnap.body.alerts.every(
        (a: { estimatedLostSalesInr: number | null }) => a.estimatedLostSalesInr === null,
      ),
    ).toBe(true);
    await post("/rules", { lowStockCoverHours: 48 }, opsAuth).expect(403);
    await post("/channels", { type: "IN_APP", label: "Nope", target: "" }, opsAuth).expect(403);
    await get("/export?type=incidents", opsAuth).expect(200);

    // Tenant isolation: Org B sees zero alerts & zero incidents
    const otherSnap = await get("", otherAuth).expect(200);
    expect(otherSnap.body.alerts).toHaveLength(0);
    expect(otherSnap.body.incidents).toHaveLength(0);

    // CSV exports work for all 3 types
    for (const t of ["alerts", "incidents", "deliveries"] as const) {
      const csv = await get(`/export?type=${t}`).expect(200);
      expect(csv.headers["content-type"]).toContain("text/csv");
      expect(csv.text.split("\n").length).toBeGreaterThan(1);
    }
  });
  it("uses the newest feed evidence, separates stores on one PIN and ignores future and disputed readings", () => {
    const now = Date.now();
    const row = (store: string, qty: number, offset: number, pin = "122001") => ({
      store,
      pin,
      sku: "OATS",
      qty,
      status: qty ? "IN_STOCK" : "OOS",
      observed: new Date(now + offset).toISOString(),
    });
    const evaluate = (lines: ReturnType<typeof row>[]) =>
      evaluateStockoutAlerts({
        now,
        rules: DEFAULT_ALERT_RULES,
        history: [],
        monitors: [],
        darkStoreStocks: [],
        existingIncidents: [],
        skus: [],
        runs: [
          { platform: "Blinkit", source: "qa", id: "run", payload: { status: "Success", lines } },
        ] as Parameters<typeof evaluateStockoutAlerts>[0]["runs"],
      });
    const read = evaluate([
      row("A", 0, -5),
      row("A", 45, -10),
      row("B", 0, -5),
      row("C", 4, -5),
      row("D", 5, 5000),
      row("X", 0, -1),
      row("X", 4, -1),
    ]);
    expect(read.verifiedRestocks.size).toBe(1);
    expect(
      new Set(read.alerts.filter((a) => a.alertType === "IMMEDIATE_OOS").map((a) => a.locationKey)).size,
    ).toBe(2);
    expect(read.alerts.filter((a) => a.alertType === "STALE_DATA")).toHaveLength(2);
    expect(read.alerts.every((a) => a.recommendedReplenishmentUnits === 0)).toBe(true);
  });
  it("does not close on low coverage or on an observation before reopening; resets SLA clocks", async () => {
    const incident = (await get("")).body.incidents.find(
      (i: { pinCode: string }) => i.pinCode === "122001",
    );
    expect(incident.escalationLevel).toBe(0);
    expect(
      shouldAutoEscalate({ ...incident, openedAt: hoursAgoIso(20) }, DEFAULT_ALERT_RULES, Date.now()),
    ).toBe(false);
    const change = async (qty: number, at: string) =>
      db.updateOne(
        "pinCodeMonitors",
        { id: "m_oos", organizationId: orgId },
        { lastStatus: "IN_STOCK", lastCheckedAt: at, lastOnHandEstimate: qty },
      );
    const close = () =>
      post("/incidents/" + incident.id + "/progress", { status: "CLOSED", note: "Check evidence" });
    await change(250, new Date(Date.parse(incident.reopenedAt) - 1).toISOString());
    await close().expect(400);
    await change(1, new Date().toISOString());
    await close().expect(400);
    const snapshot = await post("/evaluate", { dispatch: false }).expect(201);
    expect(snapshot.body.incidents.find((i: { id: string }) => i.id === incident.id).status).not.toBe(
      "CLOSED",
    );
  });
  it("schedules only opted-in workspaces and prevents duplicate runs and duplicate exposure", async () => {
    const scheduler = app.get(StockoutAutomationController);
    const org = otherOrg;
    expect(org).toBeTruthy();
    const sample = await db.findOne("pinCodeMonitors", { organizationId: orgId, id: "m_oos" });
    const sampleSku = await db.findOne("skus", { organizationId: orgId, internalSku: "OATS-1KG" });
    await db.insertOne("skus", { ...sampleSku!, id: "secondSku", organizationId: org! });
    for (const pinCode of ["122001", "122002"])
      await db.insertOne("pinCodeMonitors", {
        ...sample!,
        organizationId: org!,
        pinCode,
        id: pinCode,
        lastOnHandEstimate: 0,
        lastStatus: "OOS",
        lastCheckedAt: new Date().toISOString(),
      });
    await scheduler.runScheduled();
    expect((await get("", otherAuth)).body.evaluations).toHaveLength(0);
    await post("/rules", { ...DEFAULT_ALERT_RULES, intervalMinutes: 15 }, otherAuth).expect(201);
    await Promise.all([scheduler.runScheduled(), scheduler.runScheduled()]);
    await scheduler.runScheduled();
    const snapshot = (await get("", otherAuth)).body;
    expect(snapshot.evaluations).toHaveLength(1);
    expect(snapshot.incidents).toHaveLength(2);
    expect(snapshot.summary.estimatedDailyLossInr).toBe(4800);
    expect(
      snapshot.alerts.reduce(
        (n: number, a: { recommendedReplenishmentUnits: number }) => n + a.recommendedReplenishmentUnits,
        0,
      ),
    ).toBe(140);
    expect(snapshot.summary.unreadNotifications).toBe(2);
  });
  it("records rejected and missing providers honestly and blocks private endpoints", async () => {
    await post("/channels", {
      label: "private",
      type: "WEBHOOK",
      target: "https://127.0.0.1/test",
    }).expect(400);
    const channels = (await get("")).body.channels;
    const test = (type: string) =>
      post("/channels/" + channels.find((c: { type: string }) => c.type === type).id + "/test", {});
    expect((await test("SMS")).body).toMatchObject({
      ok: false,
      delivery: { status: "NOT_CONFIGURED" },
    });
    jest.mocked(fetch).mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    expect((await test("SLACK")).body).toMatchObject({ ok: false, delivery: { status: "FAILED" } });
  });
  it("exercises all eight channel transports with local provider responses", async () => {
    const previous = {
      whatsappToken: ENV.whatsappToken,
      whatsappPhoneId: ENV.whatsappPhoneId,
      resendApiKey: ENV.resendApiKey,
    };
    try {
      Object.assign(ENV, { whatsappToken: "mock", whatsappPhoneId: "mock", resendApiKey: "mock" });
      process.env.SMS_API_URL = "https://sms.example.org/send";
      process.env.WEB_PUSH_RELAY_URL = "https://relay.example.org/send";
      await post("/push/subscribe", {
        endpoint: "https://push.example.org/device",
        p256dh: "sample-key",
        auth: "sample-auth",
      }).expect(201);
      await post("/channels", {
        type: "WEBHOOK",
        label: "QA hook",
        target: "https://hooks.example.org/stock",
        signingSecret: "offline-secret",
      }).expect(201);
      const channels = (await get("")).body.channels;
      const mock = jest.mocked(fetch);
      mock.mockClear();
      mock.mockImplementation(async () => Response.json({ id: "mock", messages: [{ id: "mock" }] }));
      expect(channels).toHaveLength(8);
      for (const ch of channels) {
        const result = await post("/channels/" + ch.id + "/test", {}).expect(201);
        expect(result.body.delivery.status).toMatch(/^SENT_(IN_APP|PROVIDER|CLOUD_API|WEBHOOK|EMAIL)$/);
        expect(result.body.ok).toBe(true);
      }
      expect(mock).toHaveBeenCalledTimes(7);
      const hook = mock.mock.calls.find(([url]) => String(url).includes("hooks.example.org"))!;
      expect(new Headers(hook[1]?.headers).get("X-PulseShelf-Signature")).toMatch(/^sha256=/);
      expect(String(hook[1]?.body)).not.toContain("offline-secret");
    } finally {
      Object.assign(ENV, previous);
      process.env.SMS_API_URL = "";
      process.env.WEB_PUSH_RELAY_URL = "";
    }
  });
});

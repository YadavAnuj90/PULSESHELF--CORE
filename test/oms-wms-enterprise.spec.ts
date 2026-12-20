import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";

const root = mkdtempSync(join(tmpdir(), "ps-plan4142-"));
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-plan4142-test-key",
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

describe("PLAN 41 (Enterprise OMS) & PLAN 42 (Advanced WMS)", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderAuth: string;
  let caAuth: string;
  let opsAuth: string;
  let agencyAuth: string;
  let otherAuth: string;
  let orgId: string;

  const oms = "/api/operations/oms";
  const wms = "/api/operations/wms";
  const req = (method: "get" | "post", path: string, token = founderAuth, body?: object) => {
    const r = request(app.getHttpServer())[method](path).set("Authorization", token);
    return body ? r.send(body) : r;
  };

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
        email: "founder41@pulseshelf.in",
        name: "Founder 41",
        brandName: "PulseOps QA",
        password: "Password123!",
      })
      .expect(201);
    founderAuth = "Bearer " + signup.body.token;
    orgId = signup.body.activeOrganization.id;

    const nowIso = new Date().toISOString();
    await db.insertOne("skus", {
      id: "sku_granola",
      organizationId: orgId,
      internalSku: "GRAN-500",
      title: "Honey Granola 500g",
      mrp: 350,
      baseCogs: 140,
      ean13Barcode: "4006381333931",
      hsnCode: "1904",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 180,
      platformMappings: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await db.insertOne("skus", {
      id: "sku_granola_sub",
      organizationId: orgId,
      internalSku: "GRAN-400",
      title: "Almond Granola 400g",
      mrp: 300,
      baseCogs: 120,
      ean13Barcode: "8901112223341",
      hsnCode: "1904",
      gstSlab: 5,
      supplyModel: "OUTRIGHT",
      shelfLifeDays: 180,
      platformMappings: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    for (const [role, email] of [
      ["ca", "ca41@pulseshelf.in"],
      ["ops", "ops41@pulseshelf.in"],
      ["agency_buyer", "agency41@pulseshelf.in"],
    ] as const) {
      const inv = await req("post", "/api/team/invite", founderAuth, { email, role }).expect(201);
      const accept = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: `${role} 41`, password: "Password123!" })
        .expect(201);
      if (role === "ca") caAuth = "Bearer " + accept.body.token;
      else if (role === "ops") opsAuth = "Bearer " + accept.body.token;
      else agencyAuth = "Bearer " + accept.body.token;
    }

    const other = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "other41@pulseshelf.in",
        name: "Other Org",
        brandName: "Other Org 41",
        password: "Password123!",
      })
      .expect(201);
    otherAuth = "Bearer " + other.body.token;
  }, 120000);

  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("PLAN 41: unified inbox, duplicate protection, 14-stage lifecycle, backorders, substitutions (Maker-Checker), PODs & intelligence", async () => {
    // 1. Manual PO create + idempotency + duplicate rejection
    const poRes = await req("post", `${oms}/orders`, founderAuth, {
      platform: "Instamart",
      poNumber: "IM-PO-1001",
      internalSku: "GRAN-500",
      poQty: 120,
      unitLandingPriceInr: 200,
      supplyModel: "OUTRIGHT",
      idempotencyKey: "idem_im_1001",
    }).expect(201);
    const key = poRes.body.orderKey;
    expect(key).toBe("Instamart|IM-PO-1001|GRAN-500");

    const idemRes = await req("post", `${oms}/orders`, founderAuth, {
      platform: "Instamart",
      poNumber: "IM-PO-1001",
      internalSku: "GRAN-500",
      poQty: 120,
      unitLandingPriceInr: 200,
      idempotencyKey: "idem_im_1001",
    }).expect(201);
    expect(idemRes.body.duplicate).toBe(true);

    await req("post", `${oms}/orders`, founderAuth, {
      platform: "Instamart",
      poNumber: "IM-PO-1001",
      internalSku: "GRAN-500",
      poQty: 120,
      unitLandingPriceInr: 200,
    }).expect(409);

    // 2. Bulk CSV create
    await req("post", `${oms}/orders/bulk`, founderAuth, {
      csv: "platform,po,sku,units,unit_price,model,credit_days\nBlinkit,BL-PO-2001,GRAN-500,80,210,OUTRIGHT,30",
    }).expect(201);

    // 3. Priority, appointment, short supply + backorder
    const enc = encodeURIComponent(key);
    await req("post", `${oms}/orders/${enc}/priority`, founderAuth, {
      priority: "P1_CRITICAL",
      reason: "Festival peak allocation",
    }).expect(201);

    const start = new Date(Date.now() + 3600_000).toISOString();
    const end = new Date(Date.now() + 7200_000).toISOString();
    await req("post", `${oms}/orders/${enc}/appointment`, opsAuth, {
      hubName: "BLR-FC-01",
      dockBay: "BAY-07",
      slotStart: start,
      slotEnd: end,
      confirmationRef: "APPT-778",
    }).expect(201);

    const shortRes = await req("post", `${oms}/orders/${enc}/short-supply`, opsAuth, {
      shortUnits: 20,
      reason: "STOCK_OUT",
      createBackorder: true,
    }).expect(201);
    expect(shortRes.body.backorder.shortUnits).toBe(20);

    // 4. Barcode verification (mismatch -> 400, match -> 201)
    await req("post", `${oms}/orders/${enc}/barcode-verify`, opsAuth, {
      ean: "8909999999999",
      batchNumber: "B1",
      qty: 100,
    }).expect(400);
    await req("post", `${oms}/orders/${enc}/barcode-verify`, opsAuth, {
      ean: "4006381333931",
      batchNumber: "B1",
      qty: 100,
    }).expect(201);

    // 5. POD attachment (unsafe scheme -> 400, valid -> SHA-256)
    await req("post", `${oms}/orders/${enc}/pod`, opsAuth, {
      asn: "ASN-1001",
      label: "Bad POD",
      refOrUrl: "javascript:alert(1)",
    }).expect(400);
    const podRes = await req("post", `${oms}/orders/${enc}/pod`, opsAuth, {
      asn: "ASN-1001",
      label: "Signed POD",
      refOrUrl: "https://vault.pulseops.in/pod-1001.pdf",
    }).expect(201);
    expect(podRes.body.pod.sha256).toHaveLength(64);

    // 6. Substitution Maker-Checker (Instamart allows substitutions; self-approve blocked)
    const subRes = await req("post", `${oms}/substitutions`, founderAuth, {
      orderKey: key,
      substituteSku: "GRAN-400",
      qty: 20,
      reason: "Temporary stock shortfall on 500g",
    }).expect(201);
    const subId = subRes.body.substitution.id;
    await req("post", `${oms}/substitutions/${subId}/decision`, founderAuth, {
      decision: "APPROVED",
      note: "Self approve attempt",
    }).expect(400);
    await req("post", `${oms}/substitutions/${subId}/decision`, caAuth, {
      decision: "APPROVED",
      note: "Independent CA approval",
    }).expect(201);

    // 7. Snapshot verifies 14-stage lifecycle, RBAC & tenant isolation
    const snap = await req("get", oms, founderAuth).expect(200);
    const im = snap.body.orders.find((o: { key: string }) => o.key === key);
    expect(im.lifecycle.steps).toHaveLength(14);
    expect(im.priority).toBe("P1_CRITICAL");
    expect(im.pods).toHaveLength(1);
    expect(snap.body.intelligence.totalOrders).toBe(2);

    const opsSnap = await req("get", oms, opsAuth).expect(200);
    expect(opsSnap.body.intelligence.penaltyExposureInr).toBeNull();
    expect(opsSnap.body.intelligence.lostOrderValueInr).toBeNull();
    await req("get", oms, agencyAuth).expect(403);
    expect((await req("get", oms, otherAuth).expect(200)).body.orders).toHaveLength(0);

    for (const t of ["orders", "backorders", "intelligence"] as const) {
      const csv = await req("get", `${oms}/export?type=${t}`, founderAuth).expect(200);
      expect(csv.headers["content-type"]).toContain("text/csv");
    }
  });

  it("rejects changed idempotency requests, unsupported quantities and fictitious stage completion", async () => {
    const path = oms + "/orders/" + encodeURIComponent("Instamart|IM-PO-1001|GRAN-500");
    const action = (name: string, payload: object) => req("post", path + "/" + name, opsAuth, payload);
    await req("post", oms + "/orders", founderAuth, {
      platform: "Instamart",
      poNumber: "IM-PO-1001",
      internalSku: "GRAN-500",
      poQty: 999,
      unitLandingPriceInr: 200,
      idempotencyKey: "idem_im_1001",
    }).expect(409);
    const snap = (await req("get", oms)).body;
    const line = snap.orders.find((o: { platform: string }) => o.platform === "Instamart");
    expect(line.shortUnits).toBe(20);
    expect(
      line.lifecycle.steps
        .filter((s: { done: boolean }) => s.done)
        .map((s: { stage: string }) => s.stage),
    ).toEqual(["ORDER_RECEIVED", "VALIDATION"]);
    expect(
      snap.orders.find((o: { platform: string }) => o.platform === "Blinkit").penaltyExposureInr,
    ).toBe(0);
    await action("short-supply", { shortUnits: 101, reason: "STOCK_OUT" }).expect(400);
    await action("barcode-verify", { qty: 21, batchNumber: "B1", ean: "4006381333931" }).expect(400);
    await action("pod", {
      asn: "ASN-1001",
      label: "Signed POD",
      refOrUrl: "https://vault.pulseops.in/pod-1001.pdf",
    }).expect(400);
    await req("post", oms + "/substitutions", opsAuth, {
      orderKey: line.key,
      substituteSku: "GRAN-400",
      qty: 101,
      reason: "Exceeds balance",
    }).expect(400);
    await req("post", oms + "/backorders/" + snap.backorders[0].id, opsAuth, {
      status: "FULFILLED",
      note: "No receipt yet",
    }).expect(400);
  });
  it("creates once under concurrency, rejects a mixed invalid import and cancels through the shared journal", async () => {
    const draft = {
      platform: "Blinkit",
      poNumber: "CANCEL/41",
      internalSku: "GRAN-500",
      poQty: 25,
      unitLandingPriceInr: 12.35,
      idempotencyKey: "cancel-41",
    };
    const create = () => req("post", oms + "/orders", founderAuth, draft).expect(201);
    const results = await Promise.all([create(), create()]);
    expect(results.map((r) => r.body.duplicate).sort()).toEqual([false, true]);
    const path = oms + "/orders/" + encodeURIComponent(results[0].body.orderKey);
    await req("post", oms + "/orders/bulk", founderAuth, {
      csv: [
        "platform,po,sku,units,unit_price,model,credit_days",
        "Blinkit,ROLLBACK,GRAN-500,1,12.55,OUTRIGHT,30",
        "Blinkit,BAD,GRAN-500,2,10.025,SOR,30",
      ].join("\n"),
    }).expect(400);
    expect(await db.count("poRecords", { organizationId: orgId, poNumber: "ROLLBACK" })).toBe(0);
    await req("post", path + "/short-supply", opsAuth, { shortUnits: 3, reason: "OTHER" }).expect(201);
    await req("post", path + "/cancel", opsAuth, { reason: "Buyer request" }).expect(403);
    await req("post", path + "/cancel", founderAuth, { reason: "Buyer request" }).expect(201);
    const snap = (await req("get", oms)).body;
    expect(snap.backorders.find((r: { poNumber: string }) => r.poNumber === draft.poNumber).status).toBe(
      "CANCELLED",
    );
    const supply = (await req("get", "/api/supply")).body;
    const line = supply.lines.find((r: { po: string }) => r.po === draft.poNumber);
    expect(line.state).toBe("Cancelled");
    await req("post", "/api/supply", founderAuth, {
      revision: supply.revision,
      action: { kind: "revise", po: line.id, due: supply.asOf, evidence: "revision" },
    }).expect(400);
    await req("post", path + "/short-supply", opsAuth, { shortUnits: 1, reason: "OTHER" }).expect(400);
  });
  it("enforces split limits and barcode checks through the supply desk", async () => {
    const day = (d: number) => new Date(Date.now() + 19800000 + d * 86400000).toISOString().slice(0, 10);
    const now = new Date().toISOString();
    const snapshot = async () => (await req("get", oms).expect(200)).body;
    const rule = (await snapshot()).rules.find((r: { platform: string }) => r.platform === "Blinkit");
    await req("post", oms + "/rules", founderAuth, {
      ...rule, maxSplitShipments: 2, requireBarcodeQc: true,
    }).expect(201);
    const created = await req("post", oms + "/orders", founderAuth, {
      platform: "Blinkit", poNumber: "SPLIT-41", internalSku: "GRAN-500", poQty: 10,
      unitLandingPriceInr: 100, idempotencyKey: "split-41",
    }).expect(201);
    const po = created.body.po.id;
    const path = oms + "/orders/" + encodeURIComponent(created.body.orderKey);
    await db.insertOne("inventoryBatches", {
      organizationId: orgId, id: "lot41", internalSku: "GRAN-500", batchNumber: "B41",
      warehouseLocation: "WH41", manufacturedDate: day(-5), expiryDate: day(150),
      qtyAvailable: 10, cartonCount: 1, createdAt: now, updatedAt: now,
    });
    const act = async (action: object, status = 201) =>
      (await req("post", "/api/supply", founderAuth, {
        revision: (await snapshot()).revision, action: { ...action, evidence: "split QA" },
      }).expect(status)).body;
    await act({ kind: "accept", po, due: day(2) });
    const reserve = { kind: "reserve", po, warehouse: "WH41", dispatch: day(0), appointment: day(1) };
    const { asn } = await act({ ...reserve, qty: 4 });
    await req("post", path + "/cancel", founderAuth, { reason: "Buyer request" }).expect(400);
    const ean = "4006381333931";
    const inspect = { kind: "inspect", asn, scans: [{ lot: "lot41", batch: "B41", ean, mrp: "350", label: true }] };
    await act(inspect, 400);
    await act({ kind: "pick", asn });
    await act({ kind: "pack", asn }, 400);
    await req("post", path + "/barcode-verify", opsAuth, { ean, batchNumber: "B41", qty: 4 }).expect(201);
    await act({ kind: "pack", asn });
    await act(inspect);
    const second = await act({ ...reserve, qty: 3 });
    await act({ ...reserve, qty: 3 }, 400);
    const order = (await snapshot()).orders.find((r: { id: string }) => r.id === po);
    expect(order.reserved).toBe(7);
    expect(order.lifecycle.steps.find((s: { stage: string }) => s.stage === "INVENTORY_ALLOCATION").done).toBe(false);
    await act({ kind: "pick", asn: second.asn });
    await act({ kind: "pack", asn: second.asn }, 400);
    const scan = { ean, batchNumber: "B41", qty: 3, asn: second.asn };
    await req("post", path + "/barcode-verify", opsAuth, scan).expect(201);
    await act({ kind: "cancel", asn: second.asn });
    const replacement = await act({ ...reserve, qty: 6 });
    await req("post", path + "/barcode-verify", opsAuth, scan).expect(400);
    await act({ kind: "pick", asn: replacement.asn });
    const rescan = () => req("post", path + "/barcode-verify", opsAuth, { ...scan, asn: replacement.asn }).expect(201);
    await rescan();
    await act({ kind: "pack", asn: replacement.asn }, 400);
    await rescan();
    await act({ kind: "pack", asn: replacement.asn });
  });
  it("PLAN 42: warehouses, bins, 7-bucket ledger, no-negative guard, FEFO picklist, recalls, Maker-Checker adjustments, transfers & offline sync", async () => {
    // 1. Setup 2 warehouses & bins
    await req("post", `${wms}/warehouses`, founderAuth, {
      code: "WH-GGN",
      name: "Gurugram Hub",
      city: "Gurugram",
      pincode: "122001",
      maxCapacityUnits: 20000,
      pickStrategy: "FEFO",
    }).expect(201);
    await req("post", `${wms}/warehouses`, founderAuth, {
      code: "WH-MUM",
      name: "Mumbai Hub",
      city: "Mumbai",
      pincode: "400001",
      maxCapacityUnits: 20000,
      pickStrategy: "FIFO",
    }).expect(201);

    const binA = await req("post", `${wms}/bins`, founderAuth, {
      warehouseCode: "WH-GGN",
      zone: "Z1",
      rack: "R01",
      shelf: "S01",
      bin: "B01",
      pickSequence: 10,
      capacityUnits: 1000,
    }).expect(201);
    const binB = await req("post", `${wms}/bins`, founderAuth, {
      warehouseCode: "WH-GGN",
      zone: "Z1",
      rack: "R01",
      shelf: "S01",
      bin: "B02",
      pickSequence: 5,
      capacityUnits: 1000,
    }).expect(201);
    const binMum = await req("post", `${wms}/bins`, founderAuth, {
      warehouseCode: "WH-MUM",
      zone: "Z1",
      rack: "R01",
      shelf: "S01",
      bin: "B01",
      pickSequence: 10,
      capacityUnits: 1000,
    }).expect(201);
    const locA = binA.body.bin.locationCode;
    const locB = binB.body.bin.locationCode;
    const locMum = binMum.body.bin.locationCode;

    // 2. Receive & putaway two batches with different expiry dates
    const soon = "2027-02-01";
    const later = "2027-09-01";
    await req("post", `${wms}/execute`, opsAuth, {
      type: "GOODS_RECEIPT",
      warehouseCode: "WH-GGN",
      locationCode: locA,
      sku: "GRAN-500",
      batchNumber: "LOT-LATER",
      expiryDate: later,
      qty: 100,
      ref: "GRN-1",
    }).expect(201);
    await req("post", `${wms}/execute`, opsAuth, {
      type: "PUTAWAY",
      warehouseCode: "WH-GGN",
      locationCode: locA,
      sku: "GRAN-500",
      batchNumber: "LOT-LATER",
      expiryDate: later,
      qty: 100,
      ref: "PUT-1",
    }).expect(201);
    await req("post", `${wms}/execute`, opsAuth, {
      type: "GOODS_RECEIPT",
      warehouseCode: "WH-GGN",
      locationCode: locB,
      sku: "GRAN-500",
      batchNumber: "LOT-SOON",
      expiryDate: soon,
      qty: 60,
      ref: "GRN-2",
    }).expect(201);
    await req("post", `${wms}/execute`, opsAuth, {
      type: "PUTAWAY",
      warehouseCode: "WH-GGN",
      locationCode: locB,
      sku: "GRAN-500",
      batchNumber: "LOT-SOON",
      expiryDate: soon,
      qty: 60,
      ref: "PUT-2",
    }).expect(201);

    // 3. No negative inventory guard
    await req("post", `${wms}/execute`, opsAuth, {
      type: "RESERVE",
      warehouseCode: "WH-GGN",
      locationCode: locB,
      sku: "GRAN-500",
      batchNumber: "LOT-SOON",
      qty: 999,
      ref: "BAD-RES",
    }).expect(400);

    // 4. Optimal FEFO picklist picks LOT-SOON first
    const pl = await req(
      "get",
      `${wms}/picklist?warehouseCode=WH-GGN&sku=GRAN-500&qty=80`,
      opsAuth,
    ).expect(200);
    expect(pl.body.allocatedQty).toBe(80);
    expect(pl.body.picks[0].batchNumber).toBe("LOT-SOON");
    expect(pl.body.picks[0].pickQty).toBe(60);
    expect(pl.body.picks[1].batchNumber).toBe("LOT-LATER");
    expect(pl.body.picks[1].pickQty).toBe(20);

    // 5. Recall hold blocks picking/allocation & excludes from picklist
    await req("post", `${wms}/recalls`, founderAuth, {
      sku: "GRAN-500",
      batchNumber: "LOT-SOON",
      reason: "Packaging seal inspection",
      active: true,
    }).expect(201);
    await req("post", `${wms}/execute`, opsAuth, {
      type: "RESERVE",
      warehouseCode: "WH-GGN",
      locationCode: locB,
      sku: "GRAN-500",
      batchNumber: "LOT-SOON",
      qty: 5,
      ref: "BLK-RES",
    }).expect(400);
    const plAfterRecall = await req(
      "get",
      `${wms}/picklist?warehouseCode=WH-GGN&sku=GRAN-500&qty=50`,
      opsAuth,
    ).expect(200);
    expect(
      plAfterRecall.body.picks.every((p: { batchNumber: string }) => p.batchNumber !== "LOT-SOON"),
    ).toBe(true);

    // 6. Maker-Checker adjustment approval
    const adjRes = await req("post", `${wms}/adjustments`, opsAuth, {
      warehouseCode: "WH-GGN",
      locationCode: locA,
      sku: "GRAN-500",
      batchNumber: "LOT-LATER",
      qtyDelta: -5,
      reason: "Cycle count variance",
    }).expect(201);
    await req("post", `${wms}/adjustments/${adjRes.body.adjustment.id}/decision`, opsAuth, {
      decision: "APPROVED",
      note: "ops forbidden",
    }).expect(403);
    await req("post", `${wms}/adjustments/${adjRes.body.adjustment.id}/decision`, caAuth, {
      decision: "APPROVED",
      note: "Verified physical count",
    }).expect(201);

    // 7. Inter-warehouse transfer (WH-GGN -> WH-MUM)
    const trf = await req("post", `${wms}/transfers`, opsAuth, {
      fromWarehouse: "WH-GGN",
      fromLocation: locA,
      toWarehouse: "WH-MUM",
      toLocation: locMum,
      sku: "GRAN-500",
      batchNumber: "LOT-LATER",
      qty: 30,
      ref: "TRF-01",
    }).expect(201);
    await req("post", `${wms}/transfers/${trf.body.transfer.id}/receive`, opsAuth, {}).expect(201);

    // 8. Barcode / QR scan lookup
    const scanBin = await req(
      "get",
      `${wms}/scan?code=${encodeURIComponent(binA.body.bin.qrPayload)}`,
      opsAuth,
    ).expect(200);
    expect(scanBin.body.kind).toBe("BIN");

    // 9. Conflict-safe idempotent offline mobile sync
    const sync1 = await req("post", `${wms}/sync`, opsAuth, {
      operations: [
        {
          clientOpId: "mob_ok_1",
          type: "RESERVE",
          warehouseCode: "WH-MUM",
          locationCode: locMum,
          sku: "GRAN-500",
          batchNumber: "LOT-LATER",
          qty: 10,
          ref: "MOB-1",
        },
        {
          clientOpId: "mob_conflict_1",
          type: "RESERVE",
          warehouseCode: "WH-MUM",
          locationCode: locMum,
          sku: "GRAN-500",
          batchNumber: "LOT-LATER",
          qty: 999,
          ref: "MOB-2",
        },
      ],
    }).expect(201);
    expect(sync1.body.applied).toBe(1);
    expect(sync1.body.conflicts).toBe(1);

    const sync2 = await req("post", `${wms}/sync`, opsAuth, {
      operations: [
        {
          clientOpId: "mob_ok_1",
          type: "RESERVE",
          warehouseCode: "WH-MUM",
          locationCode: locMum,
          sku: "GRAN-500",
          batchNumber: "LOT-LATER",
          qty: 10,
          ref: "MOB-1",
        },
      ],
    }).expect(201);
    expect(sync2.body.duplicatesSkipped).toBe(1);

    // 10. Balances, ledger integrity, cycle-count variance, transfer cancel, capacity cap, permissions & CSV exports
    const bal = await req("get", `${wms}/balances`, founderAuth).expect(200);
    // LOT-LATER: 100 - 5 adj = 95 -> 65 GGN + 20 MUM avail (+10 reserved); LOT-SOON: 60 avail => 145 available
    expect(bal.body.closing.available).toBe(145);
    expect(bal.body.closing.reserved).toBe(10);
    expect(bal.body.closing.inTransit).toBe(0);

    // 11. Bin storage capacity cap enforced on incoming GRN
    await req("post", `${wms}/execute`, opsAuth, {
      type: "GOODS_RECEIPT",
      warehouseCode: "WH-GGN",
      locationCode: locA,
      sku: "GRAN-500",
      batchNumber: "LOT-OVERFLOW",
      qty: 5000,
      ref: "OVF-1",
    }).expect(400);

    // 12. Dedicated cycle-count computes variance and auto-queues Maker-Checker adjustment
    const cc = await req("post", `${wms}/cycle-count`, opsAuth, {
      warehouseCode: "WH-GGN",
      locationCode: locA,
      sku: "GRAN-500",
      batchNumber: "LOT-LATER",
      bucket: "available",
      countedQty: 63,
      auditType: "PHYSICAL_AUDIT",
      reason: "2 units crushed in rack",
    }).expect(201);
    expect(cc.body.systemQty).toBe(65);
    expect(cc.body.variance).toBe(-2);
    expect(cc.body.adjustment.status).toBe("PENDING_APPROVAL");

    // 13. Cancel in-transit transfer restores stock cleanly to source available
    const trf2 = await req("post", `${wms}/transfers`, opsAuth, {
      fromWarehouse: "WH-GGN",
      fromLocation: locA,
      toWarehouse: "WH-MUM",
      toLocation: locMum,
      sku: "GRAN-500",
      batchNumber: "LOT-LATER",
      qty: 10,
      ref: "TRF-CANCEL-1",
    }).expect(201);
    await req("post", `${wms}/transfers/${trf2.body.transfer.id}/cancel`, opsAuth, {}).expect(201);
    const balAfterCancel = await req("get", `${wms}/balances`, founderAuth).expect(200);
    expect(balAfterCancel.body.closing.inTransit).toBe(0);
    expect(balAfterCancel.body.closing.available).toBe(145);

    // 14. Warehouse-level user permission enforcement for ops
    await req("post", `${wms}/permissions`, founderAuth, {
      warehouseCode: "WH-GGN",
      userEmail: "ops41@pulseshelf.in",
      canReceive: false,
      canPick: true,
      canPack: true,
      canDispatch: true,
      canAdjust: false,
    }).expect(201);
    await req("post", `${wms}/execute`, opsAuth, {
      type: "GOODS_RECEIPT",
      warehouseCode: "WH-GGN",
      locationCode: locA,
      sku: "GRAN-500",
      batchNumber: "LOT-DENY",
      qty: 5,
      ref: "DENY-1",
    }).expect(403);
    await req("post", `${wms}/cycle-count`, opsAuth, {
      warehouseCode: "WH-GGN",
      locationCode: locA,
      sku: "GRAN-500",
      batchNumber: "LOT-LATER",
      bucket: "available",
      countedQty: 65,
      auditType: "CYCLE_COUNT",
      reason: "Should be denied",
    }).expect(403);

    // 15. Ledger integrity proof + productivity + tenant isolation + CSV exports
    const snap = await req("get", wms, founderAuth).expect(200);
    expect(snap.body.ledgerIntegrity.valid).toBe(true);
    expect(snap.body.ledgerIntegrity.negativeBucketViolations).toBe(0);
    expect(snap.body.ledgerIntegrity.doubleAllocationCount).toBe(0);
    expect(snap.body.productivity.length).toBeGreaterThanOrEqual(2);
    await req("get", wms, agencyAuth).expect(403);
    expect((await req("get", wms, otherAuth).expect(200)).body.warehouses).toHaveLength(0);

    for (const t of ["locations", "balances", "ledger", "transfers"] as const) {
      const csv = await req("get", `${wms}/export?type=${t}`, founderAuth).expect(200);
      expect(csv.headers["content-type"]).toContain("text/csv");
    }
  });
});

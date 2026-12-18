import { today } from "../src/modules/tax/finance";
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
describe("Plan 07 supply", () => {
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
        email: "supplyqa@test.in",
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

  const nowDay = today();
  const day = (offset: number) =>
    new Date(Date.parse(nowDay) + 86400000 * offset).toISOString().slice(0, 10);
  const read = async () => (await get("supply").expect(200)).body;
  const act = async (a: object, status = 201) => {
    const r = await post("supply").send({
      revision: (await read()).revision,
      action: { evidence: "QA-007", ...a },
    });
    if (r.status !== status) throw Error(JSON.stringify(r.body));
    return r.body;
  };
  let asn: string;
  const sku = "SKU7",
    warehouse = "NORTH",
    ean = "4006381333931";
  it("imports existing POs and reserves eligible batches once under contention", async () => {
    const meta = { organizationId: org, internalSku: sku, createdAt: new Date().toISOString() };
    await db.insertOne("skus", {
      ...meta,
      id: "sku7",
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
    for (const platform of ["Minutes", "Zepto"] as const)
      await db.insertOne("poRecords", {
        ...meta,
        id: platform,
        batchId: "b7",
        poNumber: "PO7",
        platform,
        skuTitle: "Supply",
        supplyModel: "OUTRIGHT",
        poQty: 5,
        unitLandingPriceInr: 25,
        fillRatePenaltyPct: 2,
        expiryDaysLeft: 30,
        creditDays: 10,
        status: "OPEN",
      });
    for (const [id, expiry] of [
      ["old", 5],
      ["late", 99],
      ["first", 80],
    ] as const)
      await db.insertOne("inventoryBatches", {
        ...meta,
        id,
        batchNumber: id,
        warehouseLocation: warehouse,
        manufacturedDate: day(-20),
        expiryDate: day(expiry),
        qtyAvailable: 3,
        cartonCount: 1,
        updatedAt: meta.createdAt,
      });
    await act({ kind: "accept", po: "Minutes", due: nowDay });
    await act({ kind: "reject", po: "Zepto" });
    const reserve = {
      kind: "reserve",
      po: "Minutes",
      qty: 5,
      warehouse,
      dispatch: nowDay,
      appointment: nowDay,
      evidence: "pick",
    };
    const rev = (await read()).revision;
    const results = await Promise.all(
      [1, 2].map(() => post("supply").send({ action: reserve, revision: rev })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const d = await read();
    expect(d.lines).toHaveLength(2);
    expect(d.shipments[0].picks.map((x: any) => [x.lot, x.qty])).toEqual([
      ["first", 3],
      ["late", 2],
    ]);
    asn = d.shipments[0].asn;
    await act(reserve, 400);
    await post("simulator/batches/late/allocate").send({ qty: 1 }).expect(409);
  });
  it("requires valid scans and independent QC through GRN and settlement", async () => {
    const scans = ["first", "late"].map((lot) => ({
      lot,
      batch: lot,
      ean,
      mrp: "50",
      label: true,
    }));
    await act(
      { kind: "inspect", asn, scans: scans.map((s) => ({ ...s, ean: "4006381333932" })) },
      400,
    );
    await act({ kind: "inspect", asn, scans: scans.map((s) => ({ ...s, mrp: "60" })) }, 400);
    await act({ kind: "pack", asn }, 400);
    await act({ kind: "pick", asn });
    await act({ kind: "inspect", asn, scans }, 400);
    await act({ kind: "pack", asn });
    await act({ kind: "inspect", asn, scans });
    await act({ kind: "approve", asn }, 400);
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
          email: "supply-review07@test.in",
          password: "Password123!",
        })
        .expect(201)
    ).body;
    checker = "Bearer " + reviewer.token;
    auth = checker;
    await get("operations").expect(200).expect(r=>expect(r.body.orders).toEqual([]));
    await get("supply")
      .expect(200)
      .expect((r) => expect(r.body.lines).toHaveLength(0));
    const u = (await db.findOne("users", { email: "supply-review07@test.in" }))!;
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

    await act({ kind: "approve", asn });
    auth = maker;
    await act({ kind: "dispatch", asn });
    await act({ kind: "deliver", asn });
    const meta = {
      organizationId: org,
      internalSku: sku,
      platform: "Minutes" as const,
      poNumber: "PO7",
      batchId: "b7",
      createdAt: now,
    };
    await db.insertOne("grnRecords", {
      ...meta,
      id: "grn7",
      grnDate: nowDay,
      invoicedQty: 5,
      grnAcceptedQty: 5,
      grnRejectedQty: 0,
    });
    await act({ kind: "receive", asn, grn: "grn7", accepted: [2, 3] }, 400);
    await act({ kind: "receive", asn, grn: "grn7", accepted: [3, 2] });
    await act({ kind: "receive", asn, grn: "grn7" }, 400);
    expect((await read()).otif).toBe(100);
    await db.insertOne("payoutRecords", {
      ...meta,
      id: "pay7",
      payoutDate: nowDay,
      grossSalesInr: 125,
      commissionInr: 0,
      adSpendInr: 0,
      netPaidInr: 125,
      expectedNetInr: 125,
    });
    const a = nowDay + ",Minutes,27ABCDE1234F1Z5,";
    await send("SALE", a + "INV7,PO7," + nowDay + ",125,0,0,0,1234");
    await send("BANK", nowDay + ",HDFC,UTR7,125,Minutes");
    await send("ADVICE", a + "INV7,UTR7,REF7,125,0,0,pay7");
    const d = await read();
    expect(d.lines.find((x: any) => x.platform === "Minutes").financial.status).toBe(
      "Cash matched",
    );
    expect(d.batches.find((x: any) => x.id === "first").profit).toBe(4500);
  });
  it("limits customer returns to accepted lots and quarantines received units",async()=>{
 const op=async(action:object,status=201)=>(await post("operations").send({version:(await get("operations")).body.version,action}).expect(status)).body;
 const x={kind:"rma",direction:"Customer",party:"Minutes",lot:"first",warehouse,source:"free",reason:"Damage",evidence:"RET1",expected:"0",qty:3,asn};
 await op({...x,qty:4},400);
 const {id}=await op(x);
 await op({...x,evidence:"RET2"},400);
 const y={kind:"returnStep",id,stage:"In transit",evidence:"AWB"};
 await op(y);await op({...y,stage:"Received"});
 const batch=(await read()).batches.find((b:{id:string})=>b.id==="first");
 expect(batch.bins[0]).toMatchObject({free:0,quarantine:3});
 });
 it("conserves multi-warehouse stock, quarantines recalls and uses demand history", async () => {
    const base = { lot: "old", warehouse, qty: 2 };
    await act({ ...base, kind: "transfer", to: "West" });
    await act({ ...base, kind: "damage" }, 400);
    await act({ ...base, kind: "damage", qty: 1 });
    await act({ ...base, kind: "increase", warehouse: "East", qty: 1 });
    const registry = (await get("simulator/batches").expect(200)).body;
    const moved = registry.batches.find((x: { id:string }) => x.id === "old");
    expect(moved.qtyAvailable).toBe(3);
    expect(moved.managedLocations.sort()).toEqual(["EAST", "NORTH", "WEST"]);
    await act({ kind: "recall", lot: "old" });
    await act({ ...base, kind: "transfer", to: "East" }, 400);
    await act({ ...base, kind: "rtv", warehouse: "West", source: "quarantine" });
    await act({ kind: "closeRecall", lot: "old" }, 400);
    await act({
      kind: "plan",
      sku,
      supplier: "S",
      lead: 5,
      season: 1,
      festival: 2,
      promotion: 1,
      until: day(7),
    });
    await act({ kind: "demand", sku, date: nowDay, qty: 28 });
    const d = await read();
    expect(d.forecasts.find((x: any) => x.sku === sku)).toMatchObject({
      rate: 2,
      available: 1,
      short: 9,
    });
    expect(d.batches.find((x: any) => x.id === "old").recall).toBe("Open");
  });
  it("requires recall evidence for shipped units and preserves cancelled reservations", async () => {
    await act({ kind: "recall", lot: "first" });
    await act({ kind: "closeRecall", lot: "first" }, 400);
    await act({
      kind: "disposition",
      lot: "first",
      shipment: asn,
      evidence: "Customer confirmed quarantine",
    });
    await act({ kind: "closeRecall", lot: "first" },400);
    await act({kind:"rtv",lot:"first",warehouse,source:"quarantine",qty:3});
    await act({ kind: "closeRecall", lot: "first" });
    await act({ kind: "revise", po: "Zepto", due: day(1) });
    const r = await act({
      kind: "reserve",
      po: "Zepto",
      qty: 1,
      warehouse,
      dispatch: nowDay,
      appointment: day(1),
    });
    await act({ kind: "revise", po: "Zepto", due: day(2) }, 400);
    await act({kind:"withdraw",po:"Zepto"},400);
    await act({ kind: "cancel", asn: r.asn });
    const d = await read();
    expect(d.lines.find((x: any) => x.platform === "Zepto").remaining).toBe(5);
    expect(d.batches.find((x: any) => x.id === "late").bins[0].free).toBe(1);
    await act({kind:"withdraw",po:"Minutes"},400);
    await act({kind:"withdraw",po:"Zepto"});
    expect((await read()).lines.find((x:{platform:string})=>x.platform==="Zepto").state).toBe("Cancelled");
    await act({kind:"withdraw",po:"Zepto"},400);
  });
});

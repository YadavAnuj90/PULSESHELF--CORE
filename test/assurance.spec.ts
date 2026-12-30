import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
const root = mkdtempSync(join(tmpdir(), "ps-core-"));
// The scheduler scans all organizations. Keep unrelated suites' records out of this run.
const replica = process.env.PS_TEST_REPLICA ? new URL(process.env.PS_TEST_REPLICA) : null;
if (replica) replica.pathname = "/" + basename(root);
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: replica?.href ?? "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
});
import { initialized, report, snapshot } from "../src/common/finance";
import { AssuranceService } from "../src/modules/auth/assurance.service";
import {
  append,
  parseRows,
  templates,
  type Sources,
  type BookEvent,
} from "../src/modules/tax/finance";
import type { ReconciliationItem } from "../src/database/database.types";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
describe("Financial assurance", () => {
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
        email: "auditqa@test.in",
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

  it("supports several POs per invoice with separate tax registrations and payment caps", () => {
    const a = "2025-01-01,Minutes,27ABCDE1234F1Z5,INV,";
    const rows = a + "P1,2025-01-10,100,0,0,0,1234\n" + a + "P2,2025-01-10,200,0,0,0,1234";
    const source: Sources = {
      invoices: ["P1", "P2"].map((po, i) => ({
        id: po,
        platform: "MINUTES",
        invoice: "INV",
        date: "2025-01-01",
        po,
        amount: (i + 1) * 10000,
        gstin: "27ABCDE1234F1Z5",
      })),
      payouts: [{ id: "X", platform: "MINUTES", po: "P1", date: "2025-01-01", amount: 50000 }],
      reserved: new Set(),
      credits: [],
      recoveries: [],
    };
    const events: BookEvent[] = [];
    const postRow = (k: keyof typeof templates, r: string) =>
      append(
        events,
        parseRows(k, templates[k] + "\n" + r)[0],
        source,
        { id: "user", email: "a@b.in", activeOrganizationId: "org" },
        "founder",
      );
    expect(() => postRow("SALE_SPLIT", rows.replace("100", "101"))).toThrow();
    postRow("SALE_SPLIT", rows);
    expect(events[0].payload.amount).toBe(30000);
    expect(events[0].payload.links).toEqual(["P1", "P2"]);
    postRow("SALE", a.replace("27ABC", "29ABC") + "OTHER,2025-01-10,400,0,0,0,1234");
    postRow("BANK", "2025-01-01,BANK,U1,120,Minutes");
    expect(() => postRow("ADVICE", a + "U1,R1,101,0,0,X")).toThrow(/share/);
    postRow("ADVICE", a + "U1,R1,100,0,0,X");
    expect(events.at(-1)?.payload.po).toBe("P1");
  });
  it("matches paise totals on both stores, paginates deterministically and replays past status", async () => {
    const rows = Array.from({ length: 32 }, (_, i) => {
      const r = initialized(
        {
          id: "QA" + String(i).padStart(2, "0"),
          organizationId: org,
          platform: "Zepto",
          model: "OUTRIGHT",
          poNumber: "INV-777",
          sku: "Item",
          internalSku: "SK",
          batchId: "batch",
          issueType: "SHORTAGE",
          status: "OPEN",
          amountInr: 10.005,
          sourceRowNumber: i,
          poQty: 2,
          invoicedQty: 2,
          grnAcceptedQty: 1,
          expectedPayoutInr: 100,
          actualPayoutInr: 90,
          deadlineHours: 36,
          parserVersion: "test",
          createdAt: "2025-01-01T00:00:00.000Z",
        } as ReconciliationItem,
        "tester",
      );
      if (i === 0) {
        r.allocationLedger = [
          {
            entryType: "WRITE_OFF",
            referenceNumber: "R",
            amountPaisa: 500,
            id: "P",
            recordedByEmail: "a",
            recordedByUserId: "tester",
            recordedAt: "2025-01-02T00:00:00.000Z",
          },
        ];
        r.revision = 2;
        r.status = "PARTIAL_RECOVERED";
        r.history.push(snapshot(r, "tester", "part", "2025-01-02T00:00:00.000Z"));
      }
      return r;
    });
    await db.insertMany("reconciliations", rows);
    const current = (await get("enterprise?platform=Zepto&q=inv-777&page=2").expect(200)).body;
    expect(current.count).toBe(32);
    expect(current.rows).toHaveLength(7);
    expect(current.summary).toEqual(report(rows));
    expect(current.rows.at(-1).writtenOffPaisa).toBe(500);
    const old = (await get("enterprise?asOf=2025-01-01&status=OPEN&sort=due").expect(200)).body;
    expect(old.count).toBe(32);
    expect(old.summary.writtenOff).toBe(0);
    expect(old.rows[0].hours).toBe(18);
    await get("enterprise?from=2025-03-01&to=2025-01-01").expect(400);
  });
  it("keeps a reviewed run separate from future issues and deduplicates scheduled work", async () => {
    const run = (await post("enterprise/checks").send({}).expect(201)).body[0];
    expect(run.status).toBe("Clear");
    expect(run.output.open).toBe(32 * 1001 - 500);
    await post("enterprise/checks/review")
      .send({ id: run.id, reference: "audit", fingerprint: run.output.fingerprint })
      .expect(403);
    const svc = app.get(AssuranceService);
    const other = (
      await request(app.getHttpServer())
        .post("/api/auth/signup")
        .send({
          name: "Reviewer",
          brandName: "Reviewer firm",
          role: "brand",
          email: "ca_review@test.in",
          password: "Password123!",
        })
        .expect(201)
    ).body;
    const o = (await db.findOne("organizations", { id: org }))!;
    await db.updateOne(
      "organizations",
      { id: org },
      {
        memberIds: [...o.memberIds, other.user.id],
        members: [
          ...o.members!,
          {
            userId: other.user.id,
            email: other.user.email,
            name: other.user.name,
            role: "ca",
            joinedAt: new Date().toISOString(),
          },
        ],
      },
    );
    await db.updateOne("users", { id: other.user.id }, { activeOrganizationId: org });
    const reviewer = (await db.findOne("users", { id: other.user.id }))!;
    const reviewed = await svc.review(reviewer, run.id, run.output.fingerprint, "CA report 1");
    expect(reviewed[0].review?.reference).toBe("CA report 1");
    await expect(svc.review(reviewer, run.id, run.output.fingerprint, "again")).rejects.toThrow();
    await svc.tick();
    await svc.tick();
    const scheduled = await db.findMany("financialChecks", {
      organizationId: org,
      requestedBy: "scheduler",
    });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].status).toBe("Clear");
    expect(await db.count("financialChecks", { status: "Failed" })).toBe(0);
    await db.updateOne("reconciliations", { id: "QA02", organizationId: org }, { amountInr: 888 });
    const bad = (await post("enterprise/checks").send({}).expect(201)).body[0];
    expect(bad.status).toBe("Investigate");
    expect(bad.output.examples[0].id).toBe("QA02");
    await svc.scheduled(org, "2025-03-03");
    await svc.scheduled(org, "2025-03-03");
    expect(await db.count("tickets", { organizationId: org, status: "Open" })).toBe(1);
    expect((await db.findOne("financialChecks", { id: run.id }))?.review?.reference).toBe(
      "CA report 1",
    );
  });
  it("supports opt-in MFA on financial writes without blocking account setup", async () => {
    process.env.FINANCE_REQUIRE_MFA = "on";
    try {
      await post("finance").send({}).expect(403);
      await get("enterprise/account").expect(200);
    } finally {
      delete process.env.FINANCE_REQUIRE_MFA;
    }
  });

  it("scopes repeated source identifiers to the registration across uploads",async()=>{
    const send=(revision:number,gstin:string)=>post("investigations/source")
      .field("revision",revision).field("platform","Minutes")
      .attach("file",Buffer.from("kind,po,sku,ref,date,amount,qty,lineId,gstin\nInvoice,P1,A,I1,2025-01-01,60,3,1,"+gstin),"gst.csv");
    await send(0,"27ABCDE1234F1Z5").expect(201);
    await send(1,"29ABCDE1234F1Z5").expect(201);
    await send(2,"29ABCDE1234F1Z5").expect(409);
  });
});

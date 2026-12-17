import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
const root = mkdtempSync(join(tmpdir(), "ps-core-"));
Object.assign(process.env, {
  RESEND_API_KEY: "local-test",
  CLAIM_EVENT_SECRET: "12345678901234567890123456789012",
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
import { ClaimsService } from "../src/modules/reconciliation/claims.service";
import { initialized } from "../src/common/finance";
import JSZip from "jszip";
describe("Claims desk", () => {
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
        brandName: "Claims QA",
        role: "brand",
        email: "claims04@test.in",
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

  let maker: string, checker: string, owner: string;
  const claim = () =>
    db.findOne("reconciliations", { id: "desk", organizationId: org }).then((c) => c!);
  const send = async (action: unknown, status = 201) =>
    post("claims/desk")
      .send({ revision: (await claim()).revision, action })
      .expect(status);
  const comment = { kind: "comment", note: "Investigating missing goods" };
  const event = async (type: string, eventId: string, receipt = "receipt1", status = 201) => {
    const t = String(Math.floor(Date.now() / 1000)),
      body = {
        type,
        eventId,
        receipt,
        organizationId: org,
        caseId: "desk",
        message: "Response from the marketplace",
      };
    const sig = createHmac("sha256", process.env.CLAIM_EVENT_SECRET!)
      .update(t + "." + JSON.stringify(body))
      .digest("hex");
    return request(app.getHttpServer())
      .post("/api/claim-events")
      .set("x-claim-timestamp", t)
      .set("x-claim-signature", sig)
      .send(body)
      .expect(status);
  };
  afterEach(() => jest.restoreAllMocks());
  it("creates an owned discrepancy and enforces workspace isolation and exact evidence", async () => {
    maker = auth;
    const o = (await db.findOne("organizations", { id: org }))!;
    owner = o.ownerUserId;
    process.env.CLAIM_ROUTES = JSON.stringify({
      [org]: {
        Minutes: {
          email: "claims@example.org",
          ticket: "https://tickets.example.org/claim",
          required: ["Invoice", "PO"],
        },
      },
    });
    const now = new Date().toISOString();
    await db.insertOne(
      "reconciliations",
      initialized(
        {
          id: "desk",
          platform: "Minutes",
          organizationId: org,
          poNumber: "M1",
          internalSku: "SKU",
          sku: "Tea",
          batchId: "test",
          sourceRowNumber: 1,
          issueType: "Damaged stock",
          model: "OUTRIGHT",
          poQty: 2,
          invoicedQty: 2,
          grnAcceptedQty: 1,
          expectedPayoutInr: 200,
          actualPayoutInr: 100,
          amountInr: 100,
          deadlineHours: 72,
          createdAt: now,
          parserVersion: "QA",
          status: "OPEN",
        },
        "test",
      ),
    );
    await send({ kind: "create", owner, escalateTo: owner, days: [3, 7], priority: "Urgent" });
    await send(comment);
    await send({ kind: "prepare", note: "Check missing goods", channel: "email" }, 400);
    const reviewer = (
      await request(app.getHttpServer())
        .post("/api/auth/signup")
        .send({
          name: "Desk Reviewer",
          brandName: "Desk Other",
          role: "ca",
          email: "desk-review04@test.in",
          password: "Password123!",
        })
        .expect(201)
    ).body;
    checker = "Bearer " + reviewer.token;
    auth = checker;
    await get("claims/desk").expect(404);
    const u = (await db.findOne("users", { email: "desk-review04@test.in" }))!;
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
    auth = maker;
    await post("imports/upload")
      .send({
        platform: "Minutes",
        docType: "PO",
        fileName: "po.csv",
        content: "poNumber,internalSku,poQty,expectedPayoutInr\nM1,SKU,2,200\nOTHER,SKU,1,20",
      })
      .expect(201);
    await post("investigations/source")
      .field("platform", "Minutes")
      .field("revision", "0")
      .attach(
        "file",
        Buffer.from("kind,po,sku,ref,date,amount,qty\nInvoice,M1,SKU,INV10,2026-01-01,200,2"),
        "invoice.csv",
      )
      .expect(201);
    await send({ kind: "prepare", note: "Check missing goods", channel: "email" });
    await send({ kind: "approve" }, 400);
    const packet = (await claim()).workflow!.packages[0];
    const stored = await app
      .get(ClaimsService)
      .download((await db.findOne("users", { id: owner }))!, "desk", 1);
    const proof = await (await JSZip.loadAsync(stored)).file("claim.json")!.async("string");
    expect(proof).toContain("INV10");
    expect(proof).not.toContain("OTHER");
    expect(packet.sha256).toHaveLength(64);
    await post("success").send({revision:0,command:{kind:"authorize",specialist:u.id,bps:500,consent:true,reference:"Agreement QA"}}).expect(201);
    await post("success").send({revision:1,command:{kind:"assign",claim:"desk"}}).expect(201);
    auth = checker;
    await send({ kind: "approve" });
  });
  const runApproved = async (actionType: string) => {
    auth = maker;
    const proposal = {
      actionType,
      targetId: "desk",
      title: "Claims action",
      rationale: "Please review",
      formula: "impact",
      expectedImpactPaisa: 1,
      sourceRefs: [{ collection: "reconciliations", id: "desk", label: "desk" }],
    };
    const res = await post("ai/automation/propose").send(proposal).expect(201);
    expect(res.body.decision.expectedImpactPaisa).toBeGreaterThan(1);
    await post("ai/automation/propose").send(proposal).expect(409);
    const path = "ai/automation/" + res.body.decision.id;
    const approve = () =>
      post(path + "/decide").send({ decision: "APPROVE", note: "Checked packet" });
    await approve().expect(403);
    auth = checker;
    expect((await Promise.all([approve(), approve()])).map((r) => r.status).sort()).toEqual([
      200, 409,
    ]);
    const execute = () => post(path + "/execute").send({});
    const results = await Promise.all([execute(), execute()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    return results.find((r) => r.status === 200)!.body.executionResult;
  };
  it("retries with a stable key, requires a receipt, handles authenticated delivery and replies", async () => {
    const mock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "receipt1" })));
    expect((await runApproved("DISPATCH_CLAIM")).queued).toBe(true);
    expect(mock).not.toHaveBeenCalled();
    await app.get(ClaimsService).tick();
    const c = await claim(),
      w = c.workflow!;
    expect(w.sends[0].state).toBe("Retry");
    expect(c.status).toBe("OPEN");
    w.sends[0].next = "2000-01-01T00:00:00.000Z";
    await db.updateOne("reconciliations", { id: c.id }, { workflow: w });
    await Promise.all([app.get(ClaimsService).tick(), app.get(ClaimsService).tick()]);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(mock.mock.calls[0][1]?.headers).toEqual(mock.mock.calls[1][1]?.headers);
    expect((await claim()).status).toBe("DISPUTE_SUBMITTED");
    expect((await runApproved("ESCALATE_DISPUTE")).assignedTo).toBe(
      (await claim()).workflow!.escalateTo,
    );
    await send({ kind: "followedUp", note: "Contacted the escalation owner" });
    await request(app.getHttpServer()).post("/api/claim-events").send({}).expect(401);
    const waiting = (await claim()).workflow!;
    waiting.sends[0].next = "2000-01-01T00:00:00.000Z";
    await db.updateOne("reconciliations", { id: "desk" }, { workflow: waiting });
    mock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "receipt1", last_event: "delivered" })),
    );
    await app.get(ClaimsService).tick();
    expect((await claim()).workflow!.sends[0].state).toBe("Delivered");
    await event("delivered", "e1");
    expect((await event("delivered", "e1")).body.duplicate).toBe(true);
    await event("reply", "e2");
    await event("acknowledge", "e3");
    const workflow = (await claim()).workflow!;
    expect(workflow.stage).toBe("Acknowledged");
    workflow.nextReminder = "2000-01-01T00:00:00.000Z";
    await db.updateOne("reconciliations", { id: c.id }, { workflow });
    await app.get(ClaimsService).tick();
    expect((await claim()).workflow?.reminded).toEqual([3]);
    expect((await claim()).workflow!.taskOwner).toBe(owner);
    await send({ kind: "followedUp", note: "Spoke to the reviewer" });
    expect((await claim()).workflow!.taskOwner).toBe("");
    await event("reject", "e4");
    expect((await claim()).workflow!.stage).toBe("Rejected");
  });
  it("versions a resubmission, records a bounce and captures a ticket receipt", async () => {
    process.env.CLAIM_TICKET_TOKEN = "test";
    const mock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "receipt2" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ticketId: "ticket3" })));
    for (const channel of ["email", "ticket"]) {
      await send({ kind: "reopen", note: "Updated evidence" });
      auth = maker;
      await send({ kind: "prepare", note: "Review our claim", channel });
      auth = checker;
      await send({ kind: "approve" });
      await send({ kind: "submit", confirm: true });
      if (channel === "email") {
        await event("bounce", "bounce", "receipt2");
        expect((await claim()).workflow!.stage).toBe("Failed");
      }
    }
    await event("accept", "accepted", "ticket3");
    expect(mock.mock.calls[1][0]).toBe("https://tickets.example.org/claim");
    expect((await claim()).workflow?.packages).toHaveLength(3);
    expect((await get("claims")).body.metrics.acceptancePct).toBe(100);
  });
  it("serializes exact bank credits, protects closure and appends reversals", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await post("reconciliation/bank-utrs/parse-statement")
      .send({
        bankFormat: "GENERIC",
        csvText:
          "Date,Narration,UTR,Credit\n" +
          today +
          ",Flipkart,U411,40.20\n" +
          today +
          ",Flipkart,U412,59.80",
      })
      .expect(200);
    const { credits } = (await get("claims/desk")).body;
    const verify = (i: number) => ({
      kind: "verify",
      bankId: credits[i].id,
      confirm: true,
      note: "Bank recovery advice confirmed",
    });
    const revision = (await claim()).revision;
    expect(
      (
        await Promise.all(
          [1, 2].map(() => post("claims/desk").send({ revision, action: verify(0) })),
        )
      )
        .map((x) => x.status)
        .sort(),
    ).toEqual([201, 409]);
    await send(verify(0), 400);
    expect((await claim()).status).toBe("PARTIAL_RECOVERED");
    await send(verify(1));
    const c = await claim();
    expect(c.workflow?.stage).toBe("Closed");
    const score = (await get("ai/accuracy").expect(200)).body.metrics;
    expect(score.verifiedValueRealizedPaisa).toBe(10000);
    expect((await get("success").expect(200)).body.report).toMatchObject({recovered:10000,fees:500});
    await post("success").send({revision:2,command:{kind:"revoke"}}).expect(403);
    expect(score.evaluatedSampleCount).toBe(1);
    expect(score.brierScore).toBeGreaterThanOrEqual(0);
    expect((await get("claims")).body.metrics.verifiedPaisa).toBe(10000);
    const day = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
    const target = c.allocationLedger![0].id;
    await post("finance")
      .send({ revision: 0, kind: "RECOVERY", csv: "date,ref\n" + day + "," + target })
      .expect(201);
    await send({ kind: "reverse", entryId: target, note: "Bank returned the transfer" }, 400);
    const voucher = (await get("finance")).body.events[0];
    expect(voucher.payload.amount).toBe(c.allocationLedger![0].amountPaisa);
    await post("finance")
      .send({
        revision: 1,
        kind: "REVERSE",
        csv: "date,target,note\n" + day + "," + voucher.id + ",Bank return",
      })
      .expect(201);
    await send({
      kind: "reverse",
      entryId: c.allocationLedger![0].id,
      note: "Bank returned the transfer",
    });
    const next = await claim();
    const revised = (await get("ai/accuracy").expect(200)).body.metrics;
    expect(revised.evaluatedSampleCount).toBe(0);
    expect(revised.verifiedValueRealizedPaisa).toBe(10000 - c.allocationLedger![0].amountPaisa);
    const value=(await get("success").expect(200)).body.report;
    expect(value.recovered).toBe(10000-c.allocationLedger![0].amountPaisa);
    expect(value.fees).toBe(Math.round(value.recovered*.05));
    expect(next.status).toBe("PARTIAL_RECOVERED");
    expect(next.allocationLedger).toHaveLength(3);
    expect(next.workflow?.stage).toBe("Draft");
    expect(next.workflow?.timeline.some((t) => t.eventId === "e2")).toBe(true);
    expect((await get("claims")).body.metrics.verifiedPaisa).toBe(
      10000 - c.allocationLedger![0].amountPaisa,
    );
  });
});

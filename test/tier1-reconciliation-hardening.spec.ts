import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-t1-rec-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "200";
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";

function extractTallyXmlPaisaAmounts(xml: string): number[] {
  const matches = [...xml.matchAll(/<AMOUNT>(-?\d+\.\d{2})<\/AMOUNT>/g)];
  return matches.map((m) => Math.round(Number(m[1]) * 100));
}

describe("Tier 1.1 Hardening — Reconciliation State Machine, Maker-Checker, Immutable Paise Allocation Ledger & Dr===Cr", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let caToken = "";
  let tenantBToken = "";
  let orgId = "";

  let claimAId = "";
  let claimBId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);

    // 1. Signup Founder A
    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder Tier1",
        email: "founder-t1@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "Tier1 Foods Pvt Ltd",
      })
      .expect(201);

    founderToken = signupA.body.token;
    orgId = signupA.body.activeOrganization.id;

    // 2. Invite & join CA seat in same org (for Maker-Checker test)
    const inv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "ca-t1@pulseshelf.in", role: "ca" })
      .expect(201);

    const acceptCa = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: inv.body.invite.token,
        name: "CA Checker",
        password: "Password@123",
      })
      .expect(201);
    caToken = acceptCa.body.token;

    // 3. Signup isolated Tenant B
    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Rival Brand",
        email: "rival-t1@otherbrand.in",
        password: "Password@123",
        role: "brand",
        brandName: "Rival Brand Co",
      })
      .expect(201);
    tenantBToken = signupB.body.token;

    // 4. Load Sandbox data so we have live claims & payouts
    await request(app.getHttpServer())
      .post("/api/workspace/sandbox")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ action: "load" })
      .expect(200);

    const recs = await db.findMany("reconciliations", { organizationId: orgId });
    expect(recs.length).toBeGreaterThanOrEqual(2);
    claimAId = recs[0].id;
    claimBId = recs[1].id;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Enforces strict state machine: blocks backward jump DISPUTE_SUBMITTED -> OPEN", async () => {
    await request(app.getHttpServer())
      .patch(`/api/reconciliation/${claimAId}/status`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ status: "DISPUTE_SUBMITTED" })
      .expect(200);

    const res = await request(app.getHttpServer())
      .patch(`/api/reconciliation/${claimAId}/status`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ status: "OPEN" })
      .expect(400);

    expect(res.body.error || res.body.message).toMatch(/Illegal state transition/i);
  });

  it("2. Enforces Maker-Checker: submitter cannot self-approve, but CA seat can approve", async () => {
    // Founder submitted claimAId above -> self-approval MUST fail 403
    const selfApprove = await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimAId}/approve`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ note: "Trying to self-approve" })
      .expect(403);

    expect(selfApprove.body.error || selfApprove.body.message).toMatch(/Maker-Checker violation/i);

    // CA seat (different user) approves -> 200 OK
    const caApprove = await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimAId}/approve`)
      .set("Authorization", `Bearer ${caToken}`)
      .send({ note: "Verified signed POD & Debit Note" })
      .expect(200);

    expect(caApprove.body.item.makerCheckerStatus).toBe("APPROVED");
    expect(caApprove.body.item.approvedByUserId).not.toBe(
      caApprove.body.item.submittedByUserId
    );
  });

  it("3. Appends immutable paise allocations, supports idempotencyKey replays & blocks floats/over-allocation", async () => {
    const recB = await db.findOne("reconciliations", {
      id: claimBId,
      organizationId: orgId,
    });
    expect(recB).toBeTruthy();
    const totalPaisa = Math.round((recB?.amountInr ?? 0) * 100);
    const part1 = Math.floor(totalPaisa / 2);
    const part2 = totalPaisa - part1;

    // Reject float paise
    await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimBId}/allocations`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        entryType: "CREDIT_NOTE",
        referenceNumber: "CN-FLOAT-01",
        amountPaisa: 125.5,
      })
      .expect(400);

    // Append Part 1 (Credit Note)
    const first = await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimBId}/allocations`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        entryType: "CREDIT_NOTE",
        referenceNumber: "CN-2026-001",
        amountPaisa: part1,
        idempotencyKey: "alloc-key-part1",
      })
      .expect(200);

    expect(first.body.idempotentReplay).toBe(false);
    expect(first.body.allocatedPaisa).toBe(part1);
    expect(first.body.remainingPaisa).toBe(part2);
    expect(first.body.item.status).toBe("PARTIAL_RECOVERED");

    // Replay exact same idempotencyKey -> MUST NOT double-count!
    const replay = await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimBId}/allocations`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        entryType: "CREDIT_NOTE",
        referenceNumber: "CN-2026-001",
        amountPaisa: part1,
        idempotencyKey: "alloc-key-part1",
      })
      .expect(200);

    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.allocatedPaisa).toBe(part1);

    // Over-allocation guard -> part2 + 1 paise MUST fail 400
    const over = await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimBId}/allocations`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        entryType: "BANK_UTR",
        referenceNumber: "UTR-OVER-999",
        amountPaisa: part2 + 1,
      })
      .expect(400);
    expect(over.body.error || over.body.message).toMatch(/Over-allocation blocked/i);

    // Append exact remaining Part 2 (Bank UTR) -> transitions to terminal RECOVERED
    const second = await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimBId}/allocations`)
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        entryType: "BANK_UTR",
        referenceNumber: "HDFCN2600099123",
        amountPaisa: part2,
        idempotencyKey: "alloc-key-part2",
      })
      .expect(200);

    expect(second.body.allocatedPaisa).toBe(totalPaisa);
    expect(second.body.remainingPaisa).toBe(0);
    expect(second.body.item.status).toBe("RECOVERED");
    expect(second.body.item.allocationLedger).toHaveLength(2);

    // Terminal state guard: cannot mutate RECOVERED claim or append more allocations
    await request(app.getHttpServer())
      .patch(`/api/reconciliation/${claimBId}/status`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ status: "OPEN" })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimBId}/allocations`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        entryType: "BANK_UTR",
        referenceNumber: "UTR-AFTER-CLOSE",
        amountPaisa: 100,
      })
      .expect(400);
  });

  it("4. Guarantees 0-paise Dr === Cr balance on TallyPrime XML export", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/reconciliation/export/tally-xml")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    const amounts = extractTallyXmlPaisaAmounts(res.text);
    expect(amounts.length).toBeGreaterThan(0);
    const netPaisa = amounts.reduce((s, n) => s + n, 0);
    expect(netPaisa).toBe(0);
  });

  it("5. Enforces zero-trust tenant isolation on allocations & approvals", async () => {
    await request(app.getHttpServer())
      .get(`/api/reconciliation/${claimAId}/allocations`)
      .set("Authorization", `Bearer ${tenantBToken}`)
      .expect(404);

    await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimAId}/approve`)
      .set("Authorization", `Bearer ${tenantBToken}`)
      .send({})
      .expect(404);
  });
});

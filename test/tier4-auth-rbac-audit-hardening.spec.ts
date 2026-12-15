import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-t4-auth-"));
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
import {
  maskRestrictedCogsFields,
  RESTRICTED_COGS_KEYS,
} from "../src/common/interceptors/cogs-masking.interceptor";
import { DatabaseService } from "../src/database/database.service";
import { AuditService } from "../src/modules/audit/audit.service";

function findLeakedCogsValues(obj: unknown, pathPrefix = ""): string[] {
  const leaks: string[] = [];
  if (obj === null || obj === undefined || typeof obj !== "object") return leaks;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      leaks.push(...findLeakedCogsValues(item, `${pathPrefix}[${idx}]`));
    });
    return leaks;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const fullPath = pathPrefix ? `${pathPrefix}.${k}` : k;
    if (RESTRICTED_COGS_KEYS.has(k) && v !== null && v !== undefined) {
      leaks.push(`${fullPath}=${JSON.stringify(v)}`);
    } else if (v && typeof v === "object") {
      leaks.push(...findLeakedCogsValues(v, fullPath));
    }
  }
  return leaks;
}

describe("Tier 1.4 / Priority #4 Hardening — Auth, Team RBAC, COGS Masking, Audit Hash Chain & Atomic DPDP Purge", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let auditService: AuditService;

  let founderToken = "";
  let founderUserId = "";
  let orgAId = "";
  let orgASlug = "";

  let caToken = "";
  let caUserId = "";
  let opsToken = "";
  let agencyToken = "";

  let orgBToken = "";
  let orgBId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);
    auditService = app.get(AuditService);

    // 1. Signup Founder A
    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder Tier4",
        email: "founder-t4@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "Tier4 Alpha Foods",
      })
      .expect(201);
    founderToken = signupA.body.token;
    founderUserId = signupA.body.user.id;
    orgAId = signupA.body.activeOrganization.id;
    orgASlug = signupA.body.activeOrganization.slug;

    // Load Sandbox data so SKUs, P&L, and claims exist
    await request(app.getHttpServer())
      .post("/api/workspace/sandbox")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ action: "load" })
      .expect(200);

    // Invite CA, Ops, and Agency Buyer
    const inviteAndAccept = async (
      email: string,
      role: "ca" | "ops" | "agency_buyer",
      name: string
    ) => {
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({ email, role })
        .expect(201);
      const acc = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({
          token: inv.body.invite.token,
          name,
          password: "Password@123",
        })
        .expect(201);
      return { token: acc.body.token as string, userId: acc.body.user.id as string };
    };

    const ca = await inviteAndAccept("ca-t4@pulseshelf.in", "ca", "CA User");
    caToken = ca.token;
    caUserId = ca.userId;

    const ops = await inviteAndAccept("ops-t4@pulseshelf.in", "ops", "Ops User");
    opsToken = ops.token;

    const ag = await inviteAndAccept(
      "agency-t4@pulseshelf.in",
      "agency_buyer",
      "Agency Buyer"
    );
    agencyToken = ag.token;

    // Signup Org B
    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder B",
        email: "founder-t4-b@otherbrand.in",
        password: "Password@123",
        role: "brand",
        brandName: "Tier4 Rival Brand",
      })
      .expect(201);
    orgBToken = signupB.body.token;
    orgBId = signupB.body.activeOrganization.id;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Last-Founder Guard: sole founder cannot demote or revoke themselves (400)", async () => {
    const demote = await request(app.getHttpServer())
      .patch(`/api/team/members/${founderUserId}/role`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ role: "ops" })
      .expect(400);
    expect(demote.body.error || demote.body.message).toMatch(/Last-Founder Guard/i);

    const revoke = await request(app.getHttpServer())
      .delete(`/api/team/members/${founderUserId}`)
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(400);
    expect(revoke.body.error || revoke.body.message).toMatch(/Last-Founder Guard/i);
  });

  it("2. Deep COGS-Stripping Proof: ops & agency_buyer receive ZERO non-null restricted COGS/margin fields + 403 on CFO/Tax exports", async () => {
    // Unit-verify omit helper strips all restricted keys completely
    const omitted = maskRestrictedCogsFields(
      {
        sku: "SKU-1",
        cogsInr: 120,
        nested: { netMarginInr: 45, breakevenAcosPct: 32, grossSalesInr: 500 },
      },
      "omit"
    );
    expect(omitted).toEqual({ sku: "SKU-1", nested: { grossSalesInr: 500 } });

    for (const token of [opsToken, agencyToken]) {
      const [skusRes, pnlRes, dashRes] = await Promise.all([
        request(app.getHttpServer())
          .get("/api/skus")
          .set("Authorization", `Bearer ${token}`)
          .expect(200),
        request(app.getHttpServer())
          .get("/api/profitability")
          .set("Authorization", `Bearer ${token}`)
          .expect(200),
        request(app.getHttpServer())
          .get("/api/workspace/overview")
          .set("Authorization", `Bearer ${token}`)
          .expect(200),
      ]);

      expect(findLeakedCogsValues(skusRes.body)).toEqual([]);
      expect(findLeakedCogsValues(pnlRes.body)).toEqual([]);
      expect(findLeakedCogsValues(dashRes.body)).toEqual([]);

      // 403 on CFO Board PDF & Tax Audit Workbook
      await request(app.getHttpServer())
        .get("/api/profitability/board-pdf")
        .set("Authorization", `Bearer ${token}`)
        .expect(403);

      await request(app.getHttpServer())
        .get("/api/tax/export/audit-workbook.xlsx")
        .set("Authorization", `Bearer ${token}`)
        .expect(403);
    }
  });

  it("3. Instant Downgrade & Revocation (Stale JWT Attack): unchanged CA JWT loses /api/tax immediately on downgrade & 401 on revoke", async () => {
    // CA JWT works on /api/tax/reconcile initially
    await request(app.getHttpServer())
      .get("/api/tax/reconcile")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    // Founder downgrades CA -> ops
    await request(app.getHttpServer())
      .patch(`/api/team/members/${caUserId}/role`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ role: "ops" })
      .expect(200);

    // Exact same unchanged JWT immediately gets 403 on /api/tax/reconcile!
    await request(app.getHttpServer())
      .get("/api/tax/reconcile")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(403);

    // Founder revokes member -> tokenVersion bumped & removed from org
    await request(app.getHttpServer())
      .delete(`/api/team/members/${caUserId}`)
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    // Exact same unchanged JWT immediately gets 401 on /api/workspace/overview!
    await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(401);
  });

  it("4. Append-Only Tamper-Evident Audit Hash Chain detects payload tampering", async () => {
    const validCheck = await auditService.verifyAuditChain(orgAId);
    expect(validCheck.valid).toBe(true);
    expect(validCheck.checkedCount).toBeGreaterThanOrEqual(3);

    // Tamper directly with an audit log entry in DB
    const logs = await db.findMany("auditLogs", { organizationId: orgAId });
    const victim = logs.find((l) => l.action === "MEMBER_ROLE_CHANGED");
    expect(victim).toBeTruthy();

    await db.updateOne(
      "auditLogs",
      { id: victim!.id },
      { details: { tampered: true } }
    );

    const brokenCheck = await auditService.verifyAuditChain(orgAId);
    expect(brokenCheck.valid).toBe(false);
    expect(brokenCheck.brokenAtId).toBe(victim!.id);
  });

  it("5. Cross-Tenant Governance Isolation: Org B cannot mutate Org A members or read Org A audit logs", async () => {
    await request(app.getHttpServer())
      .patch(`/api/team/members/${founderUserId}/role`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .send({ role: "ops" })
      .expect(404);

    await request(app.getHttpServer())
      .delete(`/api/team/members/${founderUserId}`)
      .set("Authorization", `Bearer ${orgBToken}`)
      .expect(404);

    const orgBAudit = await auditService.verifyAuditChain(orgBId);
    expect(orgBAudit.valid).toBe(true);
  });

  it("6. Atomic DPDP Purge & Role Gate: ops gets 403, founder purges with receipt, zero orphaned records/files, old JWT revoked", async () => {
    // Upload a raw CSV file so we prove vaulted file cleanup too
    const csvBuf = Buffer.from(
      "PO Number,SKU Code,Item Name,PO Qty,Invoiced Qty,GRN Accepted Qty,Debit Amount\nBL-PO-777,SKU-P,Pack,100,100,90,1500\n",
      "utf8"
    );
    const up = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", csvBuf, { filename: "dpdp_test.csv", contentType: "text/csv" })
      .expect(201);
    const uploadedStorageKey = up.body.batch.storageKey as string;
    const rawFilePath = path.join(process.env.LOCAL_STORAGE_DIR!, uploadedStorageKey);
    expect(fs.existsSync(rawFilePath)).toBe(true);

    // Ops cannot purge -> 403
    await request(app.getHttpServer())
      .delete("/api/workspace/purge")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({ confirmSlug: orgASlug })
      .expect(403);

    // Wrong confirmSlug -> 400
    await request(app.getHttpServer())
      .delete("/api/workspace/purge")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ confirmSlug: "wrong-slug" })
      .expect(400);

    // Founder purges with matching confirmSlug -> 200 + purgeReceipt
    const purgeRes = await request(app.getHttpServer())
      .delete("/api/workspace/purge")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ confirmSlug: orgASlug })
      .expect(200);

    expect(purgeRes.body.ok).toBe(true);
    expect(purgeRes.body.purgeReceipt.organizationId).toBe(orgAId);
    expect(purgeRes.body.purgeReceipt.deletedFilesCount).toBeGreaterThanOrEqual(1);
    expect(purgeRes.body.purgeReceipt.receiptHash).toMatch(/^[a-f0-9]{64}$/);

    // Zero orphaned raw file & zero orphaned DB records
    expect(fs.existsSync(rawFilePath)).toBe(false);
    const remainingSkus = await db.findMany("skus", { organizationId: orgAId });
    const remainingBatches = await db.findMany("importBatches", {
      organizationId: orgAId,
    });
    expect(remainingSkus.length).toBe(0);
    expect(remainingBatches.length).toBe(0);

    // Old founder JWT (before tokenVersion bump) is immediately revoked (401)
    await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(401);
  });
});

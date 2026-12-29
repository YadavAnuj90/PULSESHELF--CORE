import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { TOTP } from "otpauth";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-phase1d-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "500";
process.env.RATE_LIMIT_PLATFORM_AUTH_MAX = "500";
process.env.RATE_LIMIT_GLOBAL_MAX = "2000";
process.env.CLAIM_SCHEDULER = "off";
process.env.PLATFORM_CORS_ORIGINS = "http://admin.localhost:3000";
process.env.PLATFORM_WEBHOOK_URLS = "https://events.example.invalid/inbox";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import {
  ENV,
  getPlatformCsrfCookieName,
  getPlatformSessionCookieName,
} from "../src/config/env.config";
import { encryptSecret, hashArgon2id } from "../src/common/utils/crypto.util";
import * as ssrfGuard from "../src/common/utils/ssrf-guard.util";
import { DEFAULT_ALERT_RULES } from "../src/modules/simulator/stockout-automation";
import { DatabaseService } from "../src/database/database.service";
import type { PlatformRole, User } from "../src/database/database.types";
import { AuditService } from "../src/modules/audit/audit.service";
import { BillingService } from "../src/modules/billing/billing.service";
import { NotificationsService } from "../src/modules/notifications/notifications.service";
import { AutomationService } from "../src/modules/connectors/automation.service";
import { MarketplaceController } from "../src/modules/connectors/marketplace.controller";
import { PlatformWorker } from "../src/modules/auth/developer.controller";
import { SimulatorService } from "../src/modules/simulator/simulator.service";
import { StockoutAutomationController } from "../src/modules/simulator/stockout-automation.controller";
import { ClaimsService } from "../src/modules/reconciliation/claims.service";

const ADMIN_ORIGIN = "http://admin.localhost:3000";
const PLATFORM_PASSWORD = "AdminStrongPassword!2026";
const DAY_MS = 86_400_000;

function parseSetCookies(res: request.Response): Record<string, string> {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  const map: Record<string, string> = {};
  for (const line of list) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) {
      map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
  }
  return map;
}

interface EnrolledOperatorSession {
  id: string;
  email: string;
  role: PlatformRole;
  sessionCookie: string;
  csrfToken: string;
  totpSecret: string;
  backupCodes: string[];
}

describe("Phase 1D — Super Admin Overview, Needs Attention, Quick Actions & Emergency Switches", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let auditService: AuditService;

  const sessionCookieName = getPlatformSessionCookieName(ENV.cookieSecure);
  const csrfCookieName = getPlatformCsrfCookieName(ENV.cookieSecure);
  const operators = {} as Record<PlatformRole, EnrolledOperatorSession>;

  let founderAToken = "";
  let founderAId = "";
  let orgAId = "";
  let orgA2Id = "";
  let opsAToken = "";
  let opsAId = "";
  let orgBId = "";
  let founderBToken = "";
  let expiringTrialOrgId = "";
  let expiringPaidOrgId = "";
  let recentlyExpiredTrialOrgId = "";
  let recentlyExpiredPaidOrgId = "";
  let suspendedOrgId = "";
  let connId = "";
  let channelId = "";

  async function seedAndLoginPlatformUser(
    role: PlatformRole,
    email: string,
    name: string,
  ): Promise<EnrolledOperatorSession> {
    const id = `pusr_1d_${role}_${crypto.randomBytes(4).toString("hex")}`;
    const passwordHash = await hashArgon2id(PLATFORM_PASSWORD);
    await db.insertOne("platformUsers", {
      id,
      email,
      name,
      passwordHash,
      role,
      status: "ACTIVE",
      mfaEnabled: false,
      backupCodesHashed: [],
      tokenVersion: 1,
      createdBy: "test-seed",
      createdAt: new Date().toISOString(),
      failedAttempts: 0,
    });

    const loginRes = await request(app.getHttpServer())
      .post("/api/platform/auth/login")
      .set("Origin", ADMIN_ORIGIN)
      .send({ email, password: PLATFORM_PASSWORD })
      .expect(200);

    const startRes = await request(app.getHttpServer())
      .post("/api/platform/auth/mfa/enroll/start")
      .set("Origin", ADMIN_ORIGIN)
      .send({ challengeToken: loginRes.body.challengeToken })
      .expect(200);

    const code = new TOTP({ secret: startRes.body.secret }).generate();
    const confirmRes = await request(app.getHttpServer())
      .post("/api/platform/auth/mfa/enroll/confirm")
      .set("Origin", ADMIN_ORIGIN)
      .send({ challengeToken: loginRes.body.challengeToken, code })
      .expect(200);

    const cookies = parseSetCookies(confirmRes);
    return {
      id,
      email,
      role,
      sessionCookie: cookies[sessionCookieName],
      csrfToken: cookies[csrfCookieName],
      totpSecret: startRes.body.secret,
      backupCodes: confirmRes.body.backupCodes ?? [],
    };
  }

  async function getReauthToken(op: EnrolledOperatorSession): Promise<string> {
    // Use one backup code OR fresh TOTP? Platform MFA prevents TOTP reuse in same 30s window, so use backup codes!
    const code = op.backupCodes.pop();
    if (!code) throw new Error(`No backup codes left for ${op.role}`);
    const res = await request(app.getHttpServer())
      .post("/api/platform/auth/reauth")
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${op.sessionCookie}`,
        `${csrfCookieName}=${op.csrfToken}`,
      ])
      .set("X-CSRF-Token", op.csrfToken)
      .send({ password: PLATFORM_PASSWORD, code })
      .expect(200);
    return res.body.reauthToken as string;
  }

  function execPlatform(
    op: EnrolledOperatorSession,
    method: "get" | "post" | "patch",
    url: string,
    opts?: { body?: Record<string, unknown>; reauthToken?: string },
  ) {
    const req = request(app.getHttpServer())[method](url)
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${op.sessionCookie}`,
        `${csrfCookieName}=${op.csrfToken}`,
      ])
      .set("X-CSRF-Token", op.csrfToken);
    if (opts?.reauthToken) req.set("x-platform-reauth", opts.reauthToken);
    return opts?.body ? req.send(opts.body) : req;
  }

  async function setSwitch(
    patch: Partial<{
      pauseSignups: boolean;
      pauseOutboundAlerts: boolean;
      pauseConnectorSyncs: boolean;
    }>,
    reason = "Testing emergency switch control",
  ) {
    const token = await getReauthToken(operators.super_admin);
    return execPlatform(operators.super_admin, "patch", "/api/platform/controls", {
      reauthToken: token,
      body: { ...patch, reason },
    });
  }

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app, { authRateLimitMax: 500, globalRateLimitMax: 2000 });
    await app.init();

    db = app.get(DatabaseService);
    auditService = app.get(AuditService);

    operators.super_admin = await seedAndLoginPlatformUser(
      "super_admin",
      "super1d@pulseshelf.in",
      "Super Admin 1D",
    );
    operators.support = await seedAndLoginPlatformUser(
      "support",
      "support1d@pulseshelf.in",
      "Support 1D",
    );
    operators.billing = await seedAndLoginPlatformUser(
      "billing",
      "billing1d@pulseshelf.in",
      "Billing 1D",
    );
    operators.engineer_readonly = await seedAndLoginPlatformUser(
      "engineer_readonly",
      "eng1d@pulseshelf.in",
      "Engineer 1D",
    );

    // Extra backup codes for super_admin since we toggle switches several times
    const regenToken = await getReauthToken(operators.super_admin);
    const regenRes = await execPlatform(
      operators.super_admin,
      "post",
      "/api/platform/auth/backup-codes/regenerate",
      { reauthToken: regenToken, body: {} },
    );
    if (regenRes.status === 200 && Array.isArray(regenRes.body.backupCodes)) {
      operators.super_admin.backupCodes = [...regenRes.body.backupCodes];
    }

    // Create Org A (Founder + Ops) and Org B (another company)
    const signA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder A",
        email: "founder-a@phase1d.in",
        password: "Password@123",
        role: "brand",
        brandName: "Alpha Brand",
      })
      .expect(201);
    founderAToken = signA.body.token;
    founderAId = signA.body.user.id;
    orgAId = signA.body.activeOrganization.id;
    await db.updateOne("organizations", { id: orgAId }, { workspaceMode: "LIVE", mondayBriefEnabled: true });

    // Invite Ops into Org A
    const invOps = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ email: "ops-a@phase1d.in", role: "ops" })
      .expect(201);
    const accOps = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({ token: invOps.body.invite.token, name: "Ops A", password: "Password@123" })
      .expect(201);
    opsAToken = accOps.body.token;
    opsAId = accOps.body.user.id;

    // Create Org B and also add Founder A as member (to verify multiOrgMemberCount on Org A revoke)
    const signB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder B",
        email: "founder-b@phase1d.in",
        password: "Password@123",
        role: "brand",
        brandName: "Beta Brand",
      })
      .expect(201);
    founderBToken = signB.body.token;
    orgBId = signB.body.activeOrganization.id;

    const invCross = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderBToken}`)
      .send({ email: "founder-a@phase1d.in", role: "ca" })
      .expect(201);
    const accCross = await request(app.getHttpServer())
      .post("/api/team/accept")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ token: invCross.body.invite.token, name: "Founder A" })
      .expect(201);
    founderAToken = accCross.body.token;
    await db.updateOne("users", { id: founderAId }, { activeOrganizationId: orgAId });
    const switchBack = await request(app.getHttpServer())
      .post("/api/auth/login")
      .send({ email: "founder-a@phase1d.in", password: "Password@123" })
      .expect(200);
    founderAToken = switchBack.body.token;

    // Seed an extra Org A2, expiring/expired/suspended orgs, failed payment, failed import, failed job
    const now = Date.now();
    const mkOrg = async (
      id: string,
      name: string,
      patch: Record<string, unknown>,
    ) => {
      await db.insertOne("organizations", {
        id,
        name,
        slug: id,
        ingestEmail: `${id}@ingest.pulseshelf.in`,
        ownerUserId: founderAId,
        memberIds: [founderAId],
        members: [
          {
            userId: founderAId,
            name: "Founder A",
            email: "founder-a@phase1d.in",
            role: "founder",
            joinedAt: new Date(now - 20 * DAY_MS).toISOString(),
          },
        ],
        channels: ["Blinkit"],
        plan: "pilot",
        workspaceMode: "LIVE",
        cogsHiddenForAgency: true,
        mondayBriefEnabled: true,
        createdAt: new Date(now - 20 * DAY_MS).toISOString(),
        ...patch,
      });
    };

    expiringTrialOrgId = "org_expiring_trial";
    expiringPaidOrgId = "org_expiring_paid";
    recentlyExpiredTrialOrgId = "org_expired_trial";
    recentlyExpiredPaidOrgId = "org_expired_paid";
    suspendedOrgId = "org_suspended_1d";
    orgA2Id = "org_alpha_2";

    await mkOrg(expiringTrialOrgId, "Trial Expiring Soon", {
      plan: "pilot",
      trialEndsAt: new Date(now + 3 * DAY_MS).toISOString(),
    });
    await mkOrg(expiringPaidOrgId, "Paid Expiring Soon", {
      plan: "growth",
      paidUntil: new Date(now + 5 * DAY_MS).toISOString(),
    });
    await mkOrg(recentlyExpiredTrialOrgId, "Trial Expired Recently", {
      plan: "pilot",
      trialEndsAt: new Date(now - 2 * DAY_MS).toISOString(),
    });
    await mkOrg(recentlyExpiredPaidOrgId, "Paid Expired Recently", {
      plan: "scale",
      paidUntil: new Date(now - 4 * DAY_MS).toISOString(),
    });
    await mkOrg(suspendedOrgId, "Suspended Co", {
      plan: "growth",
      suspended: true,
      paidUntil: new Date(now + 20 * DAY_MS).toISOString(),
    });
    await mkOrg(orgA2Id, "Alpha Child Old", {
      plan: "growth",
      trialEndsAt: new Date(now - 30 * DAY_MS).toISOString(), // older than 7d -> must NOT appear in recentlyExpired
    });

    await db.insertOne("subscriptionInvoices", {
      id: "inv_fail_1d",
      organizationId: orgAId,
      plan: "scale",
      billingCycle: "monthly",
      baseAmountInr: 24999,
      gstAmountInr: 4499.82,
      totalAmountInr: 29498.82,
      gstin: "",
      razorpayOrderId: "order_fail_1d",
      invoiceNumber: "DRF-FAIL1",
      status: "FAILED",
      issuedAt: new Date(now - DAY_MS).toISOString(),
    });

    await db.insertOne("importBatches", {
      id: "bch_fail_1d",
      batchId: "bch_fail_1d",
      organizationId: orgAId,
      platform: "Blinkit",
      docType: "GRN",
      fileName: "broken.csv",
      mimeType: "text/csv",
      sizeBytes: 120,
      sha256: crypto.createHash("sha256").update("broken").digest("hex"),
      storageKey: "k",
      storageDriver: "local",
      parserVersion: "v1",
      uploadedByUserId: founderAId,
      status: "FAILED",
      rowCount: 0,
      errorMessage: "Schema mismatch",
      createdAt: new Date(now - 2 * 3600_000).toISOString(),
    });

    await db.insertOne("jobs", {
      id: "job_fail_1d",
      organizationId: orgAId,
      type: "PORTAL_RECONCILE",
      driver: "memory",
      status: "FAILED",
      attempts: 3,
      payload: {},
      error: "Timeout",
      createdAt: new Date(now - 3600_000).toISOString(),
      updatedAt: new Date(now - 3600_000).toISOString(),
    });

    // Seed connector and alert channel for switch enforcement tests
    const connRes = await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({
        provider: "BLINKIT",
        label: "Blinkit Feed 1D",
        endpointUrl: "https://partner.example.invalid/feed",
        secretToken: "secret-12345",
      })
      .expect(201);
    connId = connRes.body.connection.id;

    await db.updateOne(
      "erpConnections",
      { id: connId },
      {
        autoSync: true,
        syncOwner: founderAId,
        syncIntervalMinutes: 60,
        nextSyncAt: new Date(now - 60_000).toISOString(),
      },
    );

    const chRes = await request(app.getHttpServer())
      .post("/api/operations/stockout-alerts/channels")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({
        type: "IN_APP",
        label: "In-app Test",
        enabled: true,
        target: "",
      })
      .expect(201);
    channelId = chRes.body.channel.id;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("1. Needs Attention returns expiring (7d), recently expired (last 7d), failed payments, failed imports/jobs, suspended orgs, and redacts payments for engineer_readonly", async () => {
    const res = await execPlatform(operators.super_admin, "get", "/api/platform/overview").expect(200);
    const na = res.body.needsAttention;

    expect(na.expiringSoon.map((x: { orgId: string }) => x.orgId)).toEqual(
      expect.arrayContaining([expiringTrialOrgId, expiringPaidOrgId]),
    );
    expect(na.recentlyExpired.map((x: { orgId: string }) => x.orgId)).toEqual(
      expect.arrayContaining([recentlyExpiredTrialOrgId, recentlyExpiredPaidOrgId]),
    );
    // Older than 7d must NOT be included
    expect(na.recentlyExpired.map((x: { orgId: string }) => x.orgId)).not.toContain(orgA2Id);

    expect(na.failedPaymentsRedacted).toBe(false);
    expect(na.failedPaymentsCount).toBeGreaterThanOrEqual(1);
    expect(na.failedPayments.some((p: { invoiceId: string }) => p.invoiceId === "inv_fail_1d")).toBe(true);
    // Zero customer financial amounts leaked inside failedPayments
    expect(na.failedPayments[0].totalAmountInr).toBeUndefined();
    expect(na.failedPayments[0].baseAmountInr).toBeUndefined();

    const failOrg = na.failedImportsAndJobs.find((r: { orgId: string }) => r.orgId === orgAId);
    expect(failOrg).toMatchObject({
      failedImportsCount: 1,
      failedJobsCount: 1,
    });
    expect(na.suspendedCompanies.some((s: { orgId: string }) => s.orgId === suspendedOrgId)).toBe(true);

    // engineer_readonly sees failedPayments redacted
    const engRes = await execPlatform(
      operators.engineer_readonly,
      "get",
      "/api/platform/overview",
    ).expect(200);
    expect(engRes.body.needsAttention.failedPaymentsRedacted).toBe(true);
    expect(engRes.body.needsAttention.failedPayments).toEqual([]);
    expect(engRes.body.needsAttention.failedPaymentsCount).toBeNull();
  });

  it("2. Section 4 ownership transfer endpoints are NOT exposed (404)", async () => {
    await execPlatform(
      operators.super_admin,
      "get",
      `/api/platform/organizations/${orgAId}/ownership-preview`,
    ).expect(404);

    await execPlatform(
      operators.super_admin,
      "post",
      `/api/platform/organizations/${orgAId}/transfer-ownership`,
      { body: { newOwnerUserId: opsAId, requestVerified: true, reason: "Should not exist" } },
    ).expect(404);
  });

  it("3. Revoke Company Sessions requires reauth + reason + role (super_admin/support) and revokes members across all companies", async () => {
    // Refuses billing & engineer_readonly
    await execPlatform(
      operators.billing,
      "post",
      `/api/platform/organizations/${orgAId}/revoke-sessions`,
      { body: { reason: "Unauthorized role attempt" } },
    ).expect(403);
    await execPlatform(
      operators.engineer_readonly,
      "post",
      `/api/platform/organizations/${orgAId}/revoke-sessions`,
      { body: { reason: "Unauthorized role attempt" } },
    ).expect(403);

    // Refuses missing reauth & short reason
    await execPlatform(
      operators.super_admin,
      "post",
      `/api/platform/organizations/${orgAId}/revoke-sessions`,
      { body: { reason: "Missing reauth header" } },
    ).expect(403);

    const supReauth = await getReauthToken(operators.support);
    await execPlatform(
      operators.support,
      "post",
      `/api/platform/organizations/${orgAId}/revoke-sessions`,
      { reauthToken: supReauth, body: { reason: "no" } },
    ).expect(400);

    // Execute as support with valid reauth + reason
    const revRes = await execPlatform(
      operators.support,
      "post",
      `/api/platform/organizations/${orgAId}/revoke-sessions`,
      { reauthToken: supReauth, body: { reason: "Ticket #SEC-101 compromised session sweep" } },
    ).expect(200);

    expect(revRes.body.revokedUserCount).toBe(2); // founderA + opsA
    expect(revRes.body.multiOrgMemberCount).toBe(1); // founderA also belongs to Org B & seeded orgs

    // Both founderA and opsA existing JWTs immediately return 401
    await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${founderAToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${opsAToken}`)
      .expect(401);

    // Owner-visible audit entry written on Org A + PLATFORM log
    const orgLogs = await db.findMany("auditLogs", { organizationId: orgAId });
    expect(orgLogs.some((l) => l.action === "PLATFORM_ORG_SESSIONS_REVOKED")).toBe(true);
    const platLogs = await db.findMany("auditLogs", { organizationId: "PLATFORM" });
    expect(platLogs.some((l) => l.action === "PLATFORM_ORG_SESSIONS_REVOKED")).toBe(true);

    // Re-login Founder A for subsequent tests
    const reLogin = await request(app.getHttpServer())
      .post("/api/auth/login")
      .send({ email: "founder-a@phase1d.in", password: "Password@123" })
      .expect(200);
    founderAToken = reLogin.body.token;
    expect(orgBId).toBeTruthy();
  });

  it("4. Emergency switches enforce super_admin only, reauth, reason, and audit trail", async () => {
    for (const role of ["support", "billing", "engineer_readonly"] as const) {
      await execPlatform(operators[role], "patch", "/api/platform/controls", {
        body: { pauseSignups: true, reason: "Unauthorized attempt" },
      }).expect(403);
    }

    // Missing reauth -> 403
    await execPlatform(operators.super_admin, "patch", "/api/platform/controls", {
      body: { pauseSignups: true, reason: "Missing reauth" },
    }).expect(403);

    // Toggle pauseSignups ON then check signup blocked while login/forgot/invite work
    const resOn = await setSwitch({ pauseSignups: true }, "Pause signups incident #1");
    expect(resOn.status).toBe(200);
    expect(resOn.body.controls.pauseSignups).toBe(true);

    // Signup blocked (503)
    await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Blocked User",
        email: "blocked@phase1d.in",
        password: "Password@123",
        role: "brand",
        brandName: "Blocked Co",
      })
      .expect(503);

    // Existing login, forgot-password, and team invite remain active
    await request(app.getHttpServer())
      .post("/api/auth/login")
      .send({ email: "founder-a@phase1d.in", password: "Password@123" })
      .expect(200);
    await request(app.getHttpServer())
      .post("/api/auth/forgot-password")
      .send({ email: "founder-a@phase1d.in" })
      .expect(200);
    await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ email: "new-member-during-pause@phase1d.in", role: "ops" })
      .expect(201);

    // Resume signups -> works again (201)
    const resOff = await setSwitch({ pauseSignups: false }, "Resume signups incident #1");
    expect(resOff.status).toBe(200);
    await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Allowed User",
        email: "allowed@phase1d.in",
        password: "Password@123",
        role: "brand",
        brandName: "Allowed Co",
      })
      .expect(201);

    const platLogs = await db.findMany("auditLogs", { organizationId: "PLATFORM" });
    expect(platLogs.filter((l) => l.action === "PLATFORM_EMERGENCY_SWITCH_UPDATED").length).toBeGreaterThanOrEqual(2);
    expect((await auditService.verifyAuditChain("PLATFORM")).valid).toBe(true);
  });

  it("5. pauseOutboundAlerts blocks alerts without marking sent and prevents flood on resume", async () => {
    const notifySvc = app.get(NotificationsService);
    const billingSvc = app.get(BillingService);
    const stockoutCtrl = app.get(StockoutAutomationController);
    const platformWorker = app.get(PlatformWorker);
    const claimsSvc = app.get(ClaimsService);

    // Seed one active developer webhook event
    const hookId = crypto.randomUUID();
    await db.insertOne("platformEvents", {
      id: hookId,
      organizationId: orgAId,
      sequence: 1,
      actor: founderAId,
      createdAt: new Date().toISOString(),
      vault: encryptSecret("wh-secret-123"),
      payload: {
        kind: "hook",
        name: "Test Hook",
        destination: "https://events.example.invalid/inbox",
        scope: "summary",
      },
    });

    // Seed one stockout schedule rule & OOS monitor so runScheduled has work to do
    await db.insertOne("operationsEvents", {
      id: crypto.randomUUID(),
      organizationId: orgAId,
      sequence: 1,
      actor: "founder-a@phase1d.in",
      authorId: founderAId,
      createdAt: new Date().toISOString(),
      payload: {
        kind: "saRules",
        rules: {
          ...DEFAULT_ALERT_RULES,
          intervalMinutes: 15,
          updatedAt: new Date().toISOString(),
          updatedBy: "founder-a@phase1d.in",
        },
      },
    });

    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const safeFetchSpy = jest
      .spyOn(ssrfGuard, "safeFetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    // Ensure enough backup codes for toggle ON/OFF
    const regenToken = await getReauthToken(operators.super_admin);
    const regenRes = await execPlatform(
      operators.super_admin,
      "post",
      "/api/platform/auth/backup-codes/regenerate",
      { reauthToken: regenToken, body: {} },
    );
    if (regenRes.status === 200) {
      operators.super_admin.backupCodes = [...regenRes.body.backupCodes];
    }

    await setSwitch({ pauseOutboundAlerts: true }, "Pause outbound alerts drill");

    // Manual/API endpoints blocked with 503
    await request(app.getHttpServer())
      .post("/api/notifications/test-brief")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({})
      .expect(503);

    await request(app.getHttpServer())
      .post(`/api/operations/stockout-alerts/channels/${channelId}/test`)
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({})
      .expect(503);

    await expect(claimsSvc.deliver(orgAId, "missing-id")).rejects.toMatchObject({ status: 503 });

    // Background schedulers skip cleanly without marking anything sent (run multiple ticks while paused)
    for (let i = 0; i < 3; i++) {
      const briefRes = await notifySvc.runScheduledDispatch(orgAId);
      expect((briefRes as { paused?: boolean }).paused).toBe(true);
      const dunningRes = await billingSvc.runBillingDunningSweep();
      expect((dunningRes as { paused?: boolean }).paused).toBe(true);
      await stockoutCtrl.runScheduled();
      await platformWorker.tick();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(safeFetchSpy).not.toHaveBeenCalled();
    expect(await db.count("briefLogs", { organizationId: orgAId })).toBe(0);
    const pausedEvents = await db.findMany("platformEvents", { organizationId: orgAId });
    expect(pausedEvents.filter((e) => e.payload.kind === "delivery")).toHaveLength(0);

    // RESUME -> run 2 consecutive ticks; verify ONLY 1 coalesced delivery per item (anti-flood!)
    await setSwitch({ pauseOutboundAlerts: false }, "Resume outbound alerts drill");

    await platformWorker.tick();
    await platformWorker.tick();
    expect(safeFetchSpy).toHaveBeenCalledTimes(1); // Only 1 coalesced webhook delivery, not 3+1!
    const resumedEvents = await db.findMany("platformEvents", { organizationId: orgAId });
    expect(resumedEvents.filter((e) => e.payload.kind === "delivery")).toHaveLength(1);

    // Weekly brief dispatches current week ONCE, 2nd call skips duplicate
    const w1 = await notifySvc.runScheduledDispatch(orgAId);
    const w2 = await notifySvc.runScheduledDispatch(orgAId);
    expect(w1.logs.length).toBe(1);
    expect(w2.logs.length).toBe(0);
    expect(w2.skippedDuplicateCount).toBeGreaterThanOrEqual(1);
  });

  it("6. pauseConnectorSyncs blocks scheduler (preserving autoSync), manual runs, catalog/inbox sync, marketplace tick, and live PIN probe", async () => {
    const autoSvc = app.get(AutomationService);
    const mktCtrl = app.get(MarketplaceController);
    const simSvc = app.get(SimulatorService);

    const regenToken = await getReauthToken(operators.super_admin);
    const regenRes = await execPlatform(
      operators.super_admin,
      "post",
      "/api/platform/auth/backup-codes/regenerate",
      { reauthToken: regenToken, body: {} },
    );
    if (regenRes.status === 200) {
      operators.super_admin.backupCodes = [...regenRes.body.backupCodes];
    }

    await setSwitch({ pauseConnectorSyncs: true }, "Pause connector syncs drill");

    const fetchSpy = jest.spyOn(globalThis, "fetch");
    const safeFetchSpy = jest.spyOn(ssrfGuard, "safeFetch");

    await autoSvc.tick();
    await mktCtrl.tick();

    // autoSync MUST remain true so customer schedules resume automatically
    const connAfterTick = await db.findOne("erpConnections", { id: connId });
    expect(connAfterTick?.autoSync).toBe(true);

    // Manual connector sync routes return 503
    await request(app.getHttpServer())
      .post(`/api/connectors/${connId}/run`)
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({})
      .expect(503);
    await request(app.getHttpServer())
      .post(`/api/connectors/${connId}/sync-catalog`)
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ catalogRows: [] })
      .expect(503);
    await request(app.getHttpServer())
      .post(`/api/connectors/${connId}/sync-inbox`)
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({})
      .expect(503);
    await request(app.getHttpServer())
      .post("/api/connectors/marketplace")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ kind: "pull", platform: "Blinkit" })
      .expect(503);

    await db.insertOne("pinCodeMonitors", {
      id: "pin_test_1d",
      organizationId: orgAId,
      platform: "Blinkit",
      city: "Mumbai",
      pinCode: "400001",
      darkStoreCode: "BL-400001",
      internalSku: "SKU-1D",
      skuTitle: "Test SKU 1D",
      dailyRunRate: 10,
      safetyStockDays: 3,
      dailyAdSpendInr: 500,
      enabled: true,
      createdAt: new Date().toISOString(),
    });

    const userA = (await db.findOne("users", { id: founderAId })) as User;
    await expect(
      simSvc.pollPinCodeMonitors({ ...userA, activeOrganizationId: orgAId }, { liveProbe: true }),
    ).rejects.toMatchObject({ status: 503 });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(safeFetchSpy).not.toHaveBeenCalled();

    // Unpause
    await setSwitch({ pauseConnectorSyncs: false }, "Resume connector syncs drill");
    const ctrlState = await execPlatform(operators.super_admin, "get", "/api/platform/controls").expect(200);
    expect(ctrlState.body.controls.pauseConnectorSyncs).toBe(false);
  });

  it("7. Multi-company membership roles stay isolated per company and restricted users never gain elevated access", async () => {
    // Dedicated Company A and Company B so earlier suites/state stay untouched
    const signCoA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Owner CoA",
        email: "owner-coa@roleiso.in",
        password: "Password@123",
        role: "brand",
        brandName: "Role Iso Alpha",
      })
      .expect(201);
    const coAId = signCoA.body.activeOrganization.id as string;
    let ownerAToken = signCoA.body.token as string;

    const signCoB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Owner CoB",
        email: "owner-cob@roleiso.in",
        password: "Password@123",
        role: "brand",
        brandName: "Role Iso Beta",
      })
      .expect(201);
    const coBId = signCoB.body.activeOrganization.id as string;
    const ownerBToken = signCoB.body.token as string;

    // Ensure seat capacity is generous for multi-member checks
    await db.updateOne("organizations", { id: coAId }, { plan: "scale", paidUntil: new Date(Date.now() + 30 * DAY_MS).toISOString() });
    await db.updateOne("organizations", { id: coBId }, { plan: "scale", paidUntil: new Date(Date.now() + 30 * DAY_MS).toISOString() });

    // 7a. Owner of A accepts an OPS invite to B
    const invAOpsB = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerBToken}`)
      .send({ email: "owner-coa@roleiso.in", role: "ops" })
      .expect(201);
    const accAOpsB = await request(app.getHttpServer())
      .post("/api/team/accept")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ token: invAOpsB.body.invite.token })
      .expect(201);
    ownerAToken = accAOpsB.body.token;

    const meAOpsB = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .expect(200);
    expect(meAOpsB.body.activeOrganization.id).toBe(coBId);
    expect(meAOpsB.body.rbac.effectiveRole).toBe("ops");
    expect(meAOpsB.body.rbac.canViewCogs).toBe(false);

    await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ email: "blocked-by-ops@roleiso.in", role: "ops" })
      .expect(403);
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ cogsHiddenForAgency: false })
      .expect(403);

    // 7b. Owner of A then accepts an AGENCY_BUYER invite to B
    const invAAgencyB = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerBToken}`)
      .send({ email: "owner-coa@roleiso.in", role: "agency_buyer" })
      .expect(201);
    const accAAgencyB = await request(app.getHttpServer())
      .post("/api/team/accept")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ token: invAAgencyB.body.invite.token })
      .expect(201);
    ownerAToken = accAAgencyB.body.token;

    const meAAgencyB = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .expect(200);
    expect(meAAgencyB.body.activeOrganization.id).toBe(coBId);
    expect(meAAgencyB.body.rbac.effectiveRole).toBe("agency");
    expect(meAAgencyB.body.rbac.canViewCogs).toBe(false);

    await request(app.getHttpServer())
      .get("/api/operations/stockout-alerts")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ email: "blocked-by-agency@roleiso.in", role: "ops" })
      .expect(403);

    // 7c. Switch back to A -> Owner A STILL has founder actions & COGS access
    const swBackA = await request(app.getHttpServer())
      .post("/api/workspace/switch")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ organizationId: coAId })
      .expect(200);
    ownerAToken = swBackA.body.token;

    const meAFounder = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .expect(200);
    expect(meAFounder.body.activeOrganization.id).toBe(coAId);
    expect(meAFounder.body.rbac.effectiveRole).toBe("founder");
    expect(meAFounder.body.rbac.canViewCogs).toBe(true);

    const opsAInvite = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ email: "ops-coa@roleiso.in", role: "ops" })
      .expect(201);
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ cogsHiddenForAgency: false })
      .expect(200);

    // 7d. Restricted user (ops in A) invited as founder in B does NOT gain founder access in A
    const accOpsA = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({ token: opsAInvite.body.invite.token, name: "Ops CoA", password: "Password@123" })
      .expect(201);
    let opsATok = accOpsA.body.token as string;

    const invOpsAFounderB = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerBToken}`)
      .send({ email: "ops-coa@roleiso.in", role: "founder" })
      .expect(201);
    const accOpsAFounderB = await request(app.getHttpServer())
      .post("/api/team/accept")
      .set("Authorization", `Bearer ${opsATok}`)
      .send({ token: invOpsAFounderB.body.invite.token })
      .expect(201);
    opsATok = accOpsAFounderB.body.token;

    // Founder in B works
    await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${opsATok}`)
      .send({ email: "temp-from-b@roleiso.in", role: "ops" })
      .expect(201);

    // Switching back to A keeps ops restricted (NO escalation from B's founder role)
    const opsABackToA = await request(app.getHttpServer())
      .post("/api/workspace/switch")
      .set("Authorization", `Bearer ${opsATok}`)
      .send({ organizationId: coAId })
      .expect(200);
    opsATok = opsABackToA.body.token;

    const meOpsABack = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${opsATok}`)
      .expect(200);
    expect(meOpsABack.body.rbac.effectiveRole).toBe("ops");
    expect(meOpsABack.body.rbac.canViewCogs).toBe(false);

    await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${opsATok}`)
      .send({ email: "escalate-blocked@roleiso.in", role: "founder" })
      .expect(403);
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${opsATok}`)
      .send({ cogsHiddenForAgency: true })
      .expect(403);

    // 7e. Demoting a non-owner co-founder in B does NOT demote their founder role in A
    const invCoFounderA = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ email: "cofounder@roleiso.in", role: "founder" })
      .expect(201);
    const accCoFounderA = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({ token: invCoFounderA.body.invite.token, name: "CoFounder", password: "Password@123" })
      .expect(201);
    const coFounderId = accCoFounderA.body.user.id as string;
    let coFounderTok = accCoFounderA.body.token as string;

    const invCoFounderB = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerBToken}`)
      .send({ email: "cofounder@roleiso.in", role: "founder" })
      .expect(201);
    const accCoFounderB = await request(app.getHttpServer())
      .post("/api/team/accept")
      .set("Authorization", `Bearer ${coFounderTok}`)
      .send({ token: invCoFounderB.body.invite.token })
      .expect(201);
    coFounderTok = accCoFounderB.body.token;

    await request(app.getHttpServer())
      .patch(`/api/team/members/${coFounderId}/role`)
      .set("Authorization", `Bearer ${ownerBToken}`)
      .send({ role: "agency_buyer" })
      .expect(200);

    const meCfB = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${coFounderTok}`)
      .expect(200);
    expect(meCfB.body.rbac.effectiveRole).toBe("agency");
    expect(meCfB.body.rbac.canViewCogs).toBe(false);

    const cfBackA = await request(app.getHttpServer())
      .post("/api/workspace/switch")
      .set("Authorization", `Bearer ${coFounderTok}`)
      .send({ organizationId: coAId })
      .expect(200);
    const meCfA = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${cfBackA.body.token}`)
      .expect(200);
    expect(meCfA.body.rbac.effectiveRole).toBe("founder");
    expect(meCfA.body.rbac.canViewCogs).toBe(true);

    // 7f. Pure agency_buyer in A remains blocked on team, stockout alerts, and settings
    // Restore cogsHiddenForAgency: true (changed in 7c) and verify agency cannot see COGS
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ cogsHiddenForAgency: true })
      .expect(200);
    const invPureAgency = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ email: "pure-agency@roleiso.in", role: "agency_buyer" })
      .expect(201);
    const accPureAgency = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({ token: invPureAgency.body.invite.token, name: "Pure Agency", password: "Password@123" })
      .expect(201);
    const pureAgencyTok = accPureAgency.body.token as string;

    const mePureAgency = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${pureAgencyTok}`)
      .expect(200);
    expect(mePureAgency.body.rbac.effectiveRole).toBe("agency");
    expect(mePureAgency.body.rbac.canViewCogs).toBe(false);
    await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${pureAgencyTok}`)
      .send({ email: "denied@roleiso.in", role: "ops" })
      .expect(403);
    await request(app.getHttpServer())
      .get("/api/operations/stockout-alerts")
      .set("Authorization", `Bearer ${pureAgencyTok}`)
      .expect(403);
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${pureAgencyTok}`)
      .send({ cogsHiddenForAgency: false })
      .expect(403);
  });

  it("8. Stockout alerts raised while outbound alerts are paused send one current alert if still OOS and zero alerts if recovered", async () => {
    const stockoutCtrl = app.get(StockoutAutomationController);

    // Dedicated LIVE workspace for clean incident/delivery assertions
    const signSp = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Stockout Pause Owner",
        email: "owner@stockout-pause.in",
        password: "Password@123",
        role: "brand",
        brandName: "Stockout Pause Co",
      })
      .expect(201);
    const spOrgId = signSp.body.activeOrganization.id as string;
    const spToken = signSp.body.token as string;
    await db.updateOne(
      "organizations",
      { id: spOrgId },
      { workspaceMode: "LIVE", plan: "scale", paidUntil: new Date(Date.now() + 30 * DAY_MS).toISOString() },
    );

    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const safeFetchSpy = jest
      .spyOn(ssrfGuard, "safeFetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    // Configure rules (15m schedule, 60m cooldown), IN_APP channel, and WEBHOOK channel
    await request(app.getHttpServer())
      .post("/api/operations/stockout-alerts/rules")
      .set("Authorization", `Bearer ${spToken}`)
      .send({ ...DEFAULT_ALERT_RULES, intervalMinutes: 15, suppressionCooldownMinutes: 60 })
      .expect(201);
    await request(app.getHttpServer())
      .post("/api/operations/stockout-alerts/channels")
      .set("Authorization", `Bearer ${spToken}`)
      .send({ type: "IN_APP", label: "In-App Stockout", enabled: true, target: "" })
      .expect(201);
    await request(app.getHttpServer())
      .post("/api/operations/stockout-alerts/channels")
      .set("Authorization", `Bearer ${spToken}`)
      .send({
        type: "WEBHOOK",
        label: "Webhook Stockout",
        enabled: true,
        target: "https://hooks.example.org/stockout",
      })
      .expect(201);

    const nowIso = new Date().toISOString();
    await db.insertOne("pinCodeMonitors", {
      id: "mon_still_oos",
      organizationId: spOrgId,
      platform: "Blinkit",
      city: "Gurugram",
      pinCode: "122001",
      darkStoreCode: "BL-122001",
      internalSku: "SKU-STILL-OOS",
      skuTitle: "Still OOS Oats 1kg",
      dailyRunRate: 20,
      safetyStockDays: 3,
      dailyAdSpendInr: 500,
      enabled: true,
      lastStatus: "OOS",
      lastOnHandEstimate: 0,
      lastCheckedAt: nowIso,
      observationSource: "PIN provider",
      createdAt: nowIso,
    });
    await db.insertOne("pinCodeMonitors", {
      id: "mon_recovered",
      organizationId: spOrgId,
      platform: "Blinkit",
      city: "Gurugram",
      pinCode: "122002",
      darkStoreCode: "BL-122002",
      internalSku: "SKU-RECOVERED",
      skuTitle: "Recovered Coffee 250ml",
      dailyRunRate: 15,
      safetyStockDays: 3,
      dailyAdSpendInr: 400,
      enabled: true,
      lastStatus: "OOS",
      lastOnHandEstimate: 0,
      lastCheckedAt: nowIso,
      observationSource: "PIN provider",
      createdAt: nowIso,
    });

    // Ensure enough backup codes for toggle ON/OFF
    const regenToken = await getReauthToken(operators.super_admin);
    const regenRes = await execPlatform(
      operators.super_admin,
      "post",
      "/api/platform/auth/backup-codes/regenerate",
      { reauthToken: regenToken, body: {} },
    );
    if (regenRes.status === 200 && Array.isArray(regenRes.body.backupCodes)) {
      operators.super_admin.backupCodes = [...regenRes.body.backupCodes];
    }

    // Pause outbound alerts
    await setSwitch({ pauseOutboundAlerts: true }, "Pause outbound alerts stockout test");

    // Raise stockout alerts via evaluate + scheduler tick while paused
    const pausedEval = await request(app.getHttpServer())
      .post("/api/operations/stockout-alerts/evaluate")
      .set("Authorization", `Bearer ${spToken}`)
      .send({ dispatch: true })
      .expect(201);
    await stockoutCtrl.runScheduled();

    expect(pausedEval.body.evaluation.deliveriesSent).toBe(0);
    expect(safeFetchSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(pausedEval.body.notifications ?? []).toHaveLength(0);
    const pausedIncidents = pausedEval.body.incidents as Array<{
      sku: string;
      status: string;
      lastAlertByType?: Record<string, string | null>;
    }>;
    const pausedStill = pausedIncidents.find((i) => i.sku === "SKU-STILL-OOS");
    const pausedRec = pausedIncidents.find((i) => i.sku === "SKU-RECOVERED");
    expect(pausedStill?.status).toBe("OPEN");
    expect(pausedRec?.status).toBe("OPEN");
    expect(pausedStill?.lastAlertByType?.IMMEDIATE_OOS ?? null).toBeNull();
    expect(pausedRec?.lastAlertByType?.IMMEDIATE_OOS ?? null).toBeNull();

    // Recover SKU-RECOVERED before resume (observed after incident openedAt)
    await new Promise((r) => setTimeout(r, 25));
    await db.updateOne(
      "pinCodeMonitors",
      { id: "mon_recovered", organizationId: spOrgId },
      {
        lastStatus: "IN_STOCK",
        lastOnHandEstimate: 120,
        lastCheckedAt: new Date().toISOString(),
        observationSource: "PIN provider",
      },
    );

    // Resume outbound alerts and run scheduler + second evaluate tick
    await setSwitch({ pauseOutboundAlerts: false }, "Resume outbound alerts stockout test");
    await stockoutCtrl.runScheduled();
    await request(app.getHttpServer())
      .post("/api/operations/stockout-alerts/evaluate")
      .set("Authorization", `Bearer ${spToken}`)
      .send({ dispatch: true })
      .expect(201);

    // Exactly ONE webhook call across both post-resume runs, strictly for SKU-STILL-OOS
    expect(safeFetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = String((safeFetchSpy.mock.calls[0]?.[1] as { body?: string })?.body ?? "");
    expect(sentBody).toContain("SKU-STILL-OOS");
    expect(sentBody).not.toContain("SKU-RECOVERED");

    const afterRes = await request(app.getHttpServer())
      .get("/api/operations/stockout-alerts")
      .set("Authorization", `Bearer ${spToken}`)
      .expect(200);

    const incidents = afterRes.body.incidents as Array<{
      id: string;
      sku: string;
      status: string;
      suppressedCount: number;
      lastAlertByType?: Record<string, string | null>;
      timeline: Array<{ action: string }>;
    }>;
    const stillInc = incidents.find((i) => i.sku === "SKU-STILL-OOS")!;
    const recInc = incidents.find((i) => i.sku === "SKU-RECOVERED")!;
    const deliveries = afterRes.body.deliveries as Array<{
      incidentId?: string;
      status: string;
      channelType: string;
    }>;
    const notifications = afterRes.body.notifications as Array<{ incidentId?: string }>;

    // Still-OOS: OPEN, sent once, 2nd run suppressed duplicate
    expect(stillInc.status).toBe("OPEN");
    expect(stillInc.lastAlertByType?.IMMEDIATE_OOS).toBeTruthy();
    expect(stillInc.suppressedCount).toBeGreaterThanOrEqual(1);
    expect(
      deliveries.filter((d) => d.incidentId === stillInc.id && d.status === "SENT_WEBHOOK"),
    ).toHaveLength(1);
    expect(notifications.filter((n) => n.incidentId === stillInc.id)).toHaveLength(1);

    // Recovered: AUTO-CLOSED, zero webhook deliveries, zero notifications (no old OOS, no spurious restock alert)
    expect(recInc.status).toBe("CLOSED");
    expect(recInc.timeline.some((t) => t.action === "AUTO_CLOSED_VERIFIED_RESTOCK")).toBe(true);
    expect(
      deliveries.filter((d) => d.incidentId === recInc.id && d.channelType === "WEBHOOK"),
    ).toHaveLength(0);
    expect(notifications.filter((n) => n.incidentId === recInc.id)).toHaveLength(0);
  });
});

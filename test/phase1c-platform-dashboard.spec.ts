import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { TOTP } from "otpauth";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-p1c-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "500";
process.env.RATE_LIMIT_PLATFORM_AUTH_MAX = "500";
process.env.RATE_LIMIT_GLOBAL_MAX = "2000";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import {
  ENV,
  getPlatformCsrfCookieName,
  getPlatformSessionCookieName,
} from "../src/config/env.config";
import {
  hashArgon2id,
  sha256Hex,
  signCustomerJwt,
} from "../src/common/utils/crypto.util";
import { DatabaseService } from "../src/database/database.service";
import type { PlatformRole } from "../src/database/database.types";
import { AuditService } from "../src/modules/audit/audit.service";

const ADMIN_ORIGIN = "http://admin.localhost:3000";
const PLATFORM_PASSWORD = "Admin!Strong#Password2026";

const FORBIDDEN_CUSTOMER_FINANCIAL_KEYS = new Set([
  "baseCogs",
  "cogs",
  "cogsInr",
  "cogsPaisa",
  "factoryCost",
  "landedCost",
  "netMargin",
  "netMarginInr",
  "grossProfit",
  "utrNumber",
  "poNumber",
  "debitNoteNumber",
  "bankCreditInr",
  "grossSalesInr",
  "expectedPayoutInr",
  "actualPayoutInr",
  "encryptedConfig",
  "maskedSecret",
  "passwordHash",
  "mfaSecretEnc",
  "pendingMfaSecretEnc",
  "backupCodesHashed",
  "tokenHash",
  "recovery",
  "factor",
  "pendingFactor",
]);

function scanForbiddenKeys(obj: unknown, pathPrefix = ""): string[] {
  const hits: string[] = [];
  if (!obj || typeof obj !== "object") return hits;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => hits.push(...scanForbiddenKeys(v, `${pathPrefix}[${i}]`)));
    return hits;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const full = pathPrefix ? `${pathPrefix}.${k}` : k;
    if (FORBIDDEN_CUSTOMER_FINANCIAL_KEYS.has(k)) {
      hits.push(full);
    } else if (v && typeof v === "object") {
      hits.push(...scanForbiddenKeys(v, full));
    }
  }
  return hits;
}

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

describe("Sub-Phase 1C — Platform Admin Dashboard, RBAC Matrix & Data Boundary", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let auditService: AuditService;

  const sessionCookieName = getPlatformSessionCookieName(ENV.cookieSecure);
  const csrfCookieName = getPlatformCsrfCookieName(ENV.cookieSecure);

  const operators: Record<PlatformRole, EnrolledOperatorSession> = {} as Record<
    PlatformRole,
    EnrolledOperatorSession
  >;

  let customerCookie = "";
  let seededOrgId = "";
  let seededCustomerUserId = "";
  let seededPaidInvoiceId = "";

  async function seedAndLoginPlatformUser(
    role: PlatformRole,
    email: string,
    name: string,
  ): Promise<EnrolledOperatorSession> {
    const id = `pusr_${role}_${crypto.randomBytes(4).toString("hex")}`;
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
      .send({ email, password: PLATFORM_PASSWORD });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.enrollRequired).toBe(true);

    const startRes = await request(app.getHttpServer())
      .post("/api/platform/auth/mfa/enroll/start")
      .set("Origin", ADMIN_ORIGIN)
      .send({ challengeToken: loginRes.body.challengeToken });
    expect(startRes.status).toBe(200);

    const code = new TOTP({ secret: startRes.body.secret }).generate();
    const confirmRes = await request(app.getHttpServer())
      .post("/api/platform/auth/mfa/enroll/confirm")
      .set("Origin", ADMIN_ORIGIN)
      .send({ challengeToken: loginRes.body.challengeToken, code });
    expect(confirmRes.status).toBe(200);

    const cookies = parseSetCookies(confirmRes);
    return {
      id,
      email,
      role,
      sessionCookie: cookies[sessionCookieName],
      csrfToken: cookies[csrfCookieName],
      totpSecret: startRes.body.secret,
      backupCodes: confirmRes.body.backupCodes as string[],
    };
  }

  async function obtainReauthToken(op: EnrolledOperatorSession): Promise<string> {
    const backupCode = op.backupCodes.shift();
    if (!backupCode) {
      throw new Error(`Ran out of backup codes for ${op.email}`);
    }
    const res = await request(app.getHttpServer())
      .post("/api/platform/auth/reauth")
      .set("Origin", ADMIN_ORIGIN)
      .set("Cookie", [
        `${sessionCookieName}=${op.sessionCookie}`,
        `${csrfCookieName}=${op.csrfToken}`,
      ])
      .set("X-CSRF-Token", op.csrfToken)
      .send({ password: PLATFORM_PASSWORD, code: backupCode });
    expect(res.status).toBe(200);
    return res.body.reauthToken as string;
  }

  function execPlatform(
    op: EnrolledOperatorSession | null,
    method: "get" | "post" | "patch" | "delete",
    url: string,
    opts?: { body?: Record<string, unknown>; reauthToken?: string; extraCookie?: string },
  ) {
    const req = request(app.getHttpServer())[method](url).set("Origin", ADMIN_ORIGIN);
    if (op) {
      req
        .set("Cookie", [
          `${sessionCookieName}=${op.sessionCookie}`,
          `${csrfCookieName}=${op.csrfToken}`,
        ])
        .set("X-CSRF-Token", op.csrfToken);
    } else if (opts?.extraCookie) {
      req.set("Cookie", [opts.extraCookie]);
    }
    if (opts?.reauthToken) {
      req.set("X-Platform-Reauth", opts.reauthToken);
    }
    if (opts?.body) {
      req.send(opts.body);
    }
    return req;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    db = app.get(DatabaseService);
    auditService = app.get(AuditService);

    // Seed 4 platform roles via real MFA enrollment flow
    operators.super_admin = await seedAndLoginPlatformUser(
      "super_admin",
      "root-ops@pulseshelf.in",
      "Root Operator",
    );
    operators.support = await seedAndLoginPlatformUser(
      "support",
      "desk@pulseshelf.in",
      "Support Lead",
    );
    operators.billing = await seedAndLoginPlatformUser(
      "billing",
      "billing@pulseshelf.in",
      "Billing Lead",
    );
    operators.engineer_readonly = await seedAndLoginPlatformUser(
      "engineer_readonly",
      "sre@pulseshelf.in",
      "SRE Engineer",
    );

    // Seed sensitive customer organization & financial records
    seededOrgId = "org_p1c_001";
    seededCustomerUserId = "usr_p1c_001";
    const nowIso = new Date().toISOString();

    await db.insertOne("users", {
      id: seededCustomerUserId,
      name: "D2C Founder",
      email: "founder@secretbrand.in",
      role: "brand",
      passwordHash: await hashArgon2id("CustomerSecret!123"),
      activeOrganizationId: seededOrgId,
      tokenVersion: 1,
      factor: "v2:secret-should-never-leak",
      recovery: ["hashed-recovery-secret"],
      createdAt: nowIso,
    });

    await db.insertOne("organizations", {
      id: seededOrgId,
      name: "Secret D2C Brand Pvt Ltd",
      slug: "secret-d2c-brand",
      ingestEmail: "secret@ingest.pulseshelf.in",
      ownerUserId: seededCustomerUserId,
      memberIds: [seededCustomerUserId],
      members: [
        {
          userId: seededCustomerUserId,
          name: "D2C Founder",
          email: "founder@secretbrand.in",
          role: "founder",
          joinedAt: nowIso,
        },
      ],
      channels: ["Blinkit", "Zepto"],
      plan: "scale",
      workspaceMode: "LIVE",
      suspended: false,
      gstin: "27AAECS1234F1Z5",
      createdAt: nowIso,
    });

    const customerJwt = signCustomerJwt({
      sub: seededCustomerUserId,
      email: "founder@secretbrand.in",
      role: "brand",
      orgId: seededOrgId,
      tokenVersion: 1,
    });
    customerCookie = `${ENV.cookieName}=${customerJwt}`;

    // Seed sensitive customer financials that MUST NEVER appear in /api/platform/*
    await db.insertOne("skus", {
      id: "sku_secret_1",
      organizationId: seededOrgId,
      internalSku: "SKU-CONFIDENTIAL-1",
      title: "Sensitive Margin Protein Bar",
      mrp: 999,
      baseCogs: 412,
      hsnCode: "2106",
      gstSlab: 18,
      shelfLifeDays: 180,
      supplyModel: "OUTRIGHT",
      platformMappings: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await db.insertOne("reconciliations", {
      id: "rec_secret_1",
      organizationId: seededOrgId,
      batchId: "bat_secret_1",
      sourceRowNumber: 1,
      platform: "Blinkit",
      poNumber: "PO-SECRET-888",
      debitNoteNumber: "DN-SECRET-99",
      sku: "BL-SKU-1",
      internalSku: "SKU-CONFIDENTIAL-1",
      model: "OUTRIGHT",
      issueType: "RTV",
      poQty: 100,
      invoicedQty: 100,
      grnAcceptedQty: 80,
      expectedPayoutInr: 75000,
      actualPayoutInr: 55000,
      amountInr: 20000,
      deadlineHours: 24,
      parserVersion: "1.0",
      status: "OPEN",
      createdAt: nowIso,
    });

    await db.insertOne("bankSettlements", {
      id: "bnk_secret_1",
      organizationId: seededOrgId,
      batchId: "bat_secret_1",
      platform: "Blinkit",
      utrNumber: "UTR-SECRET-777",
      settlementDate: nowIso.slice(0, 10),
      bankCreditInr: 55000,
      matchedPoNumbers: ["PO-SECRET-888"],
      discrepancyInr: 20000,
      status: "SHORT_SETTLED",
      createdAt: nowIso,
    });

    await db.insertOne("erpConnections", {
      id: "erp_secret_1",
      organizationId: seededOrgId,
      provider: "ZOHO_BOOKS",
      label: "Main Zoho",
      maskedSecret: "sk_live_****999",
      encryptedConfig: "kms-v2:k1:super-secret-ciphertext",
      status: "CONNECTED",
      failures: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await db.insertOne("importBatches", {
      id: "bat_secret_1",
      batchId: "bat_secret_1",
      organizationId: seededOrgId,
      platform: "Blinkit",
      fileName: "secret-blinkit-payouts.csv",
      mimeType: "text/csv",
      sizeBytes: 2048,
      sha256: sha256Hex("secret-batch"),
      storageKey: "vault/secret.csv",
      storageDriver: "local",
      parserVersion: "1.0",
      status: "FAILED",
      rowCount: 0,
      errorCategory: "TERMINAL",
      failureReason: "Missing PO header",
      uploadedByUserId: seededCustomerUserId,
      createdAt: nowIso,
    });

    await db.insertOne("jobs", {
      id: "job_secret_1",
      organizationId: seededOrgId,
      type: "PORTAL_RECONCILE",
      driver: "memory",
      status: "FAILED",
      errorCategory: "TERMINAL",
      deadLettered: true,
      payload: { secretCustomerRow: "DN-SECRET-99" },
      error: "Terminal parse error",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await db.insertOne("scans", {
      id: "scan_secret_1",
      batchId: "scan_bat_1",
      organizationId: null,
      fileName: "public-sample.csv",
      sha256: sha256Hex("scan"),
      platformFilter: "Blinkit",
      totalRecoverableInr: 99999,
      exceptions: [
        {
          id: "ex_1",
          platform: "Blinkit",
          poNumber: "PO-SECRET-888",
          sku: "BL-1",
          model: "OUTRIGHT",
          issueType: "RTV",
          amountInr: 99999,
          deadlineHours: 24,
          parserVersion: "1.0",
          status: "OPEN",
        },
      ],
      createdAt: nowIso,
    });

    await db.insertOne("pilotLeads", {
      id: "lead_1",
      name: "Ananya Kapoor",
      email: "ananya@growthbrand.in",
      role: "Founder",
      createdAt: nowIso,
    });

    await db.insertOne("contactMessages", {
      id: "msg_1",
      name: "Vikram Sethi",
      email: "vikram@cafirm.in",
      message: "Need multi-brand CA onboarding.",
      createdAt: nowIso,
    });

    seededPaidInvoiceId = "inv_p1c_001";
    await db.insertOne("subscriptionInvoices", {
      id: seededPaidInvoiceId,
      organizationId: seededOrgId,
      plan: "scale",
      billingCycle: "monthly",
      baseAmountInr: 24999,
      gstAmountInr: 4500,
      totalAmountInr: 29499,
      gstin: "27AAECS1234F1Z5",
      razorpayOrderId: "order_p1c_001",
      razorpayPaymentId: "pay_p1c_001",
      invoiceNumber: "PS2026P1C01",
      status: "PAID",
      issuedAt: nowIso,
      paidAt: nowIso,
    });

    // Seed an audit entry containing a formula trigger to verify CSV neutralization
    await auditService.recordPlatformEvent({
      actor: {
        id: operators.super_admin.id,
        email: operators.super_admin.email,
        role: "super_admin",
      },
      action: "PLATFORM_ORG_UPDATED",
      resourceType: "organization",
      resourceId: seededOrgId,
      reason: "=CMD|' /C calc'!A0",
      details: { baseCogs: 412, safeField: "ok" },
    });
  }, 60_000);

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("enforces exact role-to-endpoint permission matrix across all 4 platform roles + customer token + unauthenticated", async () => {
    const matrix: Array<{
      method: "get" | "post" | "patch";
      url: string;
      allowed: PlatformRole[];
      body?: Record<string, unknown>;
    }> = [
      {
        method: "get",
        url: "/api/platform/overview",
        allowed: ["super_admin", "support", "billing", "engineer_readonly"],
      },
      {
        method: "get",
        url: "/api/platform/organizations",
        allowed: ["super_admin", "support", "billing"],
      },
      {
        method: "get",
        url: `/api/platform/organizations/${seededOrgId}`,
        allowed: ["super_admin", "support", "billing"],
      },
      {
        method: "patch",
        url: `/api/platform/organizations/${seededOrgId}`,
        allowed: ["super_admin", "billing"],
        body: { plan: "partner", reason: "RBAC check" },
      },
      {
        method: "get",
        url: "/api/platform/users",
        allowed: ["super_admin", "support"],
      },
      {
        method: "post",
        url: `/api/platform/users/${seededCustomerUserId}/revoke-sessions`,
        allowed: ["super_admin", "support"],
        body: { reason: "RBAC check" },
      },
      {
        method: "get",
        url: "/api/platform/staff",
        allowed: ["super_admin"],
      },
      {
        method: "post",
        url: "/api/platform/staff/invite",
        allowed: ["super_admin"],
        body: { email: "x@pulseshelf.in", role: "support", reason: "RBAC check" },
      },
      {
        method: "get",
        url: "/api/platform/billing",
        allowed: ["super_admin", "billing"],
      },
      {
        method: "post",
        url: `/api/platform/billing/invoices/${seededPaidInvoiceId}/refund`,
        allowed: ["super_admin", "billing"],
        body: { reason: "RBAC check" },
      },
      {
        method: "get",
        url: "/api/platform/support",
        allowed: ["super_admin", "support"],
      },
      {
        method: "get",
        url: "/api/platform/system",
        allowed: ["super_admin", "engineer_readonly"],
      },
      {
        method: "get",
        url: "/api/platform/audit",
        allowed: ["super_admin", "support", "billing", "engineer_readonly"],
      },
      {
        method: "get",
        url: "/api/platform/audit/export",
        allowed: ["super_admin"],
      },
      {
        method: "post",
        url: "/api/platform/audit/verify",
        allowed: ["super_admin"],
        body: { orgId: "PLATFORM" },
      },
    ];

    for (const row of matrix) {
      // Unauthenticated: GET -> 401; mutating without CSRF -> 403 (CsrfGuard fires first)
      const unauthRes = await execPlatform(null, row.method, row.url, { body: row.body });
      expect(unauthRes.status).toBe(row.method === "get" ? 401 : 403);

      // Customer aud:"customer" cookie: GET -> 401; mutating with CSRF -> 401 (PlatformAuthGuard rejects aud)
      const dummyCsrf = "csrf_customer_probe";
      const custReq = request(app.getHttpServer())[row.method](row.url)
        .set("Origin", ADMIN_ORIGIN)
        .set("Cookie", [customerCookie, `${csrfCookieName}=${dummyCsrf}`])
        .set("X-CSRF-Token", dummyCsrf);
      if (row.body) custReq.send(row.body);
      const custRes = await custReq;
      expect(custRes.status).toBe(401);

      // Platform roles
      for (const role of [
        "super_admin",
        "support",
        "billing",
        "engineer_readonly",
      ] as PlatformRole[]) {
        const res = await execPlatform(operators[role], row.method, row.url, {
          body: row.body,
        });
        if (row.allowed.includes(role)) {
          // For GET and audit/verify (which require no reauth), expect 200.
          // For mutating routes without reauth header, PlatformRolesGuard passes and service demands x-platform-reauth (403 "Re-authentication header").
          if (row.method === "get" || row.url === "/api/platform/audit/verify") {
            expect(res.status).toBe(200);
          } else {
            expect(res.status).toBe(403);
            expect(String(res.body.error ?? res.body.message)).toContain("x-platform-reauth");
          }
        } else {
          expect(res.status).toBe(403);
          expect(String(res.body.error ?? res.body.message)).toContain("not permitted");
        }
      }
    }
  });

  it("blocks all row-level customer financial data and secret hashes across every GET endpoint, and redacts revenue/PII for engineer_readonly", async () => {
    const endpointsForSuperAdmin = [
      "/api/platform/overview",
      "/api/platform/organizations",
      `/api/platform/organizations/${seededOrgId}`,
      "/api/platform/users",
      "/api/platform/staff",
      "/api/platform/billing",
      "/api/platform/support",
      "/api/platform/system",
      "/api/platform/audit",
    ];

    for (const url of endpointsForSuperAdmin) {
      const res = await execPlatform(operators.super_admin, "get", url);
      expect(res.status).toBe(200);

      const hits = scanForbiddenKeys(res.body);
      expect(hits).toEqual([]);

      const jsonText = JSON.stringify(res.body);
      expect(jsonText).not.toContain("DN-SECRET-99");
      expect(jsonText).not.toContain("UTR-SECRET-777");
      expect(jsonText).not.toContain("PO-SECRET-888");
      expect(jsonText).not.toContain("super-secret-ciphertext");
      expect(jsonText).not.toContain("secret-blinkit-payouts.csv");
    }

    // engineer_readonly gets redacted revenue on overview and redacted email/ip/details on audit
    const engOverview = await execPlatform(
      operators.engineer_readonly,
      "get",
      "/api/platform/overview",
    );
    expect(engOverview.status).toBe(200);
    expect(engOverview.body.revenue).toEqual({
      redacted: true,
      mrrInr: null,
      arrInr: null,
    });

    const engAudit = await execPlatform(
      operators.engineer_readonly,
      "get",
      "/api/platform/audit",
    );
    expect(engAudit.status).toBe(200);
    expect(engAudit.body.logs.length).toBeGreaterThan(0);
    for (const entry of engAudit.body.logs) {
      expect(entry.actorEmail).toBe("[REDACTED]");
      expect(entry.ip).toBe("[REDACTED]");
      expect(entry.details).toEqual({ redacted: true });
    }
  });

  it("enforces reauth, mandatory reason, billing mutation scope, and dual audit trail on org suspension", async () => {
    const billingReauth = await obtainReauthToken(operators.billing);

    // Billing cannot suspend or change workspaceMode -> 403
    const billingSuspend = await execPlatform(
      operators.billing,
      "patch",
      `/api/platform/organizations/${seededOrgId}`,
      {
        reauthToken: billingReauth,
        body: { suspended: true, reason: "Billing attempted suspend" },
      },
    );
    expect(billingSuspend.status).toBe(403);

    // Billing CAN update plan & paidUntil with valid reason
    const billingPlanUpdate = await execPlatform(
      operators.billing,
      "patch",
      `/api/platform/organizations/${seededOrgId}`,
      {
        reauthToken: billingReauth,
        body: {
          plan: "partner",
          paidUntil: "2027-03-31",
          reason: "Enterprise annual renewal approved",
        },
      },
    );
    expect(billingPlanUpdate.status).toBe(200);
    expect(billingPlanUpdate.body.organization.plan).toBe("partner");

    // Short/missing reason -> 400
    const saReauth1 = await obtainReauthToken(operators.super_admin);
    const badReason = await execPlatform(
      operators.super_admin,
      "patch",
      `/api/platform/organizations/${seededOrgId}`,
      {
        reauthToken: saReauth1,
        body: { suspended: true, reason: "bad" },
      },
    );
    expect(badReason.status).toBe(400);

    // Super admin suspends org -> recorded in BOTH PLATFORM chain and target org's Owner-visible audit chain
    const saSuspend = await execPlatform(
      operators.super_admin,
      "patch",
      `/api/platform/organizations/${seededOrgId}`,
      {
        reauthToken: saReauth1,
        body: { suspended: true, reason: "Chargeback investigation ticket #8841" },
      },
    );
    expect(saSuspend.status).toBe(200);
    expect(saSuspend.body.organization.suspended).toBe(true);

    const orgLogs = await auditService.listForOrg(seededOrgId);
    expect(orgLogs.logs.some((l) => l.action === "PLATFORM_ORG_SUSPENDED")).toBe(true);

    const verifyPlatform = await execPlatform(
      operators.super_admin,
      "post",
      "/api/platform/audit/verify",
      { body: { orgId: "PLATFORM" } },
    );
    expect(verifyPlatform.status).toBe(200);
    expect(verifyPlatform.body.valid).toBe(true);

    const verifyOrg = await execPlatform(
      operators.super_admin,
      "post",
      "/api/platform/audit/verify",
      { body: { orgId: seededOrgId } },
    );
    expect(verifyOrg.status).toBe(200);
    expect(verifyOrg.body.valid).toBe(true);

    // Revoke customer sessions increments tokenVersion
    const saReauth2 = await obtainReauthToken(operators.super_admin);
    const revokeCust = await execPlatform(
      operators.super_admin,
      "post",
      `/api/platform/users/${seededCustomerUserId}/revoke-sessions`,
      {
        reauthToken: saReauth2,
        body: { reason: "Account takeover reported via support" },
      },
    );
    expect(revokeCust.status).toBe(200);
    expect(revokeCust.body.tokenVersion).toBe(2);
  });

  it("enforces Last-Super-Admin guard and complete staff invite + MFA reset lifecycle", async () => {
    const saReauth = await obtainReauthToken(operators.super_admin);

    // Sole active super_admin cannot demote themselves -> 400
    const demoteSelf = await execPlatform(
      operators.super_admin,
      "patch",
      `/api/platform/staff/${operators.super_admin.id}/role`,
      {
        reauthToken: saReauth,
        body: { role: "support", reason: "Testing last super admin guard" },
      },
    );
    expect(demoteSelf.status).toBe(400);

    // Sole active super_admin cannot deactivate themselves -> 400
    const deactivateSelf = await execPlatform(
      operators.super_admin,
      "post",
      `/api/platform/staff/${operators.super_admin.id}/deactivate`,
      {
        reauthToken: saReauth,
        body: { reason: "Testing last super admin deactivate guard" },
      },
    );
    expect(deactivateSelf.status).toBe(400);

    // Invite a second support operator
    const inviteRes = await execPlatform(
      operators.super_admin,
      "post",
      "/api/platform/staff/invite",
      {
        reauthToken: saReauth,
        body: {
          email: "new.support@pulseshelf.in",
          role: "support",
          reason: "Onboard new support shift lead",
        },
      },
    );
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.body.invitePath).toMatch(/^\/admin\/accept-invite\/[a-f0-9]+$/);
    const inviteToken = String(inviteRes.body.invitePath).split("/").pop()!;

    // Staff list must NOT leak tokenHash
    const staffList = await execPlatform(operators.super_admin, "get", "/api/platform/staff");
    expect(staffList.status).toBe(200);
    expect(scanForbiddenKeys(staffList.body)).toEqual([]);
    expect(
      staffList.body.pendingInvites.some((i: { email: string }) => i.email === "new.support@pulseshelf.in"),
    ).toBe(true);

    // Accept invite end-to-end
    const acceptRes = await request(app.getHttpServer())
      .post("/api/platform/auth/invite/accept")
      .set("Origin", ADMIN_ORIGIN)
      .send({
        token: inviteToken,
        name: "New Support Operator",
        password: "Invited!Strong#Password2026",
      });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.enrollRequired).toBe(true);

    // Reset MFA on existing billing operator clears MFA and revokes active session immediately
    const resetRes = await execPlatform(
      operators.super_admin,
      "post",
      `/api/platform/staff/${operators.billing.id}/reset-mfa`,
      {
        reauthToken: saReauth,
        body: { reason: "Hardware phone lost by billing lead" },
      },
    );
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.staff.mfaEnabled).toBe(false);

    // Billing operator's previously valid cookie is immediately rejected -> 401/403
    const afterResetMe = await execPlatform(
      operators.billing,
      "get",
      "/api/platform/auth/me",
    );
    expect([401, 403]).toContain(afterResetMe.status);
  });

  it("enforces billing refund idempotency and formula-safe audit CSV export", async () => {
    const saReauth = await obtainReauthToken(operators.super_admin);

    const firstRefund = await execPlatform(
      operators.super_admin,
      "post",
      `/api/platform/billing/invoices/${seededPaidInvoiceId}/refund`,
      {
        reauthToken: saReauth,
        body: { reason: "Customer requested pro-rata cancellation" },
      },
    );
    expect(firstRefund.status).toBe(200);
    expect(firstRefund.body.invoice.status).toBe("REFUNDED");

    const secondRefund = await execPlatform(
      operators.super_admin,
      "post",
      `/api/platform/billing/invoices/${seededPaidInvoiceId}/refund`,
      {
        reauthToken: saReauth,
        body: { reason: "Duplicate click retry check" },
      },
    );
    expect(secondRefund.status).toBe(400);

    // Formula-safe CSV export check
    const csvRes = await execPlatform(
      operators.super_admin,
      "get",
      "/api/platform/audit/export",
    );
    expect(csvRes.status).toBe(200);
    expect(String(csvRes.headers["content-type"])).toContain("text/csv");
    expect(csvRes.text).toContain("'=CMD|' /C calc'!A0");
    expect(csvRes.text).not.toContain('"=CMD|');
  });
});

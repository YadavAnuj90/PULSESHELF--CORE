import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { TOTP } from "otpauth";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-p1a-"));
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
  getPlatformSessionCookieName,
  validateProductionBootConfig,
} from "../src/config/env.config";
import {
  decryptSecret,
  encryptLegacyKmsV1,
  hashArgon2id,
  sha256Hex,
  signCustomerJwt,
  signDeveloperJwt,
  signPlatformJwt,
  verifyArgon2id,
} from "../src/common/utils/crypto.util";
import { DatabaseService } from "../src/database/database.service";
import { AuditService } from "../src/modules/audit/audit.service";
import {
  open as openIdentitySecret,
  sealLegacyIdentityV1,
} from "../src/modules/auth/identity";
import { PlatformLockoutService } from "../src/common/utils/lockout.util";
import { createBootstrapSuperAdmin } from "../scripts/platform-create-super-admin";
import { resetPlatformUserMfa } from "../scripts/platform-reset-mfa";
import { runSecretSeparationMigration } from "../scripts/migrate-secret-separation";
import { runSuperAdminMigration } from "../scripts/migrate-superadmins";

const ADMIN_ORIGIN = "http://admin.localhost:3000";
const CUSTOMER_ORIGIN = "http://localhost:3000";

const FORBIDDEN_PLATFORM_SERIALIZED_KEYS = new Set([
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
    if (FORBIDDEN_PLATFORM_SERIALIZED_KEYS.has(k)) {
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
      map[pair.slice(0, eq).trim()] = line;
    }
  }
  return map;
}

function extractCookieValue(cookieLine: string): string {
  const [pair] = cookieLine.split(";");
  const eq = pair.indexOf("=");
  return eq > 0 ? pair.slice(eq + 1).trim() : "";
}

describe("Phase 1A — Platform Identity, Audience Separation, Secret Separation & Migrations", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let auditService: AuditService;
  let lockoutService: PlatformLockoutService;

  const adminEmail = "root-op@pulseshelf.in";
  const adminPassword = "Sup3r!Strong#Password2026";
  let adminUserId = "";
  let adminTotpSecret = "";
  let backupCodes: string[] = [];
  let activeSessionCookie = "";
  let activeCsrfToken = "";
  let activeSessionId = "";

  // Customer fixture for cross-audience & /api/enterprise/group checks
  let customerToken = "";
  let customerOrgId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, {
      authRateLimitMax: 500,
      platformAuthRateLimitMax: 500,
      globalRateLimitMax: 2000,
    });
    await app.init();

    db = app.get(DatabaseService);
    auditService = app.get(AuditService);
    lockoutService = app.get(PlatformLockoutService);

    // Seed bootstrapped super_admin with Argon2id (mfaEnabled: false -> forced enrolment)
    const passwordHash = await hashArgon2id(adminPassword);
    expect(passwordHash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyArgon2id(adminPassword, passwordHash)).toBe(true);

    adminUserId = "pusr_root_p1a";
    await db.insertOne("platformUsers", {
      id: adminUserId,
      email: adminEmail,
      name: "Root Operator",
      passwordHash,
      role: "super_admin",
      status: "ACTIVE",
      mfaEnabled: false,
      backupCodesHashed: [],
      tokenVersion: 1,
      createdBy: "cli:platform:create-super-admin",
      createdAt: new Date().toISOString(),
      failedAttempts: 0,
    });

    // Sign up normal customer user
    const custRes = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Customer Owner",
        email: "cust-p1a@brand.in",
        password: "Password@123",
        role: "brand",
        brandName: "Phase1A Foods",
      })
      .expect(201);
    customerToken = custRes.body.token;
    customerOrgId = custRes.body.activeOrganization.id;
  }, 60000);

  afterAll(async () => {
    await app?.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  describe("1. Retired endpoints, no signup route & strict CORS / Origin separation", () => {
    it("returns 404 on platform signup/forgot-password, old /api/platform, and retired /api/superadmin", async () => {
      await request(app.getHttpServer())
        .post("/api/platform/auth/signup")
        .set("Origin", ADMIN_ORIGIN)
        .send({ email: "rogue@pulseshelf.in", password: adminPassword })
        .expect(404);

      await request(app.getHttpServer())
        .post("/api/platform/auth/forgot-password")
        .set("Origin", ADMIN_ORIGIN)
        .send({ email: adminEmail })
        .expect(404);

      await request(app.getHttpServer())
        .get("/api/superadmin/overview")
        .set("Authorization", `Bearer ${customerToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .get("/api/platform")
        .set("Authorization", `Bearer ${customerToken}`)
        .expect(404);

      // Customer Enterprise Hub moved cleanly to /api/enterprise/group
      await request(app.getHttpServer())
        .get("/api/enterprise/group")
        .set("Authorization", `Bearer ${customerToken}`)
        .expect(200);
    });

    it("enforces Origin check on login and restricts CORS on /api/platform/* to admin origins only", async () => {
      // Missing Origin on login -> 403
      await request(app.getHttpServer())
        .post("/api/platform/auth/login")
        .send({ email: adminEmail, password: adminPassword })
        .expect(403);

      // Evil or customer-only origin on /api/platform/* -> 403 with no ACAO header
      const badCors = await request(app.getHttpServer())
        .options("/api/platform/auth/login")
        .set("Origin", "https://app.pulseshelf.in")
        .expect(403);
      expect(badCors.headers["access-control-allow-origin"]).toBeUndefined();

      const badPost = await request(app.getHttpServer())
        .post("/api/platform/auth/login")
        .set("Origin", "https://evil-site.example")
        .send({ email: adminEmail, password: adminPassword })
        .expect(403);
      expect(badPost.headers["access-control-allow-origin"]).toBeUndefined();

      // Admin localhost origin allowed on preflight
      const okCors = await request(app.getHttpServer())
        .options("/api/platform/auth/login")
        .set("Origin", ADMIN_ORIGIN)
        .expect(204);
      expect(okCors.headers["access-control-allow-origin"]).toBe(ADMIN_ORIGIN);
      expect(okCors.headers["access-control-allow-credentials"]).toBe("true");
    });
  });

  describe("2. Password login timing/non-enumeration, forced MFA enrolment & exact cookie rules", () => {
    it("returns identical error + similar timing for unknown email vs wrong password, and never yields a session on /login", async () => {
      const t0 = performance.now();
      const resUnknown = await request(app.getHttpServer())
        .post("/api/platform/auth/login")
        .set("Origin", ADMIN_ORIGIN)
        .send({ email: "nobody-here@pulseshelf.in", password: adminPassword })
        .expect(401);
      const dtUnknown = performance.now() - t0;

      const t1 = performance.now();
      const resWrongPw = await request(app.getHttpServer())
        .post("/api/platform/auth/login")
        .set("Origin", ADMIN_ORIGIN)
        .send({ email: adminEmail, password: "WrongPassword#999" })
        .expect(401);
      const dtWrongPw = performance.now() - t1;

      expect(resUnknown.body.message).toBe(resWrongPw.body.message);
      // Both executed real Argon2id verification; difference stays tight
      expect(Math.abs(dtUnknown - dtWrongPw)).toBeLessThan(250);
      await lockoutService.resetFailures("::ffff:127.0.0.1", "nobody-here@pulseshelf.in");
      await lockoutService.resetFailures("::ffff:127.0.0.1", adminEmail);
      await lockoutService.resetFailures("127.0.0.1", "nobody-here@pulseshelf.in");
      await lockoutService.resetFailures("127.0.0.1", adminEmail);

      // Valid password gives challenge token ONLY, zero Set-Cookie
      const loginOk = await request(app.getHttpServer())
        .post("/api/platform/auth/login")
        .set("Origin", ADMIN_ORIGIN)
        .send({ email: adminEmail, password: adminPassword })
        .expect(200);
      expect(loginOk.body.mfaRequired).toBe(true);
      expect(loginOk.body.enrollRequired).toBe(true);
      expect(loginOk.body.challengeToken).toBeTruthy();
      expect(loginOk.headers["set-cookie"]).toBeUndefined();
      expect(scanForbiddenKeys(loginOk.body)).toEqual([]);
    });

    it("enforces forced MFA enrolment, locks challenge after 5 wrong codes, issues 10 backup codes & host-only cookies", async () => {
      const login = await request(app.getHttpServer())
        .post("/api/platform/auth/login")
        .set("Origin", ADMIN_ORIGIN)
        .send({ email: adminEmail, password: adminPassword })
        .expect(200);

      const start = await request(app.getHttpServer())
        .post("/api/platform/auth/mfa/enroll/start")
        .set("Origin", ADMIN_ORIGIN)
        .send({ challengeToken: login.body.challengeToken })
        .expect(200);
      expect(start.body.secret).toBeTruthy();
      expect(start.body.otpauthUri).toContain("otpauth://totp/");
      adminTotpSecret = start.body.secret;

      // Burn this challenge with 5 invalid attempts
      for (let i = 0; i < 5; i++) {
        await request(app.getHttpServer())
          .post("/api/platform/auth/mfa/enroll/confirm")
          .set("Origin", ADMIN_ORIGIN)
          .send({ challengeToken: login.body.challengeToken, code: "000000" })
          .expect(401);
      }

      // 6th attempt even with valid TOTP on exhausted challenge is rejected!
      const validCodeOnDeadChallenge = new TOTP({ secret: adminTotpSecret }).generate();
      await request(app.getHttpServer())
        .post("/api/platform/auth/mfa/enroll/confirm")
        .set("Origin", ADMIN_ORIGIN)
        .send({ challengeToken: login.body.challengeToken, code: validCodeOnDeadChallenge })
        .expect(401);

      // Clear test lockout bucket, login fresh & complete enrolment
      await lockoutService.resetFailures("::ffff:127.0.0.1", adminEmail);
      await lockoutService.resetFailures("127.0.0.1", adminEmail);

      const login2 = await request(app.getHttpServer())
        .post("/api/platform/auth/login")
        .set("Origin", ADMIN_ORIGIN)
        .send({ email: adminEmail, password: adminPassword })
        .expect(200);
      const start2 = await request(app.getHttpServer())
        .post("/api/platform/auth/mfa/enroll/start")
        .set("Origin", ADMIN_ORIGIN)
        .send({ challengeToken: login2.body.challengeToken })
        .expect(200);
      adminTotpSecret = start2.body.secret;

      const confirmCode = new TOTP({ secret: adminTotpSecret }).generate();
      const confirm = await request(app.getHttpServer())
        .post("/api/platform/auth/mfa/enroll/confirm")
        .set("Origin", ADMIN_ORIGIN)
        .set("Host", "admin.localhost:3000")
        .send({ challengeToken: login2.body.challengeToken, code: confirmCode })
        .expect(200);

      expect(confirm.body.ok).toBe(true);
      expect(confirm.body.backupCodes).toHaveLength(10);
      expect(confirm.body.sessionToken).toBeUndefined();
      expect(scanForbiddenKeys(confirm.body)).toEqual([]);

      const cookies = parseSetCookies(confirm);
      const sessionCookieLine = cookies[getPlatformSessionCookieName(false)];
      expect(sessionCookieLine).toBeTruthy();
      expect(sessionCookieLine).toContain("HttpOnly");
      expect(sessionCookieLine).toContain("SameSite=Strict");
      expect(sessionCookieLine).toContain("Path=/");
      expect(sessionCookieLine).not.toContain("Domain=");

      activeSessionCookie = `${getPlatformSessionCookieName(false)}=${extractCookieValue(sessionCookieLine)}`;
      const csrfLine = cookies["ps_admin_csrf"];
      activeCsrfToken = extractCookieValue(csrfLine);

      // Replaying the consumed challenge fails
      await request(app.getHttpServer())
        .post("/api/platform/auth/mfa/enroll/confirm")
        .set("Origin", ADMIN_ORIGIN)
        .send({ challengeToken: login2.body.challengeToken, code: confirmCode })
        .expect(401);

      backupCodes = confirm.body.backupCodes as string[];

      const meRes = await request(app.getHttpServer())
        .get("/api/platform/auth/me")
        .set("Cookie", [activeSessionCookie])
        .expect(200);
      expect(meRes.body.user.email).toBe(adminEmail);
      expect(meRes.body.user.role).toBe("super_admin");
      expect(scanForbiddenKeys(meRes.body)).toEqual([]);
      activeSessionId = meRes.body.session.id;
    });

    it("emits __Host-ps_admin_session with Secure flag when COOKIE_SECURE=true and blocks TOTP/backup code reuse", async () => {
      const prevSecure = ENV.cookieSecure;
      ENV.cookieSecure = true;
      try {
        // Backup code login
        const l1 = await request(app.getHttpServer())
          .post("/api/platform/auth/login")
          .set("Origin", ADMIN_ORIGIN)
          .send({ email: adminEmail, password: adminPassword })
          .expect(200);
        expect(l1.body.enrollRequired).toBe(false);

        const oneBackupCode = backupCodes[0];
        const v1 = await request(app.getHttpServer())
          .post("/api/platform/auth/mfa/verify")
          .set("Origin", ADMIN_ORIGIN)
          .set("Host", "admin.pulseshelf.in")
          .send({ challengeToken: l1.body.challengeToken, code: oneBackupCode })
          .expect(200);

        const cookies = parseSetCookies(v1);
        const hostCookie = cookies["__Host-ps_admin_session"];
        expect(hostCookie).toBeTruthy();
        expect(hostCookie).toContain("HttpOnly");
        expect(hostCookie).toContain("Secure");
        expect(hostCookie).toContain("SameSite=Strict");
        expect(hostCookie).toContain("Path=/");
        expect(hostCookie).not.toContain("Domain=");

        // Reusing exact same backup code must fail
        const l2 = await request(app.getHttpServer())
          .post("/api/platform/auth/login")
          .set("Origin", ADMIN_ORIGIN)
          .send({ email: adminEmail, password: adminPassword })
          .expect(200);
        await request(app.getHttpServer())
          .post("/api/platform/auth/mfa/verify")
          .set("Origin", ADMIN_ORIGIN)
          .send({ challengeToken: l2.body.challengeToken, code: oneBackupCode })
          .expect(401);

        // Enroll just consumed the current 30s TOTP step, so generate the +1 window step (still accepted once, then replay-blocked)
        const freshTotp = new TOTP({ secret: adminTotpSecret }).generate({
          timestamp: Date.now() + 30_000,
        });
        await request(app.getHttpServer())
          .post("/api/platform/auth/mfa/verify")
          .set("Origin", ADMIN_ORIGIN)
          .send({ challengeToken: l2.body.challengeToken, code: freshTotp })
          .expect(200);

        const l3 = await request(app.getHttpServer())
          .post("/api/platform/auth/login")
          .set("Origin", ADMIN_ORIGIN)
          .send({ email: adminEmail, password: adminPassword })
          .expect(200);
        await request(app.getHttpServer())
          .post("/api/platform/auth/mfa/verify")
          .set("Origin", ADMIN_ORIGIN)
          .send({ challengeToken: l3.body.challengeToken, code: freshTotp })
          .expect(401);

        // Also allow backup code #2 cleanly when testing on http://localhost:3000 (no Secure)
        ENV.cookieSecure = false;
        const vLocal = await request(app.getHttpServer())
          .post("/api/platform/auth/mfa/verify")
          .set("Origin", CUSTOMER_ORIGIN)
          .set("Host", "localhost:3000")
          .send({ challengeToken: l3.body.challengeToken, code: backupCodes[1] })
          .expect(200);
        const cLocal = parseSetCookies(vLocal);
        expect(cLocal["ps_admin_session"]).toBeTruthy();
        expect(cLocal["ps_admin_session"]).not.toContain("Domain=");
      } finally {
        ENV.cookieSecure = prevSecure;
      }
    });
  });

  describe("3. 3-way Token Audience Isolation, CSRF, Reauth, Timeouts & Password Change", () => {
    it("rejects customer and developer tokens on /api/platform/* and rejects platform tokens on customer APIs even with forged claims", async () => {
      // Customer JWT sent in platform session cookie -> 401
      await request(app.getHttpServer())
        .get("/api/platform/auth/me")
        .set("Cookie", [`${getPlatformSessionCookieName(false)}=${customerToken}`])
        .expect(401);

      // Token with forged aud:"platform" but signed with customer JWT_SECRET -> 401
      const forgedWithCustKey = signCustomerJwt({
        sub: adminUserId,
        email: adminEmail,
        role: "brand",
        orgId: customerOrgId,
        tokenVersion: 1,
      });
      await request(app.getHttpServer())
        .get("/api/platform/auth/me")
        .set("Cookie", [`${getPlatformSessionCookieName(false)}=${forgedWithCustKey}`])
        .expect(401);

      // Valid platform JWT sent as Authorization Bearer or ps_session to customer API -> 401
      const platformCookieVal = activeSessionCookie.split("=")[1];
      await request(app.getHttpServer())
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${platformCookieVal}`)
        .expect(401);
      await request(app.getHttpServer())
        .get("/api/auth/me")
        .set("Cookie", [`${ENV.cookieName}=${platformCookieVal}`])
        .expect(401);

      // Developer OAuth JWT (`aud: "developer"`) rejected on BOTH customer and platform guards -> 401
      const devJwt = signDeveloperJwt({
        sub: "client_1",
        orgId: customerOrgId,
        jti: "tok_1",
        scope: "summary",
      });
      await request(app.getHttpServer())
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${devJwt}`)
        .expect(401);
      await request(app.getHttpServer())
        .get("/api/platform/auth/me")
        .set("Cookie", [`${getPlatformSessionCookieName(false)}=${devJwt}`])
        .expect(401);

      // Live Developer API OAuth exchange issues aud="developer" token working on /api/v1/summary only
      const cli = await request(app.getHttpServer())
        .post("/api/enterprise/group")
        .set("Authorization", `Bearer ${customerToken}`)
        .send({
          revision: 0,
          command: {
            kind: "client",
            name: "Dev Audience Check",
            mode: "oauth",
            scope: "summary",
            sandbox: false,
          },
        })
        .expect(201);
      const tokRes = await request(app.getHttpServer())
        .post("/api/v1/oauth/token")
        .auth(cli.body.id, cli.body.secret)
        .type("form")
        .send({ grant_type: "client_credentials", scope: "summary" })
        .expect(200);
      const liveDevToken = tokRes.body.access_token as string;
      await request(app.getHttpServer())
        .get("/api/v1/summary")
        .set("Authorization", `Bearer ${liveDevToken}`)
        .expect(200);
      await request(app.getHttpServer())
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${liveDevToken}`)
        .expect(401);
    });

    it("enforces double-submit CSRF, step-up reauth, password change revocation, idle/absolute timeout, and session revocation", async () => {
      const csrfCookie = `ps_admin_csrf=${activeCsrfToken}`;

      // Missing X-CSRF-Token header -> 403
      await request(app.getHttpServer())
        .post("/api/platform/auth/reauth")
        .set("Origin", ADMIN_ORIGIN)
        .set("Cookie", [activeSessionCookie, csrfCookie])
        .send({ password: adminPassword, code: backupCodes[2] })
        .expect(403);

      // Valid CSRF, missing reauth header on sensitive password change -> 403
      const newPw = "N3w!Sup3rStrong#Pass99";
      await request(app.getHttpServer())
        .post("/api/platform/auth/password/change")
        .set("Origin", ADMIN_ORIGIN)
        .set("Cookie", [activeSessionCookie, csrfCookie])
        .set("X-CSRF-Token", activeCsrfToken)
        .send({ currentPassword: adminPassword, newPassword: newPw })
        .expect(403);

      // Create another session so we verify password change revokes other sessions
      const otherSessionId = "pses_other_tab";
      await db.insertOne("platformSessions", {
        id: otherSessionId,
        userId: adminUserId,
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        absoluteExpiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(),
        ip: "127.0.0.1",
        userAgent: "OtherBrowser",
      });
      const otherJwt = signPlatformJwt(
        {
          sub: adminUserId,
          email: adminEmail,
          sid: otherSessionId,
          kind: "session",
          tokenVersion: 1,
        },
        3600,
      );

      // Perform step-up reauth with password + unused backup code
      const reauthRes = await request(app.getHttpServer())
        .post("/api/platform/auth/reauth")
        .set("Origin", ADMIN_ORIGIN)
        .set("Cookie", [activeSessionCookie, csrfCookie])
        .set("X-CSRF-Token", activeCsrfToken)
        .send({ password: adminPassword, code: backupCodes[2] })
        .expect(200);
      const reauthToken = reauthRes.body.reauthToken as string;

      // Regenerate backup codes (returns 10 fresh codes)
      const regenRes = await request(app.getHttpServer())
        .post("/api/platform/auth/backup-codes/regenerate")
        .set("Origin", ADMIN_ORIGIN)
        .set("Cookie", [activeSessionCookie, csrfCookie])
        .set("X-CSRF-Token", activeCsrfToken)
        .set("x-platform-reauth", reauthToken)
        .expect(200);
      expect(regenRes.body.backupCodes).toHaveLength(10);
      backupCodes = regenRes.body.backupCodes;

      // Change password with valid reauth -> succeeds and revokes other sessions
      const pwRes = await request(app.getHttpServer())
        .post("/api/platform/auth/password/change")
        .set("Origin", ADMIN_ORIGIN)
        .set("Cookie", [activeSessionCookie, csrfCookie])
        .set("X-CSRF-Token", activeCsrfToken)
        .set("x-platform-reauth", reauthToken)
        .send({ currentPassword: adminPassword, newPassword: newPw })
        .expect(200);
      const refreshedCookies = parseSetCookies(pwRes);
      activeSessionCookie = `ps_admin_session=${extractCookieValue(refreshedCookies["ps_admin_session"])}`;

      // Old session cookie & other session are both rejected
      await request(app.getHttpServer())
        .get("/api/platform/auth/me")
        .set("Cookie", [`ps_admin_session=${otherJwt}`])
        .expect(401);

      // Idle timeout (31 min inactivity) -> rejected (401)
      await db.updateOne(
        "platformSessions",
        { id: activeSessionId },
        { lastSeenAt: new Date(Date.now() - 31 * 60_000).toISOString() },
      );
      await request(app.getHttpServer())
        .get("/api/platform/auth/me")
        .set("Cookie", [activeSessionCookie])
        .expect(401);

      // Re-login with new password + fresh backup code
      const reLogin = await request(app.getHttpServer())
        .post("/api/platform/auth/login")
        .set("Origin", ADMIN_ORIGIN)
        .send({ email: adminEmail, password: newPw })
        .expect(200);
      const reVerify = await request(app.getHttpServer())
        .post("/api/platform/auth/mfa/verify")
        .set("Origin", ADMIN_ORIGIN)
        .send({ challengeToken: reLogin.body.challengeToken, code: backupCodes[0] })
        .expect(200);
      const c2 = parseSetCookies(reVerify);
      activeSessionCookie = `ps_admin_session=${extractCookieValue(c2["ps_admin_session"])}`;
      activeCsrfToken = extractCookieValue(c2["ps_admin_csrf"]);

      const me2 = await request(app.getHttpServer())
        .get("/api/platform/auth/me")
        .set("Cookie", [activeSessionCookie])
        .expect(200);
      activeSessionId = me2.body.session.id;

      // Absolute 8h timeout -> rejected (401)
      await db.updateOne(
        "platformSessions",
        { id: activeSessionId },
        { absoluteExpiresAt: new Date(Date.now() - 5000).toISOString() },
      );
      await request(app.getHttpServer())
        .get("/api/platform/auth/me")
        .set("Cookie", [activeSessionCookie])
        .expect(401);
    });
  });

  describe("4. IP Allowlist, X-Forwarded-For spoofing, Lockout & Audit Chain Flood Protection", () => {
    it("blocks X-Forwarded-For spoofing from bypassing PLATFORM_ALLOWED_CIDRS and rate limits failure audit writes", async () => {
      const prevCidrs = ENV.platformAllowedCidrs;
      try {
        // Restrict platform access strictly to 10.77.0.0/16 (test client connects from loopback 127.0.0.1 / ::ffff:127.0.0.1)
        ENV.platformAllowedCidrs = ["10.77.0.0/16"];
        await request(app.getHttpServer())
          .post("/api/platform/auth/login")
          .set("Origin", ADMIN_ORIGIN)
          .set("X-Forwarded-For", "10.77.1.25")
          .send({ email: adminEmail, password: "wrong" })
          .expect(403);

        // Allow loopback explicitly -> succeeds
        ENV.platformAllowedCidrs = ["127.0.0.0/8", "::1/128"];
        for (let i = 0; i < 6; i++) {
          const res = await request(app.getHttpServer())
            .post("/api/platform/auth/login")
            .set("Origin", ADMIN_ORIGIN)
            .set("X-Forwarded-For", `198.51.100.${i + 1}`)
            .send({ email: "lockout-probe@pulseshelf.in", password: "BadPassword#1" });
          expect(res.status).toBe(i < 5 ? 401 : 429);
        }

        // Verify platform audit chain has monotonic sequence & throttled flood protection
        const platLogs = await db.findMany(
          "auditLogs",
          { organizationId: "PLATFORM" },
          { sort: { sequence: 1 } },
        );
        expect(platLogs.some((l) => l.action === "PLATFORM_AUTH_FAILURE_THROTTLED")).toBe(true);
        const throttledProbeLogs = platLogs.filter(
          (l) => l.actorEmail === "lockout-probe@pulseshelf.in",
        );
        // Max 5 individual failure logs + 1 throttled marker = capped cleanly
        expect(throttledProbeLogs.length).toBeLessThanOrEqual(6);

        const chainCheck = await auditService.verifyAuditChain("PLATFORM");
        expect(chainCheck.valid).toBe(true);
        expect(chainCheck.checkedCount).toBeGreaterThan(5);
      } finally {
        ENV.platformAllowedCidrs = prevCidrs;
      }
    });
  });

  describe("5. Staff Invite Single-Use/Expiry, CLI Helpers & Boot Config Validation", () => {
    it("enforces single-use and expiry on platform invites and forces MFA enrolment on accept", async () => {
      const expiredToken = "exp_inv_token_1234567890abcdef";
      await db.insertOne("platformInvites", {
        id: "pinv_exp_1",
        tokenHash: sha256Hex(expiredToken),
        email: "expired-staff@pulseshelf.in",
        role: "support",
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
        createdBy: adminUserId,
        createdAt: new Date().toISOString(),
      });
      await request(app.getHttpServer())
        .post("/api/platform/auth/invite/accept")
        .set("Origin", ADMIN_ORIGIN)
        .send({
          token: expiredToken,
          name: "Expired Staff",
          password: "St@ffStrongPass2026",
        })
        .expect(400);

      const validToken = "val_inv_token_1234567890abcdef";
      await db.insertOne("platformInvites", {
        id: "pinv_ok_1",
        tokenHash: sha256Hex(validToken),
        email: "support-op@pulseshelf.in",
        role: "support",
        expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        createdBy: adminUserId,
        createdAt: new Date().toISOString(),
      });

      const acc = await request(app.getHttpServer())
        .post("/api/platform/auth/invite/accept")
        .set("Origin", ADMIN_ORIGIN)
        .send({
          token: validToken,
          name: "Support Operator",
          password: "St@ffStrongPass2026",
        })
        .expect(200);
      expect(acc.body.enrollRequired).toBe(true);
      expect(acc.body.challengeToken).toBeTruthy();
      expect(acc.headers["set-cookie"]).toBeUndefined();
      expect(scanForbiddenKeys(acc.body)).toEqual([]);

      // Replay same invite token fails
      await request(app.getHttpServer())
        .post("/api/platform/auth/invite/accept")
        .set("Origin", ADMIN_ORIGIN)
        .send({
          token: validToken,
          name: "Replay Staff",
          password: "St@ffStrongPass2026",
        })
        .expect(400);
    });

    it("refuses CLI super_admin bootstrap in prod without explicit flag & resets MFA cleanly in dev", async () => {
      const cliDb = path.join(testTmpRoot, "cli-test-db.json");
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      await expect(
        createBootstrapSuperAdmin({
          email: "cli-prod@pulseshelf.in",
          name: "Prod Op",
          password: "Cl!StrongPass2026",
          dataFile: cliDb,
        }),
      ).rejects.toThrow(/--allow-production/);
      process.env.NODE_ENV = prevEnv;

      const created = await createBootstrapSuperAdmin({
        email: "cli-dev@pulseshelf.in",
        name: "CLI Dev Op",
        password: "Cl!StrongPass2026",
        dataFile: cliDb,
      });
      expect(created.mfaEnabled).toBe(false);
      expect(created.otpauthUri).toContain("otpauth://totp/");

      const reset = await resetPlatformUserMfa({
        email: "cli-dev@pulseshelf.in",
        reason: "Unit test reset",
        dataFile: cliDb,
      });
      expect(reset.tokenVersion).toBe(2);
    });

    it("fails production boot when secrets are missing, duplicated, Redis missing, and warns on LEGACY_JWT_SECRET", () => {
      const baseProd = {
        nodeEnv: "production",
        jwtSecret: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718",
        platformJwtSecret: "b1c2d3e4f5061728394a5b6c7d8e9f00b1c2d3e4f5061728",
        developerJwtSecret: "c1d2e3f405162738495a6b7c8d9e0f10c1d2e3f405162738",
        kmsMasterKey: "d1e2f30415263748596a7b8c9d0e1f20d1e2f30415263748",
        identityKey: "e1f2031425364758697a8b9c0d1e2f30e1f2031425364758",
        redisUrl: "redis://:secret@127.0.0.1:6379",
        corsOrigins: ["https://app.pulseshelf.in"],
        dbDriver: "mongodb",
        mongodbUri: "mongodb://127.0.0.1:27017/pulseshelf",
        storageDriver: "s3",
        s3Endpoint: "https://r2.cloudflarestorage.com",
        s3AccessKeyId: "ak",
        s3SecretAccessKey: "sk",
        inboundWebhookSecret: "wh",
      };

      expect(() =>
        validateProductionBootConfig({ ...baseProd, platformJwtSecret: baseProd.jwtSecret }),
      ).toThrow(/Secret separation violated/i);

      expect(() =>
        validateProductionBootConfig({ ...baseProd, kmsMasterKey: "" }),
      ).toThrow(/KMS_MASTER_KEY/i);

      expect(() =>
        validateProductionBootConfig({ ...baseProd, redisUrl: "" }),
      ).toThrow(/REDIS_URL/i);

      const withLegacy = validateProductionBootConfig({
        ...baseProd,
        legacyJwtSecret: "old_jwt_secret_for_migration_check",
      });
      expect(withLegacy.warnings.some((w) => w.includes("LEGACY_JWT_SECRET"))).toBe(true);
    });
  });

  describe("6. Secret-Separation & SUPERADMIN_EMAILS Reversible Migrations", () => {
    it("migrates ERP, Webhook Hook & TOTP v1 secrets to v2 with interruption/resume, ciphertext-only backups, and full rollback", async () => {
      const migDbPath = path.join(testTmpRoot, "mig-secrets.json");
      const migBackupDir = path.join(testTmpRoot, "mig-secrets-backups");
      const oldJwt = "legacy_secret_before_separation_1234567890";
      const newKms = "new_independent_kms_master_key_1234567890";
      const newId = "new_independent_identity_key_1234567890";

      const erpPlain = JSON.stringify({ clientSecret: "zoho_secret_abc" });
      const hookPlain = "webhook_hmac_secret_xyz";
      const totpPlain = "JBSWY3DPEHPK3PXP";

      const v1Erp = encryptLegacyKmsV1(erpPlain, oldJwt);
      const v1Hook = encryptLegacyKmsV1(hookPlain, oldJwt);
      const v1Totp = sealLegacyIdentityV1(totpPlain, "usr_mig_1", oldJwt);

      fs.writeFileSync(
        migDbPath,
        JSON.stringify({
          erpConnections: [{ id: "erp_1", encryptedConfig: v1Erp }],
          platformEvents: [
            { id: "hk_1", organizationId: "org_1", sequence: 1, actor: "u", authorId: "u", createdAt: new Date().toISOString(), payload: { kind: "hook" }, vault: v1Hook },
          ],
          users: [{ id: "usr_mig_1", email: "m@b.in", factor: v1Totp }],
          jobs: [{ id: "job_running", status: "PROCESSING" }],
        }),
      );

      // Refuses without --workers-paused
      await expect(
        runSecretSeparationMigration({ mode: "apply", workersPaused: false, dataFile: migDbPath }),
      ).rejects.toThrow(/--workers-paused/);

      // Refuses if a PROCESSING/QUEUED job exists
      await expect(
        runSecretSeparationMigration({ mode: "apply", workersPaused: true, dataFile: migDbPath }),
      ).rejects.toThrow(/queue job detected/i);

      // Clear running job & run dry-run
      const d = JSON.parse(fs.readFileSync(migDbPath, "utf8"));
      d.jobs = [];
      fs.writeFileSync(migDbPath, JSON.stringify(d));

      const dry = await runSecretSeparationMigration({
        mode: "dry-run",
        dataFile: migDbPath,
        legacyJwtSecret: oldJwt,
      });
      expect(dry.counts.erpLegacyPending).toBe(1);
      expect(dry.counts.webhookHooksLegacyPending).toBe(1);
      expect(dry.counts.userFactorsLegacyPending).toBe(1);

      // Simulate mid-run interruption after 1 record
      const partial = await runSecretSeparationMigration({
        mode: "apply",
        workersPaused: true,
        dataFile: migDbPath,
        backupDir: migBackupDir,
        legacyJwtSecret: oldJwt,
        kmsMasterKey: newKms,
        identityKey: newId,
        stopAfterCount: 1,
      });
      expect(partial.interrupted).toBe(true);
      expect(partial.counts.erpMigrated).toBe(1);
      expect(partial.counts.webhookHooksMigrated).toBe(0);

      // Backup must contain ciphertext ONLY (no plaintext secrets)
      const bakText = fs.readFileSync(partial.backupPath!, "utf8");
      expect(bakText).not.toContain("zoho_secret_abc");
      expect(bakText).not.toContain(hookPlain);
      expect(bakText).not.toContain(totpPlain);

      // Resume & complete cleanly (idempotent on already-migrated erp_1)
      const resumed = await runSecretSeparationMigration({
        mode: "apply",
        workersPaused: true,
        dataFile: migDbPath,
        backupDir: migBackupDir,
        legacyJwtSecret: oldJwt,
        kmsMasterKey: newKms,
        identityKey: newId,
      });
      expect(resumed.interrupted).toBe(false);
      expect(resumed.counts.erpMigrated).toBe(0);
      expect(resumed.counts.webhookHooksMigrated).toBe(1);
      expect(resumed.counts.userFactorsMigrated).toBe(1);

      const migratedData = JSON.parse(fs.readFileSync(migDbPath, "utf8"));
      expect(migratedData.erpConnections[0].encryptedConfig.startsWith("kms-v2:")).toBe(true);
      expect(migratedData.platformEvents[0].vault.startsWith("kms-v2:")).toBe(true);
      expect(migratedData.users[0].factor.startsWith("id-v2:")).toBe(true);

      // Verify runtime dual-read decrypts v2 with new keys
      const prevKms = ENV.kmsMasterKey;
      const prevIdKey = ENV.identityKey;
      const prevLegacy = ENV.legacyJwtSecret;
      ENV.kmsMasterKey = newKms;
      ENV.identityKey = newId;
      ENV.legacyJwtSecret = oldJwt;
      try {
        expect(decryptSecret(migratedData.erpConnections[0].encryptedConfig)).toBe(erpPlain);
        expect(decryptSecret(migratedData.platformEvents[0].vault)).toBe(hookPlain);
        expect(openIdentitySecret(migratedData.users[0].factor, "usr_mig_1")).toBe(totpPlain);
        // Dual-read of v1 ciphertext still works while LEGACY_JWT_SECRET set
        expect(decryptSecret(v1Erp)).toBe(erpPlain);
        expect(openIdentitySecret(v1Totp, "usr_mig_1")).toBe(totpPlain);
      } finally {
        ENV.kmsMasterKey = prevKms;
        ENV.identityKey = prevIdKey;
        ENV.legacyJwtSecret = prevLegacy;
      }

      // Rollback restores exact v1 ciphertexts
      const rb = await runSecretSeparationMigration({
        mode: "rollback",
        workersPaused: true,
        dataFile: migDbPath,
        backupDir: migBackupDir,
        backupFile: partial.backupPath,
        legacyJwtSecret: oldJwt,
        kmsMasterKey: newKms,
        identityKey: newId,
      });
      expect(rb.rolledBackCount).toBe(3);
      const rolledData = JSON.parse(fs.readFileSync(migDbPath, "utf8"));
      expect(rolledData.erpConnections[0].encryptedConfig).toBe(v1Erp);
      expect(rolledData.platformEvents[0].vault).toBe(v1Hook);
      expect(rolledData.users[0].factor).toBe(v1Totp);
    });

    it("converts SUPERADMIN_EMAILS & isSuperAdmin flags into INVITED platform_users without copying passwords, with rollback", async () => {
      const saDbPath = path.join(testTmpRoot, "mig-sa.json");
      const saBackupDir = path.join(testTmpRoot, "mig-sa-backups");
      fs.writeFileSync(
        saDbPath,
        JSON.stringify({
          users: [
            {
              id: "usr_sa_1",
              name: "Old Super User",
              email: "old-sa@pulseshelf.in",
              role: "brand",
              passwordHash: "scrypt_customer_hash_must_never_copy",
              activeOrganizationId: "org_1",
              isSuperAdmin: true,
              createdAt: new Date().toISOString(),
            },
          ],
          platformUsers: [],
          platformInvites: [],
        }),
      );

      const dry = await runSuperAdminMigration({
        mode: "dry-run",
        allowlistEmails: ["allowlisted@pulseshelf.in"],
        dataFile: saDbPath,
      });
      expect(dry.candidateCount).toBe(2);
      expect(dry.candidateEmails).toEqual(["allowlisted@pulseshelf.in", "old-sa@pulseshelf.in"]);

      const applied = await runSuperAdminMigration({
        mode: "apply",
        allowlistEmails: ["allowlisted@pulseshelf.in"],
        dataFile: saDbPath,
        backupDir: saBackupDir,
      });
      expect(applied.migratedCount).toBe(2);
      expect(applied.invitesCreated).toHaveLength(2);

      const post = JSON.parse(fs.readFileSync(saDbPath, "utf8"));
      expect(post.users[0].isSuperAdmin).toBeUndefined();
      expect(post.platformUsers).toHaveLength(2);
      for (const pu of post.platformUsers) {
        expect(pu.status).toBe("INVITED");
        expect(pu.mfaEnabled).toBe(false);
        expect(pu.passwordHash).toBe("");
        expect(pu.passwordHash).not.toContain("scrypt_customer_hash");
      }

      const rb = await runSuperAdminMigration({
        mode: "rollback",
        dataFile: saDbPath,
        backupDir: saBackupDir,
        backupFile: applied.backupPath,
      });
      expect(rb.rolledBackCount).toBe(2);
      const rolled = JSON.parse(fs.readFileSync(saDbPath, "utf8"));
      expect(rolled.users[0].isSuperAdmin).toBe(true);
      expect(rolled.platformUsers).toHaveLength(0);
    });
  });
});

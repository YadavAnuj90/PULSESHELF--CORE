import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { MetadataScanner, ModulesContainer, Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-p05-"));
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
import { ENV } from "../src/config/env.config";
import { ROLES_KEY } from "../src/common/decorators/roles.decorator";
import { JwtAuthGuard } from "../src/common/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../src/common/guards/superadmin.guard";
import { sha256Hex } from "../src/common/utils/crypto.util";
import { DatabaseService } from "../src/database/database.service";
import { runPendingInvitesMigration } from "../scripts/migrate-pending-invites";

describe("PHASE 0.5 Security Hotfix Regression Suite", () => {
  let app: INestApplication;
  let db: DatabaseService;

  let founderToken = "";
  let orgAId = "";
  let opsToken = "";
  let agencyToken = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    db = app.get(DatabaseService);

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder P05",
        email: "founder-p05@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "Phase05 Foods",
      })
      .expect(201);
    founderToken = signup.body.token;
    orgAId = signup.body.activeOrganization.id;

    // Invite & accept Ops
    const opsInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "ops@p05.in", role: "ops" })
      .expect(201);
    const opsAcc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: opsInv.body.invite.token,
        name: "Ops User P05",
        password: "Password@123",
      })
      .expect(201);
    opsToken = opsAcc.body.token;

    // Invite & accept Agency Buyer
    const agInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "buyer@p05.in", role: "agency_buyer" })
      .expect(201);
    const agAcc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: agInv.body.invite.token,
        name: "Buyer User P05",
        password: "Password@123",
      })
      .expect(201);
    agencyToken = agAcc.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  describe("(1) Team invite protection, token hashing & email-bound acceptance", () => {
    let pendingCaToken = "";
    let pendingCaInviteId = "";

    beforeAll(async () => {
      const caInv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({ email: "cfo@p05.in", role: "ca" })
        .expect(201);
      pendingCaToken = caInv.body.invite.token;
      pendingCaInviteId = caInv.body.invite.id;
    });

    it("rejects GET /api/team for ops and agency_buyer with 403", async () => {
      await request(app.getHttpServer())
        .get("/api/team")
        .set("Authorization", `Bearer ${opsToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get("/api/team")
        .set("Authorization", `Bearer ${agencyToken}`)
        .expect(403);
    });

    it("allows founder on GET /api/team without leaking token or tokenHash", async () => {
      const res = await request(app.getHttpServer())
        .get("/api/team")
        .set("Authorization", `Bearer ${founderToken}`)
        .expect(200);

      expect(res.body.invites.length).toBeGreaterThanOrEqual(1);
      for (const inv of res.body.invites) {
        expect(inv.token).toBeUndefined();
        expect(inv.tokenHash).toBeUndefined();
      }
    });

    it("stores only SHA-256 tokenHash (no plaintext token) in teamInvites", async () => {
      const stored = (await db.findOne("teamInvites", {
        id: pendingCaInviteId,
      })) as unknown as Record<string, unknown> | null;
      expect(stored).toBeDefined();
      expect(stored!.token).toBeUndefined();
      expect(stored!.tokenHash).toBe(sha256Hex(pendingCaToken));
    });

    it("blocks authenticated ops user from stealing another user's CA invite token (403) and preserves PENDING invite", async () => {
      await request(app.getHttpServer())
        .post("/api/team/accept")
        .set("Authorization", `Bearer ${opsToken}`)
        .send({ token: pendingCaToken })
        .expect(403);

      const stillPending = await db.findOne("teamInvites", { id: pendingCaInviteId });
      expect(stillPending?.status).toBe("PENDING");
    });

    it("allows the intended cfo@p05.in recipient to accept once and rejects replay", async () => {
      await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({
          token: pendingCaToken,
          name: "CFO P05",
          password: "Password@123",
        })
        .expect(201);

      await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({
          token: pendingCaToken,
          name: "CFO Replay",
          password: "Password@123",
        })
        .expect(400);
    });
  });

  describe("(2) Restrict POST /api/workspace/organizations", () => {
    it("rejects ops and agency_buyer with 403 and allows founder on partner plan", async () => {
      await request(app.getHttpServer())
        .post("/api/workspace/organizations")
        .set("Authorization", `Bearer ${opsToken}`)
        .send({ name: "Rogue Ops Brand" })
        .expect(403);

      await request(app.getHttpServer())
        .post("/api/workspace/organizations")
        .set("Authorization", `Bearer ${agencyToken}`)
        .send({ name: "Rogue Buyer Brand" })
        .expect(403);

      await db.updateOne("organizations", { id: orgAId }, { plan: "partner" });

      const created = await request(app.getHttpServer())
        .post("/api/workspace/organizations")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({ name: "Founder Approved Child Brand" })
        .expect(201);
      expect(created.body.ok).toBe(true);
      expect(created.body.organization.name).toBe("Founder Approved Child Brand");

      // Switch founder back to Org A for subsequent tests
      await request(app.getHttpServer())
        .post("/api/workspace/switch")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({ organizationId: orgAId })
        .expect(200);
    });
  });

  describe("(3) Enforce org.suspended in Developer API eligible()", () => {
    it("blocks API key, existing OAuth bearer token, and OAuth token exchange when org.suspended is true", async () => {
      const apiKeyClient = await request(app.getHttpServer())
        .post("/api/platform")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({
          revision: 0,
          command: {
            kind: "client",
            name: "ERP Key P05",
            mode: "key",
            scope: "summary",
            sandbox: false,
          },
        })
        .expect(201);
      const rawApiKey = `${apiKeyClient.body.id}.${apiKeyClient.body.secret}`;

      const oauthClient = await request(app.getHttpServer())
        .post("/api/platform")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({
          revision: apiKeyClient.body.revision,
          command: {
            kind: "client",
            name: "ERP OAuth P05",
            mode: "oauth",
            scope: "summary",
            sandbox: false,
          },
        })
        .expect(201);

      const basicAuth = Buffer.from(
        `${oauthClient.body.id}:${oauthClient.body.secret}`,
      ).toString("base64");

      const tokenRes = await request(app.getHttpServer())
        .post("/api/v1/oauth/token")
        .set("Authorization", `Basic ${basicAuth}`)
        .send({ grant_type: "client_credentials", scope: "summary" })
        .expect(200);
      const oauthAccessToken = tokenRes.body.access_token as string;
      expect(oauthAccessToken).toBeTruthy();

      // Verify both work before suspension
      await request(app.getHttpServer())
        .get("/api/v1/summary")
        .set("x-api-key", rawApiKey)
        .expect(200);

      await request(app.getHttpServer())
        .get("/api/v1/summary")
        .set("Authorization", `Bearer ${oauthAccessToken}`)
        .expect(200);

      // Suspend Org A
      await db.updateOne("organizations", { id: orgAId }, { suspended: true });

      // All 3 Developer API paths must now fail with 401
      await request(app.getHttpServer())
        .get("/api/v1/summary")
        .set("x-api-key", rawApiKey)
        .expect(401);

      await request(app.getHttpServer())
        .get("/api/v1/summary")
        .set("Authorization", `Bearer ${oauthAccessToken}`)
        .expect(401);

      await request(app.getHttpServer())
        .post("/api/v1/oauth/token")
        .set("Authorization", `Basic ${basicAuth}`)
        .send({ grant_type: "client_credentials", scope: "summary" })
        .expect(401);

      // Restore org state for subsequent tests
      await db.updateOne("organizations", { id: orgAId }, { suspended: false });
    });
  });

  describe("(4) Explicit @Roles(...) on all JwtAuthGuard-protected tenant routes", () => {
    it("ensures every JwtAuthGuard route (except SuperAdminGuard controllers) declares non-empty @Roles()", () => {
      const modulesContainer = app.get(ModulesContainer);
      const scanner = new MetadataScanner();
      const reflector = app.get(Reflector);
      const validRoles = new Set(["founder", "ca", "ops", "agency"]);
      const unannotatedRoutes: string[] = [];

      for (const moduleRef of modulesContainer.values()) {
        for (const wrapper of moduleRef.controllers.values()) {
          const instance = wrapper.instance;
          const metatype = wrapper.metatype;
          if (!instance || !metatype) continue;

          const classGuards: unknown[] =
            Reflect.getMetadata("__guards__", metatype) ?? [];
          if (classGuards.includes(SuperAdminGuard)) continue;

          const prototype = Object.getPrototypeOf(instance);
          for (const methodName of scanner.getAllMethodNames(prototype)) {
            const handler = prototype[methodName];
            if (typeof handler !== "function") continue;
            // Skip non-HTTP helper methods on controller classes
            if (Reflect.getMetadata("path", handler) === undefined) continue;
            const methodGuards: unknown[] =
              Reflect.getMetadata("__guards__", handler) ?? [];
            const allGuards = [...classGuards, ...methodGuards];

            if (!allGuards.includes(JwtAuthGuard)) continue;
            if (allGuards.includes(SuperAdminGuard)) continue;

            const roles = reflector.getAllAndOverride<string[]>(ROLES_KEY, [
              handler,
              metatype,
            ]);
            if (
              !Array.isArray(roles) ||
              roles.length === 0 ||
              roles.some((r) => !validRoles.has(r))
            ) {
              unannotatedRoutes.push(`${metatype.name}.${methodName}`);
            }
          }
        }
      }

      expect(unannotatedRoutes).toEqual([]);
    });

    it("rejects agency_buyer on restricted ops/finance endpoints while keeping stateless simulator open", async () => {
      await request(app.getHttpServer())
        .post("/api/simulator/batches/bat_missing/allocate")
        .set("Authorization", `Bearer ${agencyToken}`)
        .send({ qty: 1 })
        .expect(403);

      await request(app.getHttpServer())
        .get("/api/notifications/brief-preview")
        .set("Authorization", `Bearer ${agencyToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get("/api/reconciliation/bank-utrs")
        .set("Authorization", `Bearer ${agencyToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get("/api/webhooks/inbound-status")
        .set("Authorization", `Bearer ${agencyToken}`)
        .expect(403);
    });
  });

  describe("(5) Webhook HMAC signature enforcement & legacy pending-invite migration", () => {
    it("rejects missing or invalid HMAC signatures on Razorpay and inbound email webhooks (401)", async () => {
      const prevRzp = ENV.razorpayWebhookSecret;
      const prevInbound = ENV.inboundWebhookSecret;
      ENV.razorpayWebhookSecret = "p05-rzp-webhook-secret";
      ENV.inboundWebhookSecret = "p05-inbound-webhook-secret";

      try {
        await request(app.getHttpServer())
          .post("/api/webhooks/razorpay")
          .send({ event: "order.paid", payload: {} })
          .expect(401);

        await request(app.getHttpServer())
          .post("/api/webhooks/razorpay")
          .set("x-razorpay-signature", "0".repeat(64))
          .send({ event: "order.paid", payload: {} })
          .expect(401);

        const emailPayload = {
          to: "unknown-org@ingest.pulseshelf.in",
          from: "vendor@blinkit.com",
          subject: "Unsigned check",
          attachments: [
            {
              name: "dn.csv",
              contentType: "text/csv",
              contentBase64: Buffer.from("PO Number,SKU\n1,2\n").toString("base64"),
            },
          ],
        };

        await request(app.getHttpServer())
          .post("/api/webhooks/inbound-email")
          .send(emailPayload)
          .expect(401);

        await request(app.getHttpServer())
          .post("/api/webhooks/inbound-email")
          .set("x-pulseshelf-signature", "deadbeef")
          .send(emailPayload)
          .expect(401);

        await request(app.getHttpServer())
          .post("/api/webhooks/inbound-email/postmark")
          .set("x-postmark-signature", "deadbeef")
          .send({ To: "x@ingest.pulseshelf.in", Attachments: [] })
          .expect(401);

        await request(app.getHttpServer())
          .post("/api/webhooks/inbound-email/sendgrid")
          .set("x-twilio-email-event-webhook-signature", "deadbeef")
          .send({ to: "x@ingest.pulseshelf.in" })
          .expect(401);

        // Verify valid HMAC passes signature check on generic inbound endpoint (rejects only on unknown org -> 404, not 401)
        const validSig = crypto
          .createHmac("sha256", ENV.inboundWebhookSecret)
          .update(JSON.stringify(emailPayload))
          .digest("hex");
        const signedRes = await request(app.getHttpServer())
          .post("/api/webhooks/inbound-email")
          .set("x-pulseshelf-signature", validSig)
          .send(emailPayload);
        expect(signedRes.status).not.toBe(401);
      } finally {
        ENV.razorpayWebhookSecret = prevRzp;
        ENV.inboundWebhookSecret = prevInbound;
      }
    });

    it("hashes legacy plaintext pending invites idempotently and supports clean rollback via encrypted backup", async () => {
      const migFile = path.join(testTmpRoot, "mig-invites.json");
      const migBackupDir = path.join(testTmpRoot, "mig-backups");
      const rawTok = "legacy_plain_invite_tok_123456";
      fs.writeFileSync(
        migFile,
        JSON.stringify({
          teamInvites: [
            {
              id: "inv_legacy_1",
              organizationId: orgAId,
              organizationName: "Phase05 Foods",
              email: "legacy@p05.in",
              role: "ca",
              token: rawTok,
              invitedByUserId: "usr_1",
              status: "PENDING",
              expiresAt: new Date(Date.now() + 86400_000).toISOString(),
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      );

      const dry = await runPendingInvitesMigration({
        mode: "dry-run",
        dataFile: migFile,
        backupDir: migBackupDir,
      });
      expect(dry.legacyPlaintextCount).toBe(1);

      const applied = await runPendingInvitesMigration({
        mode: "apply",
        dataFile: migFile,
        backupDir: migBackupDir,
        backupKey: "p05-test-backup-secret",
      });
      expect(applied.migratedCount).toBe(1);
      expect(applied.backupPath).toBeTruthy();

      // Backup contains sealed ciphertext, NOT plaintext invite token
      const backupText = fs.readFileSync(applied.backupPath!, "utf8");
      expect(backupText).not.toContain(rawTok);

      const afterApply = JSON.parse(fs.readFileSync(migFile, "utf8")) as {
        teamInvites: Array<Record<string, unknown>>;
      };
      expect(afterApply.teamInvites[0].token).toBeUndefined();
      expect(afterApply.teamInvites[0].tokenHash).toBe(sha256Hex(rawTok));

      // Idempotent re-run does nothing
      const rerun = await runPendingInvitesMigration({
        mode: "apply",
        dataFile: migFile,
        backupDir: migBackupDir,
      });
      expect(rerun.migratedCount).toBe(0);

      // Rollback restores exact prior state
      const rolled = await runPendingInvitesMigration({
        mode: "rollback",
        dataFile: migFile,
        backupDir: migBackupDir,
        backupFile: applied.backupPath,
        backupKey: "p05-test-backup-secret",
      });
      expect(rolled.rolledBackCount).toBe(1);
      const afterRollback = JSON.parse(fs.readFileSync(migFile, "utf8")) as {
        teamInvites: Array<Record<string, unknown>>;
      };
      expect(afterRollback.teamInvites[0].token).toBe(rawTok);
      expect(afterRollback.teamInvites[0].tokenHash).toBeUndefined();
    });
  });
});

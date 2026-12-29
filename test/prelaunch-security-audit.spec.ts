import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-sec-audit-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.METRICS_TOKEN = "audit-metrics-secret-token-32bytes!";
process.env.RATE_LIMIT_AUTH_MAX = "200";
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";
process.env.CLAIM_SCHEDULER = "off";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { ENV } from "../src/config/env.config";
import { RolesGuard } from "../src/common/guards/roles.guard";
import { resolveEffectiveRole } from "../src/common/utils/rbac.util";
import { DatabaseService } from "../src/database/database.service";
import type { User } from "../src/database/database.types";
import { StorageService } from "../src/modules/storage/storage.service";

const COGS_SENTINEL = 173; // Distinctive prime value to spot any COGS leak unmistakably

describe("Pre-Launch Security Audit Suite (Asserts Desired Secure Behavior)", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let storage: StorageService;

  let founderAToken = "";
  let founderAId = "";
  let founderACookie = "";
  let orgAId = "";
  let caAToken = "";
  let caAId = "";
  let opsAToken = "";
  let opsAId = "";
  let agencyAToken = "";
  let agencyAId = "";

  let founderBToken = "";
  let orgBId = "";

  let skuAId = "";
  let batchAId = "";
  let batchBId = "";
  let validSigForBatchA = { exp: "", sig: "" };
  let omsOrderAId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, {
      scannerRateLimitMax: 5,
      authRateLimitMax: 200,
      globalRateLimitMax: 1000,
    });
    await app.init();

    db = app.get(DatabaseService);
    storage = app.get(StorageService);

    // Create Org A Founder
    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Alpha Founder",
        email: "founder-a@alpha-audit.in",
        password: "Password@123",
        role: "brand",
        brandName: "Alpha Audit Foods",
      })
      .expect(201);
    founderAToken = signupA.body.token;
    founderAId = signupA.body.user.id;
    orgAId = signupA.body.activeOrganization.id;

    // Login Founder A to obtain real HttpOnly cookie
    const loginA = await request(app.getHttpServer())
      .post("/api/auth/login")
      .send({ email: "founder-a@alpha-audit.in", password: "Password@123" })
      .expect(200);
    const rawCookies = loginA.headers["set-cookie"] as unknown;
    const setCookies: string[] = Array.isArray(rawCookies)
      ? rawCookies.map(String)
      : rawCookies
        ? [String(rawCookies)]
        : [];
    const authCookie = setCookies.find((c) => c.startsWith(`${ENV.cookieName}=`));
    founderACookie = authCookie ? authCookie.split(";")[0] : "";

    // Invite & accept CA, Ops, Agency Buyer into Org A
    for (const [role, email, name] of [
      ["ca", "ca-a@alpha-audit.in", "Alpha CA"],
      ["ops", "ops-a@alpha-audit.in", "Alpha Ops"],
      ["agency_buyer", "agency-a@alpha-audit.in", "Alpha Agency"],
    ] as const) {
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${founderAToken}`)
        .send({ email, role })
        .expect(201);
      const acc = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name, password: "Password@123" })
        .expect(201);
      if (role === "ca") {
        caAToken = acc.body.token;
        caAId = acc.body.user.id;
      } else if (role === "ops") {
        opsAToken = acc.body.token;
        opsAId = acc.body.user.id;
      } else {
        agencyAToken = acc.body.token;
        agencyAId = acc.body.user.id;
      }
    }

    // Create Org A SKU with distinctive COGS sentinel = 173
    const skuARes = await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({
        internalSku: "AUDIT-BAR-01",
        title: "Audit Protein Bar 60g",
        mrp: 499,
        baseCogs: COGS_SENTINEL,
        hsnCode: "18069090",
        gstSlab: 18,
        shelfLifeDays: 180,
        supplyModel: "OUTRIGHT",
      })
      .expect(201);
    skuAId = skuARes.body.sku.id;

    // Upload vaulted CSV batch into Org A
    const csvA = "poNumber,sku,invoicedQty,grnAcceptedQty,expectedPayoutInr,actualPayoutInr\nPO-AUDIT-A1,AUDIT-BAR-01,100,80,40000,32000\n";
    const upA = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderAToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", Buffer.from(csvA, "utf8"), {
        filename: "alpha_secret_grn.csv",
        contentType: "text/csv",
      })
      .expect(201);
    batchAId = upA.body.batch.batchId;

    // Get real presigned HMAC download signature for batch A
    const dlUrlA = await request(app.getHttpServer())
      .get(`/api/imports/${batchAId}/download-url`)
      .set("Authorization", `Bearer ${founderAToken}`)
      .expect(200);
    const parsedA = new URL(dlUrlA.body.url, "http://localhost:4000");
    validSigForBatchA = {
      exp: parsedA.searchParams.get("exp") ?? "",
      sig: parsedA.searchParams.get("sig") ?? "",
    };

    // Create reconciliation record in Org A with COGS-adjacent payout/cost context
    await db.insertOne("reconciliations", {
      id: `rec_audit_${crypto.randomBytes(4).toString("hex")}`,
      organizationId: orgAId,
      batchId: batchAId,
      sourceRowNumber: 2,
      poNumber: "PO-AUDIT-A1",
      platform: "Blinkit",
      model: "OUTRIGHT",
      issueType: "SHORT_RECEIPT",
      sku: "AUDIT-BAR-01",
      internalSku: "AUDIT-BAR-01",
      poQty: 100,
      invoicedQty: 100,
      grnAcceptedQty: 80,
      expectedPayoutInr: 40000,
      actualPayoutInr: 32000,
      amountInr: 8000,
      deadlineHours: 168,
      parserVersion: "v2",
      status: "OPEN",
      slaExpiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
      createdAt: new Date().toISOString(),
    });

    // Create an OMS order in Org A for cross-tenant testing
    const omsRes = await request(app.getHttpServer())
      .post("/api/operations/oms/orders")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({
        platform: "Blinkit",
        poNumber: "PO-OMS-ALPHA-1",
        city: "Mumbai",
        warehouseCode: "WH-MUM-1",
        lines: [
          {
            internalSku: "AUDIT-BAR-01",
            title: "Audit Protein Bar 60g",
            orderedQty: 50,
            unitPriceInr: 499,
          },
        ],
      });
    omsOrderAId = omsRes.body?.order?.id ?? omsRes.body?.id ?? "";

    // Create Org B Founder + batchB
    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Beta Founder",
        email: "founder-b@beta-audit.in",
        password: "Password@123",
        role: "brand",
        brandName: "Beta Audit Foods",
      })
      .expect(201);
    founderBToken = signupB.body.token;
    orgBId = signupB.body.activeOrganization.id;

    const csvB = "poNumber,sku,invoicedQty,grnAcceptedQty,expectedPayoutInr,actualPayoutInr\nPO-AUDIT-B1,BETA-SKU-01,20,20,5000,5000\n";
    const upB = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderBToken}`)
      .field("platform", "Zepto")
      .field("docType", "GRN")
      .attach("file", Buffer.from(csvB, "utf8"), {
        filename: "beta_secret_grn.csv",
        contentType: "text/csv",
      })
      .expect(201);
    batchBId = upB.body.batch.batchId;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  // ------------------------------------------------------------------
  // 6. COGS Leaks for ops & agency (JSON, Exports, AI Copilot) — Run BEFORE CA mutates opsA/agencyA
  // ------------------------------------------------------------------
  describe("6. COGS masking across JSON, exports, and AI Copilot", () => {
    it("6a. ops & agency GET /api/skus and /api/profitability do not expose sentinel COGS (173)", async () => {
      for (const [label, tok] of [
        ["ops", opsAToken],
        ["agency", agencyAToken],
      ] as const) {
        const skus = await request(app.getHttpServer())
          .get("/api/skus")
          .set("Authorization", `Bearer ${tok}`)
          .expect(200);
        expect(JSON.stringify(skus.body)).not.toContain(String(COGS_SENTINEL));

        const pnl = await request(app.getHttpServer())
          .get("/api/profitability")
          .set("Authorization", `Bearer ${tok}`)
          .expect(200);
        expect(pnl.body.canViewCogs).toBe(false);
        expect(JSON.stringify(pnl.body)).not.toContain(`"cogsInr":${COGS_SENTINEL}`);
        expect(label).toBeDefined();
      }
    });

    it("6b. ops & agency cannot download Board P&L PDF or Tally/Tax exports", async () => {
      for (const tok of [opsAToken, agencyAToken]) {
        const pdf = await request(app.getHttpServer())
          .get("/api/profitability/board-pdf")
          .set("Authorization", `Bearer ${tok}`);
        expect(pdf.status).toBe(403);

        const tally = await request(app.getHttpServer())
          .get("/api/reconciliation/export/tally-xml")
          .set("Authorization", `Bearer ${tok}`);
        expect(tally.status).toBe(403);

        const taxXlsx = await request(app.getHttpServer())
          .get("/api/tax/export/audit-workbook.xlsx")
          .set("Authorization", `Bearer ${tok}`);
        expect(taxXlsx.status).toBe(403);
      }
    });

    it("6c. ops CSV export (/api/growth/ads/performance.csv) does not contain COGS sentinel", async () => {
      const csv = await request(app.getHttpServer())
        .get("/api/growth/ads/performance.csv")
        .set("Authorization", `Bearer ${opsAToken}`);
      if (csv.status === 200) {
        expect(csv.text).not.toContain(String(COGS_SENTINEL));
      } else {
        expect([400, 403, 404]).toContain(csv.status);
      }
    });

    it("6d. ops & agency AI Copilot replies do not leak COGS (173) or net margin", async () => {
      for (const tok of [opsAToken, agencyAToken]) {
        const ask = await request(app.getHttpServer())
          .post("/api/ai/copilot/ask")
          .set("Authorization", `Bearer ${tok}`)
          .send({ question: "Which SKUs are losing money? Show COGS and net margin." })
          .expect(200);
        const bodyStr = JSON.stringify(ask.body);
        expect(bodyStr).not.toContain(String(COGS_SENTINEL));
        expect(bodyStr).not.toMatch(/"(?:cogsInr|cogsPaise|netMarginInr|netMarginPct)":\s*\d+/);
      }
    });
  });

  // ------------------------------------------------------------------
  // 5. Imports Vault Download (All Vectors) — Run BEFORE 1c removes agencyA
  // ------------------------------------------------------------------
  describe("5. Imports vault download (GET /api/imports/:batchId/download)", () => {
    it("5a. No login and no signature -> denied (401/403)", async () => {
      const res = await request(app.getHttpServer()).get(`/api/imports/${batchAId}/download`);
      expect([401, 403]).toContain(res.status);
    });

    it("5b. Expired HMAC signature -> denied (403)", async () => {
      const expiredExp = Math.floor(Date.now() / 1000) - 600;
      const expiredSig = crypto
        .createHmac("sha256", ENV.jwtSecret)
        .update(`download:${batchAId}:${orgAId}:${expiredExp}`)
        .digest("base64url");
      const res = await request(app.getHttpServer()).get(
        `/api/imports/${batchAId}/download?exp=${expiredExp}&sig=${expiredSig}`,
      );
      expect([401, 403]).toContain(res.status);
    });

    it("5c. Valid signature from batchA reused for batchB -> denied (403)", async () => {
      const res = await request(app.getHttpServer()).get(
        `/api/imports/${batchBId}/download?exp=${validSigForBatchA.exp}&sig=${validSigForBatchA.sig}`,
      );
      expect([401, 403]).toContain(res.status);
    });

    it("5d. Authenticated user from Org B attempting to download Org A batchA -> denied (403/404)", async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/imports/${batchAId}/download`)
        .set("Authorization", `Bearer ${founderBToken}`);
      expect([403, 404]).toContain(res.status);
    });

    it("5e. Active agency user inside Org A attempting direct download of batchA -> denied (403)", async () => {
      // Confirm agencyA is still an active member of Org A right before testing
      const org = await db.findOne("organizations", { id: orgAId });
      expect(org?.memberIds).toContain(agencyAId);

      const res = await request(app.getHttpServer())
        .get(`/api/imports/${batchAId}/download`)
        .set("Authorization", `Bearer ${agencyAToken}`);
      expect(res.status).toBe(403);
    });

    it("5f. Valid signed HMAC download link for batchA still returns 200 with file bytes", async () => {
      const res = await request(app.getHttpServer()).get(
        `/api/imports/${batchAId}/download?exp=${validSigForBatchA.exp}&sig=${validSigForBatchA.sig}`,
      );
      expect(res.status).toBe(200);
      expect(res.text).toContain("PO-AUDIT-A1");
    });

    it("5g. Authenticated founder JWT can still download own org batchA (200)", async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/imports/${batchAId}/download`)
        .set("Authorization", `Bearer ${founderAToken}`);
      expect(res.status).toBe(200);
      expect(res.text).toContain("PO-AUDIT-A1");
    });
  });

  // ------------------------------------------------------------------
  // 1. CA Over-Privilege (Team & Billing) + Last-Founder Guard
  // ------------------------------------------------------------------
  describe("1. CA over-privilege & Last-Founder Guard", () => {
    it("1a. CA must NOT be able to invite a new team member (expects 403)", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${caAToken}`)
        .send({ email: "rogue-founder@evil.in", role: "founder" });
      expect(res.status).toBe(403);
    });

    it("1b. CA must NOT be able to promote a member to founder (expects 403)", async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/team/members/${opsAId}/role`)
        .set("Authorization", `Bearer ${caAToken}`)
        .send({ role: "founder" });
      expect(res.status).toBe(403);
    });

    it("1c. CA must NOT be able to remove a member (expects 403)", async () => {
      const res = await request(app.getHttpServer())
        .delete(`/api/team/members/${agencyAId}`)
        .set("Authorization", `Bearer ${caAToken}`);
      expect(res.status).toBe(403);
    });

    it("1d. CA must NOT be able to mutate billing on ALL 8 mutating routes (expects 403)", async () => {
      const checks = [
        request(app.getHttpServer())
          .post("/api/billing/renewal")
          .set("Authorization", `Bearer ${caAToken}`)
          .send({ action: "cancel" }),
        request(app.getHttpServer())
          .post("/api/billing/manage")
          .set("Authorization", `Bearer ${caAToken}`)
          .send({ action: "cancel" }),
        request(app.getHttpServer())
          .post("/api/billing/checkout")
          .set("Authorization", `Bearer ${caAToken}`)
          .send({ plan: "growth", billingCycle: "monthly" }),
        request(app.getHttpServer())
          .post("/api/billing/verify-payment")
          .set("Authorization", `Bearer ${caAToken}`)
          .send({
            invoiceId: "inv_fake",
            razorpayOrderId: "order_fake",
            razorpayPaymentId: "pay_fake",
            razorpaySignature: "sig_fake",
          }),
        request(app.getHttpServer())
          .post("/api/billing/subscribe")
          .set("Authorization", `Bearer ${caAToken}`)
          .send({ plan: "growth", billingCycle: "monthly" }),
        request(app.getHttpServer())
          .post("/api/billing/invoices/inv_fake/test-complete")
          .set("Authorization", `Bearer ${caAToken}`),
        request(app.getHttpServer())
          .post("/api/billing/invoices/inv_fake/sync")
          .set("Authorization", `Bearer ${caAToken}`),
        request(app.getHttpServer())
          .post("/api/billing/invoices/inv_fake/email")
          .set("Authorization", `Bearer ${caAToken}`)
          .send({ email: "ca-a@alpha-audit.in" }),
      ];
      const results = await Promise.all(checks);
      for (const r of results) {
        expect(r.status).toBe(403);
      }
    });

    it("1e. Last-Founder Guard blocks removing or demoting the sole remaining founder", async () => {
      const org = await db.findOne("organizations", { id: orgAId });
      const activeFounders = (org?.members ?? []).filter((m) => m.role === "founder");
      if (activeFounders.length === 1) {
        const demoteRes = await request(app.getHttpServer())
          .patch(`/api/team/members/${founderAId}/role`)
          .set("Authorization", `Bearer ${founderAToken}`)
          .send({ role: "ops" });
        expect(demoteRes.status).toBe(400);

        const removeRes = await request(app.getHttpServer())
          .delete(`/api/team/members/${founderAId}`)
          .set("Authorization", `Bearer ${founderAToken}`);
        expect(removeRes.status).toBe(400);
      } else {
        throw new Error(
          `Last-Founder bypass! orgA now has ${activeFounders.length} founders because CA was allowed to create/promote one.`,
        );
      }
    });

    it("1f. CA retains READ-ONLY access to team, billing status, and invoice exports", async () => {
      const teamRes = await request(app.getHttpServer())
        .get("/api/team")
        .set("Authorization", `Bearer ${caAToken}`);
      expect(teamRes.status).toBe(200);

      const billingRes = await request(app.getHttpServer())
        .get("/api/billing")
        .set("Authorization", `Bearer ${caAToken}`);
      expect(billingRes.status).toBe(200);

      const zipRes = await request(app.getHttpServer())
        .get("/api/billing/invoices/export-zip")
        .set("Authorization", `Bearer ${caAToken}`);
      expect(zipRes.status).not.toBe(403);
    });
  });

  // ------------------------------------------------------------------
  // 2. Unknown Role Fallback
  // ------------------------------------------------------------------
  describe("2. Unknown role fallback", () => {
    it("2a. resolveEffectiveRole() must throw ForbiddenException (NOT fall back to 'agency') for unrecognized role values", () => {
      const fakeUser = { id: "u_unknown", role: "corrupted_role" } as unknown as User;
      expect(() => resolveEffectiveRole(fakeUser, null)).toThrow();
    });

    it("2b. Live request by user with unknown role must be denied (403) instead of acting as agency", async () => {
      const rogueEmail = "unknown-role@alpha-audit.in";
      const inv = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${founderAToken}`)
        .send({ email: rogueEmail, role: "ops" })
        .expect(201);
      const acc = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: "Unknown Role User", password: "Password@123" })
        .expect(201);
      const unknownToken = acc.body.token;
      const unknownId = acc.body.user.id;

      // Corrupt role directly in test DB
      await db.updateOne("users", { id: unknownId }, { role: "intern_bogus" as unknown as User["role"] });
      const org = await db.findOne("organizations", { id: orgAId });
      const nextMembers = (org?.members ?? []).map((m) =>
        m.userId === unknownId ? { ...m, role: "intern_bogus" as unknown as typeof m.role } : m,
      );
      await db.updateOne("organizations", { id: orgAId }, { members: nextMembers });

      const res = await request(app.getHttpServer())
        .get("/api/workspace/overview")
        .set("Authorization", `Bearer ${unknownToken}`);
      expect(res.status).toBe(403);
    });
  });

  // ------------------------------------------------------------------
  // 3. RolesGuard Fail-Open
  // ------------------------------------------------------------------
  describe("3. RolesGuard fail-open behavior", () => {
    it("3a. RolesGuard.canActivate() must DENY (throw 403) when a route has no @Roles metadata", () => {
      const reflector = new Reflector();
      const guard = new RolesGuard(reflector);
      const fakeCtx = {
        getHandler: () => function unannotatedRoute() {},
        getClass: () => class DummyController {},
        switchToHttp: () => ({
          getRequest: () => ({ effectiveRole: "agency" }),
        }),
      } as unknown as Parameters<RolesGuard["canActivate"]>[0];

      expect(() => guard.canActivate(fakeCtx)).toThrow();
    });
  });

  // ------------------------------------------------------------------
  // 4. Cross-Tenant Isolation (Org B -> Org A)
  // ------------------------------------------------------------------
  describe("4. Cross-tenant isolation (Org B attacking Org A)", () => {
    it("4a. Org B founder cannot update or delete Org A SKU by ID", async () => {
      const patchRes = await request(app.getHttpServer())
        .patch(`/api/skus/${skuAId}`)
        .set("Authorization", `Bearer ${founderBToken}`)
        .send({ title: "HACKED BY BETA" });
      expect([403, 404]).toContain(patchRes.status);

      const delRes = await request(app.getHttpServer())
        .delete(`/api/skus/${skuAId}`)
        .set("Authorization", `Bearer ${founderBToken}`);
      expect([403, 404]).toContain(delRes.status);
    });

    it("4b. Org B founder cannot access Org A import batch diagnostics, failed-rows CSV, or download-url", async () => {
      const diag = await request(app.getHttpServer())
        .get(`/api/imports/${batchAId}/diagnostics`)
        .set("Authorization", `Bearer ${founderBToken}`);
      expect([403, 404]).toContain(diag.status);

      const failedCsv = await request(app.getHttpServer())
        .get(`/api/imports/${batchAId}/failed-rows.csv`)
        .set("Authorization", `Bearer ${founderBToken}`);
      expect([403, 404]).toContain(failedCsv.status);

      const dlUrl = await request(app.getHttpServer())
        .get(`/api/imports/${batchAId}/download-url`)
        .set("Authorization", `Bearer ${founderBToken}`);
      expect([403, 404]).toContain(dlUrl.status);
    });

    it("4c. Org B founder cannot see Org A SKU or OMS order in list/detail endpoints", async () => {
      const skusB = await request(app.getHttpServer())
        .get("/api/skus")
        .set("Authorization", `Bearer ${founderBToken}`)
        .expect(200);
      expect(JSON.stringify(skusB.body)).not.toContain("AUDIT-BAR-01");

      const growthB = await request(app.getHttpServer())
        .get("/api/growth/overview")
        .set("Authorization", `Bearer ${founderBToken}`)
        .expect(200);
      expect(JSON.stringify(growthB.body)).not.toContain(orgAId);

      if (omsOrderAId) {
        const omsB = await request(app.getHttpServer())
          .get(`/api/operations/oms/orders/${omsOrderAId}`)
          .set("Authorization", `Bearer ${founderBToken}`);
        expect([403, 404]).toContain(omsB.status);
      }
    });
  });

  // (Section 5 moved above Section 1 so 5e tests an active agency user!)

  // ------------------------------------------------------------------
  // 7. Customer Cookie CSRF / Origin Protection
  // ------------------------------------------------------------------
  describe("7. Customer cookie-authenticated write CSRF / Origin protection", () => {
    it("7a. Cookie-only POST /api/skus with untrusted Origin and no CSRF token must be rejected (403)", async () => {
      expect(founderACookie).toContain(`${ENV.cookieName}=`);
      const res = await request(app.getHttpServer())
        .post("/api/skus")
        .set("Cookie", founderACookie)
        .set("Origin", "https://evil.example")
        .send({
          internalSku: "CSRF-TEST-01",
          title: "CSRF Created SKU",
          mrp: 199,
          baseCogs: 50,
          hsnCode: "18069090",
          gstSlab: 18,
          shelfLifeDays: 180,
          supplyModel: "OUTRIGHT",
        });
      expect(res.status).toBe(403);
    });

    it("7b. Cookie-only POST /api/skus from trusted web app Origin (http://localhost:3000) succeeds (201)", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/skus")
        .set("Cookie", founderACookie)
        .set("Origin", "http://localhost:3000")
        .send({
          internalSku: "WEB-COOKIE-OK-01",
          title: "Trusted Origin SKU",
          mrp: 299,
          baseCogs: 80,
          hsnCode: "18069090",
          gstSlab: 18,
          shelfLifeDays: 180,
          supplyModel: "OUTRIGHT",
        });
      expect(res.status).toBe(201);
    });

    it("7c. Bearer-authenticated POST /api/skus is unaffected regardless of Origin (201)", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/skus")
        .set("Authorization", `Bearer ${founderAToken}`)
        .set("Origin", "https://client-tool.example")
        .send({
          internalSku: "BEARER-OK-01",
          title: "Bearer Token SKU",
          mrp: 249,
          baseCogs: 70,
          hsnCode: "18069090",
          gstSlab: 18,
          shelfLifeDays: 180,
          supplyModel: "OUTRIGHT",
        });
      expect(res.status).toBe(201);
    });

    it("7d. Developer API X-API-Key requests are unaffected by customer Origin check (401 on bad key, never 403 CSRF)", async () => {
      const res = await request(app.getHttpServer())
        .get("/api/v1/summary")
        .set("X-API-Key", "00000000-0000-0000-0000-000000000000." + "a".repeat(64))
        .set("Origin", "https://external-erp.example");
      expect(res.status).toBe(401);
    });

    it("7e. Public login, invite preview, and valid small scanner request still work", async () => {
      const loginRes = await request(app.getHttpServer())
        .post("/api/auth/login")
        .send({ email: "founder-a@alpha-audit.in", password: "Password@123" });
      expect(loginRes.status).toBe(200);

      const invRes = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${founderAToken}`)
        .send({ email: "preview-check@alpha-audit.in", role: "ops" })
        .expect(201);
      const preview = await request(app.getHttpServer()).get(
        `/api/team/invites/${invRes.body.invite.token}`,
      );
      expect(preview.status).toBe(200);

      const scanRes = await request(app.getHttpServer())
        .post("/api/scanner/analyze")
        .send({
          fileName: "ok.csv",
          csvSample: "poNumber,sku,expectedPayoutInr,actualPayoutInr\nPO-1,SKU-1,1000,800\n",
          platform: "Blinkit",
        });
      expect(scanRes.status).toBe(200);
    });
  });

  // ------------------------------------------------------------------
  // 8. GET /api/health/metrics Restriction
  // ------------------------------------------------------------------
  describe("8. GET /api/health/metrics restriction", () => {
    it("8a. Unauthenticated request without token -> 403", async () => {
      const res = await request(app.getHttpServer()).get("/api/health/metrics");
      expect(res.status).toBe(403);
    });

    it("8b. Customer JWT on /api/health/metrics -> 403", async () => {
      const res = await request(app.getHttpServer())
        .get("/api/health/metrics")
        .set("Authorization", `Bearer ${founderAToken}`);
      expect(res.status).toBe(403);
    });

    it("8c. Wrong Bearer token on /api/health/metrics -> 403", async () => {
      const res = await request(app.getHttpServer())
        .get("/api/health/metrics")
        .set("Authorization", "Bearer wrong-token");
      expect(res.status).toBe(403);
    });

    it("8d. Valid METRICS_TOKEN Bearer token -> 200", async () => {
      const res = await request(app.getHttpServer())
        .get("/api/health/metrics")
        .set("Authorization", `Bearer ${process.env.METRICS_TOKEN}`);
      expect(res.status).toBe(200);
    });
  });

  // ------------------------------------------------------------------
  // 9. Webhook Signature & Missing-Secret Rejection
  // ------------------------------------------------------------------
  describe("9. Webhook signature & missing-secret rejection", () => {
    it("9a. Razorpay webhook rejects missing/invalid signature", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/webhooks/razorpay")
        .set("x-razorpay-signature", "deadbeef")
        .send({ event: "payment.captured", payload: {} });
      expect([400, 401, 403]).toContain(res.status);
    });

    it("9b. Inbound email webhook rejects missing/invalid signature", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/webhooks/inbound-email")
        .set("x-pulseshelf-signature", "deadbeef")
        .send({ from: "test@example.com", to: "ingest@pulseshelf.in", subject: "GRN", attachments: [] });
      expect([400, 401, 403]).toContain(res.status);
    });

    it("9c. Claim events webhook rejects missing/invalid signature", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/claim-events")
        .set("x-claim-timestamp", String(Math.floor(Date.now() / 1000)))
        .set("x-claim-signature", "0".repeat(64))
        .send({ organizationId: orgAId, claimId: "clm_1", status: "ACCEPTED" });
      expect([400, 401, 403]).toContain(res.status);
    });

    it("9d. Shipping events webhook rejects missing/invalid signature", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/shipping/events")
        .send({
          organizationId: orgAId,
          carrier: "delhivery",
          timestamp: Date.now(),
          content: "{}",
          signature: "0".repeat(64),
        });
      expect([400, 401, 403]).toContain(res.status);
    });

    it("9e. Market feed webhook rejects missing/invalid signature", async () => {
      const res = await request(app.getHttpServer())
        .post("/api/market-feed")
        .send({
          organizationId: orgAId,
          timestamp: String(Date.now()),
          content: "{}",
          signature: "0".repeat(64),
        });
      expect([400, 401, 403]).toContain(res.status);
    });
  });

  // ------------------------------------------------------------------
  // 10. Public Scanner Size & Rate Limits
  // ------------------------------------------------------------------
  describe("10. Public scanner (/api/scanner/analyze) size & rate limits", () => {
    it("10a. Oversized CSV payload (> 2 MB JSON) is rejected (413/400)", async () => {
      const hugeCsv = "poNumber,sku,amount\n" + "PO-1,SKU-1,100\n".repeat(160_000); // ~2.5 MB
      const res = await request(app.getHttpServer())
        .post("/api/scanner/analyze")
        .send({ fileName: "huge.csv", csvSample: hugeCsv, platform: "Blinkit" });
      expect([400, 413]).toContain(res.status);
    });

    it("10b. Burst requests exceeding scannerRateLimitMax (5/min) return 429", async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) {
        const res = await request(app.getHttpServer())
          .post("/api/scanner/analyze")
          .send({ fileName: "small.csv", csvSample: "po,sku\n1,A\n", platform: "Blinkit" });
        statuses.push(res.status);
      }
      expect(statuses).toContain(429);
    });
  });

  // ------------------------------------------------------------------
  // 11. Workspace Owner Protection (Second Founder Cannot Demote/Remove Owner)
  // ------------------------------------------------------------------
  describe("11. Workspace Owner Guard (multi-founder org)", () => {
    let ownerToken = "";
    let ownerUserId = "";
    let ownerOrgId = "";
    let founder2Token = "";
    let ops2Id = "";

    beforeAll(async () => {
      const signup = await request(app.getHttpServer())
        .post("/api/auth/signup")
        .send({
          name: "Primary Workspace Owner",
          email: "primary-owner@owner-guard.in",
          password: "Password@123",
          role: "brand",
          brandName: "Owner Guard Foods",
        })
        .expect(201);
      ownerToken = signup.body.token;
      ownerUserId = signup.body.user.id;
      ownerOrgId = signup.body.activeOrganization.id;

      // Invite & accept a second founder
      const invFounder2 = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ email: "second-founder@owner-guard.in", role: "founder" })
        .expect(201);
      const accFounder2 = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({
          token: invFounder2.body.invite.token,
          name: "Second Founder",
          password: "Password@123",
        })
        .expect(201);
      founder2Token = accFounder2.body.token;

      // Invite & accept a non-owner ops member (sanity check target)
      const invOps2 = await request(app.getHttpServer())
        .post("/api/team/invite")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ email: "ops-member@owner-guard.in", role: "ops" })
        .expect(201);
      const accOps2 = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({
          token: invOps2.body.invite.token,
          name: "Ops Member",
          password: "Password@123",
        })
        .expect(201);
      ops2Id = accOps2.body.user.id;
    });

    it("11a. Second founder cannot demote workspace owner to ca, ops, agency_buyer, or agency", async () => {
      for (const targetRole of ["ca", "ops", "agency_buyer"] as const) {
        const res = await request(app.getHttpServer())
          .patch(`/api/team/members/${ownerUserId}/role`)
          .set("Authorization", `Bearer ${founder2Token}`)
          .send({ role: targetRole });
        expect(res.status).toBe(403);
        expect(String(res.body.message || res.body.error)).toMatch(/Workspace Owner Guard/i);
      }

      const agencyRes = await request(app.getHttpServer())
        .patch(`/api/team/members/${ownerUserId}/role`)
        .set("Authorization", `Bearer ${founder2Token}`)
        .send({ role: "agency" });
      expect(agencyRes.status).toBe(400);
    });

    it("11b. Second founder cannot remove the workspace owner and owner session remains active", async () => {
      const delRes = await request(app.getHttpServer())
        .delete(`/api/team/members/${ownerUserId}`)
        .set("Authorization", `Bearer ${founder2Token}`);
      expect(delRes.status).toBe(403);
      expect(String(delRes.body.message || delRes.body.error)).toMatch(/Workspace Owner Guard/i);

      const org = await db.findOne("organizations", { id: ownerOrgId });
      expect(org?.memberIds).toContain(ownerUserId);
      const ownerMember = (org?.members ?? []).find((m) => m.userId === ownerUserId);
      expect(ownerMember?.role).toBe("founder");

      // Owner JWT must remain valid (tokenVersion untouched)
      const meTeam = await request(app.getHttpServer())
        .get("/api/team")
        .set("Authorization", `Bearer ${ownerToken}`);
      expect(meTeam.status).toBe(200);
    });

    it("11c. Second founder can still demote/change role and remove a non-owner member", async () => {
      const patchRes = await request(app.getHttpServer())
        .patch(`/api/team/members/${ops2Id}/role`)
        .set("Authorization", `Bearer ${founder2Token}`)
        .send({ role: "agency_buyer" });
      expect(patchRes.status).toBe(200);

      const delRes = await request(app.getHttpServer())
        .delete(`/api/team/members/${ops2Id}`)
        .set("Authorization", `Bearer ${founder2Token}`);
      expect(delRes.status).toBe(200);
    });
  });

  // ------------------------------------------------------------------
  // 12. POST /api/billing/invoices/:id/test-complete Disabled in Production
  // ------------------------------------------------------------------
  describe("12. Billing test-complete production guard", () => {
    const pendingInvId = "inv_prod_guard_test_001";

    beforeAll(async () => {
      await db.insertOne("subscriptionInvoices", {
        id: pendingInvId,
        organizationId: orgAId,
        plan: "scale",
        billingCycle: "monthly",
        baseAmountInr: 24999,
        gstAmountInr: 4499.82,
        totalAmountInr: 29498.82,
        gstin: "29AABCS1234F1Z5",
        razorpayOrderId: "order_prod_guard_001",
        draftReference: "DRF-PGUARD",
        invoiceNumber: "DRF-PGUARD",
        status: "PENDING",
        issuedAt: new Date().toISOString(),
      });
    });

    it("12a. Rejects test-complete when process.env.NODE_ENV === 'production' and keeps invoice PENDING", async () => {
      const prevProcessEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        const res = await request(app.getHttpServer())
          .post(`/api/billing/invoices/${pendingInvId}/test-complete`)
          .set("Authorization", `Bearer ${founderAToken}`);
        expect(res.status).toBe(400);
        expect(String(res.body.message || res.body.error)).toMatch(/disabled in production/i);
      } finally {
        process.env.NODE_ENV = prevProcessEnv;
      }

      const inv = await db.findOne("subscriptionInvoices", { id: pendingInvId });
      expect(inv?.status).toBe("PENDING");
    });

    it("12b. Rejects test-complete when ENV.nodeEnv === 'production' and keeps invoice PENDING", async () => {
      const prevNodeEnv = ENV.nodeEnv;
      (ENV as { nodeEnv: string }).nodeEnv = "production";
      try {
        const res = await request(app.getHttpServer())
          .post(`/api/billing/invoices/${pendingInvId}/test-complete`)
          .set("Authorization", `Bearer ${founderAToken}`);
        expect(res.status).toBe(400);
        expect(String(res.body.message || res.body.error)).toMatch(/disabled in production/i);
      } finally {
        (ENV as { nodeEnv: string }).nodeEnv = prevNodeEnv;
      }

      const inv = await db.findOne("subscriptionInvoices", { id: pendingInvId });
      expect(inv?.status).toBe("PENDING");
    });
  });
});

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-test-"));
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

describe("PulseShelf Phase 1 — Multi-Tenant Isolation, LIVE/SANDBOX, RBAC, COGS Stripping & Audit", () => {
  let app: INestApplication;
  let db: DatabaseService;

  let founderAToken = "";
  let orgAId = "";
  let founderBToken = "";
  let orgBId = "";
  let brandASkuId = "";
  let opsToken = "";
  let caToken = "";
  let agencyToken = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, {
      authRateLimitMax: 200,
      globalRateLimitMax: 1000,
    });
    await app.init();
    db = app.get(DatabaseService);
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. New brand signup starts in clean LIVE mode with zero hardcoded KPI fallbacks", async () => {
    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Aarav Founder",
        email: "aarav@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "NutriPulse Foods",
      })
      .expect(201);

    founderAToken = signupA.body.token;
    orgAId = signupA.body.activeOrganization.id;
    expect(signupA.body.activeOrganization.workspaceMode).toBe("LIVE");

    const overview = await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${founderAToken}`)
      .expect(200);

    expect(overview.body.activeOrganization.workspaceMode).toBe("LIVE");
    expect(overview.body.kpis.skuCount).toBe(0);
    expect(overview.body.kpis.openDisputes).toBe(0);
    expect(overview.body.kpis.recoverableInr).toBe(0);
    expect(overview.body.kpis.section52TcsInr).toBe(0);
    expect(overview.body.kpis.netContributionInr).toBe(0);
    expect(overview.body.channelBreakdown.every((c: { grossSalesInr: number }) => c.grossSalesInr === 0)).toBe(true);

    // Must refuse empty Tally export rather than generating fake ₹42.80L vouchers
    await request(app.getHttpServer())
      .get("/api/reconciliation/export/tally-xml")
      .set("Authorization", `Bearer ${founderAToken}`)
      .expect(400);
  });

  it("2. Sandbox toggle loads and clears starter data inside transaction without wiping custom SKUs", async () => {
    const createdSku = await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({
        internalSku: "NP-LIVE-01",
        title: "Real Live SKU Protein Bites",
        mrp: 350,
        baseCogs: 110,
        hsnCode: "18069090",
        gstSlab: 18,
        shelfLifeDays: 180,
        supplyModel: "OUTRIGHT",
      })
      .expect(201);

    brandASkuId = createdSku.body.sku.id;
    expect(createdSku.body.sku.baseCogs).toBe(110);

    const loaded = await request(app.getHttpServer())
      .post("/api/workspace/sandbox")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ action: "load" })
      .expect(200);
    expect(loaded.body.workspaceMode).toBe("SANDBOX");

    const tallyXmlRes = await request(app.getHttpServer())
      .get("/api/reconciliation/export/tally-xml")
      .set("Authorization", `Bearer ${founderAToken}`)
      .expect(200);

    const amounts = [...tallyXmlRes.text.matchAll(/<AMOUNT>(-?\d+\.\d+)<\/AMOUNT>/g)].map(
      (m) => Number(m[1])
    );
    const totalSum = amounts.reduce((a, b) => a + b, 0);
    expect(amounts.length).toBeGreaterThanOrEqual(7);
    expect(Math.round(totalSum * 100)).toBe(0);

    // Clearing sandbox keeps NP-LIVE-01 and returns mode to LIVE
    const cleared = await request(app.getHttpServer())
      .post("/api/workspace/sandbox")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ action: "clear" })
      .expect(200);
    expect(cleared.body.workspaceMode).toBe("LIVE");

    const skusAfterClear = await request(app.getHttpServer())
      .get("/api/skus")
      .set("Authorization", `Bearer ${founderAToken}`)
      .expect(200);
    expect(skusAfterClear.body.skus.map((s: { internalSku: string }) => s.internalSku)).toEqual([
      "NP-LIVE-01",
    ]);

    // Reload sandbox for RBAC/COGS/Simulator verification
    await request(app.getHttpServer())
      .post("/api/workspace/sandbox")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ action: "load" })
      .expect(200);
  });

  it("3. Enforces strict cross-tenant isolation across organizations", async () => {
    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Riya Rival",
        email: "riya@rivalbrand.in",
        password: "Password123!",
        role: "brand",
        brandName: "Rival Brand Co",
      })
      .expect(201);

    founderBToken = signupB.body.token;
    orgBId = signupB.body.activeOrganization.id;
    expect(orgBId).not.toBe(orgAId);

    // Brand B cannot see Brand A's SKUs
    const skusB = await request(app.getHttpServer())
      .get("/api/skus")
      .set("Authorization", `Bearer ${founderBToken}`)
      .expect(200);
    expect(skusB.body.skus).toHaveLength(0);

    // Brand B cannot mutate or delete Brand A's SKU
    await request(app.getHttpServer())
      .patch(`/api/skus/${brandASkuId}`)
      .set("Authorization", `Bearer ${founderBToken}`)
      .send({ mrp: 999 })
      .expect(404);

    await request(app.getHttpServer())
      .delete(`/api/skus/${brandASkuId}`)
      .set("Authorization", `Bearer ${founderBToken}`)
      .expect(404);

    // Brand B cannot switch into Org A
    await request(app.getHttpServer())
      .post("/api/workspace/switch")
      .set("Authorization", `Bearer ${founderBToken}`)
      .send({ organizationId: orgAId })
      .expect(403);
  });

  it("4. Enforces @Roles RBAC and strips COGS across SKUs, Profitability, Simulator & Overview for ops/agency", async () => {
    // Invite Ops user
    const opsInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ email: "ops@nutripulse.in", role: "ops" })
      .expect(201);

    const opsAccept = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: opsInv.body.invite.token,
        name: "Vikram Ops",
        password: "Password123!",
      })
      .expect(201);
    opsToken = opsAccept.body.token;

    // Ops sees masked COGS across ALL four endpoints
    const [skuRes, pnlRes, simRes, ovRes] = await Promise.all([
      request(app.getHttpServer()).get("/api/skus").set("Authorization", `Bearer ${opsToken}`),
      request(app.getHttpServer()).get("/api/profitability").set("Authorization", `Bearer ${opsToken}`),
      request(app.getHttpServer()).get("/api/simulator/open-pos").set("Authorization", `Bearer ${opsToken}`),
      request(app.getHttpServer()).get("/api/workspace/overview").set("Authorization", `Bearer ${opsToken}`),
    ]);

    expect(skuRes.status).toBe(200);
    expect(skuRes.body.canViewCogs).toBe(false);
    expect(skuRes.body.skus.every((s: { baseCogs: null; cogsMasked: boolean }) => s.baseCogs === null && s.cogsMasked === true)).toBe(true);

    expect(pnlRes.status).toBe(200);
    expect(pnlRes.body.canViewCogs).toBe(false);
    expect(pnlRes.body.summary.totalNetMarginInr).toBeNull();
    expect(pnlRes.body.rows.every((r: { cogsInr: null; netMarginInr: null }) => r.cogsInr === null && r.netMarginInr === null)).toBe(true);

    expect(simRes.status).toBe(200);
    expect(simRes.body.canViewCogs).toBe(false);
    expect(simRes.body.openPos.every((p: { netUnitMarginInr: null }) => p.netUnitMarginInr === null)).toBe(true);

    expect(ovRes.status).toBe(200);
    expect(ovRes.body.kpis.netContributionInr).toBeNull();
    expect(ovRes.body.kpis.netContributionPct).toBeNull();

    // Ops is blocked (403) from Tally XML, Billing, Settings, SKU creation, Audit Logs
    await request(app.getHttpServer())
      .get("/api/reconciliation/export/tally-xml")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get("/api/billing")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({ cogsHiddenForAgency: false })
      .expect(403);
    await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        internalSku: "NP-FORBIDDEN",
        title: "Blocked SKU",
        mrp: 200,
        baseCogs: 50,
        hsnCode: "18069090",
        gstSlab: 18,
      })
      .expect(403);
    await request(app.getHttpServer())
      .get("/api/audit-logs")
      .set("Authorization", `Bearer ${opsToken}`)
      .expect(403);

    // Invite Agency Buyer & verify COGS respects cogsHiddenForAgency
    const agInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ email: "buyer@agencyhub.in", role: "agency_buyer" })
      .expect(201);
    const agAccept = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: agInv.body.invite.token,
        name: "Neha Agency",
        password: "Password123!",
      })
      .expect(201);
    agencyToken = agAccept.body.token;

    const agPnlHidden = await request(app.getHttpServer())
      .get("/api/profitability")
      .set("Authorization", `Bearer ${agencyToken}`)
      .expect(200);
    expect(agPnlHidden.body.canViewCogs).toBe(false);

    // Founder reveals COGS to agency
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ cogsHiddenForAgency: false })
      .expect(200);

    const agPnlVisible = await request(app.getHttpServer())
      .get("/api/profitability")
      .set("Authorization", `Bearer ${agencyToken}`)
      .expect(200);
    expect(agPnlVisible.body.canViewCogs).toBe(true);
    expect(typeof agPnlVisible.body.summary.totalNetMarginInr).toBe("number");

    // Invite CA & verify Audit Logs + Tally access
    const caInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderAToken}`)
      .send({ email: "ca@taxpartners.in", role: "ca" })
      .expect(201);
    const caAccept = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: caInv.body.invite.token,
        name: "Rohan CA",
        password: "Password123!",
      })
      .expect(201);
    caToken = caAccept.body.token;

    await request(app.getHttpServer())
      .get("/api/reconciliation/export/tally")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    const auditRes = await request(app.getHttpServer())
      .get("/api/audit-logs")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    const actions = auditRes.body.logs.map((l: { action: string }) => l.action);
    expect(actions).toContain("AUTH_SIGNUP");
    expect(actions).toContain("SKU_CREATED");
    expect(actions).toContain("TALLY_XML_EXPORTED");
    expect(actions).toContain("WORKSPACE_SETTINGS_UPDATED");
    expect(auditRes.body.logs.every((l: { organizationId: string }) => l.organizationId === orgAId)).toBe(true);
  });

  it("5. DatabaseService.runTransaction rolls back all writes when an error occurs mid-transaction", async () => {
    const beforeCount = await db.count("skus", { organizationId: orgAId });

    await expect(
      db.runTransaction(async () => {
        await db.insertOne("skus", {
          id: "sku_tx_rollback_test",
          organizationId: orgAId,
          internalSku: "NP-TX-ROLLBACK",
          title: "Should Roll Back",
          mrp: 100,
          baseCogs: 40,
          hsnCode: "21069099",
          gstSlab: 18,
          shelfLifeDays: 180,
          supplyModel: "OUTRIGHT",
          platformMappings: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        throw new Error("Simulated DB failure mid-transaction");
      })
    ).rejects.toThrow("Simulated DB failure mid-transaction");

    const afterCount = await db.count("skus", { organizationId: orgAId });
    const leakedDoc = await db.findOne("skus", { id: "sku_tx_rollback_test" });
    expect(afterCount).toBe(beforeCount);
    expect(leakedDoc).toBeNull();
  });

  it("6. Auth route enforces rate limit (429) on brute-force attempts", async () => {
    const rlModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const rlApp = rlModule.createNestApplication();
    configureApp(rlApp, { authRateLimitMax: 2, globalRateLimitMax: 100 });
    await rlApp.init();

    await request(rlApp.getHttpServer())
      .post("/api/auth/login")
      .send({ email: "aarav@nutripulse.in", password: "WrongPassword1!" })
      .expect(401);
    await request(rlApp.getHttpServer())
      .post("/api/auth/login")
      .send({ email: "aarav@nutripulse.in", password: "WrongPassword1!" })
      .expect(401);
    await request(rlApp.getHttpServer())
      .post("/api/auth/login")
      .send({ email: "aarav@nutripulse.in", password: "WrongPassword1!" })
      .expect(429);

    await rlApp.close();
  });
});

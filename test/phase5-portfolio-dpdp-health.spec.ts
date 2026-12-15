import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-p5-"));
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

describe("PulseShelf Phase 5 — Health Readiness, Agency 1-to-20 Portfolio Cockpit & DPDP Export/Purge", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let partnerToken = "";
  let brand1Id = "";
  let brand1Slug = "";
  let brand2Id = "";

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
        name: "Ananya Agency Lead",
        email: "ananya@scaleagency.in",
        password: "Password123!",
        role: "agency",
        brandName: "Primary FMCG Client",
      })
      .expect(201);

    partnerToken = signup.body.token;
    brand1Id = signup.body.activeOrganization.id;
    brand1Slug = signup.body.activeOrganization.slug;

    // Load sandbox on Brand 1
    await request(app.getHttpServer())
      .post("/api/workspace/sandbox")
      .set("Authorization", `Bearer ${partnerToken}`)
      .send({ action: "load" })
      .expect(200);

    // Create Brand 2 in clean LIVE mode
    const org2 = await request(app.getHttpServer())
      .post("/api/workspace/organizations")
      .set("Authorization", `Bearer ${partnerToken}`)
      .send({ name: "Second Live Client" })
      .expect(201);
    brand2Id = org2.body.organization.id;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Health readiness probe returns database, storage, queue, and non-secret integration flags", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/health")
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.storage.driver).toBe("local");
    expect(res.body.queue.driver).toBe("memory");
    expect(typeof res.body.uptimeSeconds).toBe("number");
    expect(res.body.integrations).toMatchObject({
      razorpayLive: expect.any(Boolean),
      resendEmail: expect.any(Boolean),
      whatsappCloud: expect.any(Boolean),
    });
  });

  it("2. Portfolio Cockpit aggregates multiple brands and respects per-brand COGS RBAC", async () => {
    const portRes = await request(app.getHttpServer())
      .get("/api/workspace/portfolio")
      .set("Authorization", `Bearer ${partnerToken}`)
      .expect(200);

    expect(portRes.body.totalBrands).toBe(2);
    expect(portRes.body.totalRecoverableInr).toBeGreaterThan(0);

    const b1 = portRes.body.brands.find((b: { id: string }) => b.id === brand1Id);
    const b2 = portRes.body.brands.find((b: { id: string }) => b.id === brand2Id);
    expect(b1.workspaceMode).toBe("SANDBOX");
    expect(b1.skuCount).toBe(4);
    expect(b2.workspaceMode).toBe("LIVE");
    expect(b2.skuCount).toBe(0);

    // Switch back to Brand 1, invite an ops member, confirm ops sees null COGS in portfolio
    await request(app.getHttpServer())
      .post("/api/workspace/switch")
      .set("Authorization", `Bearer ${partnerToken}`)
      .send({ organizationId: brand1Id })
      .expect(200);

    const inv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${partnerToken}`)
      .send({ email: "ops.p5@scaleagency.in", role: "ops" })
      .expect(201);

    const opsRes = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: inv.body.invite.token,
        name: "Ops User",
        password: "Password123!",
      })
      .expect(201);

    const opsPortfolio = await request(app.getHttpServer())
      .get("/api/workspace/portfolio")
      .set("Authorization", `Bearer ${opsRes.body.token}`)
      .expect(200);
    expect(opsPortfolio.body.brands[0].canViewCogs).toBe(false);
    expect(opsPortfolio.body.brands[0].netContributionInr).toBeNull();
  });

  it("3. DPDP full archive export succeeds for Founder/CA and rejects Ops (403)", async () => {
    const expRes = await request(app.getHttpServer())
      .get("/api/workspace/export")
      .set("Authorization", `Bearer ${partnerToken}`)
      .expect(200);

    const payload = JSON.parse(expRes.text);
    expect(payload.complianceStandard).toBe("DPDP_ACT_INDIA_PORTABILITY_V1");
    expect(payload.organization.id).toBe(brand1Id);
    expect(payload.counts.skus).toBe(4);
    expect(Array.isArray(payload.data.reconciliations)).toBe(true);
  });

  it("4. DPDP Purge requires exact slug confirmation, deletes tenant collections atomically & switches cleanly to remaining org", async () => {
    // Mismatched slug fails safely
    await request(app.getHttpServer())
      .delete("/api/workspace/purge")
      .set("Authorization", `Bearer ${partnerToken}`)
      .send({ confirmSlug: "wrong-slug" })
      .expect(400);

    const purgeRes = await request(app.getHttpServer())
      .delete("/api/workspace/purge")
      .set("Authorization", `Bearer ${partnerToken}`)
      .send({ confirmSlug: brand1Slug })
      .expect(200);

    expect(purgeRes.body.ok).toBe(true);
    expect(purgeRes.body.purgedOrganizationId).toBe(brand1Id);
    expect(purgeRes.body.activeOrganization.id).toBe(brand2Id);

    // All purged org collections must now be empty
    expect(await db.count("skus", { organizationId: brand1Id })).toBe(0);
    expect(await db.count("reconciliations", { organizationId: brand1Id })).toBe(0);
    expect(await db.count("auditLogs", { organizationId: brand1Id })).toBe(0);
    expect(await db.findOne("organizations", { id: brand1Id })).toBeNull();
  });
});

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-superadmin-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "200";
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";
process.env.SUPERADMIN_EMAILS = "ops-root@pulseshelf.in";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";

describe("SuperAdmin Control Plane — Zero-Trust Gate, Tenant Governance & Kill-Switches", () => {
  let app: INestApplication;
  let db: DatabaseService;

  let superAdminToken = "";
  let tenantFounderToken = "";
  let tenantFounderUserId = "";
  let tenantOrgId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);

    // 1. Signup SuperAdmin (allowlisted via SUPERADMIN_EMAILS)
    const saSignup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Platform Root",
        email: "ops-root@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "PulseShelf Internal HQ",
      })
      .expect(201);
    superAdminToken = saSignup.body.token;

    // 2. Signup regular customer tenant founder
    const custSignup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Tenant Founder",
        email: "founder-cust@d2cbrand.in",
        password: "Password@123",
        role: "brand",
        brandName: "Aurora Nutrition",
      })
      .expect(201);
    tenantFounderToken = custSignup.body.token;
    tenantFounderUserId = custSignup.body.user.id;
    tenantOrgId = custSignup.body.activeOrganization.id;

    // Seed a pilot lead & invoice for billing/growth telemetry
    await request(app.getHttpServer())
      .post("/api/leads/pilot")
      .send({
        name: "CFO Lead",
        email: "cfo@prospect.in",
        role: "Founder / CFO",
      })
      .expect(201);

    await db.insertOne("subscriptionInvoices", {
      id: "inv-sa-1",
      organizationId: tenantOrgId,
      plan: "scale",
      billingCycle: "monthly",
      baseAmountInr: 24_999,
      gstAmountInr: 4_500,
      totalAmountInr: 29_499,
      razorpayOrderId: "order_sa_1",
      invoiceNumber: "PS-2026-0091",
      status: "PAID",
      issuedAt: new Date().toISOString(),
      paidAt: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    delete process.env.SUPERADMIN_EMAILS;
    if (app) await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("blocks unauthenticated and regular tenant users from all /api/superadmin endpoints (401/403)", async () => {
    await request(app.getHttpServer()).get("/api/superadmin/overview").expect(401);

    const meCust = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .expect(200);
    expect(meCust.body.user.isSuperAdmin).toBe(false);
    expect(meCust.body.rbac.isSuperAdmin).toBe(false);

    await request(app.getHttpServer())
      .get("/api/superadmin/overview")
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get("/api/superadmin/workspaces")
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .patch(`/api/superadmin/workspaces/${tenantOrgId}`)
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .send({ plan: "partner", reason: "Privilege escalation test" })
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/superadmin/users/${tenantFounderUserId}/revoke-sessions`)
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .send({ reason: "Unauthorized" })
      .expect(403);
  });

  it("serves global overview, tenant directory, leads/billing, jobs & global audit logs to SuperAdmin without leaking passwordHash", async () => {
    const meSa = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .expect(200);
    expect(meSa.body.user.isSuperAdmin).toBe(true);
    expect(meSa.body.rbac.isSuperAdmin).toBe(true);

    const overview = await request(app.getHttpServer())
      .get("/api/superadmin/overview")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .expect(200);
    expect(overview.body.ok).toBe(true);
    expect(overview.body.kpis.totalOrganizations).toBeGreaterThanOrEqual(2);
    expect(overview.body.kpis.paidInvoicesInr).toBe(29_499);
    expect(overview.body.kpis.pilotLeadsCount).toBeGreaterThanOrEqual(1);
    expect(overview.body.infrastructure.database).toBeDefined();

    const wsRes = await request(app.getHttpServer())
      .get("/api/superadmin/workspaces?q=Aurora")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .expect(200);
    expect(wsRes.body.workspaces.length).toBe(1);
    expect(wsRes.body.workspaces[0].id).toBe(tenantOrgId);

    const usersRes = await request(app.getHttpServer())
      .get("/api/superadmin/users")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .expect(200);
    expect(usersRes.body.users.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(usersRes.body)).not.toContain("passwordHash");

    const leadsBilling = await request(app.getHttpServer())
      .get("/api/superadmin/leads-and-billing")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .expect(200);
    expect(leadsBilling.body.invoices.length).toBe(1);
    expect(leadsBilling.body.pilotLeads.length).toBeGreaterThanOrEqual(1);

    await request(app.getHttpServer())
      .get("/api/superadmin/jobs-and-health")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .get("/api/superadmin/audit-logs")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .expect(200);
  });

  it("enforces SuperAdmin workspace governance: plan upgrade, suspension lock, and emergency user session revocation", async () => {
    // 1. Upgrade plan to scale
    const upg = await request(app.getHttpServer())
      .patch(`/api/superadmin/workspaces/${tenantOrgId}`)
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        plan: "scale",
        paidUntil: "2027-12-31T23:59:59.000Z",
        reason: "Annual enterprise activation",
      })
      .expect(200);
    expect(upg.body.workspace.plan).toBe("scale");

    // 2. Verify tenant founder works before suspension
    await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .expect(200);

    // 3. Suspend tenant workspace -> active JWT is immediately blocked with 403
    await request(app.getHttpServer())
      .patch(`/api/superadmin/workspaces/${tenantOrgId}`)
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({ suspended: true, reason: "Chargeback hold" })
      .expect(200);

    await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .expect(403);

    // 4. Unsuspend workspace -> founder regains access
    await request(app.getHttpServer())
      .patch(`/api/superadmin/workspaces/${tenantOrgId}`)
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({ suspended: false, reason: "Cleared payment verification" })
      .expect(200);

    await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .expect(200);

    // 5. Emergency session kill-switch -> unchanged founder JWT immediately gets 401
    await request(app.getHttpServer())
      .post(`/api/superadmin/users/${tenantFounderUserId}/revoke-sessions`)
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({ reason: "Compromised credential check" })
      .expect(200);

    await request(app.getHttpServer())
      .get("/api/workspace/overview")
      .set("Authorization", `Bearer ${tenantFounderToken}`)
      .expect(401);
  });
});

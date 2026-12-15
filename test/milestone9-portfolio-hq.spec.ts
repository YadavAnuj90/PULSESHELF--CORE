import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m9-"));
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

function binaryParser(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  res: any,
  cb: (err: Error | null, data: Buffer) => void
) {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
  res.on("error", (err: Error) => cb(err, Buffer.alloc(0)));
}

describe("PulseShelf Deep Milestone 9 — Multi-Brand Agency Portfolio HQ & White-Label Client PDF", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let agencyFounderToken = "";
  let brand1Id = "";
  let brand2Id = "";
  let opsTokenBrand1 = "";
  let outsiderToken = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    db = app.get(DatabaseService);

    // 1. Signup Agency/Partner founder (brand 1)
    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Milestone9 Partner",
        email: "m9partner@growthops.in",
        password: "Password123!",
        role: "agency",
        brandName: "Alpha Snack Co",
      })
      .expect(201);

    agencyFounderToken = signup.body.token;
    brand1Id = signup.body.activeOrganization.id;

    // Load starter sandbox on Alpha Snack Co
    await request(app.getHttpServer())
      .post("/api/workspace/sandbox")
      .set("Authorization", `Bearer ${agencyFounderToken}`)
      .send({ action: "load" })
      .expect(200);

    // Invite Ops member to Brand 1 to verify COGS / Tax masking on Portfolio + PDF
    const inv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${agencyFounderToken}`)
      .send({ email: "m9ops@growthops.in", role: "ops" })
      .expect(201);
    const acc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: inv.body.invite.token,
        name: "M9 Ops",
        password: "Password123!",
      })
      .expect(201);
    opsTokenBrand1 = acc.body.token;

    // 2. Create Brand 2 in LIVE mode and add 1 OOS dark-store + 1 recovered claim
    const org2Res = await request(app.getHttpServer())
      .post("/api/workspace/organizations")
      .set("Authorization", `Bearer ${agencyFounderToken}`)
      .send({ name: "Beta Beverages India" })
      .expect(201);
    brand2Id = org2Res.body.organization.id;

    const now = new Date().toISOString();
    await db.insertOne("reconciliations", {
      id: "rec_m9_won",
      organizationId: brand2Id,
      batchId: "bch_m9",
      sourceRowNumber: 1,
      platform: "Zepto",
      poNumber: "ZP-PO-901",
      sku: "Sparkling Lime Water",
      internalSku: "BETA-LIME-01",
      model: "OUTRIGHT",
      issueType: "GRN Short Receipt",
      poQty: 100,
      invoicedQty: 100,
      grnAcceptedQty: 80,
      expectedPayoutInr: 40000,
      actualPayoutInr: 32000,
      amountInr: 8000,
      deadlineHours: 12,
      parserVersion: "zepto_v2",
      status: "RECOVERED",
      recoveredAmountInr: 8000,
      createdAt: now,
    });

    await db.insertOne("darkStoreStocks", {
      id: "ds_m9_oos",
      organizationId: brand2Id,
      platform: "Blinkit",
      city: "Mumbai",
      darkStoreCode: "BL-MUM-ANDHERI",
      internalSku: "BETA-LIME-01",
      onHandUnits: 0,
      dailyRunRate: 15,
      safetyStockDays: 4,
      dailyAdSpendInr: 2200,
      lastSyncedAt: now,
      createdAt: now,
    });

    // 3. Separate tenant outsider
    const outsiderSignup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Outsider CEO",
        email: "outsider@m9.in",
        password: "Password123!",
        role: "brand",
        brandName: "Unrelated Brand",
      })
      .expect(201);
    outsiderToken = outsiderSignup.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Aggregates cross-brand Portfolio metrics, ad-waste bleed, tax compliance & urgent queue", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/workspace/portfolio")
      .set("Authorization", `Bearer ${agencyFounderToken}`)
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.totalBrands).toBe(2);
    expect(res.body.totalRecoveredInr).toBe(8000);
    expect(res.body.totalDailyAdWasteInr).toBeGreaterThanOrEqual(2200);
    expect(Array.isArray(res.body.crossBrandUrgentQueue)).toBe(true);
    expect(
      res.body.crossBrandUrgentQueue.some(
        (q: { kind: string; brandId: string }) =>
          q.kind === "DARK_STORE_OOS" && q.brandId === brand2Id
      )
    ).toBe(true);

    const b1 = res.body.brands.find((b: { id: string }) => b.id === brand1Id);
    const b2 = res.body.brands.find((b: { id: string }) => b.id === brand2Id);
    expect(b1.healthScorePct).toBeGreaterThan(0);
    expect(b1.unclaimedTaxCashInr).not.toBeNull();
    expect(b2.winRatePct).toBe(100);
    expect(b2.dailyAdWasteInr).toBe(2200);
  });

  it("2. Generates White-Label Client Executive PDF Pack & enforces cross-tenant + role isolation", async () => {
    const pdfRes = await request(app.getHttpServer())
      .get(`/api/workspace/portfolio/${brand1Id}/executive-pdf?agencyName=Zenith%20Growth%20Partners`)
      .set("Authorization", `Bearer ${agencyFounderToken}`)
      .parse(binaryParser)
      .buffer(true)
      .expect(200);

    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    expect(pdfRes.headers["content-disposition"]).toContain(
      "PulseShelf_Client_Executive_"
    );
    const buf = pdfRes.body as Buffer;
    expect(buf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(buf.length).toBeGreaterThan(1000);

    // Ops user in Brand 1 sees masked COGS & null tax/drift metrics in Portfolio, and still cannot access Brand 2
    const opsPort = await request(app.getHttpServer())
      .get("/api/workspace/portfolio")
      .set("Authorization", `Bearer ${opsTokenBrand1}`)
      .expect(200);
    expect(opsPort.body.totalBrands).toBe(1);
    expect(opsPort.body.totalTaxGapInr).toBeNull();
    expect(opsPort.body.brands[0].canViewCogs).toBe(false);
    expect(opsPort.body.brands[0].commissionOverchargeInr).toBeNull();

    // Cross-tenant outsider gets 403 when attempting to export Alpha Snack Co's Executive PDF
    await request(app.getHttpServer())
      .get(`/api/workspace/portfolio/${brand1Id}/executive-pdf`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .expect(403);
  });
});

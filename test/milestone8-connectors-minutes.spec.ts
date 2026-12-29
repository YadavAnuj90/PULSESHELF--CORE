import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m8-"));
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
import { decryptSecret } from "../src/common/utils/crypto.util";
import { DatabaseService } from "../src/database/database.service";
import { MINUTES_ADAPTER } from "../src/modules/ingestion/parsers/adapters/minutes.adapter";

describe("PulseShelf Deep Milestone 8 — Zero-Touch Zoho/Tally Push, Minutes Adapter & OMS Catalog Sync", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let caToken = "";
  let opsToken = "";
  let orgId = "";
  let zohoConnId = "";
  let tallyConnId = "";
  let unicommerceConnId = "";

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
        name: "M8 Founder",
        email: "m8founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Milestone8 Enterprise",
      })
      .expect(201);

    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    const inviteAccept = async (
      email: string,
      role: "ca" | "ops",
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
          password: "Password123!",
        })
        .expect(201);
      return acc.body.token as string;
    };

    caToken = await inviteAccept("m8ca@nutripulse.in", "ca", "M8 CA");
    opsToken = await inviteAccept("m8ops@nutripulse.in", "ops", "M8 Ops");

    const now = new Date().toISOString();
    await db.insertOne("skus", {
      id: "sku_m8_1",
      organizationId: orgId,
      internalSku: "NP-M8-WHEY",
      title: "Plant Protein Blend 500g",
      mrp: 1199,
      baseCogs: 320,
      hsnCode: "21069099",
      gstSlab: 18,
      shelfLifeDays: 365,
      supplyModel: "OUTRIGHT",
      platformMappings: [{ platform: "Minutes", platformSkuId: "FM-1001" }],
      createdAt: now,
      updatedAt: now,
    });

    await db.insertOne("payoutRecords", {
      id: "pay_m8_1",
      organizationId: orgId,
      batchId: "bch_m8",
      platform: "Minutes",
      poNumber: "FM-PO-88210",
      internalSku: "NP-M8-WHEY",
      grossSalesInr: 118000,
      commissionInr: 17700,
      adSpendInr: 5000,
      netPaidInr: 94700,
      expectedNetInr: 95300,
      payoutDate: "2026-12-08",
      createdAt: now,
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Uses dedicated Flipkart Minutes adapter & extracts HSN/GST slab from PDF debit notes", async () => {
    const samplePdfText = [
      "Flipkart Minutes Settlement & Debit Note Advice",
      "FM-PO-88210 DN-FM-4412 FM-1001 40 units HSN: 21069099 18% GST Short Receipt INR 14,500.00",
    ].join("\n");

    const lines = MINUTES_ADAPTER.extractPdfLines("minutes_dn.pdf", samplePdfText);
    expect(MINUTES_ADAPTER.adapterVersion).toBe("minutes_adapter_v2.2");
    expect(lines.length).toBe(1);
    expect(lines[0].poNumber).toBe("FM-PO-88210");
    expect(lines[0].debitNoteNumber).toBe("DN-FM-4412");
    expect(lines[0].hsnCode).toBe("21069099");
    expect(lines[0].gstSlabPct).toBe("18");
    expect(lines[0].varianceInr).toBe("14500");

    // Verify Minutes CSV preview picks up minutes_adapter_v2.2
    const csv = "Flipkart PO ID,FSN,Product Title,Received Qty,Claim Amt\nFM-PO-88210,FM-1001,Plant Protein Blend,35,14500";
    const previewRes = await request(app.getHttpServer())
      .post("/api/imports/preview")
      .set("Authorization", `Bearer ${opsToken}`)
      .attach("file", Buffer.from(csv, "utf8"), "minutes_grn.csv")
      .field("platform", "Minutes")
      .field("docType", "DEBIT_NOTE")
      .expect(201);

    expect(previewRes.body.adapterVersion).toBe("minutes_adapter_v2.2");
  });

  it("2. Encrypts ERP/OMS secrets via AES-256-GCM and enforces RBAC on connector creation", async () => {
    const rawZohoSecret = "1000.zoho_secret_token_9876543210";
    const createZoho = await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        provider: "ZOHO_BOOKS",
        label: "Zoho Books India Prod",
        endpointUrl: "https://www.zohoapis.in/books/v3/journals",
        externalOrgId: "60045678",
        secretToken: rawZohoSecret,
      })
      .expect(201);

    zohoConnId = createZoho.body.connection.id;
    expect(createZoho.body.connection.maskedSecret).toBe("••••3210");
    expect(createZoho.body.connection.encryptedConfig).toBeUndefined();

    // Verify encrypted at rest in DB using independent KMS v2 key ID envelope
    const dbRec = await db.findOne("erpConnections", { id: zohoConnId });
    expect(dbRec?.encryptedConfig.startsWith("kms-v2:")).toBe(true);
    expect(dbRec?.encryptedConfig).not.toContain(rawZohoSecret);
    const decrypted = JSON.parse(decryptSecret(dbRec!.encryptedConfig)) as {
      secretToken: string;
    };
    expect(decrypted.secretToken).toBe(rawZohoSecret);

    // CA cannot create connectors (Founder only), then Founder creates TallyPrime bridge
    await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        provider: "TALLY_PRIME",
        label: "CA Blocked Tally",
        endpointUrl: "https://tally.example.org",
        secretToken: "tally-bridge-key-01",
      })
      .expect(403);

    // TallyPrime & Unicommerce connectors (created by Founder)
    const createTally = await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        provider: "TALLY_PRIME",
        label: "TallyPrime Local Gateway",
        endpointUrl: "https://tally.example.org",
        secretToken: "tally-bridge-key-01",
      })
      .expect(201);
    tallyConnId = createTally.body.connection.id;

    const createOms = await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        provider: "UNICOMMERCE",
        label: "Unicommerce Warehouse OMS",
        endpointUrl: "https://demo.unicommerce.com",
        secretToken: "uni-bearer-xyz99",
      })
      .expect(201);
    unicommerceConnId = createOms.body.connection.id;

    // Ops must get 403 when trying to create or push ERP accounting connectors
    await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        provider: "ZOHO_BOOKS",
        label: "Unauthorized",
        secretToken: "abcd1234",
      })
      .expect(403);
  });

  it("3. Pushes balanced multi-slab GST vouchers to Zoho Books & TallyPrime connectors", async () => {
    const zohoPush = await request(app.getHttpServer())
      .post(`/api/connectors/${zohoConnId}/push-vouchers`)
      .set("Authorization", `Bearer ${caToken}`)
      .send({ voucherMode: "SETTLEMENT_JOURNAL", livePush: false })
      .expect(200);

    expect(zohoPush.body.ok).toBe(true);
    expect(zohoPush.body.syncLog.provider).toBe("ZOHO_BOOKS");
    expect(zohoPush.body.syncLog.recordsAffected).toBeGreaterThanOrEqual(5);
    expect(Array.isArray(zohoPush.body.payloadPreview.line_items)).toBe(true);

    const tallyPush = await request(app.getHttpServer())
      .post(`/api/connectors/${tallyConnId}/push-vouchers`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ voucherMode: "SETTLEMENT_JOURNAL", livePush: false })
      .expect(200);

    expect(tallyPush.body.ok).toBe(true);
    expect(tallyPush.body.syncLog.provider).toBe("TALLY_PRIME");
    expect(tallyPush.body.payloadPreview.byteLength).toBeGreaterThan(200);
  });

  it("4. Pulls OMS SKU catalog into SKU Master & logs encrypted sync telemetry", async () => {
    const syncRes = await request(app.getHttpServer())
      .post(`/api/connectors/${unicommerceConnId}/sync-catalog`)
      .set("Authorization", `Bearer ${opsToken}`)
      .send({
        catalogRows: [
          {
            internalSku: "UNI-ISO-1KG",
            title: "Isolate Clear Whey 1kg",
            mrp: 2499,
            baseCogs: 820,
            hsnCode: "21069099",
            gstSlab: 18,
            shelfLifeDays: 365,
            supplyModel: "OUTRIGHT",
          },
        ],
      })
      .expect(200);

    expect(syncRes.body.ok).toBe(true);
    expect(syncRes.body.createdCount).toBe(1);
    expect(syncRes.body.canViewCogs).toBe(false);

    const listConn = await request(app.getHttpServer())
      .get("/api/connectors")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(listConn.body.connections.length).toBe(3);
    expect(listConn.body.syncLogs.length).toBe(3);
  });
});

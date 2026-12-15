import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import JSZip from "jszip";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m13-"));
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

describe("PulseShelf Deep Milestone 13 — POD/Video Proof Bundling, Gmail/Outlook Auto-Pull & Live Pin-Code Telemetry", () => {
  let app: INestApplication;
  let founderToken = "";
  let founderBToken = "";
  let buyerToken = "";
  let claimId = "";
  let gmailConnId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    const signupA = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "M13 Founder",
        email: "m13founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "M13 QComm Brand",
      })
      .expect(201);
    founderToken = signupA.body.token;

    const signupB = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "M13 OrgB",
        email: "m13orgb@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "M13 Isolated Brand B",
      })
      .expect(201);
    founderBToken = signupB.body.token;

    const inv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "m13buyer@nutripulse.in", role: "agency_buyer" })
      .expect(201);
    const acc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: inv.body.invite.token,
        name: "M13 Buyer",
        password: "Password123!",
      })
      .expect(201);
    buyerToken = acc.body.token;

    // Upload a GRN shortfall to generate a claim for Moat 1 testing
    const grnCsv = [
      "PO Number,Internal SKU,Product Description,PO Qty,Invoiced Qty,GRN Accepted Qty,Variance INR",
      "BL-PO-88901,NP-BAR-PRO60,Protein Crunch Bar 60g,200,200,160,19200",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", Buffer.from(grnCsv, "utf8"), {
        filename: "m13_grn.csv",
        contentType: "text/csv",
      })
      .expect(201);

    const reconRes = await request(app.getHttpServer())
      .get("/api/reconciliation")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    claimId = reconRes.body.items[0].id;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Attaches POD Scan binary + Packing Video URL and auto-bundles both into Proof Pack ZIP & .EML", async () => {
    // Restricted agency_buyer cannot attach evidence
    await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimId}/evidence-files`)
      .set("Authorization", `Bearer ${buyerToken}`)
      .field("kind", "PACKING_VIDEO")
      .field("label", "Unauthorized video")
      .field("videoUrl", "https://drive.google.com/file/d/unauth")
      .expect(403);

    // Org B cannot attach to Org A's claim
    await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimId}/evidence-files`)
      .set("Authorization", `Bearer ${founderBToken}`)
      .field("kind", "PACKING_VIDEO")
      .field("label", "Cross tenant")
      .field("videoUrl", "https://drive.google.com/file/d/cross")
      .expect(404);

    // Attach Signed POD PNG
    const podBytes = Buffer.from("FAKE_PNG_POD_STAMPED_BYTES_88901", "utf8");
    const podRes = await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimId}/evidence-files`)
      .set("Authorization", `Bearer ${founderToken}`)
      .field("kind", "POD_SCAN")
      .field("label", "Stamped Blinkit Dark-Store POD")
      .attach("file", podBytes, {
        filename: "pod_bl_88901.png",
        contentType: "image/png",
      })
      .expect(201);

    expect(podRes.body.ok).toBe(true);
    expect(podRes.body.attachment.sha256).toHaveLength(64);

    // Attach Packing Video Link
    const vidRes = await request(app.getHttpServer())
      .post(`/api/reconciliation/${claimId}/evidence-files`)
      .set("Authorization", `Bearer ${founderToken}`)
      .field("kind", "PACKING_VIDEO")
      .field("label", "Bhiwandi Packing Station CCTV")
      .field("videoUrl", "https://drive.google.com/file/d/cctv-pack-88901")
      .expect(201);

    expect(vidRes.body.item.evidenceAttachments).toHaveLength(2);

    // Verify Proof Pack ZIP bundles both the POD scan & Packing Video Links text file
    const zipRes = await request(app.getHttpServer())
      .get(`/api/reconciliation/${claimId}/evidence-zip`)
      .set("Authorization", `Bearer ${founderToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    const zip = await JSZip.loadAsync(zipRes.body as Buffer);
    const names = Object.keys(zip.files);
    expect(names.some((n) => n.startsWith("proof_attachments/01_POD_SCAN_"))).toBe(true);
    expect(names).toContain("05_Packing_Video_Proof_Links.txt");
    const videoTxt = await zip.file("05_Packing_Video_Proof_Links.txt")!.async("string");
    expect(videoTxt).toContain("https://drive.google.com/file/d/cctv-pack-88901");

    // Verify .EML cites both POD file and video URL
    const emlRes = await request(app.getHttpServer())
      .get(`/api/reconciliation/${claimId}/claim-eml`)
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(emlRes.text).toContain("Stamped Blinkit Dark-Store POD");
    expect(emlRes.text).toContain("https://drive.google.com/file/d/cctv-pack-88901");
  });

  it("2. Generates Gmail/Outlook OAuth URLs, connects Ops Gmail, and auto-pulls portal statements into R2 Vault", async () => {
    const oauthGmail = await request(app.getHttpServer())
      .get("/api/connectors/oauth/url?provider=GMAIL_INBOX")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(oauthGmail.body.oauthUrl).toContain("accounts.google.com/o/oauth2/v2/auth");
    expect(oauthGmail.body.defaultSenderFilters).toContain("blinkit.com");

    const oauthOutlook = await request(app.getHttpServer())
      .get("/api/connectors/oauth/url?provider=OUTLOOK_INBOX")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(oauthOutlook.body.oauthUrl).toContain("login.microsoftonline.com");

    const connRes = await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        provider: "GMAIL_INBOX",
        label: "ops@nutripulse.in",
        secretToken: "oauth_sandbox_gmail_token_9981",
        syncIntervalMinutes: 60,
      })
      .expect(201);
    gmailConnId = connRes.body.connection.id;

    const syncRes = await request(app.getHttpServer())
      .post(`/api/connectors/${gmailConnId}/sync-inbox`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ livePull: false })
      .expect(200);

    expect(syncRes.body.ok).toBe(true);
    expect(syncRes.body.ingestedCount).toBe(2);
    expect(syncRes.body.syncLog.syncType).toBe("INBOX_PULL");

    // Verify pulled batches landed in Imports & R2 Vault
    const importsRes = await request(app.getHttpServer())
      .get("/api/imports")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(importsRes.body.batches.length).toBeGreaterThanOrEqual(3);
  });

  it("3. Registers PIN-code monitors, polls availability, auto-feeds Dark-Store Stockout Radar & Ad-Waste Circuit Breaker, and isolates tenants", async () => {
    const mon1 = await request(app.getHttpServer())
      .post("/api/simulator/pincode-monitors")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Blinkit",
        city: "Mumbai",
        pinCode: "400053",
        internalSku: "NP-BAR-PRO60",
        dailyRunRate: 25,
        dailyAdSpendInr: 2500,
      })
      .expect(201);
    const mon1Id = mon1.body.monitor.id;

    const mon2 = await request(app.getHttpServer())
      .post("/api/simulator/pincode-monitors")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        platform: "Zepto",
        city: "Bengaluru",
        pinCode: "560038",
        internalSku: "NP-CB-250ML",
        dailyRunRate: 18,
        dailyAdSpendInr: 1200,
      })
      .expect(201);
    const mon2Id = mon2.body.monitor.id;

    // Poll with explicit OOS on Mumbai 400053 and IN_STOCK on Bengaluru 560038
    const pollRes = await request(app.getHttpServer())
      .post("/api/simulator/pincode-monitors/poll")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        liveProbe: false,
        overrides: [
          { monitorId: mon1Id, status: "OOS", onHandEstimate: 0, etaMinutes: 0 },
          { monitorId: mon2Id, status: "IN_STOCK", onHandEstimate: 180, etaMinutes: 10 },
        ],
      })
      .expect(201);

    expect(pollRes.body.ok).toBe(true);
    expect(pollRes.body.polledCount).toBe(2);
    expect(pollRes.body.oosDetected).toBe(1);
    expect(pollRes.body.darkStoreSummary.circuitBreakerTrippedCount).toBeGreaterThanOrEqual(1);
    expect(pollRes.body.darkStoreSummary.totalDailyAdWasteInr).toBeGreaterThanOrEqual(2500);

    // Tenant B sees zero PIN monitors
    const orgBRes = await request(app.getHttpServer())
      .get("/api/simulator/pincode-monitors")
      .set("Authorization", `Bearer ${founderBToken}`)
      .expect(200);
    expect(orgBRes.body.monitors).toHaveLength(0);
  });
});

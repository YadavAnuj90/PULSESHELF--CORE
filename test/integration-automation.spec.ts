import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
const root = mkdtempSync(join(tmpdir(), "ps-core-"));
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
});
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { AutomationService } from "../src/modules/connectors/automation.service";
import { PortalParserService } from "../src/modules/ingestion/parsers/portal-parser.service";
import { classify, senderPlatform } from "../src/modules/connectors/documents";
import { Workbook } from "exceljs";
describe("Plan 02 automation", () => {
  let app: INestApplication, db: DatabaseService, auth: string, org: string;
  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    configureApp(app, { authRateLimitMax: 100, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);
    const res = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Finance QA",
        brandName: "Automation QA",
        role: "brand",
        email: "automate@test.in",
        password: "Password123!",
      })
      .expect(201);
    auth = "Bearer " + res.body.token;
    org = res.body.activeOrganization.id;
    expect(db.driverInfo.activeDriver).toBe(process.env.PS_TEST_REPLICA ? "mongodb" : "json");
  }, 120000);
  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const get = (path: string) =>
    request(app.getHttpServer())
      .get("/api/" + path)
      .set("Authorization", auth);
  const post = (path: string) =>
    request(app.getHttpServer())
      .post("/api/" + path)
      .set("Authorization", auth);

  const feed = "https://partner.example/files";
  const csv = Buffer.from(
    "poNumber,internalSku,skuTitle,poQty,expectedPayoutInr\nPO-221,SKU-A,Test,10,1000.50",
  ).toString("base64");
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
  const connect = async (provider: string, endpointUrl = feed) =>
    (
      await post("connectors")
        .send({ provider, label: provider, endpointUrl, secretToken: "example12345" })
        .expect(201)
    ).body.connection.id;
  const run = (id: string, days?: number) => post("connectors/" + id + "/run").send({ days });
  beforeEach(() => {
    process.env.CONNECTOR_ENDPOINTS = feed;
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it("rejects ambiguous reports and impostor domains", () => {
    expect(senderPlatform("ops@blinkit.com.example")).toBeUndefined();
    expect(senderPlatform("Ops <ops@finance.bigbasket.com>")).toBe("BigBasket");
    expect(() => classify("po-grn.csv", "")).toThrow();
  });
  it("retains a failed window and retries scheduled reports once across competing workers", async () => {
    const id = await connect("MINUTES");
    const mock = jest.spyOn(global, "fetch").mockImplementation(async () => json({}, 401));
    await run(id, 30).expect(503);
    const first = new URL(String(mock.mock.calls[0][0])).searchParams.get("from");
    await post("connectors/" + id + "/schedule")
      .send({ enabled: true, minutes: 60, expectedReports: ["PO", "GRN"] })
      .expect(200);
    mock.mockImplementation(async () =>
      json({ files: [{ name: "po.csv", docType: "PO", contentBase64: csv }] }),
    );
    const worker = app.get(AutomationService);
    await Promise.all([worker.tick(), worker.tick()]);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(new URL(String(mock.mock.calls[1][0])).searchParams.get("from")).toBe(first);
    const state = (await get("connectors")).body;
    expect(state.connections[0].lastError).toBe("");
    expect(state.syncLogs[0].payloadSummary.missing).toEqual(["GRN"]);
    expect(JSON.stringify(state)).not.toContain("example12345");
    expect((await run(id).expect(200)).body.duplicates).toBe(1);
    expect(
      await db.findMany("importBatches", { organizationId: org, platform: "Minutes" }),
    ).toHaveLength(1);
  });
  it("prevents overlapping pulls and rejects non-approved feeds", async () => {
    const id = await connect("BLINKIT", "https://unapproved.example/");
    const mock = jest.spyOn(global, "fetch").mockImplementation(async () => json({ files: [] }));
    await run(id).expect(503);
    expect(mock).not.toHaveBeenCalled();
    await connect("BLINKIT");
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      ready = new Promise<void>((r) => (started = r));
    mock.mockImplementation(async () => {
      started();
      await gate;
      return json({ files: [] });
    });
    const first = run(id).then((r) => r.status);
    await ready;
    try {
      await run(id).expect(409);
    } finally {
      release();
    }
    expect(await first).toBe(200);
  });
  it.each(["GMAIL_INBOX", "OUTLOOK_INBOX"])(
    "consumes %s OAuth state once, refreshes and imports authenticated attachments",
    async (provider) => {
      const google = provider === "GMAIL_INBOX",
        key = google ? "GOOGLE" : "MICROSOFT";
      process.env[key + "_OAUTH_CLIENT_ID"] = "app";
      process.env[key + "_OAUTH_CLIENT_SECRET"] = "example";
      const authResult = {
        name: "Authentication-Results",
        value: "mx.google.com; dmarc=pass header.from=blinkit.com",
      };
      const mock = jest.spyOn(global, "fetch").mockImplementation(async (input, opts) => {
        const u = String(input);
        if (u.endsWith("/token"))
          return json({
            access_token: "example-access",
            refresh_token: "example-refresh",
            expires_in: String(opts?.body).includes("grant_type=refresh_token") ? 3600 : 1,
          });
        if (u.includes("/attachments"))
          return json(google ? { data: csv } : { value: [{ name: "po.csv", contentBytes: csv }] });
        if (u.includes("format=full"))
          return json({
            payload: {
              headers: [{ name: "From", value: "ops@blinkit.com" }, authResult],
              parts: [{ filename: "po.csv", body: { attachmentId: "att" } }],
            },
          });
        return json(
          google
            ? { messages: [{ id: "id" }] }
            : {
                value: [
                  {
                    id: "id",
                    from: { emailAddress: { address: "ops@blinkit.com" } },
                    internetMessageHeaders: [authResult],
                  },
                ],
              },
        );
      });
      const info = (await get("connectors/oauth/url?provider=" + provider).expect(200)).body;
      const state = new URL(info.oauthUrl).searchParams.get("state");
      const claim = () => post("connectors/oauth/exchange").send({ state, code: "code" });
      const result = await claim().expect(200);
      expect(JSON.stringify(result.body)).not.toContain("example-refresh");
      await claim().expect(400);
      await run(result.body.connection.id).expect(200);
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/token"))).toHaveLength(2);
      authResult.value = "dmarc=fail header.from=blinkit.com";
      await run(result.body.connection.id).expect(503);
    },
  );
  it("combines only compatible sheets", async () => {
    const parser = app.get(PortalParserService),
      book = new Workbook();
    for (const n of ["A", "B"])
      book.addWorksheet(n).addRows([
        ["PO", "Qty"],
        [n, 2],
      ]);
    const bytes = async () => Buffer.from(await book.xlsx.writeBuffer());
    expect((await parser.parseRawBuffer("sample.xlsx", await bytes(), "*")).rows).toHaveLength(2);
    await expect(parser.parseRawBuffer("sample.xlsx", await bytes(), "missing")).rejects.toThrow();
    book.getWorksheet("B")!.getCell("A1").value = "SKU";
    await expect(parser.parseRawBuffer("sample.xlsx", await bytes(), "*")).rejects.toThrow();
  });

  it("rolls back unmapped catalog changes and preserves verified accounting fields on a paginated Shopify pull", async () => {
    const now = new Date().toISOString();
    await db.insertOne("skus", {
      id: "sku-qa",
      organizationId: org,
      internalSku: "SKU-A",
      title: "QA",
      baseCogs: 21.01,
      mrp: 55,
      gstSlab: 5,
      shelfLifeDays: 45,
      hsnCode: "12345678",
      platformMappings: [],
      supplyModel: "OUTRIGHT",
      createdAt: now,
      updatedAt: now,
    });
    const sku = () => db.findOne("skus", { id: "sku-qa" });
    const erp = await connect("ERPNEXT");
    const mock = jest.spyOn(global, "fetch").mockImplementation(async () =>
      json({
        rows: [
          { internalSku: "SKU-A", title: "QA title", mrp: 89 },
          { internalSku: "unmapped", title: "Unknown", mrp: 2 },
        ],
      }),
    );
    await run(erp).expect(503);
    expect((await sku())?.mrp).toBe(55);
    const shop = await connect("SHOPIFY", "https://qa.myshopify.com");
    mock.mockImplementation(async (url, opts) => {
      expect(String(url)).toContain("graphql.json");
      const after = JSON.parse(String(opts?.body)).variables.after;
      return json({
        data: {
          shop: { currencyCode: "INR" },
          productVariants: {
            nodes: after
              ? [{ sku: "sku-a", displayName: "New title", compareAtPrice: "68.95" }]
              : [],
            pageInfo: { hasNextPage: !after, endCursor: "second" },
          },
        },
      });
    });
    await run(shop).expect(200);
    expect(await sku()).toMatchObject({
      mrp: 68.95,
      baseCogs: 21.01,
      gstSlab: 5,
      title: "New title",
    });
  });
  it("records an unconfirmed Tally posting and prevents repeat submission", async () => {
    await post("imports/upload")
      .send({
        platform: "Minutes",
        docType: "PAYOUT",
        fileName: "payout.csv",
        content:
          "poNumber,internalSku,expectedPayoutInr,actualPayoutInr\nPO-342,SKU-A,120.50,110.25",
      })
      .expect(201);
    const id = await connect("TALLY_PRIME");
    const mock = jest.spyOn(global, "fetch").mockResolvedValue(new Response("<ERRORS>1</ERRORS>"));
    const push = () => post("connectors/" + id + "/push-vouchers").send({ livePush: true });
    await push().expect(400);
    await push().expect(400);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(await db.findOne("erpSyncLogs", { connectionId: id })).toMatchObject({
      status: "FAILED",
    });
  });
  it("extracts precise OCR amounts without synthetic quantities", async () => {
    process.env.OCR_ENDPOINT = "https://ocr.example/read";
    process.env.OCR_TOKEN = "test";
    const mock = jest
      .spyOn(global, "fetch")
      .mockImplementation(async () =>
        json({ text: "BL-PO-88412 BL-104921 RTV Deduction INR 425.29" }),
      );
    const parser = app.get(PortalParserService);
    const table = await parser.parseRawBuffer("scanned.pdf", Buffer.from("%PDF-1.4 %%EOF"));
    expect(table.rows[0]).toMatchObject({ poQty: "", varianceInr: "425.29" });
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it("imports both BigBasket reports through the signed gateway handler", async () => {
    const tenant = await db.findOne("organizations", { id: org });
    const files = ["PO", "GRN"].map((name) => ({
      name: name + ".csv",
      contentBase64:
        name === "PO"
          ? csv
          : Buffer.from("poNumber,internalSku,grnAcceptedQty\nPO-221,SKU-A,10").toString("base64"),
    }));
    const payload = {
      to: tenant!.ingestEmail,
      from: "ops@bigbasket.com",
      subject: "Reports",
      attachments: files.map((f) => ({
        name: f.name,
        contentType: "text/csv",
        contentBase64: f.contentBase64,
      })),
    };
    const sig = createHmac("sha256", "ps-test-key").update(JSON.stringify(payload)).digest("hex");
    const response = await request(app.getHttpServer())
      .post("/api/webhooks/inbound-email")
      .set("x-pulseshelf-signature", sig)
      .send(payload)
      .expect(201);
    expect(response.body.batches.map((b: { docType: string }) => b.docType)).toEqual(["PO", "GRN"]);
  });
});

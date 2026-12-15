import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-swagger-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { setupSwagger } from "../src/swagger.setup";

describe("Swagger / OpenAPI 3.0 Pinpoint Spec Verification", () => {
  let app: INestApplication;
  let openApiDoc: Record<string, any>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    openApiDoc = setupSwagger(app) as unknown as Record<string, any>;
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("serves Swagger UI HTML at /api/docs and OpenAPI JSON at /api/docs-json", async () => {
    const htmlRes = await request(app.getHttpServer()).get("/api/docs/");
    expect([200, 301]).toContain(htmlRes.status);

    const jsonRes = await request(app.getHttpServer()).get("/api/docs-json");
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.body.openapi).toMatch(/^3\.0/);
    expect(jsonRes.body.info.title).toBe("PulseShelf FinOps API");
    expect(jsonRes.body.components.securitySchemes.bearer).toBeDefined();
    expect(jsonRes.body.components.securitySchemes.cookieAuth).toBeDefined();
  });

  it("gives every controller endpoint tags, summary, and sanitized schemas (zero raw JSON-Schema const or $schema keys)", () => {
    const paths = openApiDoc.paths as Record<string, Record<string, any>>;
    const pathKeys = Object.keys(paths);
    expect(pathKeys.length).toBeGreaterThan(75);

    const serialized = JSON.stringify(openApiDoc);
    expect(serialized).not.toContain('"$schema"');
    expect(serialized).not.toContain('"const":');

    for (const [routePath, methods] of Object.entries(paths)) {
      for (const [httpMethod, op] of Object.entries(methods)) {
        if (!["get", "post", "patch", "delete", "put"].includes(httpMethod)) continue;
        if (!Array.isArray(op.tags) || op.tags.length === 0) {
          throw new Error(`Missing tags on ${httpMethod.toUpperCase()} ${routePath}`);
        }
        if (typeof op.summary !== "string" || op.summary.length <= 5) {
          throw new Error(`Missing summary on ${httpMethod.toUpperCase()} ${routePath}`);
        }
        if (op.operationId) {
          expect(op.operationId.length).toBeGreaterThan(2);
        }
        // Assert no empty untyped requestBody on major mutation endpoints
        if (op.requestBody?.content?.["application/json"]) {
          const schema = op.requestBody.content["application/json"].schema;
          expect(schema).toBeDefined();
          expect(
            Boolean(schema.properties) ||
              Boolean(schema.oneOf) ||
              Boolean(schema.anyOf) ||
              Boolean(schema.allOf) ||
              schema.type === "object",
          ).toBe(true);
        }
        void routePath;
      }
    }
  });

  it("exposes pinpoint Zod constraints on Auth, Reconciliation, Tax, RateCards, and Simulator JSON forms", () => {
    const paths = openApiDoc.paths as Record<string, Record<string, any>>;

    const signupSchema =
      paths["/api/auth/signup"]?.post?.requestBody?.content?.["application/json"]?.schema;
    expect(signupSchema.required).toEqual(expect.arrayContaining(["name", "email", "password", "role"]));
    expect(signupSchema.properties.role.enum).toEqual(["brand", "ca", "agency"]);
    expect(signupSchema.properties.password.minLength).toBe(8);

    const allocSchema =
      paths["/api/reconciliation/{id}/allocations"]?.post?.requestBody?.content?.["application/json"]?.schema;
    expect(allocSchema.properties.entryType.enum).toEqual([
      "CREDIT_NOTE",
      "BANK_UTR",
      "PARTIAL_SETTLEMENT",
      "WRITE_OFF",
    ]);
    expect(allocSchema.properties.amountPaisa.type).toBe("integer");

    const taxFilingsSchema =
      paths["/api/tax/filings"]?.post?.requestBody?.content?.["application/json"]?.schema;
    expect(taxFilingsSchema.properties.defaultFilingType.enum).toEqual([
      "GSTR_2B",
      "GSTR_8",
      "FORM_26AS",
    ]);

    const rateCardSchema =
      paths["/api/rate-cards"]?.post?.requestBody?.content?.["application/json"]?.schema;
    expect(rateCardSchema.properties.platform.enum).toContain("Blinkit");
    expect(rateCardSchema.properties.commissionPct.maximum).toBe(60);

    const batchAllocSchema =
      paths["/api/simulator/batches/{id}/allocate"]?.post?.requestBody?.content?.["application/json"]?.schema;
    expect(batchAllocSchema.required).toContain("qty");
    expect(batchAllocSchema.properties.qty.type).toBe("integer");
  });

  it("exposes multipart/form-data binary file pickers & typed form fields on all upload endpoints", () => {
    const paths = openApiDoc.paths as Record<string, Record<string, any>>;
    const multipartRoutes = [
      "/api/imports/preview",
      "/api/imports/upload",
      "/api/reconciliation/{id}/evidence-files",
      "/api/investigations/source",
      "/api/investigations/extract",
    ];

    for (const route of multipartRoutes) {
      const schema =
        paths[route]?.post?.requestBody?.content?.["multipart/form-data"]?.schema;
      expect(schema).toBeDefined();
      expect(schema.properties.file.format).toBe("binary");
    }

    const previewProps =
      paths["/api/imports/preview"].post.requestBody.content["multipart/form-data"].schema.properties;
    expect(previewProps.platform.enum).toContain("Blinkit");
    expect(previewProps.docType.enum).toContain("DEBIT_NOTE");
  });
});

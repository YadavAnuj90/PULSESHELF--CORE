import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-prelaunch-"));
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
import { maskRestrictedCogsFields } from "../src/common/interceptors/cogs-masking.interceptor";
import { resolveEffectiveRole } from "../src/common/utils/rbac.util";
import { DatabaseService } from "../src/database/database.service";
import type { Organization, User } from "../src/database/database.types";
import { PortalParserService } from "../src/modules/ingestion/parsers/portal-parser.service";

describe("Pre-Launch Bug Fixes — Bug 1 (AGENCY_BUYER COGS Masking) & Bug 2 (Exclusive Column Auto-Mapper)", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let parser: PortalParserService;

  let founderToken = "";
  let caToken = "";
  let opsToken = "";
  let agencyBuyerToken = "";
  let orgId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);
    parser = app.get(PortalParserService);

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Founder Prelaunch",
        email: "founder-pl@pulseshelf.in",
        password: "Password@123",
        role: "brand",
        brandName: "Prelaunch Foods",
      })
      .expect(201);
    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    // Seed SKUs with real COGS values
    await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        internalSku: "NP-MAT-TIN50",
        title: "Matcha Ceremonial Tin 50g",
        mrp: 1299,
        baseCogs: 620,
        hsnCode: "09021010",
        gstSlab: 12,
        shelfLifeDays: 365,
        supplyModel: "SOR",
      })
      .expect(201);

    await request(app.getHttpServer())
      .post("/api/skus")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        internalSku: "NP-BAR-PRO60",
        title: "Protein Crunch Bar 60g",
        mrp: 450,
        baseCogs: 145,
        hsnCode: "18063200",
        gstSlab: 18,
        shelfLifeDays: 180,
        supplyModel: "OUTRIGHT",
      })
      .expect(201);

    const inviteRole = async (
      email: string,
      role: "ca" | "ops" | "agency_buyer",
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
          password: "Password@123",
        })
        .expect(201);
      return acc.body.token as string;
    };

    caToken = await inviteRole("ca-pl@pulseshelf.in", "ca", "CA Seat");
    opsToken = await inviteRole("ops-pl@pulseshelf.in", "ops", "Ops Seat");
    agencyBuyerToken = await inviteRole(
      "buyer-pl@pulseshelf.in",
      "agency_buyer",
      "Agency Buyer Seat"
    );
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  describe("Bug 1 — COGS Masking for AGENCY_BUYER & OPS", () => {
    it("masks baseCogs on GET /api/skus for agency_buyer and ops while preserving for founder & ca", async () => {
      // Founder & CA see real COGS (620, 145)
      for (const token of [founderToken, caToken]) {
        const res = await request(app.getHttpServer())
          .get("/api/skus")
          .set("Authorization", `Bearer ${token}`)
          .expect(200);

        expect(res.body.canViewCogs).toBe(true);
        const matcha = res.body.skus.find(
          (s: { internalSku: string }) => s.internalSku === "NP-MAT-TIN50"
        );
        expect(matcha.baseCogs).toBe(620);
      }

      // AGENCY_BUYER & OPS must NEVER see numeric COGS
      for (const token of [agencyBuyerToken, opsToken]) {
        const res = await request(app.getHttpServer())
          .get("/api/skus")
          .set("Authorization", `Bearer ${token}`)
          .expect(200);

        expect(res.body.canViewCogs).toBe(false);
        for (const s of res.body.skus) {
          expect(s.baseCogs).toBeNull();
          expect(s.cogsMasked).toBe(true);
        }
      }
    });

    it("normalizes uppercase/lowercase AGENCY_BUYER & OPS roles and unwraps Mongoose .toObject() docs", () => {
      const org = {
        id: orgId,
        ownerUserId: "usr_same",
        cogsHiddenForAgency: true,
        members: [],
      } as unknown as Organization;

      expect(
        resolveEffectiveRole(
          { id: "usr_same", role: "AGENCY_BUYER" as unknown as User["role"] } as User,
          org
        )
      ).toBe("agency");
      expect(
        resolveEffectiveRole(
          { id: "usr_same", role: "OPS" as unknown as User["role"] } as User,
          org
        )
      ).toBe("ops");

      // Mongoose document simulation with toObject()
      const fakeMongooseDoc = {
        toObject() {
          return {
            internalSku: "NP-MAT-TIN50",
            mrp: 1299,
            baseCogs: 620,
            unitCogs: 620,
            cogsPaise: 62000,
            landedCost: 650,
            grossMargin: 52.3,
          };
        },
      };

      const masked = maskRestrictedCogsFields({ skus: [fakeMongooseDoc] }, "nullify") as {
        skus: Array<Record<string, unknown>>;
      };
      expect(masked.skus[0].internalSku).toBe("NP-MAT-TIN50");
      expect(masked.skus[0].mrp).toBe(1299);
      expect(masked.skus[0].baseCogs).toBeNull();
      expect(masked.skus[0].unitCogs).toBeNull();
      expect(masked.skus[0].cogsPaise).toBeNull();
      expect(masked.skus[0].landedCost).toBeNull();
      expect(masked.skus[0].grossMargin).toBeNull();
    });
  });

  describe("Bug 2 — Column Auto-Mapper Exclusive Matching & Domain-Collision Guards", () => {
    it("accurately maps the 15-header edge-cases-stress-test.csv without cross-domain or duplicate assignments", () => {
      const headers = [
        "PO Number",
        "Item Code",
        "Product Name",
        "HSN Code",
        "GST Rate",
        "Qty",
        "MRP",
        "Gross Sales",
        "Commission Fee",
        "Shipping Fee",
        "TCS",
        "TDS",
        "Net Payout",
        "UTR Reference",
        "Payout Date",
      ];

      const mapping = parser.suggestColumnMapping(headers, undefined, "Blinkit");

      // Bug 2.1: GRN Accepted Qty must NOT map to "GST Rate" (must stay unmapped)
      expect(mapping.grnAcceptedQty).toBeUndefined();

      // Bug 2.2: Ad / Promo Deduction must NOT map to "Commission Fee" (must stay unmapped)
      expect(mapping.adSpendInr).toBeUndefined();

      // Bug 2.3: Platform Commission maps cleanly to "Commission Fee"
      expect(mapping.commissionInr).toBe("Commission Fee");

      // Core columns map cleanly
      expect(mapping.poNumber).toBe("PO Number");
      expect(mapping.internalSku).toBe("Item Code");
      expect(mapping.skuTitle).toBe("Product Name");
      expect(mapping.expectedPayoutInr).toBe("Gross Sales");
      expect(mapping.actualPayoutInr).toBe("Net Payout");

      // Strict one-to-one exclusivity: zero CSV header assigned to multiple canonical fields
      const assignedHeaders = Object.values(mapping).filter(Boolean);
      expect(new Set(assignedHeaders).size).toBe(assignedHeaders.length);
    });
  });
});

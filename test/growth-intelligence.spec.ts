import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import ExcelJS from "exceljs";
import request from "supertest";

const root = mkdtempSync(join(tmpdir(), "ps-growth1-"));
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-growth1-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
  RESEND_API_KEY: "",
});

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import {
  computeRankDelta,
  computeSearchRankDashboard,
  computePricingDashboard,
} from "../src/modules/growth-intelligence/growth-intelligence.engine";
import {
  computeEffectivePer100Paisa,
  normalizeGrowthPlatform,
} from "../src/modules/growth-intelligence/providers/growth-observation.provider";
import type {
  GrowthKeywordWatchlistRecord,
  GrowthPriceObservationRecord,
  GrowthRankObservationRecord,
} from "../src/database/database.types";

describe("Growth intelligence, advertising and founder overview", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderAuth: string;
  let caAuth: string;
  let opsAuth: string;
  let agencyAuth: string;
  let otherOrgAuth: string;

  const base = "/api/growth";
  const req = (
    method: "get" | "post" | "delete" | "put",
    path: string,
    token = founderAuth,
    body?: object,
  ) => {
    const r = request(app.getHttpServer())[method](path).set("Authorization", token);
    return body ? r.send(body) : r;
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app, { authRateLimitMax: 250, globalRateLimitMax: 2500 });
    await app.init();
    db = app.get(DatabaseService);
    expect(db.driverInfo.activeDriver).toBe(process.env.PS_TEST_REPLICA ? "mongodb" : "json");

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "founder-growth@pulseshelf.in",
        name: "Growth Founder",
        brandName: "NutriPulse",
        password: "Password123!",
      })
      .expect(201);
    founderAuth = "Bearer " + signup.body.token;

    for (const [role, email] of [
      ["ca", "ca-growth@pulseshelf.in"],
      ["ops", "ops-growth@pulseshelf.in"],
      ["agency_buyer", "agency-growth@pulseshelf.in"],
    ] as const) {
      const inv = await req("post", "/api/team/invite", founderAuth, { email, role }).expect(201);
      const accept = await request(app.getHttpServer())
        .post("/api/team/accept")
        .send({ token: inv.body.invite.token, name: `Growth ${role}`, password: "Password123!" })
        .expect(201);
      if (role === "ca") caAuth = "Bearer " + accept.body.token;
      else if (role === "ops") opsAuth = "Bearer " + accept.body.token;
      else agencyAuth = "Bearer " + accept.body.token;
    }

    const other = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        role: "brand",
        email: "other-growth@pulseshelf.in",
        name: "Other Brand Owner",
        brandName: "RivalFoods",
        password: "Password123!",
      })
      .expect(201);
    otherOrgAuth = "Bearer " + other.body.token;
  }, 120000);

  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  describe("Pure Engine Unit Invariants (Integer-Paise & Share-of-Shelf Math)", () => {
    it("normalizes all 5 Indian quick-commerce platforms and computes per-100g/ml integer-paise parity", () => {
      expect(normalizeGrowthPlatform("Blinkit")).toBe("Blinkit");
      expect(normalizeGrowthPlatform("Zepto")).toBe("Zepto");
      expect(normalizeGrowthPlatform("Swiggy Instamart")).toBe("Instamart");
      expect(normalizeGrowthPlatform("BigBasket BB Now")).toBe("BigBasket");
      expect(normalizeGrowthPlatform("Flipkart Minutes")).toBe("Minutes");

      // ₹120.00 (12000 paise) for 60g bar => ₹200.00 (20000 paise) per 100g
      expect(computeEffectivePer100Paisa(12000, 60, "g")).toBe(20000);
      // ₹599.00 (59900 paise) for 30ml serum => 199667 paise per 100ml
      expect(computeEffectivePer100Paisa(59900, 30, "ml")).toBe(199667);
    });

    it("computes Top-10/Top-20 Share of Shelf vs. top 5 competitors, 7d/14d/30d rank deltas, and Fold-1 drop triggers", () => {
      expect(computeRankDelta(7, 2)).toBe(-5); // dropped 5 spots
      expect(computeRankDelta(3, 9)).toBe(6); // climbed 6 spots
      expect(computeRankDelta(null, 5)).toBe(-16); // fell out of Top 20 (21)
      expect(computeRankDelta(null, null)).toBeNull();

      const watch: GrowthKeywordWatchlistRecord = {
        id: "gkw_unit_1",
        organizationId: "org_u1",
        keyword: "protein bar",
        normalizedKeyword: "protein bar",
        niche: "snacks",
        targetPlatforms: ["Blinkit"],
        targetCities: ["Mumbai"],
        targetPinCodes: ["400053"],
        heroSkus: ["NP-PBAR-60"],
        competitorBrands: [
          "WholeTruth",
          "YogaBar",
          "RiteBite",
          "MuscleBlaze",
          "Phab",
          "ExtraSixth",
        ],
        fold1Cutoff: 6,
        rankDropThreshold: 3,
        estimatedDailyOrdersAtRank1: 30,
        heroUnitPricePaisa: 12000,
        active: true,
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
      };

      const mkObs = (
        id: string,
        observedAt: string,
        brandName: string,
        isOwnBrand: boolean,
        slotPosition: number,
        slotType: "ORGANIC" | "SPONSORED",
        organicRank: number | null,
        sponsoredRank: number | null,
      ): GrowthRankObservationRecord => ({
        id,
        organizationId: "org_u1",
        provider: "LICENSED_PARTNER_WEBHOOK",
        batchRef: "b1",
        platform: "Blinkit",
        city: "Mumbai",
        pinCode: "400053",
        keyword: "protein bar",
        normalizedKeyword: "protein bar",
        brandName,
        isOwnBrand,
        skuCode: isOwnBrand ? "NP-PBAR-60" : `COMP-${slotPosition}`,
        productTitle: `${brandName} Bar`,
        organicRank,
        sponsoredRank,
        slotPosition,
        slotType,
        inStock: true,
        mrpPaisa: 14000,
        sellingPricePaisa: 12000,
        observedAt,
        dedupHash: `hash_${id}`,
        createdAt: observedAt,
      });

      const observations: GrowthRankObservationRecord[] = [
        // Historical own-brand anchors: 30d ago #2, 14d ago #3, 7d ago #2 (Ad #1)
        mkObs("h30", "2026-11-20T09:00:00.000Z", "NutriPulse", true, 2, "ORGANIC", 2, 1),
        mkObs("h14", "2026-12-06T09:00:00.000Z", "NutriPulse", true, 3, "ORGANIC", 3, 2),
        mkObs("h7", "2026-12-13T09:00:00.000Z", "NutriPulse", true, 2, "ORGANIC", 2, 1),
        // Today (2026-12-20): 10 Top-10 slots + 2 slots in 11..20 (total 12 Top-20 slots)
        // Own brand dropped from #2 -> #8 (below Fold-1 cutoff #6, delta7d = -6) + Sponsored #4
        mkObs("t_s1", "2026-12-20T09:00:00.000Z", "WholeTruth", false, 1, "SPONSORED", null, 1),
        mkObs("t_o2", "2026-12-20T09:00:00.000Z", "WholeTruth", false, 2, "ORGANIC", 1, null),
        mkObs("t_o3", "2026-12-20T09:00:00.000Z", "YogaBar", false, 3, "ORGANIC", 2, null),
        mkObs("t_s4", "2026-12-20T09:00:00.000Z", "NutriPulse", true, 4, "SPONSORED", null, 2),
        mkObs("t_o5", "2026-12-20T09:00:00.000Z", "YogaBar", false, 5, "ORGANIC", 3, null),
        mkObs("t_o6", "2026-12-20T09:00:00.000Z", "RiteBite", false, 6, "ORGANIC", 4, null),
        mkObs("t_o7", "2026-12-20T09:00:00.000Z", "MuscleBlaze", false, 7, "ORGANIC", 5, null),
        mkObs("t_o8", "2026-12-20T09:00:00.000Z", "NutriPulse", true, 8, "ORGANIC", 8, null),
        mkObs("t_o9", "2026-12-20T09:00:00.000Z", "Phab", false, 9, "ORGANIC", 9, null),
        mkObs("t_o10", "2026-12-20T09:00:00.000Z", "ExtraSixth", false, 10, "ORGANIC", 10, null),
        mkObs("t_o12", "2026-12-20T09:00:00.000Z", "WholeTruth", false, 12, "ORGANIC", 12, null),
        mkObs("t_o15", "2026-12-20T09:00:00.000Z", "NutriPulse", true, 15, "ORGANIC", 15, null),
      ];

      const dash = computeSearchRankDashboard({
        now: Date.parse("2026-12-20T10:00:00.000Z"),
        ownBrandName: "NutriPulse",
        watchlist: [watch],
        observations,
      });

      // Own brand holds 2 of 10 Top-10 slots (1 organic + 1 sponsored) = 20.0%, and 3 of 12 Top-20 slots = 25.0%
      expect(dash.summary.ownTop10SharePct).toBe(20);
      expect(dash.summary.ownTop20SharePct).toBe(25);
      // Own brand + top 5 named competitors = max 6 rows (ExtraSixth trimmed out or 6th excluded)
      expect(dash.shareOfShelf.length).toBe(6);
      expect(dash.shareOfShelf[0].isOwnBrand).toBe(true);
      expect(dash.shareOfShelf[0].organicSlotsTop10).toBe(1);
      expect(dash.shareOfShelf[0].sponsoredSlotsTop10).toBe(1);

      expect(dash.rankCells).toHaveLength(1);
      const cell = dash.rankCells[0];
      expect(cell.organicRank).toBe(8);
      expect(cell.sponsoredRank).toBe(2);
      expect(cell.inFold1).toBe(false);
      expect(cell.delta7d).toBe(-6);
      expect(cell.delta14d).toBe(-5);
      expect(cell.delta30d).toBe(-6);
      expect(cell.sponsoredDelta7d).toBe(-1);
      expect(cell.rankDropTriggered).toBe(true);
      expect(cell.dropReason).toContain("fell below Fold 1");
      expect(Number.isInteger(cell.estimatedDailyImpactPaisa)).toBe(true);
      expect(cell.estimatedDailyImpactPaisa).toBeGreaterThan(0);
    });

    it("detects Competitor Undercuts, Deep Platform Discounting, and City-Level Price Dispersion in integer paise", () => {
      const obs: GrowthPriceObservationRecord[] = [
        // Own SKU in Mumbai: MRP ₹150 (15000p), Selling ₹135 (13500p, 10% off), 60g => 22500p / 100g
        {
          id: "p1",
          organizationId: "org_u1",
          provider: "LICENSED_PARTNER_WEBHOOK",
          batchRef: "b1",
          platform: "Zepto",
          city: "Mumbai",
          pinCode: "400053",
          skuCode: "NP-PBAR-60",
          brandName: "NutriPulse",
          isOwnBrand: true,
          productTitle: "NutriPulse Protein Bar 60g",
          packSizeValue: 60,
          packSizeUnit: "g",
          mrpPaisa: 15000,
          sellingPricePaisa: 13500,
          discountPaisa: 1500,
          discountPct: 10,
          effectivePer100Paisa: 22500,
          promoTag: "",
          inStock: true,
          observedAt: "2026-12-20T10:00:00.000Z",
          dedupHash: "hp1",
          createdAt: "2026-12-20T10:00:00.000Z",
        },
        // Competitor in Mumbai undercutting: Selling ₹105 (10500p, 22.2% cheaper than ₹135), 55g => 19091p / 100g, Flash Deal
        {
          id: "p2",
          organizationId: "org_u1",
          provider: "LICENSED_PARTNER_WEBHOOK",
          batchRef: "b1",
          platform: "Zepto",
          city: "Mumbai",
          pinCode: "400053",
          skuCode: "YB-BAR-55",
          brandName: "YogaBar",
          isOwnBrand: false,
          matchedOwnSku: "NP-PBAR-60",
          productTitle: "YogaBar Protein 55g",
          packSizeValue: 55,
          packSizeUnit: "g",
          mrpPaisa: 14000,
          sellingPricePaisa: 10500,
          discountPaisa: 3500,
          discountPct: 25,
          effectivePer100Paisa: 19091,
          promoTag: "Flash Deal",
          inStock: true,
          observedAt: "2026-12-20T10:00:00.000Z",
          dedupHash: "hp2",
          createdAt: "2026-12-20T10:00:00.000Z",
        },
        // Same Own SKU in Delhi on Zepto: Deep unauthorized 28% discount => ₹108 (10800p), triggers BOTH Deep Discount & City Dispersion vs Mumbai (₹135 vs ₹108)
        {
          id: "p3",
          organizationId: "org_u1",
          provider: "LICENSED_PARTNER_WEBHOOK",
          batchRef: "b1",
          platform: "Zepto",
          city: "Delhi",
          pinCode: "110016",
          skuCode: "NP-PBAR-60",
          brandName: "NutriPulse",
          isOwnBrand: true,
          productTitle: "NutriPulse Protein Bar 60g",
          packSizeValue: 60,
          packSizeUnit: "g",
          mrpPaisa: 15000,
          sellingPricePaisa: 10800,
          discountPaisa: 4200,
          discountPct: 28,
          effectivePer100Paisa: 18000,
          promoTag: "Super Saver",
          inStock: true,
          observedAt: "2026-12-20T10:00:00.000Z",
          dedupHash: "hp3",
          createdAt: "2026-12-20T10:00:00.000Z",
        },
      ];

      const pricing = computePricingDashboard({
        observations: obs,
        filters: {
          undercutThresholdPct: 8,
          maxAuthorizedDiscountPct: 20,
          dispersionThresholdPct: 5,
        },
      });

      expect(pricing.summary.undercutAlertsCount).toBe(1);
      expect(pricing.summary.deepDiscountAlertsCount).toBe(1);
      expect(pricing.summary.cityDispersionAlertsCount).toBe(1);

      const competitor = obs.find((o) => !o.isOwnBrand)!;
      const own = obs.find((o) => o.isOwnBrand && o.city === competitor.city)!;
      for (const different of [
        { ...competitor, packSizeUnit: "ml" as const },
        {
          ...competitor,
          packSizeValue: own.packSizeValue / 2,
          effectivePer100Paisa: own.effectivePer100Paisa * 2,
        },
      ]) {
        expect(
          computePricingDashboard({ observations: [own, different] }).summary.undercutAlertsCount,
        ).toBe(0);
      }
      const undercut = pricing.signals.find((s) => s.signalType === "COMPETITOR_UNDERCUT")!;
      expect(undercut.competitorBrand).toBe("YogaBar");
      expect(undercut.deltaPaisa).toBe(3000); // ₹135 - ₹105 = ₹30.00 = 3000 paise
      expect(undercut.competitorPromoTag).toBe("Flash Deal");

      const deep = pricing.signals.find((s) => s.signalType === "DEEP_PLATFORM_DISCOUNT")!;
      expect(deep.city).toBe("Delhi");
      expect(deep.ownDiscountPct).toBe(28);
      // Authorized floor at 20% off ₹150 = ₹120 (12000p); selling at ₹108 (10800p) => 1200 paise excess markdown
      expect(deep.deltaPaisa).toBe(1200);

      const disp = pricing.signals.find((s) => s.signalType === "CITY_PRICE_DISPERSION")!;
      expect(disp.deltaPaisa).toBe(2700); // ₹135 (Mumbai) - ₹108 (Delhi) = 2700 paise
    });
  });

  describe("Compliant Ingestion Providers, Deduplication, RBAC & Tenant Isolation", () => {
    let createdKeywordId = "";

    it("manages Keyword Watchlist CRUD and enforces RBAC across founder, ops, ca, and agency", async () => {
      // Agency cannot create watchlist items (403)
      await req("post", `${base}/keywords`, agencyAuth, {
        keyword: "roasted makhana",
        niche: "snacks",
        targetPlatforms: ["Blinkit", "Zepto"],
        targetCities: ["Mumbai", "Bengaluru"],
        targetPinCodes: ["400053", "560038"],
        heroSkus: ["NP-MKH-90"],
        competitorBrands: ["Farmley", "Too Yumm"],
        fold1Cutoff: 6,
        rankDropThreshold: 3,
        estimatedDailyOrdersAtRank1: 35,
        heroUnitPriceInr: 149,
      }).expect(403);

      // Ops can create watchlist entry
      const upserted = await req("post", `${base}/keywords`, opsAuth, {
        keyword: "Roasted Makhana",
        niche: "snacks",
        targetPlatforms: ["Blinkit", "Zepto", "Instamart"],
        targetCities: ["bangalore", "bombay"],
        targetPinCodes: ["560038", "400053"],
        heroSkus: ["np-mkh-90"],
        competitorBrands: ["Farmley", "Too Yumm"],
        fold1Cutoff: 6,
        rankDropThreshold: 3,
        estimatedDailyOrdersAtRank1: 35,
        heroUnitPriceInr: 149,
      }).expect(201);

      expect(upserted.body.ok).toBe(true);
      expect(upserted.body.keyword.normalizedKeyword).toBe("roasted makhana");
      expect(upserted.body.keyword.targetCities).toEqual(["Bengaluru", "Mumbai"]);
      expect(upserted.body.keyword.heroUnitPricePaisa).toBe(14900);
      createdKeywordId = upserted.body.keyword.id;

      // Agency CAN read watchlist
      const list = await req("get", `${base}/keywords`, agencyAuth).expect(200);
      expect(list.body.keywords).toHaveLength(1);

      // Ops cannot delete watchlist item (founder/ca only)
      await req("delete", `${base}/keywords/${createdKeywordId}`, opsAuth).expect(403);

      // Cross-tenant Org B cannot see or delete Org A's keyword
      const otherList = await req("get", `${base}/keywords`, otherOrgAuth).expect(200);
      expect(otherList.body.keywords).toHaveLength(0);
      await req("delete", `${base}/keywords/${createdKeywordId}`, otherOrgAuth).expect(404);
    });

    it("ingests deterministic Niche Demo/Sandbox feed across all 5 platforms with strict SHA-256 deduplication", async () => {
      await req("post", base + "/ingest/demo-seed", founderAuth, { niche: "snacks" }).expect(400);
      await req("post", "/api/workspace/sandbox", founderAuth, { action: "load" }).expect(200);
      const first = await req("post", `${base}/ingest/demo-seed`, founderAuth, {
        niche: "snacks",
      }).expect(200);
      expect(first.body.ok).toBe(true);
      expect(first.body.insertedRankCount).toBeGreaterThan(20);
      expect(first.body.insertedPriceCount).toBeGreaterThan(10);
      expect(first.body.skippedDuplicateRankCount).toBe(0);

      // Re-seeding identical niche must insert 0 duplicates
      const second = await req("post", `${base}/ingest/demo-seed`, founderAuth, {
        niche: "snacks",
      }).expect(200);
      expect(second.body.insertedRankCount).toBe(0);
      expect(second.body.insertedPriceCount).toBe(0);
      expect(second.body.skippedDuplicateRankCount).toBe(first.body.insertedRankCount);
      expect(second.body.skippedDuplicatePriceCount).toBe(first.body.insertedPriceCount);

      const rankDash = await req("get", `${base}/search-rank`, agencyAuth).expect(200);
      expect(rankDash.body.availableFilters.platforms).toEqual(
        expect.arrayContaining(["Blinkit", "Zepto", "Instamart", "BigBasket", "Minutes"]),
      );
      expect(rankDash.body.shareOfShelf[0].isOwnBrand).toBe(true);
      expect(rankDash.body.trendline.length).toBeGreaterThanOrEqual(4);
      expect(rankDash.body.losingRank.length).toBeGreaterThanOrEqual(1);

      const priceDash = await req("get", `${base}/pricing`, caAuth).expect(200);
      expect(priceDash.body.parityMatrix.length).toBeGreaterThan(0);
      expect(priceDash.body.signals.length).toBeGreaterThan(0);

      // Org B stays completely isolated (0 rank cells, 0 parity rows)
      const otherRank = await req("get", `${base}/search-rank`, otherOrgAuth).expect(200);
      expect(otherRank.body.rankCells).toHaveLength(0);
      const otherPrice = await req("get", `${base}/pricing`, otherOrgAuth).expect(200);
      expect(otherPrice.body.parityMatrix).toHaveLength(0);
      await req("post", "/api/workspace/sandbox", founderAuth, { action: "clear" }).expect(200);
      expect((await req("get", base + "/pricing", founderAuth)).body.parityMatrix).toHaveLength(0);
    });

    it("rejects spoofed binary files (400) and ingests valid CSV, XLSX, Inbound Email, and Licensed Partner feeds", async () => {
      // 1. Magic-byte spoof defense: MZ executable header uploaded as .xlsx -> 400
      await request(app.getHttpServer())
        .post(`${base}/ingest/upload`)
        .set("Authorization", founderAuth)
        .attach("file", Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]), "spoofed.xlsx")
        .expect(400);

      // Binary NUL byte uploaded as .csv -> 400
      await request(app.getHttpServer())
        .post(`${base}/ingest/upload`)
        .set("Authorization", founderAuth)
        .attach("file", Buffer.from("platform,city\0Blinkit,Mumbai", "utf8"), "poison.csv")
        .expect(400);

      // 2. Valid CSV upload including formula-injection payload in promo_tag to test CSV export sanitization
      const csvPayload = [
        "platform,city,pin_code,keyword,brand_name,is_own_brand,sku_code,product_title,organic_rank,sponsored_rank,slot_position,slot_type,pack_size_value,pack_size_unit,mrp_inr,selling_price_inr,promo_tag,observed_at",
        "Swiggy Instamart,Mumbai,400053,vitamin c serum,NutriPulse,true,NP-VITC-30,=CMD|' /C calc'!A0 VitC 30ml,3,1,3,ORGANIC,30,ml,699,599,@SUM(1+1) Flash,2026-12-20T11:00:00.000Z",
        "Swiggy Instamart,Mumbai,400053,vitamin c serum,Minimalist,false,MIN-VITC-30,Minimalist 10% VitC 30ml,1,,1,ORGANIC,30,ml,699,529,Combo Saver,2026-12-20T11:00:00.000Z",
      ].join("\n");

      const csvRes = await request(app.getHttpServer())
        .post(`${base}/ingest/upload`)
        .set("Authorization", founderAuth)
        .attach("file", Buffer.from(csvPayload, "utf8"), "seller-export.csv")
        .expect(200);
      expect(csvRes.body.insertedRankCount).toBe(2);
      expect(csvRes.body.insertedPriceCount).toBe(2);

      // 3. Valid XLSX upload via ExcelJS buffer
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet("Growth");
      ws.addRow([
        "platform",
        "city",
        "pin_code",
        "keyword",
        "brand_name",
        "is_own_brand",
        "sku_code",
        "product_title",
        "organic_rank",
        "slot_position",
        "slot_type",
        "pack_size_value",
        "pack_size_unit",
        "mrp_inr",
        "selling_price_inr",
        "observed_at",
      ]);
      ws.addRow([
        "BigBasket",
        "Bengaluru",
        "560038",
        "whey isolate",
        "NutriPulse",
        "true",
        "NP-WHEY-1KG",
        "NutriPulse Whey Isolate 1kg",
        2,
        2,
        "ORGANIC",
        1000,
        "g",
        3499,
        2999,
        "2026-12-20T12:00:00.000Z",
      ]);
      const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

      const xlsxRes = await request(app.getHttpServer())
        .post(`${base}/ingest/upload`)
        .set("Authorization", opsAuth)
        .attach("file", xlsxBuf, "bb-shelf.xlsx")
        .expect(200);
      expect(xlsxRes.body.insertedRankCount).toBe(1);
      expect(xlsxRes.body.insertedPriceCount).toBe(1);

      // 4. Inbound Email Feed (re-sending the CSV via base64 verifies cross-provider SHA-256 deduplication!)
      const emailDup = await req("post", `${base}/ingest/email-feed`, founderAuth, {
        from: "reports@brand-ops.in",
        subject: "Fwd: Instamart Daily Shelf Export",
        fileName: "seller-export.csv",
        contentBase64: Buffer.from(csvPayload, "utf8").toString("base64"),
      }).expect(200);
      expect(emailDup.body.insertedRankCount).toBe(0);
      expect(emailDup.body.skippedDuplicateRankCount).toBe(2);

      // 5. Licensed Data-Partner Webhook JSON Feed
      const partnerRes = await req("post", `${base}/ingest/partner-feed`, founderAuth, {
        partnerName: "CompliantShelfMetrics India",
        batchRef: "partner_2026_12_20",
        rankObservations: [
          {
            platform: "Flipkart Minutes",
            city: "Hyderabad",
            pinCode: "500081",
            keyword: "vitamin c serum",
            brandName: "NutriPulse",
            isOwnBrand: true,
            skuCode: "NP-VITC-30",
            productTitle: "NutriPulse VitC 30ml",
            organicRank: 4,
            sponsoredRank: 1,
            slotPosition: 4,
            slotType: "ORGANIC",
            inStock: true,
            mrpInr: 699,
            sellingPriceInr: 589,
            observedAt: "2026-12-20T12:30:00.000Z",
          },
        ],
        priceObservations: [
          {
            platform: "Flipkart Minutes",
            city: "Hyderabad",
            pinCode: "500081",
            skuCode: "NP-VITC-30",
            brandName: "NutriPulse",
            isOwnBrand: true,
            productTitle: "NutriPulse VitC 30ml",
            packSizeValue: 30,
            packSizeUnit: "ml",
            mrpInr: 699,
            sellingPriceInr: 589,
            promoTag: "Minutes Launch",
            inStock: true,
            observedAt: "2026-12-20T12:30:00.000Z",
          },
        ],
      }).expect(200);
      expect(partnerRes.body.insertedRankCount).toBe(1);
      expect(partnerRes.body.insertedPriceCount).toBe(1);

      // 6. Sanitized CSV Exports escape formula-injection cells (`=CMD...` -> `'=CMD...`, `@SUM...` -> `'@SUM...`)
      const rankCsv = await req(
        "get",
        `${base}/export?type=search-rank&keyword=vitamin%20c%20serum`,
        founderAuth,
      ).expect(200);
      expect(rankCsv.headers["content-type"]).toContain("text/csv");
      expect(rankCsv.text).toContain("'=CMD|");
      expect(rankCsv.text).not.toMatch(/(?:^|,)=CMD\|/m);

      const priceCsv = await req(
        "get",
        `${base}/export?type=pricing&sku=NP-VITC-30`,
        founderAuth,
      ).expect(200);
      expect(priceCsv.headers["content-type"]).toContain("text/csv");
      expect(priceCsv.text).toContain("'@SUM(1+1)");
      expect(priceCsv.text).not.toMatch(/(?:^|,)@SUM\(1\+1\)/m);

      // Cleanup keyword via CA role
      await req("delete", `${base}/keywords/${createdKeywordId}`, caAuth).expect(200);
    });
  });
  describe("Advertising and growth overview", () => {
    const ads = base + "/ads";
    const csv =
      "date,platform,city,campaign,ad_group,keyword,sku,spend,total_sales,orders,clicks,impressions\n" +
      "2026-05-10,Blinkit,Delhi,Search,A,bar,BAR,1200.25,0,0,100,1200\n" +
      "2026-05-10,Blinkit,Delhi,Search,B,bar,BAR,1250,0,0,120,1400\n" +
      "2026-05-11,Zepto,Delhi,Search,C,bar,BAR,500,5000,12,120,1400";
    const upload = (file = csv, token = founderAuth) =>
      req("post", ads + "/ingest/upload", token).attach("file", Buffer.from(file), "report.csv");
    it("rejects unauthorized mutations, malformed dates and live demo data", async () => {
      await upload(csv, agencyAuth).expect(403);
      await upload(csv.replace("05-10", "02-31")).expect(400);
      await req("post", ads + "/ingest/demo-seed", founderAuth, {}).expect(400);
      await req("get", ads + "/managed-config", opsAuth).expect(403);
      await req("put", ads + "/managed-config", agencyAuth, { enabled: true }).expect(403);
    });
    it("keeps separate ad groups, deduplicates reports and never scales on unknown stock", async () => {
      expect((await upload().expect(200)).body.insertedCount).toBe(3);
      expect((await upload().expect(200)).body.duplicateFile).toBe(true);
      const res = (await req("get", ads, opsAuth).expect(200)).body;
      expect(res.kpis.totalSpendPaise).toBe(295025);
      expect(res.kpis.totalSalesPaise).toBe(500000);
      expect(res.keywordSkuTable).toHaveLength(3);
      expect(res.managedSummary).toBeFalsy();
      expect(res.actions).toHaveLength(2);
      expect(new Set(res.actions.map((r: { id: string }) => r.id)).size).toBe(2);
      expect(
        res.actions.every((r: { actionType: string }) => r.actionType === "CUT_BLEEDING_KEYWORD"),
      ).toBe(true);
      const filtered = await req(
        "get",
        ads + "?platform=Zepto&dateFrom=2026-05-11",
        agencyAuth,
      ).expect(200);
      expect(filtered.body.kpis.blendedRoas).toBe(10);
      expect((await req("get", ads, otherOrgAuth)).body.kpis.totalSpendPaise).toBe(0);
    });
    it("requires approval before console confirmation and preserves applied decisions", async () => {
      const id = (await req("get", ads)).body.actions[0].id;
      const decide = (status: string, token = founderAuth) =>
        req("post", ads + "/actions/" + id + "/decision", token, { status });
      await decide("APPROVED", agencyAuth).expect(403);
      await decide("APPROVED", otherOrgAuth).expect(404);
      await decide("APPLIED").expect(409);
      await decide("APPROVED").expect(200);
      expect((await decide("APPLIED").expect(200)).body.executionResult.executedViaApi).toBe(false);
      await decide("OPEN").expect(409);
      await req("post", ads + "/optimize").expect(200);
      expect(
        (await req("get", ads)).body.actions.find((r: { id: string }) => r.id === id).status,
      ).toBe("APPLIED");
      await req("get", ads + "/actions/export").expect(200);
    });
    it("calculates fees once, excludes estimated savings, and exports client statements", async () => {
      await req("put", ads + "/managed-config", caAuth, {
        enabled: true,
        feePercentage: 7.5,
      }).expect(200);
      const r = await req("get", ads + "/managed-summary?month=2026-05", agencyAuth).expect(200);
      expect(r.body.summary.calculatedManagementFeePaise).toBe(22127);
      expect(r.body.summary.salesLessSpendAndFeesPaise).toBe(182848);
      await req("get", ads + "/managed-summary?month=2026-13").expect(400);
      expect((await req("get", ads + "/managed-report.csv?month=2026-05")).text).toContain(
        "221.27",
      );
      await req("get", ads + "/managed-report.pdf?month=2026-05")
        .expect("Content-Type", /pdf/)
        .expect(200);
    });
    it("shares dashboard metrics with the Monday brief and respects workspace and role scope", async () => {
      for (const token of [founderAuth, opsAuth, caAuth, agencyAuth]) {
        const { body } = await req("get", base + "/overview", token).expect(200);
        expect(body.ads).toMatchObject({ spend: 295025, sales: 500000, open: 1 });
        if (token === agencyAuth) {
          expect(body.pins).toBeNull();
          expect(body.steps).toHaveLength(0);
        }
      }
      const brief = await req("get", "/api/notifications/brief-preview").expect(200);
      expect(brief.body.previewText).toContain("Growth priorities");
      expect(brief.body.previewText).toContain("1.69×");
      expect((await req("get", base + "/overview", otherOrgAuth)).body.ads.roas).toBeNull();
    });
    it("uses only fresh same-city stock to guide bids and serializes simultaneous report uploads", async () => {
      const info = (await req("get", "/api/auth/me", otherOrgAuth)).body;
      const organizationId = info.activeOrganization.id;
      const at = new Date().toISOString();
      await db.insertOne("pinCodeMonitors", {
        id: "test-delhi",
        organizationId,
        platform: "Blinkit",
        city: "Delhi",
        pinCode: "110001",
        darkStoreCode: "DEL01",
        internalSku: "BAR",
        dailyRunRate: 10,
        safetyStockDays: 1,
        dailyAdSpendInr: 100,
        enabled: true,
        lastStatus: "OOS",
        lastCheckedAt: at,
        observationSource: "test",
        createdAt: at,
      });
      const rows =
        "date,platform,city,sku,spend,total_sales,orders\n2026-06-02,Blinkit,Delhi,BAR,500,3000,25\n2026-06-02,Blinkit,Mumbai,BAR,500,3000,25";
      const results = await Promise.all([
        upload(rows, otherOrgAuth).expect(200),
        upload(rows, otherOrgAuth).expect(200),
      ]);
      expect(results.map((r) => r.body.insertedCount).sort()).toEqual([0, 2]);
      const res = (await req("get", ads, otherOrgAuth)).body;
      expect(res.actions).toHaveLength(1);
      expect(res.actions[0]).toMatchObject({ actionType: "PAUSE_OOS_BLEED", city: "Delhi" });
      const overview = (await req("get", base + "/overview", otherOrgAuth)).body;
      expect(overview.pins).toMatchObject({ availability: 0, known: 1, outages: 1 });
      expect(overview.tasks[0].title).toContain("110001");
      await db.updateOne(
        "pinCodeMonitors",
        { id: "test-delhi", organizationId },
        { lastCheckedAt: "2020-01-01T00:00:00Z" },
      );
      expect((await req("post", ads + "/optimize", otherOrgAuth)).body.actions).toHaveLength(0);
      expect(
        (await req("get", base + "/overview", otherOrgAuth)).body.pins.availability,
      ).toBeNull();
    });
    it("reads XLSX dates and rejects incomplete or conflicting ad observations", async () => {
      const wb = new ExcelJS.Workbook();
      wb.addWorksheet("ads").addRows([
        ["date", "platform", "sku", "spend", "sales", "orders"],
        [new Date("2026-06-03"), "BigBasket", "BAR", 125, 500, 4],
      ]);
      await req("post", ads + "/ingest/upload", otherOrgAuth)
        .attach("file", Buffer.from(await wb.xlsx.writeBuffer()), "bb.xlsx")
        .expect(200);
      expect(
        (await req("get", ads + "?platform=BigBasket", otherOrgAuth)).body.kpis.blendedRoas,
      ).toBe(4);
      await upload("date,platform,sku,spend\n2026-04-01,Zepto,A,1000").expect(400);
      await upload(csv + "\n2026-05-11,Zepto,Delhi,Search,C,bar,BAR,400,5000,12,120,1400").expect(
        400,
      );
    });
    it("isolates all demo advertising records and reports", async () => {
      await req("post", "/api/workspace/sandbox", founderAuth, { action: "load" }).expect(200);
      await req("post", ads + "/ingest/demo-seed", founderAuth, {}).expect(200);
      const demo = (await req("get", ads)).body;
      expect(demo.channelMix.filter((c: { spendPaise: number }) => c.spendPaise)).toHaveLength(4);
      await req("post", "/api/workspace/sandbox", founderAuth, { action: "clear" }).expect(200);
      expect((await req("get", ads)).body.kpis.totalSpendPaise).toBe(295025);
    });
    it("records one action per PIN, enforces matched post-application evidence and isolates workspaces", async () => {
      const route = base + "/search-rank";
      const query = route + "?pin=560051&category=snacks";
      const command = (body: object, token = founderAuth) => req("post", route + "/actions", token, body);
      const feed = (position: number, skuCode = "BAR") =>
        req("post", base + "/ingest/partner-feed", founderAuth, {
          partnerName: "Shelf QA", batchRef: "shelf-" + position, priceObservations: [],
          rankObservations: [{
            platform: "Blinkit", city: "Bengaluru", pinCode: "560051", keyword: "nut bar",
            brandName: "NutriPulse", isOwnBrand: true, productTitle: "Almond nut bar", skuCode,
            slotPosition: position, organicRank: position, mrpInr: 100, sellingPriceInr: 90,
            observedAt: new Date().toISOString(),
          }],
        }).expect(200);
      await req("post", base + "/keywords", founderAuth, {
        keyword:"nut bar", targetCities:["Bengaluru"], niche:"snacks",
      }).expect(201);
      await feed(9);
      const read = async () => (await req("get", query, agencyAuth).expect(200)).body;
      const first = await read();
      expect(first.rankCells).toHaveLength(1);
      const {scope, proof} = first.rankCells[0];
      expect(first.rankCells[0].inStock).toBeNull();
      const create = {action:"create", scope, proof, owner:"Ops", task:"Review pack title", due:"2030-01-15"};
      await command(create, agencyAuth).expect(403);
      await command({...create,due:"2030-02-30"}).expect(400);
      await command(create,otherOrgAuth).expect(409);
      const replies = await Promise.all([command(create,opsAuth),command(create,caAuth)]);
      expect(replies.map(r=>r.status).sort()).toEqual([201,409]);
      const {id,revision}=(await read()).actions[0];
      await command({action:"dismiss",id,revision},otherOrgAuth).expect(404);
      await command({action:"measure",id,revision,proof}).expect(409);
      await command({action:"apply",id,revision,proof},opsAuth).expect(201);
      await command({action:"dismiss",id,revision}).expect(409);
      const measure = {action:"measure",id,revision:2,proof};
      await command(measure).expect(409);
      await feed(7,"OTHER");
      await command({...measure,proof:(await read()).rankCells[0].proof}).expect(409);
      await feed(3);
      await command(measure).expect(409);
      const next = (await read()).rankCells[0];
      await command({...measure,proof:next.proof},caAuth).expect(201);
      expect((await read()).actions[0]).toMatchObject({status:"MEASURED",applied:{organicRank:9},measured:{gain:6,organicRank:3}});
      await command({action:"dismiss",id,revision:3}).expect(409);
      expect((await req("get",route+"?pin=560052")).body.actions).toEqual([]);
      const csv = await req("get",base+"/export?type=search-rank&pin=560051&category=snacks").expect(200);
      expect(csv.text).toContain("560051");
      expect(csv.text.trim().split("\n")).toHaveLength(2);
      await req("post", "/api/workspace/sandbox", founderAuth, { action: "load" }).expect(200);
      expect((await read()).actions).toEqual([]);
      await req("post", "/api/workspace/sandbox", founderAuth, { action: "clear" }).expect(200);
      const again=await command({...create,proof:next.proof}).expect(201);
      await command({action:"dismiss",id:again.body.id,revision:1}).expect(201);
      expect((await read()).actions[0].status).toBe("DISMISSED");
    });
  });
});

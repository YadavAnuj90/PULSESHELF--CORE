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
        now:Date.parse("2026-12-20T10:30:00.000Z"),observations: obs,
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
          computePricingDashboard({now:Date.parse("2026-12-20T10:30:00.000Z"), observations: [own, different] }).summary.undercutAlertsCount,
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
      }).expect(403);
      await req("put", ads + "/managed-config", founderAuth, {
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
    it("filters ads, rechecks stock and serializes manual budget transfers across roles",async()=>{
      const organizationId=(await req("get","/api/auth/me")).body.activeOrganization.id;
      const at=new Date().toISOString();
      await db.insertOne("pinCodeMonitors", {
        id: "test-delhi-transfer",
        organizationId,
        platform: "Blinkit",
        city: "Delhi",
        pinCode: "110001",
        darkStoreCode: "DEL01",
        internalSku: "WINNER",
        dailyRunRate: 10,
        safetyStockDays: 1,
        dailyAdSpendInr: 100,
        enabled: true,
        lastStatus: "IN_STOCK",
        lastCheckedAt: at,
        observationSource: "test",
        createdAt: at,
      });
      const day=(i:number)=>new Date(Date.now()+19800000-i*86400000).toISOString().slice(0,10);
      const report=[csv.split("\n")[0],...Array.from({length:7},(_,i)=>[
        day(i+1)+",Blinkit,Delhi,Leak,G,Bad,LOSER,500,0,0,20,200",
        day(i+1)+",Blinkit,Delhi,Success,H,Good,WINNER,500,5000,10,30,300"
      ]).flat()].join("\n");
      await upload(report).expect(200);
      const query="?city=delhi&campaign=Leak&group=G&keyword=Bad";
      const view=async()=>(await req("get",ads+query,opsAuth).expect(200)).body;
      const result=await view();
      expect(result.analysis.total).toMatchObject({days:7,spend:350000,sales:0,acos:null,roas:0});
      expect(result.analysis.noSalesSpend).toBe(350000);
      expect(result.kpis.blendedAcosPct).toBeNull();
      for(const path of ["/performance.csv","/actions/export"]){
        const data=(await req("get",ads+path+query,agencyAuth).expect(200)).text;
        expect(data).toContain("LOSER");
        expect(data).not.toContain("WINNER");
        expect(data).not.toContain("Search");
      }
      await req("get",ads+"?dateFrom=2026-03-09&dateTo=2026-03-08").expect(400);
      const {proof,sources,destinations}=result.planner;
      expect(destinations).toHaveLength(1);
      const command=(body:object,token=founderAuth)=>req("post",ads+"/budget",token,body);
      const proposal={action:"propose",source:sources[0].id,destination:destinations[0].id,proof,amount:5000,note:"Move to higher returns"};
      await command(proposal,agencyAuth).expect(403);
      await command({...proposal,amount:10001}).expect(400);
      const pair=await Promise.all([command(proposal),command(proposal)]);
      expect(pair.map(r=>r.status).sort()).toEqual([200,409]);
      const id=pair.find(r=>r.status===200)!.body.id;
      const approve={action:"approve",id,revision:1};
      await command(approve,otherOrgAuth).expect(404);
      await command({...approve,action:"apply"}).expect(409);
      await db.updateOne("pinCodeMonitors",{id:"test-delhi-transfer"},{lastStatus:"OOS"});
      await command(approve).expect(409);
      await command({...approve,action:"cancel"}).expect(200);
      await db.updateOne("pinCodeMonitors",{id:"test-delhi-transfer"},{lastStatus:"IN_STOCK"});
      const next=(await command(proposal,opsAuth).expect(200)).body.id;
      await command({...approve,id:next},caAuth).expect(200);
      await command({...approve,id:next}).expect(409);
      await command({action:"apply",id:next,revision:2}).expect(200);
      await command({action:"measure",id:next,revision:3}).expect(409);
      const plan=(await view()).planner.items.find((i:{id:string})=>i.id===next);
      expect(plan).toMatchObject({state:"Applied",ready:false,revision:3});
      expect(plan.history).toHaveLength(3);
      await req("post","/api/workspace/sandbox",founderAuth,{action:"load"}).expect(200);
      expect((await req("get",ads)).body.planner.items).toHaveLength(0);
      await req("post","/api/workspace/sandbox",founderAuth,{action:"clear"}).expect(200);
      expect((await view()).planner.items).toHaveLength(2);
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
    it("saves scoped price matches and rules, previews margin, and verifies a newer price without storing costs", async () => {
      const route=base+"/pricing";
      const query=route+"?pin=411007";
      const read=async(token=founderAuth)=>(await req("get",query,token).expect(200)).body;
      const command=(body:object,token=founderAuth)=>req("post",route+"/decisions",token,body);
      const own={platform:"Blinkit",city:"Pune",pinCode:"411007",brandName:"NutriPulse",isOwnBrand:true,productTitle:"Oats pack",skuCode:"KG",mrpInr:100,sellingPriceInr:95,packSizeValue:1,packSizeUnit:"kg",inStock:true,observedAt:new Date(Date.now()-10000).toISOString()};
      const other={...own,isOwnBrand:false,brandName:"Other",skuCode:"GRAM",packSizeValue:500,packSizeUnit:"g",mrpInr:50,sellingPriceInr:40};
      const feed=(rows:object[])=>req("post",base+"/ingest/partner-feed",founderAuth,{partnerName:"Test partner",priceObservations:rows});
      await feed([own,other]).expect(200);
      expect((await feed([own,other]).expect(200)).body.insertedPriceCount).toBe(0);
      await feed([{...own,packSizeUnit:"ml"}]).expect(400);
      await feed([{...own,packSizeUnit:undefined}]).expect(400);
      const start=await read();
      expect(start.parityMatrix[0].packLabel).toBe("1000g");
      expect(start.parityMatrix[0].comparisons).toHaveLength(0);
      const rival=start.listings.find((x:{own:boolean})=>!x.own);
      const map={action:"map",scope:rival.scope,proof:rival.proof,sku:"KG"};
      await command(map,agencyAuth).expect(403);
      await command(map,otherOrgAuth).expect(404);
      await command({...map,sku:"MISSING"}).expect(400);
      await command(map,opsAuth).expect(200);
      await command(map).expect(409);
      const row=async()=> (await read()).parityMatrix[0];
      const matched=await row();
      expect(matched.comparisons[0]).toMatchObject({equivalent:8000,flagged:true});
      const csv=await req("get",base+"/export?type=pricing&pin=411007&undercutPct=20&brand=Other").expect(200);
      expect(csv.text).toContain("WITHIN_THRESHOLD");
      expect(csv.text.trim().split("\n")).toHaveLength(2);
      await req("get",query+"&undercutPct=NaN").expect(400);
      const preview=await command({action:"preview",scope:matched.scope,proof:matched.proof,cap:10,cost:4000,feePct:5,marginPct:5,price:8900}).expect(200);
      expect(preview.body.simulation.reason).toMatch(/floor/);
      const rule={action:"rule",scope:matched.scope,proof:matched.proof,cap:15,undercut:17,floor:8700};
      await command(rule,caAuth).expect(200);
      const saved=await row();
      expect(saved).toMatchObject({floor:8700,undercutFlagged:false});
      const model={action:"preview",scope:saved.scope,proof:saved.proof,cost:3917,feePct:10,marginPct:25,price:9000};
      expect((await command(model).expect(200)).body.simulation.contribution).toBe(4183);
      const plan={...model,action:"plan",note:"Trial"};
      await command({...plan,price:8600}).expect(400);
      const results=await Promise.all([command(plan),command(plan,opsAuth)]);
      expect(results.map(r=>r.status).sort()).toEqual([200,409]);
      const verify={action:"measure",scope:saved.scope,proof:(await row()).proof};
      await command(verify).expect(409);
      await feed([{...own,sellingPriceInr:90,observedAt:new Date().toISOString()}]).expect(200);
      await command(verify).expect(409);
      await command({...verify,proof:(await row()).proof},caAuth).expect(200);
      const decisions=(await read(agencyAuth)).parityMatrix[0].decisions;
      expect(decisions[0]).toMatchObject({action:"measure",price:9000,matched:true,baseline:9500});
      expect(decisions[1]).not.toHaveProperty("cost");
      expect((await read(otherOrgAuth)).parityMatrix).toEqual([]);
      await req("post","/api/workspace/sandbox",founderAuth,{action:"load"}).expect(200);
      expect((await read()).parityMatrix).toEqual([]);
      await req("post","/api/workspace/sandbox",founderAuth,{action:"clear"}).expect(200);
      await command({...plan,proof:(await row()).proof}).expect(200);
      await command({action:"cancel",scope:saved.scope,proof:(await row()).proof}).expect(200);
      expect((await row()).decisions[0].action).toBe("cancel");
    });

    it("freezes completed IST weeks, tracks follow-ups, isolates roles and deduplicates simultaneous weekly delivery",async()=>{
      const route="/api/notifications/weekly";
      const read=async(token=founderAuth)=>(await req("get",route,token).expect(200)).body;
      const edit=(body:object,token=founderAuth)=>req("post",route,token,body);
      const dispatch=(token=founderAuth)=>req("post","/api/notifications/run-scheduled",token,{});
      const org=(await req("get","/api/auth/me")).body.activeOrganization.id;
      const {latest:from}=await read();
      await req("get",route+"?from=2025-02-31").expect(400);
      await req("get",route,agencyAuth).expect(403);
      await req("get",route+".csv",agencyAuth).expect(403);
      await dispatch(opsAuth).expect(403);
      await req("post","/api/notifications/test-brief",opsAuth,{}).expect(403);
      expect((await read(opsAuth)).delivery).toBeNull();
      const save={action:"save",from};
      const saves=await Promise.all([edit(save),edit(save,caAuth)]);
      expect(saves.map(s=>s.status)).toEqual([201,201]);
      expect(await db.count("weeklyReports",{organizationId:org,from})).toBe(1);
      const {record}=await read();
      expect(record.revision).toBe(1);
      expect(record.report.week.from).toBe(from);
      const update={action:"track",from,key:"data",revision:1,status:"Done",owner:"Supply team",due:from,note:""};
      await edit(update).expect(400);
      update.note="=SUM(1,2)";
      await edit(update,otherOrgAuth).expect(404);
      const pair=await Promise.all([edit(update,opsAuth),edit(update,caAuth)]);
      expect(pair.map(r=>r.status).sort()).toEqual([201,409]);
      expect((await read()).record.changes).toHaveLength(1);
      const csv=(await req("get",route+".csv").expect(200)).text;
      expect(csv).toContain("'=SUM");
      expect(csv).toContain("Supply team");
      await req("post","/api/notifications/run-scheduled",founderAuth,{from:"2000-01-03"}).expect(400);
      await db.updateOne("organizations",{id:org},{mondayBriefEnabled:false});
      expect((await dispatch()).body.dispatchedCount).toBe(0);
      await db.updateOne("organizations",{id:org},{mondayBriefEnabled:true});
      const results=await Promise.all([dispatch(),dispatch(caAuth)]);
      expect(results.map(r=>r.body.dispatchedCount).sort()).toEqual([0,1]);
      const sent=results.find(r=>r.body.dispatchedCount===1)!.body;
      expect(sent).toMatchObject({simulatedCount:1,deliveredCount:0,failedCount:0});
      expect(sent.logs[0].messageText).toContain("/growth/weekly?from="+from);
      expect(sent.logs[0].messageText).not.toContain("Finance and orders");
      const log=sent.logs[0];
      for(let i=0;i<10;i++)await db.insertOne("briefLogs",{id:"extra-"+i,organizationId:org,channel:"email",recipient:"test@example.com",messageText:"Other alert",sentAt:new Date().toISOString(),status:"SENT_SIMULATED"});
      expect((await dispatch()).body.skippedDuplicate).toBe(true);
      expect((await read()).delivery.logs).toHaveLength(1);
      expect((await read()).record.report).toEqual(record.report);
      expect((await read(otherOrgAuth)).archive).toHaveLength(0);
      await db.updateOne("briefLogs",{id:log.id,organizationId:org},{status:"FAILED"});
      const retry=await dispatch();
      expect(retry.body.logs[0].attempt).toBe(2);
      await req("post","/api/workspace/sandbox",founderAuth,{action:"load"}).expect(200);
      expect((await read()).archive).toHaveLength(0);
      expect((await read()).delivery).toBeNull();
      expect((await dispatch()).body.dispatchedCount).toBe(0);
      await req("post","/api/notifications/test-brief",founderAuth,{}).expect(400);
      await req("post","/api/workspace/sandbox",founderAuth,{action:"clear"}).expect(200);
      expect((await read()).record.revision).toBe(2);
    });

    it("scopes saved views, setup, search, and versioned daily actions",async()=>{
      const route=base+"/command";
      const load=async(token=founderAuth)=>(await req("get",route,token).expect(200)).body;
      const edit=(body:object,token=founderAuth)=>req("post",route,token,body);
      await req("get",route+"?from=2025-02-30").expect(400);
      const {body:view}=await edit({kind:"view",label:"My channel",platform:"Blinkit"}).expect(201);
      expect((await load()).views[0].id).toBe(view.id);
      expect((await load(caAuth)).views).toHaveLength(0);
      await edit({kind:"forget",id:view.id},opsAuth).expect(404);
      await edit({kind:"forget",id:view.id}).expect(201);
      const profile={kind:"profile",category:"snacks",platforms:["Blinkit","Zepto"],city:"Delhi",pin:"110001",sku:"SETUP52",keywords:["fruit snack"],competitors:["Other"],revision:0};
      await edit(profile,agencyAuth).expect(403);
      await edit(profile).expect(400);
      const csvText="internalSku,title,mrp,baseCogs,hsnCode,gstSlab,shelfLifeDays,supplyModel,blinkitId,zeptoId,instamartId\nSETUP52,Snack,399,118,21069099,18,365,OUTRIGHT,BL-521,ZP-521,IM-521";
      await req("post","/api/skus/import",founderAuth,{csvText,fileName:"setup.csv"}).expect(201);
      await edit(profile).expect(201);
      await edit(profile).expect(409);
      await edit({...profile,revision:1}).expect(201);
      const lookup=async(token:string)=>(await req("get",base+"/search?q=SETUP52",token).expect(200)).body.results;
      expect((await lookup(founderAuth)).some((r:{href:string})=>r.href.includes("/availability"))).toBe(true);
      expect(await lookup(otherOrgAuth)).toHaveLength(0);
      expect(await lookup(agencyAuth)).toHaveLength(1);
      const data=await load();
      expect(data.setup.revision).toBe(2);
      const overview=(await req("get",route+"?view=overview",founderAuth).expect(200)).body;
      expect(overview.setup).toBeNull();
      expect(overview.profileSaved).toBe(true);
      expect(overview.total).toEqual(data.total);
      expect((await load(agencyAuth)).setup).toBeNull();
      expect((await load(otherOrgAuth)).setup.revision).toBe(0);
      const ad=data.tasks.find((t:{area:string})=>t.area==="Ads");
      expect(ad).toBeDefined();
      const task={kind:"task",key:ad.key,revision:0,action:"Assign",owner:data.members[0].id,due:data.today};
      await edit(task,agencyAuth).expect(403);
      await edit(task,otherOrgAuth).expect(404);
      await edit({...task,owner:"unknown"}).expect(400);
      const race=await Promise.all([edit(task),edit(task,opsAuth)]);
      expect(race.map(r=>r.status).sort()).toEqual([201,409]);
      const done={...task,action:"Resolve",revision:1,note:"Paused campaign",after:0};
      await edit(done).expect(400);
      await edit({...done,evidence:"ad log 42"}).expect(201);
      const row=async()=> (await load()).tasks.find((t:{key:string})=>t.key===ad.key);
      expect((await row()).changes[1].delta).toBe(ad.impact);
      expect(JSON.stringify(await load(agencyAuth))).not.toContain("ad log 42");
      await edit({...task,revision:2,action:"Reopen"}).expect(201);
      await edit({...task,revision:3,action:"Snooze",until:"2099-01-01"}).expect(201);
      expect((await row()).status).toBe("Snoozed");
      await edit({...task,revision:4,action:"Dismiss",note:"Duplicate"}).expect(201);
      expect((await row()).status).toBe("Dismissed");
    });
  });
});

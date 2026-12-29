import { BadRequestException } from "@nestjs/common";
import ExcelJS from "exceljs";
import Papa from "papaparse";
import { randomUUID } from "node:crypto";
import { paisa, safe } from "../../../common/finance";
import { sha256Hex } from "../../../common/utils/crypto.util";
import {
  assertRowCountWithinBounds,
  validateUploadedFileBuffer,
} from "../../../common/utils/file-validation.util";
import type {
  GrowthPriceObservationRecord,
  GrowthProviderKind,
  GrowthRankObservationRecord,
  QCommPlatform,
} from "../../../database/database.types";
import type {
  DemoSeedDto,
  InboundEmailFeedDto,
  PartnerFeedSyncDto,
} from "../dto/growth-intelligence.dto";

export interface NormalizedGrowthBatch {
  provider: GrowthProviderKind;
  batchRef: string;
  rankObservations: GrowthRankObservationRecord[];
  priceObservations: GrowthPriceObservationRecord[];
  suggestedKeywords?: Array<{
    keyword: string;
    niche: "snacks" | "beauty" | "supplements" | "general";
    targetCities: string[];
    targetPinCodes: string[];
    heroSkus: string[];
    competitorBrands: string[];
    heroUnitPricePaisa: number;
  }>;
}

export interface GrowthObservationProvider<TInput = unknown> {
  readonly providerId: GrowthProviderKind;
  normalize(
    organizationId: string,
    ownBrandName: string,
    input: TInput,
  ): Promise<NormalizedGrowthBatch>;
}

export function normalizeGrowthPlatform(raw: string): QCommPlatform {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  if (s.includes("blinkit") || s.includes("grofers")) return "Blinkit";
  if (s.includes("zepto")) return "Zepto";
  if (s.includes("instamart") || s.includes("swiggy")) return "Instamart";
  if (s.includes("bigbasket") || s.includes("bbnow") || s === "bb") return "BigBasket";
  if (s.includes("minute") || s.includes("flipkart")) return "Minutes";
  throw new BadRequestException(
    `Unsupported platform "${raw}". Expected Blinkit, Zepto, Swiggy Instamart, BigBasket, or Flipkart Minutes.`,
  );
}

export function normalizeKeywordKey(keyword: string): string {
  return keyword.trim().toLowerCase().replace(/\s+/g, " ");
}

export function normalizeCityName(city: string): string {
  const c = city.trim();
  if (!c) throw new BadRequestException("City is required on every growth observation.");
  const lower = c.toLowerCase();
  if (lower === "bangalore" || lower === "bengaluru") return "Bengaluru";
  if (lower === "gurgaon" || lower === "gurugram") return "Gurugram";
  if (lower === "bombay" || lower === "mumbai") return "Mumbai";
  if (lower === "new delhi" || lower === "delhi" || lower === "ncr") return "Delhi";
  if (lower === "hyderabad") return "Hyderabad";
  if (lower === "chennai" || lower === "madras") return "Chennai";
  if (lower === "pune") return "Pune";
  if (lower === "kolkata" || lower === "calcutta") return "Kolkata";
  return c.charAt(0).toUpperCase() + c.slice(1);
}

export function computeEffectivePer100Paisa(
  sellingPricePaisa: number,
  packSizeValue: number,
  packSizeUnit: "g" | "ml" | "unit",
): number {
  if (packSizeValue <= 0) throw new BadRequestException("Pack size must be positive.");
  if (packSizeUnit === "unit") {
    return safe(Math.round(sellingPricePaisa / packSizeValue));
  }
  return safe(Math.round((sellingPricePaisa * 100) / packSizeValue));
}

export function computeRankDedupHash(input: {
  organizationId: string;
  platform: QCommPlatform;
  city: string;
  pinCode: string;
  observedAt: string;
  normalizedKeyword: string;
  brandName: string;
  skuCode: string;
  slotType: "ORGANIC" | "SPONSORED";
  slotPosition: number;
}): string {
  return sha256Hex(
    [
      input.organizationId,
      input.platform,
      input.city.toLowerCase(),
      input.pinCode,
      input.observedAt,
      input.normalizedKeyword,
      input.brandName.trim().toLowerCase(),
      input.skuCode.trim().toUpperCase(),
      input.slotType,
      String(input.slotPosition),
    ].join("|"),
  );
}

export function computePriceDedupHash(input: {
  organizationId: string;
  platform: QCommPlatform;
  city: string;
  pinCode: string;
  observedAt: string;
  brandName: string;
  skuCode: string;
  sellingPricePaisa: number;
  mrpPaisa: number;
}): string {
  return sha256Hex(
    [
      input.organizationId,
      input.platform,
      input.city.toLowerCase(),
      input.pinCode,
      input.observedAt,
      input.brandName.trim().toLowerCase(),
      input.skuCode.trim().toUpperCase(),
      String(input.mrpPaisa),
      String(input.sellingPricePaisa),
    ].join("|"),
  );
}

function buildRankRecord(params: {
  organizationId: string;
  provider: GrowthProviderKind;
  batchRef: string;
  platform: string;
  city: string;
  pinCode: string;
  keyword: string;
  brandName: string;
  isOwnBrand: boolean;
  skuCode: string;
  productTitle: string;
  organicRank: number | null;
  sponsoredRank: number | null;
  slotPosition: number;
  slotType: "ORGANIC" | "SPONSORED";
  inStock?: boolean;
  mrpInr: number | string;
  sellingPriceInr: number | string;
  observedAt: string;
  nowIso: string;
}): GrowthRankObservationRecord {
  const platform = normalizeGrowthPlatform(params.platform);
  const city = normalizeCityName(params.city);
  const pinCode = params.pinCode.trim();
  if (!/^[1-9]\d{5}$/.test(pinCode)) {
    throw new BadRequestException(`Invalid 6-digit Indian PIN code "${params.pinCode}".`);
  }
  const ts = Date.parse(params.observedAt);
  if (!Number.isFinite(ts)) {
    throw new BadRequestException(`Invalid observedAt ISO timestamp "${params.observedAt}".`);
  }
  const observedAt = new Date(ts).toISOString();
  const normalizedKeyword = normalizeKeywordKey(params.keyword);
  const mrpPaisa = paisa(params.mrpInr);
  const sellingPricePaisa = paisa(params.sellingPriceInr);
  if (mrpPaisa < 0 || sellingPricePaisa < 0) {
    throw new BadRequestException("Prices cannot be negative.");
  }
  const organicRank =
    params.organicRank != null && params.organicRank >= 1 && params.organicRank <= 20
      ? Math.trunc(params.organicRank)
      : null;
  const sponsoredRank =
    params.sponsoredRank != null && params.sponsoredRank >= 1 && params.sponsoredRank <= 20
      ? Math.trunc(params.sponsoredRank)
      : null;
  const slotPosition = Math.max(
    1,
    Math.min(40, Math.trunc(params.slotPosition || organicRank || sponsoredRank || 21)),
  );

  const dedupHash = computeRankDedupHash({
    organizationId: params.organizationId,
    platform,
    city,
    pinCode,
    observedAt,
    normalizedKeyword,
    brandName: params.brandName,
    skuCode: params.skuCode,
    slotType: params.slotType,
    slotPosition,
  });

  return {
    id: `gro_${randomUUID().slice(0, 12)}`,
    organizationId: params.organizationId,
    dedupHash,
    provider: params.provider,
    batchRef: params.batchRef,
    platform,
    city,
    pinCode,
    keyword: params.keyword.trim(),
    normalizedKeyword,
    brandName: params.brandName.trim(),
    isOwnBrand: params.isOwnBrand,
    skuCode: params.skuCode.trim().toUpperCase(),
    productTitle: params.productTitle.trim(),
    organicRank,
    sponsoredRank,
    slotPosition,
    slotType: params.slotType,
    stockKnown: params.inStock !== undefined,
    inStock: params.inStock ?? true,
    mrpPaisa,
    sellingPricePaisa,
    observedAt,
    createdAt: params.nowIso,
  };
}

function buildPriceRecord(params: {
  organizationId: string;
  provider: GrowthProviderKind;
  batchRef: string;
  platform: string;
  city: string;
  pinCode: string;
  skuCode: string;
  brandName: string;
  isOwnBrand: boolean;
  matchedOwnSku?: string;
  productTitle: string;
  packSizeValue: number;
  packSizeUnit: "g" | "ml" | "unit" | "kg" | "l" | "pcs";
  mrpInr: number | string;
  sellingPriceInr: number | string;
  promoTag: string;
  inStock?: boolean;
  observedAt: string;
  nowIso: string;
}): GrowthPriceObservationRecord {
  const platform = normalizeGrowthPlatform(params.platform);
  const city = normalizeCityName(params.city);
  const pinCode = params.pinCode.trim();
  if (!/^[1-9]\d{5}$/.test(pinCode)) {
    throw new BadRequestException(`Invalid 6-digit Indian PIN code "${params.pinCode}".`);
  }
  const ts = Date.parse(params.observedAt);
  if (!Number.isFinite(ts)) {
    throw new BadRequestException(`Invalid observedAt ISO timestamp "${params.observedAt}".`);
  }
  const observedAt = new Date(ts).toISOString();
  const mrpPaisa = paisa(params.mrpInr);
  const sellingPricePaisa = paisa(params.sellingPriceInr);
  if (mrpPaisa <= 0 || sellingPricePaisa <= 0) {
    throw new BadRequestException("MRP and selling price must be strictly positive.");
  }
  const discountPaisa = Math.max(0, safe(mrpPaisa - sellingPricePaisa));
  const discountPct = mrpPaisa > 0 ? Math.round((discountPaisa * 1000) / mrpPaisa) / 10 : 0;
  const rawUnit = params.packSizeUnit;
  const packSizeUnit =
    rawUnit === "kg" ? "g" : rawUnit === "l" ? "ml" : rawUnit === "pcs" ? "unit" : rawUnit;
  const packSizeValue = params.packSizeValue * (rawUnit === "kg" || rawUnit === "l" ? 1000 : 1);
  if (
    !Number.isFinite(packSizeValue) ||
    packSizeValue < 0.001 ||
    packSizeValue > 100000 ||
    (packSizeUnit === "unit" && !Number.isInteger(packSizeValue))
  ) {
    throw new BadRequestException("Check the pack quantity. Piece counts must be whole numbers.");
  }
  const effectivePer100Paisa = computeEffectivePer100Paisa(
    sellingPricePaisa,
    packSizeValue,
    packSizeUnit,
  );

  const dedupHash = computePriceDedupHash({
    organizationId: params.organizationId,
    platform,
    city,
    pinCode,
    observedAt,
    brandName: params.brandName,
    skuCode: params.skuCode,
    sellingPricePaisa,
    mrpPaisa,
  });

  return {
    id: `gpo_${randomUUID().slice(0, 12)}`,
    organizationId: params.organizationId,
    dedupHash,
    provider: params.provider,
    batchRef: params.batchRef,
    platform,
    city,
    pinCode,
    skuCode: params.skuCode.trim().toUpperCase(),
    brandName: params.brandName.trim(),
    isOwnBrand: params.isOwnBrand,
    ...(params.matchedOwnSku ? { matchedOwnSku: params.matchedOwnSku.trim().toUpperCase() } : {}),
    productTitle: params.productTitle.trim(),
    packSizeValue,
    packSizeUnit,
    mrpPaisa,
    sellingPricePaisa,
    discountPaisa,
    discountPct,
    effectivePer100Paisa,
    promoTag: params.promoTag.trim(),
    stockKnown: params.inStock !== undefined,
    inStock: params.inStock ?? true,
    observedAt,
    createdAt: params.nowIso,
  };
}

// === 1. Authorized Brand Seller-Portal CSV / XLSX Upload Provider ===

export interface SellerUploadInput {
  fileName: string;
  buffer: Buffer;
}

function getField(row: Record<string, string>, aliases: string[]): string {
  for (const key of Object.keys(row)) {
    const clean = key
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, "");
    if (aliases.includes(clean)) return String(row[key] ?? "").trim();
  }
  return "";
}

async function parseSpreadsheetRows(
  fileName: string,
  buffer: Buffer,
): Promise<Array<Record<string, string>>> {
  const validated = validateUploadedFileBuffer(fileName, buffer);
  if (validated.format === "pdf") {
    throw new BadRequestException(
      "Upload a CSV or XLSX growth export file (PDF is not supported for tabular shelf feeds).",
    );
  }
  if (validated.format === "xlsx") {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(validated.cleanBuffer as unknown as ExcelJS.Buffer);
    const ws = wb.worksheets[0];
    if (!ws) throw new BadRequestException("XLSX workbook contains no sheets.");
    const headers: string[] = [];
    const out: Array<Record<string, string>> = [];
    ws.eachRow((row, rowNumber) => {
      const vals = (row.values as Array<unknown>).slice(1).map((v) => {
        if (v == null) return "";
        if (typeof v === "object" && "text" in (v as Record<string, unknown>)) {
          return String((v as { text: unknown }).text ?? "");
        }
        return String(v);
      });
      if (rowNumber === 1) {
        vals.forEach((h, idx) => {
          headers[idx] = h.trim();
        });
      } else if (vals.some((c) => c.trim().length > 0)) {
        const rec: Record<string, string> = {};
        headers.forEach((h, idx) => {
          if (h) rec[h] = (vals[idx] ?? "").trim();
        });
        out.push(rec);
      }
    });
    assertRowCountWithinBounds(out.length);
    return out;
  }

  const csvText = validated.cleanBuffer.toString("utf8");
  const parsed = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: "greedy",
  });
  if (parsed.errors.length > 0 && parsed.data.length === 0) {
    throw new BadRequestException(`CSV parse error: ${parsed.errors[0].message}`);
  }
  assertRowCountWithinBounds(parsed.data.length);
  return parsed.data;
}

export class SellerPortalUploadProvider implements GrowthObservationProvider<SellerUploadInput> {
  readonly providerId: GrowthProviderKind = "SELLER_PORTAL_UPLOAD";

  async normalize(
    organizationId: string,
    ownBrandName: string,
    input: SellerUploadInput,
    overrideProvider: GrowthProviderKind = this.providerId,
  ): Promise<NormalizedGrowthBatch> {
    const rawRows = await parseSpreadsheetRows(input.fileName, input.buffer);
    if (rawRows.length === 0) {
      throw new BadRequestException("Uploaded growth file contains zero data rows.");
    }
    const batchRef = `upl_${sha256Hex(input.buffer).slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const rankObservations: GrowthRankObservationRecord[] = [];
    const priceObservations: GrowthPriceObservationRecord[] = [];
    const ownBrandLower = ownBrandName.trim().toLowerCase();

    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i];
      const platform = getField(r, ["platform", "marketplace", "channel"]);
      const city = getField(r, ["city", "market", "location"]);
      const pinCode = getField(r, ["pincode", "pin", "postalcode"]);
      const keyword = getField(r, ["keyword", "searchterm", "query"]);
      const brandName = getField(r, ["brand", "brandname"]) || ownBrandName;
      const isOwnRaw = getField(r, ["isownbrand", "ownbrand", "isown"]).toLowerCase();
      const isOwnBrand =
        isOwnRaw === "true" ||
        isOwnRaw === "1" ||
        isOwnRaw === "yes" ||
        brandName.trim().toLowerCase() === ownBrandLower;
      const skuCode = getField(r, ["sku", "skucode", "internalsku", "itemcode"]);
      if (!skuCode) throw new BadRequestException("A SKU is required on row " + (i + 2));
      const productTitle = getField(r, ["producttitle", "title", "product", "itemname"]) || skuCode;
      const mrpStr = getField(r, ["mrp", "mrpinr"]) || "0";
      const spStr = getField(r, ["sellingprice", "sellingpriceinr", "price", "sp"]) || "0";
      const observedAt = getField(r, ["observedat", "timestamp", "date"]);
      const inStockRaw = getField(r, ["instock", "available"]).toLowerCase();
      if (
        inStockRaw &&
        !["true", "1", "yes", "false", "0", "no", "oos", "unknown"].includes(inStockRaw)
      )
        throw new BadRequestException("Use true, false or unknown for stock on row " + (i + 2));
      const inStock = !["false", "0", "no", "oos"].includes(inStockRaw);

      if (keyword) {
        const orgRankRaw = getField(r, ["organicrank", "orgrank"]);
        const sponRankRaw = getField(r, ["sponsoredrank", "adrank", "sponrank"]);
        const slotPosRaw = getField(r, ["slotposition", "slot", "position"]);
        const slotTypeRaw = getField(r, ["slottype", "ranktype"]).toUpperCase();
        const organicRank = orgRankRaw && Number(orgRankRaw) > 0 ? Number(orgRankRaw) : null;
        const sponsoredRank = sponRankRaw && Number(sponRankRaw) > 0 ? Number(sponRankRaw) : null;
        const slotType: "ORGANIC" | "SPONSORED" =
          slotTypeRaw === "SPONSORED" || (sponsoredRank !== null && organicRank === null)
            ? "SPONSORED"
            : "ORGANIC";
        const slotPosition =
          slotPosRaw && Number(slotPosRaw) > 0
            ? Number(slotPosRaw)
            : (organicRank ?? sponsoredRank ?? 21);

        rankObservations.push(
          buildRankRecord({
            organizationId,
            provider: overrideProvider,
            batchRef,
            platform,
            city,
            pinCode,
            keyword,
            brandName,
            isOwnBrand,
            skuCode,
            productTitle,
            organicRank,
            sponsoredRank,
            slotPosition,
            slotType,
            inStock: ["true", "1", "yes", "false", "0", "no", "oos"].includes(inStockRaw)
              ? inStock
              : undefined,
            mrpInr: mrpStr,
            sellingPriceInr: spStr,
            observedAt,
            nowIso,
          }),
        );
      }

      // If price columns are explicitly provided, record price observation too
      const hasExplicitPrice =
        Boolean(getField(r, ["sellingprice", "sellingpriceinr", "price", "sp"])) &&
        Boolean(getField(r, ["mrp", "mrpinr"]));
      if (hasExplicitPrice) {
        const packVal = Number(getField(r, ["packsize", "packsizevalue", "weight", "volume"]));
        const unitRaw = getField(r, ["packunit", "packsizeunit", "unit"]).toLowerCase();
        if (
          !Number.isFinite(packVal) ||
          packVal <= 0 ||
          !["g", "ml", "unit", "pcs", "kg", "l"].includes(unitRaw)
        )
          throw new BadRequestException(
            "Enter a positive pack size and unit (g, kg, ml, l, unit or pcs) on row " + (i + 2),
          );
        const packSizeUnit = unitRaw as "g" | "ml" | "unit" | "kg" | "l" | "pcs";
        const promoTag = getField(r, ["promotag", "promo", "offer"]);
        const matchedOwnSku = getField(r, ["matchedownsku", "ownsku", "benchmarksku"]) || undefined;

        priceObservations.push(
          buildPriceRecord({
            organizationId,
            provider: overrideProvider,
            batchRef,
            platform,
            city,
            pinCode,
            skuCode,
            brandName,
            isOwnBrand,
            matchedOwnSku,
            productTitle,
            packSizeValue: packVal,
            packSizeUnit,
            mrpInr: mrpStr,
            sellingPriceInr: spStr,
            promoTag,
            inStock: ["true", "1", "yes", "false", "0", "no", "oos"].includes(inStockRaw)
              ? inStock
              : undefined,
            observedAt,
            nowIso,
          }),
        );
      }
    }

    if (rankObservations.length === 0 && priceObservations.length === 0) {
      throw new BadRequestException(
        "No valid rank or pricing rows found. Include Platform, City, PinCode, and either Keyword/Rank or MRP/SellingPrice columns.",
      );
    }

    return { provider: overrideProvider, batchRef, rankObservations, priceObservations };
  }
}

// === 2. Inbound @ingest / OAuth Email Feed Provider ===

export class InboundEmailFeedProvider implements GrowthObservationProvider<InboundEmailFeedDto> {
  readonly providerId: GrowthProviderKind = "INBOUND_EMAIL_FEED";
  private readonly uploader = new SellerPortalUploadProvider();

  async normalize(
    organizationId: string,
    ownBrandName: string,
    input: InboundEmailFeedDto,
  ): Promise<NormalizedGrowthBatch> {
    const buffer = Buffer.from(input.contentBase64, "base64");
    return this.uploader.normalize(
      organizationId,
      input.ownBrandName || ownBrandName,
      { fileName: input.fileName, buffer },
      this.providerId,
    );
  }
}

// === 3. Pluggable Licensed Data-Partner Webhook / JSON Provider ===

export class LicensedPartnerWebhookProvider implements GrowthObservationProvider<PartnerFeedSyncDto> {
  readonly providerId: GrowthProviderKind = "LICENSED_PARTNER_WEBHOOK";

  async normalize(
    organizationId: string,
    ownBrandName: string,
    input: PartnerFeedSyncDto,
  ): Promise<NormalizedGrowthBatch> {
    const nowIso = new Date().toISOString();
    const batchRef = input.batchRef || `ptn_${randomUUID().slice(0, 10)}`;
    const ownLower = ownBrandName.trim().toLowerCase();

    const rankObservations = input.rankObservations.map((r) =>
      buildRankRecord({
        organizationId,
        provider: this.providerId,
        batchRef,
        platform: r.platform,
        city: r.city,
        pinCode: r.pinCode,
        keyword: r.keyword,
        brandName: r.brandName,
        isOwnBrand: r.isOwnBrand || r.brandName.trim().toLowerCase() === ownLower,
        skuCode: r.skuCode,
        productTitle: r.productTitle,
        organicRank: r.organicRank,
        sponsoredRank: r.sponsoredRank,
        slotPosition: r.slotPosition,
        slotType: r.slotType,
        inStock: r.inStock,
        mrpInr: r.mrpInr,
        sellingPriceInr: r.sellingPriceInr,
        observedAt: r.observedAt,
        nowIso,
      }),
    );

    const priceObservations = input.priceObservations.map((p) =>
      buildPriceRecord({
        organizationId,
        provider: this.providerId,
        batchRef,
        platform: p.platform,
        city: p.city,
        pinCode: p.pinCode,
        skuCode: p.skuCode,
        brandName: p.brandName,
        isOwnBrand: p.isOwnBrand || p.brandName.trim().toLowerCase() === ownLower,
        matchedOwnSku: p.matchedOwnSku,
        productTitle: p.productTitle,
        packSizeValue: p.packSizeValue,
        packSizeUnit: p.packSizeUnit,
        mrpInr: p.mrpInr,
        sellingPriceInr: p.sellingPriceInr,
        promoTag: p.promoTag,
        inStock: p.inStock,
        observedAt: p.observedAt,
        nowIso,
      }),
    );

    return { provider: this.providerId, batchRef, rankObservations, priceObservations };
  }
}

// === 4. Deterministic Niche Sandbox / Demo Feed Provider (Snacks, Beauty, Supplements) ===

export class NicheSandboxDemoProvider implements GrowthObservationProvider<DemoSeedDto> {
  readonly providerId: GrowthProviderKind = "NICHE_SANDBOX_DEMO";

  async normalize(
    organizationId: string,
    ownBrandName: string,
    input: DemoSeedDto,
  ): Promise<NormalizedGrowthBatch> {
    const brand = input.ownBrandName?.trim() || ownBrandName || "PulseBrand";
    const batchRef = `demo_${input.niche}`;
    const anchorMs =
      Math.floor((Date.now() - 6 * 3_600_000) / 86_400_000) * 86_400_000 + 6 * 3_600_000;
    const nowIso = new Date(anchorMs).toISOString();
    const dayIso = (daysAgo: number) => new Date(anchorMs - daysAgo * 86_400_000).toISOString();

    const cities: Array<{ city: string; pin: string }> = [
      { city: "Mumbai", pin: "400001" },
      { city: "Delhi", pin: "110001" },
      { city: "Bengaluru", pin: "560001" },
      { city: "Gurugram", pin: "122001" },
    ];
    const platforms: QCommPlatform[] = ["Blinkit", "Zepto", "Instamart", "BigBasket", "Minutes"];

    type NichePack = {
      niche: "snacks" | "beauty" | "supplements";
      keyword: string;
      ownSku: string;
      ownTitle: string;
      packSize: number;
      packUnit: "g" | "ml" | "unit";
      mrpInr: number;
      baseSpInr: number;
      competitors: Array<{
        brand: string;
        sku: string;
        title: string;
        packSize: number;
        mrpInr: number;
        spInr: number;
        promo: string;
      }>;
    };

    const catalog: NichePack[] = [
      {
        niche: "snacks",
        keyword: "protein bar",
        ownSku: "PB-CHOCO-60G",
        ownTitle: `${brand} Dark Choco Protein Bar 60g`,
        packSize: 60,
        packUnit: "g",
        mrpInr: 120,
        baseSpInr: 108,
        competitors: [
          {
            brand: "The Whole Truth",
            sku: "TWT-PB-52G",
            title: "TWT Double Cocoa Protein Bar 52g",
            packSize: 52,
            mrpInr: 120,
            spInr: 89,
            promo: "Flash Deal",
          },
          {
            brand: "YogaBar",
            sku: "YB-PB-70G",
            title: "YogaBar 20g Protein Bar 70g",
            packSize: 70,
            mrpInr: 130,
            spInr: 95,
            promo: "Super Saver",
          },
          {
            brand: "RiteBite Max",
            sku: "RB-MAX-65G",
            title: "RiteBite Max Protein Choco 65g",
            packSize: 65,
            mrpInr: 125,
            spInr: 112,
            promo: "",
          },
          {
            brand: "SuperYou",
            sku: "SY-WAFER-40G",
            title: "SuperYou Protein Wafer Bar 40g",
            packSize: 40,
            mrpInr: 80,
            spInr: 72,
            promo: "Combo",
          },
        ],
      },
      {
        niche: "snacks",
        keyword: "makhana",
        ownSku: "MK-PERI-90G",
        ownTitle: `${brand} Peri Peri Roasted Makhana 90g`,
        packSize: 90,
        packUnit: "g",
        mrpInr: 199,
        baseSpInr: 175,
        competitors: [
          {
            brand: "Farmley",
            sku: "FM-MK-90G",
            title: "Farmley Peri Peri Makhana 90g",
            packSize: 90,
            mrpInr: 199,
            spInr: 149,
            promo: "Flash Deal",
          },
          {
            brand: "Too Yumm!",
            sku: "TY-MK-80G",
            title: "Too Yumm Cream & Onion Makhana 80g",
            packSize: 80,
            mrpInr: 180,
            spInr: 145,
            promo: "Super Saver",
          },
        ],
      },
      {
        niche: "beauty",
        keyword: "vitamin c serum",
        ownSku: "VC-SERUM-30ML",
        ownTitle: `${brand} 15% Vitamin C Face Serum 30ml`,
        packSize: 30,
        packUnit: "ml",
        mrpInr: 699,
        baseSpInr: 599,
        competitors: [
          {
            brand: "Minimalist",
            sku: "MIN-VC-30ML",
            title: "Minimalist 10% Vitamin C Serum 30ml",
            packSize: 30,
            mrpInr: 699,
            spInr: 539,
            promo: "Flash Deal",
          },
          {
            brand: "Plum",
            sku: "PLM-VC-30ML",
            title: "Plum 15% Mandarin Vitamin C 30ml",
            packSize: 30,
            mrpInr: 790,
            spInr: 550,
            promo: "Combo",
          },
          {
            brand: "The Derma Co",
            sku: "TDC-VC-30ML",
            title: "Derma Co 10% C-Cinamide Serum 30ml",
            packSize: 30,
            mrpInr: 649,
            spInr: 499,
            promo: "Super Saver",
          },
        ],
      },
      {
        niche: "supplements",
        keyword: "whey protein isolate",
        ownSku: "WHEY-ISO-1KG",
        ownTitle: `${brand} Cold-Filtered Whey Isolate 1kg`,
        packSize: 1000,
        packUnit: "g",
        mrpInr: 3499,
        baseSpInr: 2999,
        competitors: [
          {
            brand: "MuscleBlaze",
            sku: "MB-ISO-1KG",
            title: "MuscleBlaze Biozyme Iso-Zero 1kg",
            packSize: 1000,
            mrpInr: 3599,
            spInr: 2649,
            promo: "Flash Deal",
          },
          {
            brand: "Avvatar",
            sku: "AVV-ISO-1KG",
            title: "Avvatar Isorich Whey 1kg",
            packSize: 1000,
            mrpInr: 3499,
            spInr: 2799,
            promo: "Super Saver",
          },
        ],
      },
    ];

    const selected = catalog.filter((c) => input.niche === "all" || c.niche === input.niche);
    const rankObservations: GrowthRankObservationRecord[] = [];
    const priceObservations: GrowthPriceObservationRecord[] = [];

    for (const pack of selected) {
      for (let pIdx = 0; pIdx < platforms.length; pIdx++) {
        const platform = platforms[pIdx];
        for (let cIdx = 0; cIdx < cities.length; cIdx++) {
          const { city, pin } = cities[cIdx];
          for (const daysAgo of [30, 14, 7, 0]) {
            const observedAt = dayIso(daysAgo);
            // Engineer realistic rank movement: strong 30d/7d ago (#2-#4), dropping >=4 spots on Blinkit Mumbai & Zepto Delhi today!
            const baseRank = ((pIdx + cIdx) % 4) + 2;
            const dropToday =
              daysAgo === 0 &&
              ((platform === "Blinkit" && city === "Mumbai") ||
                (platform === "Zepto" && city === "Delhi"))
                ? 5
                : daysAgo === 0 && platform === "Instamart" && city === "Gurugram"
                  ? 4
                  : 0;
            const ownOrgRank = Math.min(18, baseRank + dropToday);
            const ownSponRank = (pIdx + cIdx) % 2 === 0 ? Math.max(1, baseRank - 1) : null;

            rankObservations.push(
              buildRankRecord({
                organizationId,
                provider: this.providerId,
                batchRef,
                platform,
                city,
                pinCode: pin,
                keyword: pack.keyword,
                brandName: brand,
                isOwnBrand: true,
                skuCode: pack.ownSku,
                productTitle: pack.ownTitle,
                organicRank: ownOrgRank,
                sponsoredRank: ownSponRank,
                slotPosition: ownOrgRank,
                slotType: "ORGANIC",
                inStock: true,
                mrpInr: pack.mrpInr,
                sellingPriceInr: pack.baseSpInr,
                observedAt,
                nowIso,
              }),
            );

            if (ownSponRank !== null) {
              rankObservations.push(
                buildRankRecord({
                  organizationId,
                  provider: this.providerId,
                  batchRef,
                  platform,
                  city,
                  pinCode: pin,
                  keyword: pack.keyword,
                  brandName: brand,
                  isOwnBrand: true,
                  skuCode: pack.ownSku,
                  productTitle: pack.ownTitle,
                  organicRank: null,
                  sponsoredRank: ownSponRank,
                  slotPosition: ownSponRank,
                  slotType: "SPONSORED",
                  inStock: true,
                  mrpInr: pack.mrpInr,
                  sellingPriceInr: pack.baseSpInr,
                  observedAt,
                  nowIso,
                }),
              );
            }

            // Competitor shelf slots (Top 10 / Top 20)
            pack.competitors.forEach((comp, compIdx) => {
              const compSlot = [
                1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
              ].filter((slot) => slot !== ownOrgRank && slot !== ownSponRank)[compIdx];
              rankObservations.push(
                buildRankRecord({
                  organizationId,
                  provider: this.providerId,
                  batchRef,
                  platform,
                  city,
                  pinCode: pin,
                  keyword: pack.keyword,
                  brandName: comp.brand,
                  isOwnBrand: false,
                  skuCode: comp.sku,
                  productTitle: comp.title,
                  organicRank: compSlot,
                  sponsoredRank: compIdx === 0 ? 1 : null,
                  slotPosition: compSlot,
                  slotType: "ORGANIC",
                  inStock: true,
                  mrpInr: comp.mrpInr,
                  sellingPriceInr: comp.spInr,
                  observedAt,
                  nowIso,
                }),
              );
            });

            // Own pricing: introduce city dispersion (Mumbai higher, Delhi discounted, Zepto deep unauthorized 26% discount today)
            const cityFactor = city === "Mumbai" ? 1.04 : city === "Delhi" ? 0.93 : 1.0;
            const unauthorizedDrop =
              daysAgo === 0 && platform === "Zepto" && city === "Bengaluru" ? 0.72 : 1.0;
            const ownSp = Math.round(
              unauthorizedDrop < 1 ? pack.mrpInr * unauthorizedDrop : pack.baseSpInr * cityFactor,
            );

            priceObservations.push(
              buildPriceRecord({
                organizationId,
                provider: this.providerId,
                batchRef,
                platform,
                city,
                pinCode: pin,
                skuCode: pack.ownSku,
                brandName: brand,
                isOwnBrand: true,
                matchedOwnSku: pack.ownSku,
                productTitle: pack.ownTitle,
                packSizeValue: pack.packSize,
                packSizeUnit: pack.packUnit,
                mrpInr: pack.mrpInr,
                sellingPriceInr: ownSp,
                promoTag: unauthorizedDrop < 1 ? "Platform Markdown" : "",
                inStock: true,
                observedAt,
                nowIso,
              }),
            );

            if (daysAgo === 0 || daysAgo === 7 || daysAgo === 14) {
              for (const comp of pack.competitors) {
                const compSp = daysAgo === 0 ? comp.spInr : Math.round(comp.spInr * 1.04);
                priceObservations.push(
                  buildPriceRecord({
                    organizationId,
                    provider: this.providerId,
                    batchRef,
                    platform,
                    city,
                    pinCode: pin,
                    skuCode: comp.sku,
                    brandName: comp.brand,
                    isOwnBrand: false,
                    matchedOwnSku: pack.ownSku,
                    productTitle: comp.title,
                    packSizeValue: comp.packSize,
                    packSizeUnit: pack.packUnit,
                    mrpInr: comp.mrpInr,
                    sellingPriceInr: compSp,
                    promoTag: comp.promo,
                    inStock: true,
                    observedAt,
                    nowIso,
                  }),
                );
              }
            }
          }
        }
      }
    }

    return {
      provider: this.providerId,
      batchRef,
      rankObservations,
      priceObservations,
      suggestedKeywords: selected.map((s) => ({
        keyword: s.keyword,
        niche: s.niche,
        targetCities: cities.map((c) => c.city),
        targetPinCodes: cities.map((c) => c.pin),
        heroSkus: [s.ownSku],
        competitorBrands: s.competitors.map((c) => c.brand),
        heroUnitPricePaisa: paisa(s.baseSpInr),
      })),
    };
  }
}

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
  GrowthAdPerformanceRecord,
  GrowthAdPlatform,
  GrowthAdSourceKind,
} from "../../../database/database.types";

export interface ParsedAdBatch {
  fileHash: string;
  detectedPlatform: GrowthAdPlatform | "MULTI";
  parsedRowsCount: number;
  records: GrowthAdPerformanceRecord[];
}

export function normalizeAdPlatform(raw?: string, fallbackHint?: string): GrowthAdPlatform {
  const probe = `${raw ?? ""} ${fallbackHint ?? ""}`
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  if (probe.includes("blinkit") || probe.includes("grofers")) return "Blinkit";
  if (probe.includes("zepto")) return "Zepto";
  if (probe.includes("instamart") || probe.includes("swiggy") || probe.includes("brandverse")) {
    return "Instamart";
  }
  if (
    probe.includes("bigbasket") ||
    probe.includes("bbads") ||
    probe.includes("bbnow") ||
    probe === "bb"
  ) {
    return "BigBasket";
  }
  throw new BadRequestException(
    `Unsupported ad platform "${raw || fallbackHint || "unknown"}". Supported ad reports: Blinkit Brand Ads, Zepto Ads, Swiggy Instamart Ads, and BigBasket Ads.`,
  );
}

export function normalizeAdCity(raw?: string): string {
  const c = (raw ?? "").trim();
  if (
    !c ||
    c.toLowerCase() === "all" ||
    c.toLowerCase() === "national" ||
    c.toLowerCase() === "pan india"
  ) {
    return "Pan-India";
  }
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

export function normalizeAdDate(raw?: string): string {
  const s = (raw ?? "").trim();
  if (!s) throw new BadRequestException("Ad report row is missing a report date.");
  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s);
  const iso = dmy
    ? [dmy[3], dmy[2].padStart(2, "0"), dmy[1].padStart(2, "0")].join("-")
    : s.split("T")[0];
  if (
    /^\d{4}-\d{2}-\d{2}$/.test(iso) &&
    Number.isFinite(Date.parse(iso)) &&
    new Date(iso).toISOString().slice(0, 10) === iso
  )
    return iso;
  throw new BadRequestException(
    `Invalid date "${raw}" in ad report. Expected YYYY-MM-DD or DD-MM-YYYY.`,
  );
}

export function normalizeKeyword(raw?: string): string {
  return (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function cleanNum(raw: unknown, fieldName: string, allowEmpty = true): number {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    if (allowEmpty) return 0;
    throw new BadRequestException(`Missing required numeric value for "${fieldName}".`);
  }
  const cleaned = String(raw)
    .replace(/[₹,\s]/g, "")
    .replace(/^rs\.?/i, "");
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) {
    throw new BadRequestException(
      `Invalid non-negative numeric value "${String(raw)}" for "${fieldName}".`,
    );
  }
  return n;
}

function canonHeader(h: string): string {
  return h
    .trim()
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function pickCol(row: Record<string, unknown>, aliases: string[]): string {
  for (const a of aliases) {
    if (row[a] !== undefined && row[a] !== null && String(row[a]).trim() !== "") {
      return String(row[a]).trim();
    }
  }
  return "";
}

function hasAnyCol(headers: Set<string>, aliases: string[]): boolean {
  return aliases.some((a) => headers.has(a));
}

function inferPlatformFromHeaders(
  headers: Set<string>,
  fileName: string,
): GrowthAdPlatform | undefined {
  if (headers.has("adset_name") || headers.has("direct_gmv") || headers.has("taps")) {
    return "Zepto";
  }
  if (headers.has("asset_group") || headers.has("halo_sales")) {
    return "Blinkit";
  }
  if (headers.has("bb_sku")) {
    return "BigBasket";
  }
  if (headers.has("direct_attributed_sales") || headers.has("keyword_placement")) {
    return "Instamart";
  }
  try {
    return normalizeAdPlatform(undefined, fileName);
  } catch {
    return undefined;
  }
}

export function computeAdLineHash(params: {
  organizationId: string;
  platform: GrowthAdPlatform;
  date: string;
  city: string;
  campaignName: string;
  adGroupName: string;
  normalizedKeyword: string;
  skuCode: string;
}): string {
  const parts = [
    params.organizationId,
    params.platform,
    params.date,
    params.city.trim().toLowerCase(),
    params.campaignName.trim().toLowerCase(),
    params.adGroupName.trim().toLowerCase(),
    params.normalizedKeyword,
    params.skuCode.trim().toUpperCase(),
  ];
  return sha256Hex(parts.some((s) => s.includes("|")) ? JSON.stringify(parts) : parts.join("|"));
}

export function buildAdPerformanceRecord(params: {
  id?: string;
  organizationId: string;
  fileHash: string;
  sourceKind: GrowthAdSourceKind;
  platform: GrowthAdPlatform;
  campaignName: string;
  adGroupName?: string;
  keyword?: string;
  skuCode: string;
  productTitle?: string;
  city?: string;
  date: string;
  impressions: number;
  clicks: number;
  spendPaise: number;
  directSalesPaise: number;
  indirectSalesPaise: number;
  totalSalesPaise?: number;
  orders: number;
  dailyBudgetPaise?: number;
  nowIso?: string;
}): GrowthAdPerformanceRecord {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const city = normalizeAdCity(params.city);
  const date = normalizeAdDate(params.date);
  const campaignName = params.campaignName.trim() || "Untitled Campaign";
  const adGroupName = (params.adGroupName ?? "").trim() || "Primary Ad Group";
  const keyword = (params.keyword ?? "").trim();
  const normalizedKeyword = normalizeKeyword(keyword);
  const skuCode = params.skuCode.trim().toUpperCase();
  if (!skuCode) {
    throw new BadRequestException(
      `Ad report row on ${date} (${campaignName}) is missing an advertised SKU code.`,
    );
  }

  const impressions = Math.max(0, Math.round(params.impressions));
  const clicks = Math.max(0, Math.round(params.clicks));
  const spendPaise = safe(Math.max(0, Math.round(params.spendPaise)));
  const directSalesPaise = safe(Math.max(0, Math.round(params.directSalesPaise)));
  let indirectSalesPaise = safe(Math.max(0, Math.round(params.indirectSalesPaise)));
  let totalSalesPaise = safe(directSalesPaise + indirectSalesPaise);

  if (params.totalSalesPaise !== undefined && params.totalSalesPaise > 0) {
    const explicitTotal = safe(Math.round(params.totalSalesPaise));
    if (directSalesPaise === 0 && indirectSalesPaise === 0) {
      totalSalesPaise = explicitTotal;
    } else if (explicitTotal >= directSalesPaise) {
      totalSalesPaise = explicitTotal;
      indirectSalesPaise = safe(explicitTotal - directSalesPaise);
    }
  }

  const ctr = impressions > 0 ? Math.round((clicks / impressions) * 10000) / 100 : 0;
  const roas = spendPaise > 0 ? Math.round((totalSalesPaise / spendPaise) * 100) / 100 : null;
  const acos =
    totalSalesPaise > 0 ? Math.round((spendPaise / totalSalesPaise) * 10000) / 100 : null;
  const cpcPaise = clicks > 0 ? safe(Math.round(spendPaise / clicks)) : 0;
  const orders = Math.max(0, Math.round(params.orders));
  const dailyBudgetPaise = safe(Math.max(0, Math.round(params.dailyBudgetPaise ?? 0)));

  const lineHash = computeAdLineHash({
    organizationId: params.organizationId,
    platform: params.platform,
    date,
    city,
    campaignName,
    adGroupName,
    normalizedKeyword,
    skuCode,
  });

  return {
    id: params.id ?? `gadr_${randomUUID().slice(0, 12)}`,
    organizationId: params.organizationId,
    lineHash,
    lastFileHash: params.fileHash,
    sourceKind: params.sourceKind,
    platform: params.platform,
    campaignName,
    adGroupName,
    keyword,
    normalizedKeyword,
    skuCode,
    productTitle: (params.productTitle ?? "").trim() || skuCode,
    city,
    date,
    impressions,
    clicks,
    ctr,
    spendPaise,
    directSalesPaise,
    attributionKnown: directSalesPaise + indirectSalesPaise === totalSalesPaise,
    impressionsKnown: true,
    clicksKnown: true,
    indirectSalesPaise,
    totalSalesPaise,
    roas,
    acos,
    cpcPaise,
    orders,
    dailyBudgetPaise,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

async function extractNormalizedTableRows(
  fileName: string,
  buffer: Buffer,
): Promise<{ headers: Set<string>; rows: Record<string, unknown>[] }> {
  const validated = validateUploadedFileBuffer(fileName, buffer);
  if (validated.format === "pdf") throw new BadRequestException("Choose a CSV or XLSX ad report.");
  if (validated.format === "csv") {
    const text = validated.cleanBuffer.toString("utf8").trim();
    if (!text) throw new BadRequestException("Uploaded ad report CSV is empty.");
    const parsed = Papa.parse<Record<string, unknown>>(text, {
      header: true,
      skipEmptyLines: "greedy",
      transformHeader: canonHeader,
    });
    if (parsed.errors.length)
      throw new BadRequestException("Malformed CSV. Check column counts and quoting.");
    assertRowCountWithinBounds(parsed.data.length);
    if (parsed.data.length === 0) {
      throw new BadRequestException("Uploaded ad report CSV contains zero data rows.");
    }
    return {
      headers: new Set((parsed.meta.fields ?? []).map(canonHeader)),
      rows: parsed.data,
    };
  }

  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(validated.cleanBuffer as unknown as ExcelJS.Buffer);
  } catch {
    throw new BadRequestException("Could not read XLSX report.");
  }
  const ws = wb.worksheets[0];
  if (!ws || ws.rowCount < 2) {
    throw new BadRequestException("Uploaded ad report XLSX has no data rows.");
  }
  const headerVals: string[] = [];
  ws.getRow(1).eachCell({ includeEmpty: true }, (cell, colNumber) => {
    headerVals[colNumber] = canonHeader(String(cell.text || cell.value || ""));
  });
  const rows: Record<string, unknown>[] = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    if (!row.hasValues) continue;
    const obj: Record<string, unknown> = {};
    let nonEmpty = false;
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const key = headerVals[colNumber];
      if (!key) return;
      const val =
        cell.value instanceof Date
          ? cell.value.toISOString()
          : cell.text || String(cell.value ?? "");
      if (val.trim() !== "") nonEmpty = true;
      obj[key] = val.trim();
    });
    if (nonEmpty) rows.push(obj);
  }
  assertRowCountWithinBounds(rows.length);
  if (rows.length === 0) {
    throw new BadRequestException("Uploaded ad report XLSX contains zero non-empty rows.");
  }
  return {
    headers: new Set(headerVals.filter(Boolean)),
    rows,
  };
}

export async function parseQuickCommerceAdReport(params: {
  organizationId: string;
  fileName: string;
  buffer: Buffer;
  sourceKind: GrowthAdSourceKind;
  defaultPlatform?: GrowthAdPlatform;
}): Promise<ParsedAdBatch> {
  const rawHash = sha256Hex(params.buffer);
  const { headers, rows } = await extractNormalizedTableRows(params.fileName, params.buffer);

  const spendAliases = [
    "spend",
    "ad_spend",
    "ad_spend_inr",
    "spend_inr",
    "spend_rs",
    "cost",
    "cost_inr",
    "total_spend",
  ];
  const skuAliases = [
    "sku",
    "sku_code",
    "internal_sku",
    "product_sku",
    "item_id",
    "bb_sku",
    "advertised_sku",
  ];
  const dateAliases = ["date", "report_date", "transaction_date", "day", "ad_date"];

  if (
    !hasAnyCol(headers, spendAliases) ||
    !hasAnyCol(headers, skuAliases) ||
    !hasAnyCol(headers, dateAliases)
  ) {
    throw new BadRequestException(
      "Ad report is missing required columns. Include Date, Advertised SKU (sku / item_id / product_sku / bb_sku), and Ad Spend (spend / ad_spend / cost).",
    );
  }

  const inferredPlatform =
    params.defaultPlatform ?? inferPlatformFromHeaders(headers, params.fileName);
  const fileHash = hasAnyCol(headers, ["platform", "channel", "marketplace", "ad_platform"])
    ? rawHash
    : sha256Hex(rawHash + "|" + (inferredPlatform ?? ""));
  const nowIso = new Date().toISOString();

  // Deduplicate/coalesce identical lineHash rows inside the same file deterministically
  const byLineHash = new Map<string, GrowthAdPerformanceRecord>();
  const platformsSeen = new Set<GrowthAdPlatform>();

  for (let idx = 0; idx < rows.length; idx++) {
    const raw = rows[idx];
    const rowPlatformRaw = pickCol(raw, ["platform", "channel", "marketplace", "ad_platform"]);
    const platform = rowPlatformRaw
      ? normalizeAdPlatform(rowPlatformRaw)
      : inferredPlatform
        ? inferredPlatform
        : normalizeAdPlatform(undefined, params.fileName);
    platformsSeen.add(platform);

    const date = pickCol(raw, dateAliases);
    if (
      !pickCol(raw, [
        "total_sales",
        "total_sales_inr",
        "total_revenue",
        "total_gmv",
        "attributed_sales",
        "sales",
        "revenue",
        "direct_sales",
        "direct_sales_inr",
        "direct_revenue",
        "direct_gmv",
        "direct_attributed_sales",
        "indirect_sales",
        "indirect_sales_inr",
        "indirect_revenue",
        "halo_sales",
        "assisted_gmv",
        "indirect_gmv",
        "indirect_attributed_sales",
      ]) ||
      !pickCol(raw, ["orders", "conversions", "attributed_orders", "total_orders", "units_sold"])
    )
      throw new BadRequestException(
        "Report attributed sales and orders, including zeroes, on row " + (idx + 2),
      );
    const city = pickCol(raw, ["city", "city_name", "location", "geo", "market"]);
    const campaignName =
      pickCol(raw, ["campaign_name", "campaign", "campaign_title"]) ||
      `${platform} Sponsored Campaign`;
    const adGroupName =
      pickCol(raw, ["ad_group", "ad_group_name", "adset_name", "adgroup", "asset_group"]) ||
      "Primary Ad Group";
    const keyword = pickCol(raw, [
      "keyword",
      "search_term",
      "targeting_keyword",
      "keyword_placement",
      "query",
      "target",
    ]);
    const skuCode = pickCol(raw, skuAliases);
    const productTitle = pickCol(raw, ["product_title", "product_name", "sku_title", "item_name"]);

    const impressionsKnown = !!pickCol(raw, ["impressions", "views", "ad_impressions", "imps"]);
    const clicksKnown = !!pickCol(raw, ["clicks", "taps", "ad_clicks"]);
    const impressions = cleanNum(
      pickCol(raw, ["impressions", "views", "ad_impressions", "imps"]),
      "impressions",
    );
    const clicks = cleanNum(pickCol(raw, ["clicks", "taps", "ad_clicks"]), "clicks");
    const spendInr = cleanNum(pickCol(raw, spendAliases), "spend", false);
    const directInrRaw = pickCol(raw, [
      "direct_sales",
      "direct_sales_inr",
      "direct_revenue",
      "direct_gmv",
      "direct_attributed_sales",
    ]);
    const directInr = cleanNum(directInrRaw, "direct_sales");
    const indirectInrRaw = pickCol(raw, [
      "indirect_sales",
      "indirect_sales_inr",
      "indirect_revenue",
      "halo_sales",
      "assisted_gmv",
      "indirect_gmv",
      "indirect_attributed_sales",
    ]);
    const indirectInr = cleanNum(indirectInrRaw, "indirect_sales");
    const totalInrRaw = pickCol(raw, [
      "total_sales",
      "total_sales_inr",
      "total_revenue",
      "total_gmv",
      "attributed_sales",
      "sales",
      "revenue",
    ]);
    const totalInr = totalInrRaw ? cleanNum(totalInrRaw, "total_sales") : 0;
    if (
      totalInrRaw &&
      (paisa(totalInr) < paisa(directInr) + paisa(indirectInr) ||
        (indirectInrRaw &&
          directInrRaw &&
          paisa(totalInr) !== paisa(directInr) + paisa(indirectInr)))
    )
      throw new BadRequestException(
        "Attributed sales disagree with direct and indirect sales on row " + (idx + 2),
      );
    const orders = cleanNum(
      pickCol(raw, ["orders", "conversions", "attributed_orders", "total_orders", "units_sold"]),
      "orders",
    );
    const dailyBudgetInr = cleanNum(
      pickCol(raw, ["daily_budget", "daily_budget_inr", "budget", "budget_cap", "campaign_budget"]),
      "daily_budget",
    );

    if (
      ![impressions, clicks, orders].every(Number.isSafeInteger) ||
      (clicksKnown && impressionsKnown && clicks > impressions)
    )
      throw new BadRequestException(
        "Check whole impressions, clicks and orders on row " + (idx + 2),
      );
    const record = buildAdPerformanceRecord({
      organizationId: params.organizationId,
      fileHash,
      sourceKind: params.sourceKind,
      platform,
      campaignName,
      adGroupName,
      keyword,
      skuCode,
      productTitle,
      city,
      date,
      impressions,
      clicks,
      spendPaise: paisa(spendInr),
      directSalesPaise:
        totalInrRaw && !directInrRaw && indirectInrRaw
          ? paisa(totalInr) - paisa(indirectInr)
          : paisa(directInr),
      indirectSalesPaise: paisa(indirectInr),
      totalSalesPaise: totalInr > 0 ? paisa(totalInr) : undefined,
      orders,
      dailyBudgetPaise: paisa(dailyBudgetInr),
      nowIso,
    });

    if (record.date > new Date(Date.now() + 19800000).toISOString().slice(0, 10))
      throw new BadRequestException("Future ad report date on row " + (idx + 2));
    record.attributionKnown = !!directInrRaw || !!indirectInrRaw;
    record.impressionsKnown = impressionsKnown;
    record.clicksKnown = clicksKnown;
    if (!record.attributionKnown) record.directSalesPaise = 0;
    const prev = byLineHash.get(record.lineHash);
    if (
      prev &&
      (
        [
          "spendPaise",
          "impressions",
          "clicks",
          "directSalesPaise",
          "indirectSalesPaise",
          "orders",
          "dailyBudgetPaise",
          "attributionKnown",
          "totalSalesPaise",
          "impressionsKnown",
          "clicksKnown",
        ] as const
      ).some((k) => prev[k] !== record[k])
    ) {
      throw new BadRequestException(
        "Conflicting rows for the same ad group, target, city and day. Combine the rows before uploading.",
      );
    }
    byLineHash.set(record.lineHash, record);
  }

  return {
    fileHash,
    detectedPlatform: platformsSeen.size === 1 ? [...platformsSeen][0] : "MULTI",
    parsedRowsCount: rows.length,
    records: [...byLineHash.values()],
  };
}

/**
 * Deterministic 14-day multi-platform quick-commerce ad dataset across
 * Blinkit Brand Ads, Zepto Ads, Swiggy Instamart Ads, and BigBasket Ads
 * designed to showcase all 5 ROAS action engines end-to-end.
 */
export function buildDeterministicAdDemoBatch(params: {
  organizationId: string;
  ownBrandName: string;
}): ParsedAdBatch {
  const fileHash = sha256Hex(`demo_ads_v1|${params.organizationId}`);
  const nowIso = "2026-12-20T10:00:00.000Z";
  const brandSlug = params.ownBrandName.trim().toLowerCase() || "nutripulse";
  const records: GrowthAdPerformanceRecord[] = [];

  const dates: string[] = [];
  const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
  for (let d = 13; d >= 0; d--) {
    dates.push(new Date(baseMs - d * 86_400_000).toISOString().slice(0, 10));
  }

  for (let i = 0; i < dates.length; i++) {
    const date = dates[i];
    // 1. Blinkit Mumbai — Hero Protein Bar (high spend; triggers PAUSE_OOS_BLEED when Mumbai PINs OOS, or SCALE_WINNER when in stock)
    records.push(
      buildAdPerformanceRecord({
        organizationId: params.organizationId,
        fileHash,
        sourceKind: "DEMO_SANDBOX_SEED",
        platform: "Blinkit",
        campaignName: "BL_MUM_ProteinBar_Search",
        adGroupName: "Exact_Hero_Keywords",
        keyword: "protein bar",
        skuCode: "PS-SNK-PBAR60",
        productTitle: `${params.ownBrandName} Dark Cocoa Protein Bar 60g`,
        city: "Mumbai",
        date,
        impressions: 9200 + i * 110,
        clicks: 295 + i * 4,
        spendPaise: paisa(2400),
        directSalesPaise: paisa(8900),
        indirectSalesPaise: paisa(2200),
        orders: 38,
        dailyBudgetPaise: paisa(2500),
        nowIso,
      }),
    );

    // 2. Zepto Bengaluru — Bleeding generic keyword (ACOS ~62%, well above ~32% breakeven -> CUT_BLEEDING_KEYWORD)
    records.push(
      buildAdPerformanceRecord({
        organizationId: params.organizationId,
        fileHash,
        sourceKind: "DEMO_SANDBOX_SEED",
        platform: "Zepto",
        campaignName: "ZP_BLR_Broad_Snack_Discovery",
        adGroupName: "Broad_Healthy_Snacks",
        keyword: "healthy office snacks",
        skuCode: "PS-SNK-MKH90",
        productTitle: `${params.ownBrandName} Peri-Peri Roasted Makhana 90g`,
        city: "Bengaluru",
        date,
        impressions: 11400,
        clicks: 210,
        spendPaise: paisa(1950),
        directSalesPaise: paisa(2600),
        indirectSalesPaise: paisa(520),
        orders: 16,
        dailyBudgetPaise: paisa(3000),
        nowIso,
      }),
    );

    // 3. Swiggy Instamart Delhi — Budget-capped High-ROAS Winner (ROAS ~6.1x, 96% budget utilization -> SCALE_WINNER)
    records.push(
      buildAdPerformanceRecord({
        organizationId: params.organizationId,
        fileHash,
        sourceKind: "DEMO_SANDBOX_SEED",
        platform: "Instamart",
        campaignName: "IM_DEL_Makhana_HighIntent",
        adGroupName: "Exact_Makhana",
        keyword: "roasted makhana",
        skuCode: "PS-SNK-MKH90",
        productTitle: `${params.ownBrandName} Peri-Peri Roasted Makhana 90g`,
        city: "Delhi",
        date,
        impressions: 8600 + i * 90,
        clicks: 340 + i * 5,
        spendPaise: paisa(1940),
        directSalesPaise: paisa(9400),
        indirectSalesPaise: paisa(2450),
        orders: 62,
        dailyBudgetPaise: paisa(2000),
        nowIso,
      }),
    );

    // 4. BigBasket Bengaluru — Branded Keyword Cannibalization (brand #1 organic, heavy sponsored spend -> TRIM_CANNIBALIZATION)
    records.push(
      buildAdPerformanceRecord({
        organizationId: params.organizationId,
        fileHash,
        sourceKind: "DEMO_SANDBOX_SEED",
        platform: "BigBasket",
        campaignName: "BB_BLR_Brand_Protection",
        adGroupName: "Branded_Exact",
        keyword: `${brandSlug} protein bar`,
        skuCode: "PS-SNK-PBAR60",
        productTitle: `${params.ownBrandName} Dark Cocoa Protein Bar 60g`,
        city: "Bengaluru",
        date,
        impressions: 5100,
        clicks: 280,
        spendPaise: paisa(1450),
        directSalesPaise: paisa(6400),
        indirectSalesPaise: paisa(600),
        orders: 24,
        dailyBudgetPaise: paisa(2000),
        nowIso,
      }),
    );

    // 5. Blinkit Gurugram — Vitamin C Serum under-defended where organic rank slipped (#7) & competitors bid -> DEFEND_SHELF_RANK
    records.push(
      buildAdPerformanceRecord({
        organizationId: params.organizationId,
        fileHash,
        sourceKind: "DEMO_SANDBOX_SEED",
        platform: "Blinkit",
        campaignName: "BL_GGN_Skincare_Defense",
        adGroupName: "VitC_Exact",
        keyword: "vitamin c serum",
        skuCode: "PS-BTY-VITC30",
        productTitle: `${params.ownBrandName} 15% Vitamin C Face Serum 30ml`,
        city: "Gurugram",
        date,
        impressions: 4200,
        clicks: 115,
        spendPaise: paisa(650),
        directSalesPaise: paisa(2900),
        indirectSalesPaise: paisa(550),
        orders: 7,
        dailyBudgetPaise: paisa(1500),
        nowIso,
      }),
    );
  }

  return {
    fileHash,
    detectedPlatform: "MULTI",
    parsedRowsCount: records.length,
    records,
  };
}

import { sanitizeCsvCell } from "../../common/utils/csv-sanitize.util";
import type { QCommPlatform } from "../../database/database.types";

export interface ShareOfShelfBrandRow {
  brandName: string;
  isOwnBrand: boolean;
  top10Slots: number;
  top20Slots: number;
  top10SharePct: number;
  top20SharePct: number;
  organicSlotsTop10: number;
  sponsoredSlotsTop10: number;
}

export interface KeywordRankCell {
  keyword: string;
  normalizedKeyword: string;
  platform: QCommPlatform;
  city: string;
  pinCode: string;
  skuCode: string;
  productTitle: string;
  organicRank: number | null;
  organicDisplay: string;
  sponsoredRank: number | null;
  sponsoredDisplay: string;
  inFold1: boolean;
  fold1Cutoff: number;
  delta7d: number | null;
  delta14d: number | null;
  delta30d: number | null;
  sponsoredDelta7d: number | null;
  rankDropTriggered: boolean;
  dropReason: string | null;
  estimatedDailyImpactPaisa: number;
  observedAt: string;
}

export interface RankTrendPoint {
  date: string;
  avgOrganicRank: number | null;
  avgSponsoredRank: number | null;
  ownTop10SharePct: number;
}

export function computeRankDelta(
  currentRank: number | null,
  priorRank: number | null,
): number | null {
  if (priorRank === null && currentRank === null) return null;
  const effPrior = priorRank ?? 21;
  const effCurr = currentRank ?? 21;
  return effPrior - effCurr; // positive = climbed up closer to #1; negative = dropped ranks
}

export { computeSearchRankDashboard } from "./digital-shelf";

// === Competitor Price & Discount Intelligence Engine ===

export interface PricingSignalAlert {
  id: string;
  signalType:
    | "COMPETITOR_UNDERCUT"
    | "DEEP_PLATFORM_DISCOUNT"
    | "CITY_PRICE_DISPERSION"
    | "PIN_SPREAD"
    | "PLATFORM_SPREAD"
    | "COMPETITOR_PRICE_CUT";
  unit: string;
  equivalentGap?: number;
  severity: "CRITICAL" | "HIGH" | "MEDIUM";
  platform: QCommPlatform;
  city: string;
  secondaryCity?: string;
  pinCode: string;
  ownSkuCode: string;
  ownProductTitle: string;
  ownSellingPricePaisa: number;
  ownMrpPaisa: number;
  ownDiscountPct: number;
  ownEffectivePer100Paisa: number;
  competitorBrand?: string;
  competitorSkuCode?: string;
  competitorProductTitle?: string;
  competitorSellingPricePaisa?: number;
  competitorEffectivePer100Paisa?: number;
  competitorPromoTag?: string;
  deltaPaisa: number;
  deltaPct: number;
  headline: string;
  observedAt: string;
}

export type PriceParityRow =
  import("./price-intelligence").PricingDashboard["parityMatrix"][number];

export { computePricingDashboard } from "./price-intelligence";

export function buildSearchRankCsv(cells: import("./digital-shelf").ShelfCell[]): string {
  const header = [
    "Keyword",
    "Platform",
    "City",
    "PIN",
    "SKU",
    "Product Title",
    "Organic Rank",
    "Sponsored Rank",
    "In Fold 1",
    "7d Delta",
    "14d Delta",
    "30d Delta",
    "Rank Drop Flag",
    "Trigger Reason",
    "Est. Daily Impact (INR)",
    "Observed At",
    "Category",
    "Sponsored 7d Delta",
    "First screen",
    "Stock",
    "Freshness",
    "Conflicts",
    "Priority",
    "Signals",
    "Suggested actions",
  ];
  const lines = [header.join(",")];
  for (const c of cells) {
    lines.push(
      [
        c.keyword,
        c.platform,
        c.city,
        c.pinCode,
        c.skuCode,
        c.productTitle,
        c.organicDisplay,
        c.sponsoredDisplay,
        c.organicRank === null && !c.outside ? "Unknown" : c.inFold1 ? "YES" : "NO",
        c.delta7d ?? "",
        c.delta14d ?? "",
        c.delta30d ?? "",
        c.delta7d === null ? "Unknown" : c.rankDropTriggered ? "ALERT" : "OK",
        c.dropReason ?? "",
        (c.estimatedDailyImpactPaisa / 100).toFixed(2),
        c.observedAt,
        c.category,
        c.sponsoredDelta7d ?? "",
        c.visible ?? "Unknown",
        c.inStock ?? "Unknown",
        c.stale ? "Stale" : "Fresh",
        c.conflicts,
        c.score ?? "",
        c.reasons.map((r) => r.signal).join(" | "),
        c.reasons.map((r) => r.action).join(" | "),
      ]
        .map((v) => `"${sanitizeCsvCell(v).replace(/"/g, '""')}"`)
        .join(","),
    );
  }
  return lines.join("\r\n") + "\r\n";
}

export function buildPricingCsv(rows: PriceParityRow[]): string {
  const header = [
    "Platform",
    "City",
    "PIN",
    "Own SKU",
    "Product Title",
    "Pack",
    "Own MRP (INR)",
    "Own Selling Price (INR)",
    "Own Discount %",
    "Own Unit Price (INR)",
    "Own Promo",
    "Lowest Competitor",
    "Competitor Price (INR)",
    "Competitor Unit Price (INR)",
    "Competitor Promo",
    "Unit Parity Gap %",
    "Undercut Flag",
    "Observed At",
    "Status",
    "Basis",
    "Rival SKU",
    "Rival Pack",
    "Rival Observed At",
    "Equivalent Pack INR",
    "Floor INR",
    "Discount cap %",
    "Undercut threshold %",
    "Recommendation",
  ];
  const lines = [header.join(",")];
  for (const r of rows) {
    const conflict = r.status === "Conflict";
    lines.push(
      [
        r.platform,
        r.city,
        r.pinCode,
        r.ownSkuCode,
        r.ownProductTitle,
        conflict ? "" : r.packLabel,
        conflict ? "" : (r.ownMrpPaisa / 100).toFixed(2),
        conflict ? "" : (r.ownSellingPricePaisa / 100).toFixed(2),
        conflict ? "" : r.ownDiscountPct.toFixed(1),
        conflict ? "" : (r.ownEffectivePer100Paisa / 100).toFixed(2),
        conflict ? "" : r.ownPromoTag,
        r.lowestCompetitorBrand ?? "",
        r.lowestCompetitorPricePaisa !== null
          ? (r.lowestCompetitorPricePaisa / 100).toFixed(2)
          : "",
        r.lowestCompetitorPer100Paisa !== null
          ? (r.lowestCompetitorPer100Paisa / 100).toFixed(2)
          : "",
        r.lowestCompetitorPromoTag,
        r.unitParityGapPct !== null ? r.unitParityGapPct.toFixed(1) : "",
        r.undercutFlagged
          ? "UNDERCUT"
          : r.unitParityGapPct === null
            ? "NO_COMPARISON"
            : "WITHIN_THRESHOLD",
        r.observedAt,
        r.status,
        r.unit,
        r.comparisons[0]?.sku ?? "",
        r.comparisons[0]?.pack ?? "",
        r.comparisons[0]?.observedAt ?? "",
        r.comparisons.length ? (r.comparisons[0].equivalent / 100).toFixed(2) : "",
        conflict ? "" : (r.floor / 100).toFixed(2),
        r.cap,
        r.underCutPct,
        r.recommendation,
      ]
        .map((v) => `"${sanitizeCsvCell(v).replace(/"/g, '""')}"`)
        .join(","),
    );
  }
  return lines.join("\r\n") + "\r\n";
}

import { safe } from "../../common/finance";
import { sanitizeCsvCell } from "../../common/utils/csv-sanitize.util";
import type { GrowthPriceObservationRecord, QCommPlatform } from "../../database/database.types";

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
  signalType: "COMPETITOR_UNDERCUT" | "DEEP_PLATFORM_DISCOUNT" | "CITY_PRICE_DISPERSION";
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

export interface PriceParityRow {
  platform: QCommPlatform;
  city: string;
  pinCode: string;
  ownSkuCode: string;
  ownProductTitle: string;
  packLabel: string;
  ownMrpPaisa: number;
  ownSellingPricePaisa: number;
  ownDiscountPaisa: number;
  ownDiscountPct: number;
  ownEffectivePer100Paisa: number;
  ownPromoTag: string;
  lowestCompetitorBrand: string | null;
  lowestCompetitorPricePaisa: number | null;
  lowestCompetitorPer100Paisa: number | null;
  lowestCompetitorPromoTag: string;
  priceGapPaisa: number | null; // positive = competitor cheaper than own brand
  unitParityGapPct: number | null;
  undercutFlagged: boolean;
  observedAt: string;
}

export function computePricingDashboard(params: {
  observations: GrowthPriceObservationRecord[];
  filters?: {
    platform?: string;
    city?: string;
    sku?: string;
    undercutThresholdPct?: number;
    maxAuthorizedDiscountPct?: number;
    dispersionThresholdPct?: number;
  };
}) {
  const fPlatform = params.filters?.platform?.trim() || "";
  const fCity = params.filters?.city?.trim().toLowerCase() || "";
  const fSku = params.filters?.sku?.trim().toUpperCase() || "";
  const undercutThresholdPct = params.filters?.undercutThresholdPct ?? 8;
  const maxAuthorizedDiscountPct = params.filters?.maxAuthorizedDiscountPct ?? 20;
  const dispersionThresholdPct = params.filters?.dispersionThresholdPct ?? 5;

  const filtered = params.observations.filter(
    (o) =>
      (!fPlatform || o.platform === fPlatform) &&
      (!fCity || o.city.toLowerCase() === fCity) &&
      (!fSku || o.skuCode === fSku || o.matchedOwnSku === fSku),
  );

  // Latest observation per (platform, city, brandName, skuCode)
  const latestMap = new Map<string, GrowthPriceObservationRecord>();
  for (const obs of filtered) {
    const k = `${obs.platform}|${obs.city}|${obs.brandName.toLowerCase()}|${obs.skuCode}`;
    const prev = latestMap.get(k);
    if (!prev || Date.parse(obs.observedAt) >= Date.parse(prev.observedAt)) {
      latestMap.set(k, obs);
    }
  }
  const latest = [...latestMap.values()];
  const ownLatest = latest.filter((o) => o.isOwnBrand);
  const compLatest = latest.filter((o) => !o.isOwnBrand);

  const signals: PricingSignalAlert[] = [];
  const parityMatrix: PriceParityRow[] = [];

  for (const own of ownLatest) {
    // 1. Deep / Unauthorized Platform Discount check on own SKU
    if (own.discountPct >= maxAuthorizedDiscountPct) {
      const authorizedFloorPaisa = safe(
        Math.round(own.mrpPaisa * (1 - maxAuthorizedDiscountPct / 100)),
      );
      const excessPaisa = Math.max(0, safe(authorizedFloorPaisa - own.sellingPricePaisa));
      signals.push({
        id: `sig_disc_${own.platform}_${own.city}_${own.skuCode}`,
        signalType: "DEEP_PLATFORM_DISCOUNT",
        severity: own.discountPct >= maxAuthorizedDiscountPct + 6 ? "CRITICAL" : "HIGH",
        platform: own.platform,
        city: own.city,
        pinCode: own.pinCode,
        ownSkuCode: own.skuCode,
        ownProductTitle: own.productTitle,
        ownSellingPricePaisa: own.sellingPricePaisa,
        ownMrpPaisa: own.mrpPaisa,
        ownDiscountPct: own.discountPct,
        ownEffectivePer100Paisa: own.effectivePer100Paisa,
        deltaPaisa: excessPaisa,
        deltaPct: Math.round((own.discountPct - maxAuthorizedDiscountPct) * 10) / 10,
        headline: `${own.platform} ${own.city} discounting ${own.skuCode} at ${own.discountPct}% off MRP (cap ${maxAuthorizedDiscountPct}%)`,
        observedAt: own.observedAt,
      });
    }

    // 2. Competitor Undercut & Parity Matrix per (platform, city, ownSku)
    const matchingComps = compLatest.filter(
      (c) =>
        c.platform === own.platform &&
        c.city === own.city &&
        c.packSizeUnit === own.packSizeUnit &&
        (c.matchedOwnSku
          ? c.matchedOwnSku === own.skuCode
          : ownLatest.filter(
              (o) =>
                o.platform === c.platform && o.city === c.city && o.packSizeUnit === c.packSizeUnit,
            ).length === 1),
    );

    let lowestComp: GrowthPriceObservationRecord | null = null;
    for (const c of matchingComps) {
      if (!lowestComp || c.effectivePer100Paisa < lowestComp.effectivePer100Paisa) {
        lowestComp = c;
      }
      const headlineDiffPaisa = safe(own.sellingPricePaisa - c.sellingPricePaisa);
      const headlineUndercutPct =
        own.sellingPricePaisa > 0
          ? Math.round((headlineDiffPaisa * 1000) / own.sellingPricePaisa) / 10
          : 0;
      const unitDiffPaisa = safe(own.effectivePer100Paisa - c.effectivePer100Paisa);
      const unitUndercutPct =
        own.effectivePer100Paisa > 0
          ? Math.round((unitDiffPaisa * 1000) / own.effectivePer100Paisa) / 10
          : 0;

      const comparablePack = own.packSizeValue === c.packSizeValue;
      const bestPct = comparablePack ? headlineUndercutPct : unitUndercutPct;
      if (bestPct >= undercutThresholdPct) {
        signals.push({
          id: `sig_und_${own.platform}_${own.city}_${own.skuCode}_${c.skuCode}`,
          signalType: "COMPETITOR_UNDERCUT",
          severity: bestPct >= 18 ? "CRITICAL" : bestPct >= 12 ? "HIGH" : "MEDIUM",
          platform: own.platform,
          city: own.city,
          pinCode: own.pinCode,
          ownSkuCode: own.skuCode,
          ownProductTitle: own.productTitle,
          ownSellingPricePaisa: own.sellingPricePaisa,
          ownMrpPaisa: own.mrpPaisa,
          ownDiscountPct: own.discountPct,
          ownEffectivePer100Paisa: own.effectivePer100Paisa,
          competitorBrand: c.brandName,
          competitorSkuCode: c.skuCode,
          competitorProductTitle: c.productTitle,
          competitorSellingPricePaisa: c.sellingPricePaisa,
          competitorEffectivePer100Paisa: c.effectivePer100Paisa,
          competitorPromoTag: c.promoTag,
          deltaPaisa: Math.max(0, headlineDiffPaisa),
          deltaPct: bestPct,
          headline: `${c.brandName} undercuts ${own.skuCode} by ${bestPct}%${comparablePack ? "" : " per equivalent quantity"} on ${own.platform} ${own.city}${c.promoTag ? ` (${c.promoTag})` : ""}`,
          observedAt: c.observedAt,
        });
      }
    }

    const priceGapPaisa = lowestComp
      ? safe(own.sellingPricePaisa - lowestComp.sellingPricePaisa)
      : null;
    const unitParityGapPct =
      lowestComp && own.effectivePer100Paisa > 0
        ? Math.round(
            (safe(own.effectivePer100Paisa - lowestComp.effectivePer100Paisa) * 1000) /
              own.effectivePer100Paisa,
          ) / 10
        : null;

    parityMatrix.push({
      platform: own.platform,
      city: own.city,
      pinCode: own.pinCode,
      ownSkuCode: own.skuCode,
      ownProductTitle: own.productTitle,
      packLabel: `${own.packSizeValue}${own.packSizeUnit}`,
      ownMrpPaisa: own.mrpPaisa,
      ownSellingPricePaisa: own.sellingPricePaisa,
      ownDiscountPaisa: own.discountPaisa,
      ownDiscountPct: own.discountPct,
      ownEffectivePer100Paisa: own.effectivePer100Paisa,
      ownPromoTag: own.promoTag,
      lowestCompetitorBrand: lowestComp?.brandName ?? null,
      lowestCompetitorPricePaisa: lowestComp?.sellingPricePaisa ?? null,
      lowestCompetitorPer100Paisa: lowestComp?.effectivePer100Paisa ?? null,
      lowestCompetitorPromoTag: lowestComp?.promoTag ?? "",
      priceGapPaisa,
      unitParityGapPct,
      undercutFlagged:
        (unitParityGapPct !== null && unitParityGapPct >= undercutThresholdPct) ||
        (priceGapPaisa !== null &&
          own.sellingPricePaisa > 0 &&
          (priceGapPaisa * 100) / own.sellingPricePaisa >= undercutThresholdPct),
      observedAt: own.observedAt,
    });
  }

  // 3. City-Level Price Dispersion (same own SKU across cities on same platform)
  const byPlatSku = new Map<string, GrowthPriceObservationRecord[]>();
  for (const own of ownLatest) {
    const k = `${own.platform}|${own.skuCode}`;
    const arr = byPlatSku.get(k);
    if (arr) arr.push(own);
    else byPlatSku.set(k, [own]);
  }
  for (const [, cityRows] of byPlatSku.entries()) {
    if (cityRows.length < 2) continue;
    const sorted = [...cityRows].sort((a, b) => a.sellingPricePaisa - b.sellingPricePaisa);
    const minRow = sorted[0];
    const maxRow = sorted[sorted.length - 1];
    const spreadPaisa = safe(maxRow.sellingPricePaisa - minRow.sellingPricePaisa);
    const spreadPct =
      minRow.sellingPricePaisa > 0
        ? Math.round((spreadPaisa * 1000) / minRow.sellingPricePaisa) / 10
        : 0;
    if (spreadPct >= dispersionThresholdPct) {
      signals.push({
        id: `sig_disp_${minRow.platform}_${minRow.skuCode}_${minRow.city}_${maxRow.city}`,
        signalType: "CITY_PRICE_DISPERSION",
        severity: spreadPct >= 12 ? "HIGH" : "MEDIUM",
        platform: minRow.platform,
        city: minRow.city,
        secondaryCity: maxRow.city,
        pinCode: minRow.pinCode,
        ownSkuCode: minRow.skuCode,
        ownProductTitle: minRow.productTitle,
        ownSellingPricePaisa: minRow.sellingPricePaisa,
        ownMrpPaisa: minRow.mrpPaisa,
        ownDiscountPct: minRow.discountPct,
        ownEffectivePer100Paisa: minRow.effectivePer100Paisa,
        deltaPaisa: spreadPaisa,
        deltaPct: spreadPct,
        headline: `${minRow.skuCode} has ${spreadPct}% city price dispersion on ${minRow.platform} (${minRow.city} vs. ${maxRow.city})`,
        observedAt: maxRow.observedAt,
      });
    }
  }

  // Discount % timeline by date
  const timelineAcc = new Map<
    string,
    { ownSum: number; ownN: number; compSum: number; compN: number }
  >();
  for (const o of filtered) {
    const dKey = o.observedAt.slice(0, 10);
    const b = timelineAcc.get(dKey) ?? { ownSum: 0, ownN: 0, compSum: 0, compN: 0 };
    if (o.isOwnBrand) {
      b.ownSum += o.discountPct;
      b.ownN += 1;
    } else {
      b.compSum += o.discountPct;
      b.compN += 1;
    }
    timelineAcc.set(dKey, b);
  }
  const discountTimeline = [...timelineAcc.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, b]) => ({
      date,
      ownAvgDiscountPct: b.ownN > 0 ? Math.round((b.ownSum / b.ownN) * 10) / 10 : 0,
      competitorAvgDiscountPct: b.compN > 0 ? Math.round((b.compSum / b.compN) * 10) / 10 : 0,
    }));

  const sevRank = { CRITICAL: 3, HIGH: 2, MEDIUM: 1 };
  signals.sort((a, b) => sevRank[b.severity] - sevRank[a.severity] || b.deltaPct - a.deltaPct);
  parityMatrix.sort(
    (a, b) =>
      Number(b.undercutFlagged) - Number(a.undercutFlagged) ||
      (b.unitParityGapPct ?? -999) - (a.unitParityGapPct ?? -999),
  );

  const avgOwnDiscountPct =
    ownLatest.length > 0
      ? Math.round((ownLatest.reduce((s, o) => s + o.discountPct, 0) / ownLatest.length) * 10) / 10
      : 0;
  const avgCompDiscountPct =
    compLatest.length > 0
      ? Math.round((compLatest.reduce((s, o) => s + o.discountPct, 0) / compLatest.length) * 10) /
        10
      : 0;

  return {
    summary: {
      monitoredCellsCount: parityMatrix.length,
      competitorObservationsCount: compLatest.length,
      undercutAlertsCount: signals.filter((s) => s.signalType === "COMPETITOR_UNDERCUT").length,
      deepDiscountAlertsCount: signals.filter((s) => s.signalType === "DEEP_PLATFORM_DISCOUNT")
        .length,
      cityDispersionAlertsCount: signals.filter((s) => s.signalType === "CITY_PRICE_DISPERSION")
        .length,
      avgOwnDiscountPct,
      avgCompetitorDiscountPct: avgCompDiscountPct,
    },
    thresholds: {
      undercutThresholdPct,
      maxAuthorizedDiscountPct,
      dispersionThresholdPct,
    },
    signals,
    parityMatrix,
    discountTimeline,
    competitorRows: compLatest.slice(0, 120),
    availableFilters: {
      platforms: [...new Set(params.observations.map((o) => o.platform))].sort(),
      cities: [...new Set(params.observations.map((o) => o.city))].sort(),
      skus: [
        ...new Set(params.observations.filter((o) => o.isOwnBrand).map((o) => o.skuCode)),
      ].sort(),
    },
  };
}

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
    "Own Per 100g/ml (INR)",
    "Own Promo",
    "Lowest Competitor",
    "Competitor Price (INR)",
    "Competitor Per 100g/ml (INR)",
    "Competitor Promo",
    "Unit Parity Gap %",
    "Undercut Flag",
    "Observed At",
  ];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.platform,
        r.city,
        r.pinCode,
        r.ownSkuCode,
        r.ownProductTitle,
        r.packLabel,
        (r.ownMrpPaisa / 100).toFixed(2),
        (r.ownSellingPricePaisa / 100).toFixed(2),
        r.ownDiscountPct.toFixed(1),
        (r.ownEffectivePer100Paisa / 100).toFixed(2),
        r.ownPromoTag,
        r.lowestCompetitorBrand ?? "",
        r.lowestCompetitorPricePaisa !== null
          ? (r.lowestCompetitorPricePaisa / 100).toFixed(2)
          : "",
        r.lowestCompetitorPer100Paisa !== null
          ? (r.lowestCompetitorPer100Paisa / 100).toFixed(2)
          : "",
        r.lowestCompetitorPromoTag,
        r.unitParityGapPct !== null ? r.unitParityGapPct.toFixed(1) : "",
        r.undercutFlagged ? "UNDERCUT" : "PARITY_OK",
        r.observedAt,
      ]
        .map((v) => `"${sanitizeCsvCell(v).replace(/"/g, '""')}"`)
        .join(","),
    );
  }
  return lines.join("\r\n") + "\r\n";
}

import { safe } from "../../common/finance";
import { sanitizeCsvCell } from "../../common/utils/csv-sanitize.util";
import type {
  GrowthKeywordWatchlistRecord,
  GrowthPriceObservationRecord,
  GrowthRankObservationRecord,
  QCommPlatform,
} from "../../database/database.types";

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

export function computeSearchRankDashboard(params: {
  ownBrandName: string;
  watchlist: GrowthKeywordWatchlistRecord[];
  observations: GrowthRankObservationRecord[];
  filters?: { platform?: string; city?: string; keyword?: string };
}) {
  const fPlatform = params.filters?.platform?.trim() || "";
  const fCity = params.filters?.city?.trim().toLowerCase() || "";
  const fKeyword = params.filters?.keyword?.trim().toLowerCase() || "";

  const filtered = params.observations.filter(
    (o) =>
      (!fPlatform || o.platform === fPlatform) &&
      (!fCity || o.city.toLowerCase() === fCity) &&
      (!fKeyword || o.normalizedKeyword === fKeyword),
  );

  const watchByKey = new Map(params.watchlist.map((w) => [w.normalizedKeyword, w]));
  const maxObservedMs = filtered.reduce(
    (mx, o) => Math.max(mx, Date.parse(o.observedAt)),
    Date.now(),
  );
  const dayMs = 86_400_000;

  // Group observations by (normalizedKeyword, platform, city) -> chronological snapshots
  const cellGroups = new Map<string, GrowthRankObservationRecord[]>();
  for (const obs of filtered) {
    const k = `${obs.normalizedKeyword}|${obs.platform}|${obs.city}`;
    const arr = cellGroups.get(k);
    if (arr) arr.push(obs);
    else cellGroups.set(k, [obs]);
  }

  // Latest shelf snapshot per (normalizedKeyword, platform, city) for Share of Shelf
  const brandSlotAcc = new Map<
    string,
    { isOwn: boolean; top10: number; top20: number; orgTop10: number; sponTop10: number }
  >();
  let totalTop10Observed = 0;
  let totalTop20Observed = 0;

  const rankCells: KeywordRankCell[] = [];

  for (const [, rows] of cellGroups.entries()) {
    rows.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
    const latestDateKey = rows[rows.length - 1].observedAt.slice(0, 10);
    const latestDayRows = rows.filter((r) => r.observedAt.slice(0, 10) === latestDateKey);

    // Count unique (brandName, slotType, slotPosition) on latest day for Share of Shelf
    const seenSlot = new Set<string>();
    for (const r of latestDayRows) {
      const slotKey = `${r.slotType}|${r.slotPosition}|${r.brandName.toLowerCase()}`;
      if (seenSlot.has(slotKey)) continue;
      seenSlot.add(slotKey);
      const bKey = r.isOwnBrand ? "__OWN__" : r.brandName;
      const acc = brandSlotAcc.get(bKey) ?? {
        isOwn: r.isOwnBrand,
        top10: 0,
        top20: 0,
        orgTop10: 0,
        sponTop10: 0,
      };
      if (r.slotPosition <= 10) {
        acc.top10 += 1;
        totalTop10Observed += 1;
        if (r.slotType === "ORGANIC") acc.orgTop10 += 1;
        else acc.sponTop10 += 1;
      }
      if (r.slotPosition <= 20) {
        acc.top20 += 1;
        totalTop20Observed += 1;
      }
      brandSlotAcc.set(bKey, acc);
    }

    // Own-brand rank cell + historical deltas (7d, 14d, 30d)
    const ownRows = rows.filter((r) => r.isOwnBrand);
    if (ownRows.length === 0) continue;

    const latestOwnDay = ownRows[ownRows.length - 1].observedAt.slice(0, 10);
    const latestOwnSet = ownRows.filter((r) => r.observedAt.slice(0, 10) === latestOwnDay);
    const bestOrganicToday = latestOwnSet.reduce<number | null>((best, r) => {
      if (r.organicRank === null) return best;
      return best === null ? r.organicRank : Math.min(best, r.organicRank);
    }, null);
    const bestSponsoredToday = latestOwnSet.reduce<number | null>((best, r) => {
      if (r.sponsoredRank === null) return best;
      return best === null ? r.sponsoredRank : Math.min(best, r.sponsoredRank);
    }, null);
    const anchorMs = Date.parse(ownRows[ownRows.length - 1].observedAt);

    const findBestPriorRank = (targetDaysAgo: number, field: "organicRank" | "sponsoredRank") => {
      const targetMs = anchorMs - targetDaysAgo * dayMs;
      let closestDay: string | null = null;
      let minDist = Infinity;
      for (const r of ownRows) {
        const dKey = r.observedAt.slice(0, 10);
        if (dKey === latestOwnDay) continue;
        const dist = Math.abs(Date.parse(r.observedAt) - targetMs);
        if (dist <= 4.5 * dayMs && dist < minDist) {
          minDist = dist;
          closestDay = dKey;
        }
      }
      if (!closestDay) return undefined;
      return ownRows
        .filter((r) => r.observedAt.slice(0, 10) === closestDay)
        .reduce<number | null>((best, r) => {
          const val = r[field];
          if (val === null) return best;
          return best === null ? val : Math.min(best, val);
        }, null);
    };

    const prior7Org = findBestPriorRank(7, "organicRank");
    const prior14Org = findBestPriorRank(14, "organicRank");
    const prior30Org = findBestPriorRank(30, "organicRank");
    const prior7Spon = findBestPriorRank(7, "sponsoredRank");

    const delta7d = prior7Org === undefined ? null : computeRankDelta(bestOrganicToday, prior7Org);
    const delta14d =
      prior14Org === undefined ? null : computeRankDelta(bestOrganicToday, prior14Org);
    const delta30d =
      prior30Org === undefined ? null : computeRankDelta(bestOrganicToday, prior30Org);
    const sponsoredDelta7d =
      prior7Spon === undefined ? null : computeRankDelta(bestSponsoredToday, prior7Spon);

    const sample = latestOwnSet[0];
    const watch = watchByKey.get(sample.normalizedKeyword);
    const fold1Cutoff = watch?.fold1Cutoff ?? 6;
    const dropThreshold = watch?.rankDropThreshold ?? 3;
    const inFold1 = bestOrganicToday !== null && bestOrganicToday <= fold1Cutoff;
    const priorWasFold1 = prior7Org != null && prior7Org <= fold1Cutoff;

    let rankDropTriggered = false;
    let dropReason: string | null = null;
    if (delta7d !== null && delta7d <= -dropThreshold) {
      rankDropTriggered = true;
      dropReason =
        priorWasFold1 && !inFold1
          ? `Dropped ${Math.abs(delta7d)} spots (#${prior7Org} → ${bestOrganicToday ? `#${bestOrganicToday}` : "Out of Top 20"}) & fell below Fold 1`
          : `Dropped ${Math.abs(delta7d)} spots in 7d (#${prior7Org} → ${bestOrganicToday ? `#${bestOrganicToday}` : "Out of Top 20"})`;
    } else if (priorWasFold1 && !inFold1) {
      rankDropTriggered = true;
      dropReason = `Fell out of Fold 1 (cutoff #${fold1Cutoff}; now ${bestOrganicToday ? `#${bestOrganicToday}` : "Not in Top 20"})`;
    }

    const unitPricePaisa = watch?.heroUnitPricePaisa || sample.sellingPricePaisa || 0;
    const baseDailyOrders = watch?.estimatedDailyOrdersAtRank1 ?? 0;
    const lostSpots =
      delta7d !== null && delta7d < 0 ? Math.abs(delta7d) : priorWasFold1 && !inFold1 ? 3 : 0;
    const estimatedDailyImpactPaisa = rankDropTriggered
      ? safe(Math.round(baseDailyOrders * Math.min(0.65, lostSpots * 0.09) * unitPricePaisa))
      : 0;

    rankCells.push({
      keyword: sample.keyword,
      normalizedKeyword: sample.normalizedKeyword,
      platform: sample.platform,
      city: sample.city,
      pinCode: sample.pinCode,
      skuCode: sample.skuCode,
      productTitle: sample.productTitle,
      organicRank: bestOrganicToday,
      organicDisplay: bestOrganicToday !== null ? `#${bestOrganicToday}` : "Not in Top 20",
      sponsoredRank: bestSponsoredToday,
      sponsoredDisplay: bestSponsoredToday !== null ? `Ad #${bestSponsoredToday}` : "No active ad",
      inFold1,
      fold1Cutoff,
      delta7d,
      delta14d,
      delta30d,
      sponsoredDelta7d,
      rankDropTriggered,
      dropReason,
      estimatedDailyImpactPaisa,
      observedAt: sample.observedAt,
    });
  }

  // Share of Shelf comparison: Own Brand + Top 5 named competitors
  const ownAcc = brandSlotAcc.get("__OWN__") ?? {
    isOwn: true,
    top10: 0,
    top20: 0,
    orgTop10: 0,
    sponTop10: 0,
  };
  const competitorEntries = [...brandSlotAcc.entries()]
    .filter(([k]) => k !== "__OWN__")
    .sort((a, b) => b[1].top10 - a[1].top10 || b[1].top20 - a[1].top20)
    .slice(0, 5);

  const toShareRow = (
    name: string,
    acc: { isOwn: boolean; top10: number; top20: number; orgTop10: number; sponTop10: number },
  ): ShareOfShelfBrandRow => ({
    brandName: name,
    isOwnBrand: acc.isOwn,
    top10Slots: acc.top10,
    top20Slots: acc.top20,
    top10SharePct:
      totalTop10Observed > 0 ? Math.round((acc.top10 * 1000) / totalTop10Observed) / 10 : 0,
    top20SharePct:
      totalTop20Observed > 0 ? Math.round((acc.top20 * 1000) / totalTop20Observed) / 10 : 0,
    organicSlotsTop10: acc.orgTop10,
    sponsoredSlotsTop10: acc.sponTop10,
  });

  const shareOfShelf: ShareOfShelfBrandRow[] = [
    toShareRow(params.ownBrandName || "Your Brand", ownAcc),
    ...competitorEntries.map(([name, acc]) => toShareRow(name, acc)),
  ];

  // Trendline by calendar date
  const byDate = new Map<
    string,
    { orgSum: number; orgN: number; sponSum: number; sponN: number; ownT10: number; allT10: number }
  >();
  for (const o of filtered) {
    if (maxObservedMs - Date.parse(o.observedAt) > 35 * dayMs) continue;
    const dKey = o.observedAt.slice(0, 10);
    const bucket = byDate.get(dKey) ?? {
      orgSum: 0,
      orgN: 0,
      sponSum: 0,
      sponN: 0,
      ownT10: 0,
      allT10: 0,
    };
    if (o.slotPosition <= 10) {
      bucket.allT10 += 1;
      if (o.isOwnBrand) bucket.ownT10 += 1;
    }
    if (o.isOwnBrand && o.organicRank !== null) {
      bucket.orgSum += o.organicRank;
      bucket.orgN += 1;
    }
    if (o.isOwnBrand && o.sponsoredRank !== null) {
      bucket.sponSum += o.sponsoredRank;
      bucket.sponN += 1;
    }
    byDate.set(dKey, bucket);
  }

  const trendline: RankTrendPoint[] = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, b]) => ({
      date,
      avgOrganicRank: b.orgN > 0 ? Math.round((b.orgSum / b.orgN) * 10) / 10 : null,
      avgSponsoredRank: b.sponN > 0 ? Math.round((b.sponSum / b.sponN) * 10) / 10 : null,
      ownTop10SharePct: b.allT10 > 0 ? Math.round((b.ownT10 * 1000) / b.allT10) / 10 : 0,
    }));

  const losingRank = [...rankCells]
    .filter((c) => c.rankDropTriggered)
    .sort(
      (a, b) =>
        b.estimatedDailyImpactPaisa - a.estimatedDailyImpactPaisa ||
        (a.delta7d ?? 0) - (b.delta7d ?? 0),
    );

  rankCells.sort(
    (a, b) =>
      Number(b.rankDropTriggered) - Number(a.rankDropTriggered) ||
      (a.organicRank ?? 99) - (b.organicRank ?? 99),
  );

  const orgRanked = rankCells.filter((c) => c.organicRank !== null);
  const avgOrganicRank =
    orgRanked.length > 0
      ? Math.round(
          (orgRanked.reduce((s, c) => s + (c.organicRank ?? 0), 0) / orgRanked.length) * 10,
        ) / 10
      : null;

  return {
    summary: {
      trackedKeywordsCount: params.watchlist.length,
      evaluatedCellsCount: rankCells.length,
      ownTop10SharePct: shareOfShelf[0]?.top10SharePct ?? 0,
      ownTop20SharePct: shareOfShelf[0]?.top20SharePct ?? 0,
      fold1PresencePct:
        rankCells.length > 0
          ? Math.round((rankCells.filter((c) => c.inFold1).length * 1000) / rankCells.length) / 10
          : 0,
      avgOrganicRank,
      rankDropAlertsCount: losingRank.length,
      estimatedDailyRevenueAtRiskPaisa: losingRank.reduce(
        (sum, r) => safe(sum + r.estimatedDailyImpactPaisa),
        0,
      ),
    },
    shareOfShelf,
    trendline,
    losingRank,
    rankCells,
    availableFilters: {
      platforms: [...new Set(params.observations.map((o) => o.platform))].sort(),
      cities: [...new Set(params.observations.map((o) => o.city))].sort(),
      keywords: [...new Set(params.observations.map((o) => o.keyword))].sort(),
    },
  };
}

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

export function buildSearchRankCsv(cells: KeywordRankCell[]): string {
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
        c.inFold1 ? "YES" : "NO",
        c.delta7d ?? "",
        c.delta14d ?? "",
        c.delta30d ?? "",
        c.rankDropTriggered ? "ALERT" : "OK",
        c.dropReason ?? "",
        (c.estimatedDailyImpactPaisa / 100).toFixed(2),
        c.observedAt,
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

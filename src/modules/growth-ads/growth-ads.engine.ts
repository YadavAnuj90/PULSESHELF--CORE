import { drawPulseShelfLogo } from "../../common/brand/logo";
import PDFDocument from "pdfkit";
import { randomUUID } from "node:crypto";
import { safe } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import { sanitizeCsvCell } from "../../common/utils/csv-sanitize.util";
import type {
  GrowthAdActionRecord,
  GrowthAdDataConfidence,
  GrowthAdPerformanceRecord,
  GrowthAdPlatform,
  GrowthManagedAdsConfigRecord,
} from "../../database/database.types";

export interface SkuMarginSignal {
  skuCode: string;
  breakevenAcosPct: number | null;
  preAdMarginRatio: number | null; // 0..1 pre-ad unit margin ratio when COGS known
}

export interface StockAvailabilitySignal {
  platform: GrowthAdPlatform;
  city: string;
  skuCode: string;
  limited?: boolean;
  totalLocations: number;
  oosLocations: number;
  oosSharePct: number;
  inStockSharePct: number;
}

export interface ShelfCompetitiveSignal {
  platform: string;
  city: string;
  keyword: string;
  normalizedKeyword: string;
  skuCode: string;
  organicRank: number | null;
  sponsoredRank: number | null;
  inFold1: boolean;
  delta7d: number | null;
  rankDropTriggered: boolean;
  competitorSponsoredCount: number;
}

function fmtInrFromPaise(paiseVal: number): string {
  return (paiseVal / 100).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function classifyAdDataConfidence(
  observedDaysCount: number,
  observedClicksCount: number,
): GrowthAdDataConfidence {
  if (observedDaysCount >= 14 || (observedDaysCount >= 7 && observedClicksCount >= 400)) {
    return "CALIBRATED";
  }
  if (observedDaysCount >= 3 || observedClicksCount >= 100) {
    return "INDICATIVE";
  }
  return "COLD_START";
}

export function isBrandedKeyword(normalizedKeyword: string, ownBrandName: string): boolean {
  if (!normalizedKeyword || !ownBrandName) return false;
  const cleanBrand = ownBrandName.trim().toLowerCase();
  if (normalizedKeyword.includes(cleanBrand)) return true;
  const tokens = cleanBrand
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4 && !["foods", "india", "brand", "labs", "care"].includes(t));
  return tokens.some((tok) => normalizedKeyword.includes(tok));
}

export function computeManagementFeePaise(
  totalAuthorizedAdSpendPaise: number,
  feePercentage: number,
): number {
  const clampedPct = Math.max(0, Math.min(100, feePercentage));
  const feeBps = Math.round(clampedPct * 100); // e.g., 7.5% -> 750 bps
  return safe(
    Number((BigInt(Math.max(0, totalAuthorizedAdSpendPaise)) * BigInt(feeBps) + 5000n) / 10000n),
  );
}

interface AggregatedTarget {
  platform: GrowthAdPlatform;
  city: string;
  campaignName: string;
  adGroupName: string;
  keyword: string;
  normalizedKeyword: string;
  skuCode: string;
  productTitle: string;
  dates: Set<string>;
  impressions: number;
  clicks: number;
  spendPaise: number;
  directSalesPaise: number;
  indirectSalesPaise: number;
  totalSalesPaise: number;
  orders: number;
  latestDailyBudgetPaise: number;
  latestDate: string;
}

function aggregateTargets(records: GrowthAdPerformanceRecord[]): AggregatedTarget[] {
  const map = new Map<string, AggregatedTarget>();
  for (const r of records) {
    const key = JSON.stringify([
      r.platform,
      r.city.toLowerCase(),
      r.campaignName.toLowerCase(),
      r.adGroupName.toLowerCase(),
      r.normalizedKeyword,
      r.skuCode.toUpperCase(),
    ]);
    let agg = map.get(key);
    if (!agg) {
      agg = {
        platform: r.platform,
        city: r.city,
        campaignName: r.campaignName,
        adGroupName: r.adGroupName,
        keyword: r.keyword,
        normalizedKeyword: r.normalizedKeyword,
        skuCode: r.skuCode.toUpperCase(),
        productTitle: r.productTitle || r.skuCode,
        dates: new Set<string>(),
        impressions: 0,
        clicks: 0,
        spendPaise: 0,
        directSalesPaise: 0,
        indirectSalesPaise: 0,
        totalSalesPaise: 0,
        orders: 0,
        latestDailyBudgetPaise: r.dailyBudgetPaise,
        latestDate: r.date,
      };
      map.set(key, agg);
    }
    agg.dates.add(r.date);
    agg.impressions += r.impressions;
    agg.clicks += r.clicks;
    agg.spendPaise = safe(agg.spendPaise + r.spendPaise);
    agg.directSalesPaise = safe(agg.directSalesPaise + r.directSalesPaise);
    agg.indirectSalesPaise = safe(agg.indirectSalesPaise + r.indirectSalesPaise);
    agg.totalSalesPaise = safe(agg.totalSalesPaise + r.totalSalesPaise);
    agg.orders += r.orders;
    if (r.date >= agg.latestDate) {
      agg.latestDate = r.date;
      agg.latestDailyBudgetPaise = r.dailyBudgetPaise;
    }
  }
  return [...map.values()];
}

export function resolveStockSignal(
  stockSignals: StockAvailabilitySignal[],
  platform: GrowthAdPlatform,
  city: string,
  skuCode: string,
): StockAvailabilitySignal {
  const skuNorm = skuCode.toUpperCase();
  const cityLower = city.toLowerCase();
  const exactCity = stockSignals.filter(
    (s) =>
      s.platform === platform &&
      s.skuCode.toUpperCase() === skuNorm &&
      (cityLower === "pan-india" || s.city.toLowerCase() === cityLower),
  );
  const matching = exactCity;
  if (matching.length === 0) {
    return {
      platform,
      city,
      skuCode: skuNorm,
      totalLocations: 0,
      oosLocations: 0,
      oosSharePct: 0,
      inStockSharePct: 0,
    };
  }
  const totalLocations = matching.reduce((s, m) => s + m.totalLocations, 0);
  const oosLocations = matching.reduce((s, m) => s + m.oosLocations, 0);
  const oosSharePct =
    totalLocations > 0 ? Math.round((oosLocations * 1000) / totalLocations) / 10 : 0;
  return {
    platform,
    city,
    skuCode: skuNorm,
    limited: matching.some((m) => m.limited),
    totalLocations,
    oosLocations,
    oosSharePct,
    inStockSharePct: Math.max(0, Math.round((100 - oosSharePct) * 10) / 10),
  };
}

export function resolveShelfSignal(
  shelfSignals: ShelfCompetitiveSignal[],
  platform: GrowthAdPlatform,
  city: string,
  normalizedKeyword: string,
  skuCode: string,
): ShelfCompetitiveSignal | undefined {
  if (!normalizedKeyword) return undefined;
  const cityLower = city.toLowerCase();
  const matches = shelfSignals.filter(
    (s) =>
      s.platform === platform &&
      (cityLower === "pan-india" || s.city.toLowerCase() === cityLower) &&
      s.skuCode.toUpperCase() === skuCode.toUpperCase() &&
      s.normalizedKeyword === normalizedKeyword,
  );
  const first = matches[0];
  if (
    !first ||
    matches.some(
      (s) =>
        s.organicRank !== first.organicRank ||
        s.competitorSponsoredCount !== first.competitorSponsoredCount ||
        s.rankDropTriggered !== first.rankDropTriggered,
    )
  )
    return undefined;
  return first;
}

export function generateAdRoasRecommendations(params: {
  organizationId: string;
  ownBrandName: string;
  targetRoas: number;
  records: GrowthAdPerformanceRecord[];
  marginBySku: Map<string, SkuMarginSignal>;
  stockSignals: StockAvailabilitySignal[];
  shelfSignals: ShelfCompetitiveSignal[];
  existingActions: GrowthAdActionRecord[];
  nowIso?: string;
  freshness?: Record<string, number>;
  allowGrowth?: boolean;
  dailyHeadroomPaise?: number;
}): GrowthAdActionRecord[] {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const targetRoas = params.targetRoas > 0 ? params.targetRoas : 4.0;
  const existingByKey = new Map(params.existingActions.map((a) => [a.actionKey, a]));
  // A target uses its most recent 30 calendar days, never a lifetime average.
  const today = new Date(Date.parse(nowIso) + 19800000).toISOString().slice(0, 10);
  const rows = params.records.filter((r) => r.date <= today);
  const latest = new Map<string, string>();
  const targetKey = (r: GrowthAdPerformanceRecord) =>
    JSON.stringify([
      r.platform,
      r.city.toLowerCase(),
      r.campaignName.toLowerCase(),
      r.adGroupName.toLowerCase(),
      r.normalizedKeyword,
      r.skuCode,
    ]);
  for (const r of rows) {
    const k = targetKey(r);
    if ((latest.get(k) ?? "") < r.date) latest.set(k, r.date);
  }
  const targets = aggregateTargets(
    rows.filter((r) => Date.parse(latest.get(targetKey(r))!) - Date.parse(r.date) < 30 * 86400000),
  );
  let context: Partial<GrowthAdActionRecord> = {};
  const generated: GrowthAdActionRecord[] = [];

  type DraftInput = Omit<
    GrowthAdActionRecord,
    "id" | "organizationId" | "actionKey" | "status" | "createdAt" | "updatedAt"
  > & { normalizedKeywordTarget: string };

  const pushDraft = (draft: DraftInput) => {
    const parts = [
      params.organizationId,
      draft.actionType,
      draft.platform,
      draft.city.toLowerCase(),
      draft.campaignName.toLowerCase(),
      draft.adGroupName.toLowerCase(),
      draft.normalizedKeywordTarget,
      draft.skuCode.toUpperCase(),
    ];
    const actionKey = sha256Hex(
      parts.some((x) => x.includes("|")) ? JSON.stringify(parts) : parts.join("|"),
    );
    const prev = existingByKey.get(actionKey);
    if (prev && prev.status !== "OPEN") {
      generated.push(prev);
      return;
    }
    const { normalizedKeywordTarget: _ignoredKey, ...cleanDraft } = draft;
    void _ignoredKey;
    generated.push({
      id: prev?.id ?? `gada_${randomUUID().slice(0, 12)}`,
      organizationId: params.organizationId,
      actionKey,
      status: prev?.status ?? "OPEN",
      ...cleanDraft,
      ...context,
      history: prev?.history ?? [],
      ...(prev?.decisionNote ? { decisionNote: prev.decisionNote } : {}),
      ...(prev?.decidedByUserId ? { decidedByUserId: prev.decidedByUserId } : {}),
      ...(prev?.decidedByEmail ? { decidedByEmail: prev.decidedByEmail } : {}),
      ...(prev?.decidedAt ? { decidedAt: prev.decidedAt } : {}),
      ...(prev?.appliedAt ? { appliedAt: prev.appliedAt } : {}),
      createdAt: prev?.createdAt ?? nowIso,
      updatedAt: nowIso,
    });
  };

  for (const t of targets) {
    const daysCount = Math.max(1, t.dates.size);
    const avgDailySpendPaise = safe(Math.round(t.spendPaise / daysCount));
    if (avgDailySpendPaise <= 0) continue;

    const currentRoas =
      t.spendPaise > 0 ? Math.round((t.totalSalesPaise / t.spendPaise) * 100) / 100 : 0;
    const currentAcos =
      t.totalSalesPaise > 0 ? Math.round((t.spendPaise / t.totalSalesPaise) * 10000) / 100 : 0;
    const confidence = classifyAdDataConfidence(daysCount, t.clicks);
    const stock = resolveStockSignal(params.stockSignals, t.platform, t.city, t.skuCode);
    context = {
      reportFrom: [...t.dates].sort()[0],
      reportTo: t.latestDate,
      stockKnown: stock.totalLocations > 0,
    };
    const fresh =
      Date.parse(nowIso) - Date.parse(t.latestDate + "T00:00:00+05:30") <=
      (params.freshness?.[t.platform] ?? 2880) * 60000;
    const margin = params.marginBySku.get(t.skuCode.toUpperCase());
    const breakevenAcosPct = margin?.breakevenAcosPct ?? null;
    const shelf = resolveShelfSignal(
      params.shelfSignals,
      t.platform,
      t.city,
      t.normalizedKeyword,
      t.skuCode,
    );

    // 1. PAUSE_OOS_BLEED: SKU has >= 25% OOS across target dark stores / PINs
    if (stock.totalLocations > 0 && stock.oosSharePct >= 25) {
      const dailyBurnSavedPaise = safe(Math.round(avgDailySpendPaise * (stock.oosSharePct / 100)));
      const estimatedMonthlyImpactPaise = safe(dailyBurnSavedPaise * 30);
      const fullPause = stock.oosSharePct >= 60;
      const recommendedDailyBudgetPaise = fullPause
        ? 0
        : safe(Math.max(0, avgDailySpendPaise - dailyBurnSavedPaise));
      const recommendedBidDeltaPct = fullPause ? -100 : -Math.round(stock.oosSharePct);
      const explanation = `SKU ${t.skuCode} is OOS in ${stock.oosLocations}/${stock.totalLocations} monitored dark stores/PINs (${stock.oosSharePct}% OOS >= 25% threshold) while spending ₹${fmtInrFromPaise(avgDailySpendPaise)}/day. Throttling OOS spend saves ₹${fmtInrFromPaise(avgDailySpendPaise)} × ${stock.oosSharePct}% × 30d = ₹${fmtInrFromPaise(estimatedMonthlyImpactPaise)}/mo.`;

      pushDraft({
        normalizedKeywordTarget: t.normalizedKeyword,
        actionType: "PAUSE_OOS_BLEED",
        platform: t.platform,
        city: t.city,
        campaignName: t.campaignName,
        adGroupName: t.adGroupName,
        keyword: t.keyword,
        skuCode: t.skuCode,
        headline: `${fullPause ? "Pause" : "Throttle"} ${t.platform} ${t.city} ads on ${t.skuCode} (${stock.oosSharePct}% OOS bleed)`,
        recommendedConsoleStep: fullPause
          ? `Pause SKU ${t.skuCode} in campaign "${t.campaignName}" (${t.city}) until dark-store replenishment clears.`
          : `Reduce daily budget on "${t.campaignName}" (${t.city}) to ₹${fmtInrFromPaise(recommendedDailyBudgetPaise)} (${recommendedBidDeltaPct}% bid cut) while ${stock.oosLocations} stores restock.`,
        currentDailySpendPaise: avgDailySpendPaise,
        recommendedDailyBudgetPaise,
        recommendedBidDeltaPct,
        dailyBurnSavedPaise,
        estimatedMonthlyImpactPaise,
        currentRoas,
        currentAcos: t.totalSalesPaise > 0 ? currentAcos : null,
        breakevenAcosPct,
        oosSharePct: stock.oosSharePct,
        inStockSharePct: stock.inStockSharePct,
        organicRank: shelf?.organicRank ?? null,
        sponsoredRank: shelf?.sponsoredRank ?? null,
        competitorSponsoredCount: shelf?.competitorSponsoredCount ?? 0,
        observedDaysCount: daysCount,
        observedClicksCount: t.clicks,
        dataConfidence: confidence,
        exactFormulaExplanation: explanation,
        maskedFormulaExplanation: explanation,
      });
      continue;
    }

    // 2. CUT_BLEEDING_KEYWORD: Exceeds SKU breakeven ACOS OR zero orders above ₹1,000 spend
    const zeroOrderBleed = t.orders === 0 && t.totalSalesPaise === 0 && t.spendPaise >= 100_000;
    const exceedsBreakeven =
      breakevenAcosPct !== null &&
      t.totalSalesPaise > 0 &&
      breakevenAcosPct >= 0 &&
      currentAcos > breakevenAcosPct + 2 &&
      avgDailySpendPaise >= 20_000;

    if (zeroOrderBleed || exceedsBreakeven) {
      const cutRatio = zeroOrderBleed
        ? 0.7
        : Math.min(
            0.75,
            Math.max(0.18, (currentAcos - (breakevenAcosPct ?? 25)) / Math.max(1, currentAcos)),
          );
      const cutPct = Math.round(cutRatio * 100);
      const dailyBurnSavedPaise = safe(Math.round(avgDailySpendPaise * cutRatio));
      const estimatedMonthlyImpactPaise = safe(dailyBurnSavedPaise * 30);
      const recommendedDailyBudgetPaise = safe(
        Math.max(0, avgDailySpendPaise - dailyBurnSavedPaise),
      );

      const exactFormula = zeroOrderBleed
        ? `Keyword "${t.keyword || t.skuCode}" spent ₹${fmtInrFromPaise(t.spendPaise)} over ${daysCount}d with 0 attributed orders (₹${fmtInrFromPaise(avgDailySpendPaise)}/day). Cutting bid/budget by ${cutPct}% saves ₹${fmtInrFromPaise(dailyBurnSavedPaise)}/day × 30d = ₹${fmtInrFromPaise(estimatedMonthlyImpactPaise)}/mo.`
        : `Actual ACOS ${currentAcos.toFixed(1)}% exceeds SKU breakeven ACOS ${(breakevenAcosPct ?? 0).toFixed(1)}% on ₹${fmtInrFromPaise(avgDailySpendPaise)}/day spend. Cutting bid/budget by ${cutPct}% eliminates (${currentAcos.toFixed(1)}% - ${(breakevenAcosPct ?? 0).toFixed(1)}%) / ${currentAcos.toFixed(1)}% excess burn = ₹${fmtInrFromPaise(dailyBurnSavedPaise)}/day × 30d = ₹${fmtInrFromPaise(estimatedMonthlyImpactPaise)}/mo.`;

      const maskedFormula = zeroOrderBleed
        ? exactFormula
        : `Actual ACOS ${currentAcos.toFixed(1)}% exceeds workspace margin guardrail threshold (COGS-restricted) on ₹${fmtInrFromPaise(avgDailySpendPaise)}/day spend. Cutting bid/budget by ${cutPct}% saves ₹${fmtInrFromPaise(dailyBurnSavedPaise)}/day × 30d = ₹${fmtInrFromPaise(estimatedMonthlyImpactPaise)}/mo.`;

      pushDraft({
        normalizedKeywordTarget: t.normalizedKeyword,
        actionType: "CUT_BLEEDING_KEYWORD",
        platform: t.platform,
        city: t.city,
        campaignName: t.campaignName,
        adGroupName: t.adGroupName,
        keyword: t.keyword,
        skuCode: t.skuCode,
        headline: `Cut "${t.keyword || t.skuCode}" bid by ${cutPct}% on ${t.platform} (${zeroOrderBleed ? "0 orders" : `${currentAcos.toFixed(1)}% ACOS`})`,
        recommendedConsoleStep: `Lower keyword "${t.keyword || t.skuCode}" CPC bid by ${cutPct}% and cap daily budget to ₹${fmtInrFromPaise(recommendedDailyBudgetPaise)} in "${t.campaignName}".`,
        currentDailySpendPaise: avgDailySpendPaise,
        recommendedDailyBudgetPaise,
        recommendedBidDeltaPct: -cutPct,
        dailyBurnSavedPaise,
        estimatedMonthlyImpactPaise,
        currentRoas,
        currentAcos: t.totalSalesPaise > 0 ? currentAcos : null,
        breakevenAcosPct,
        oosSharePct: stock.oosSharePct,
        inStockSharePct: stock.inStockSharePct,
        organicRank: shelf?.organicRank ?? null,
        sponsoredRank: shelf?.sponsoredRank ?? null,
        competitorSponsoredCount: shelf?.competitorSponsoredCount ?? 0,
        observedDaysCount: daysCount,
        observedClicksCount: t.clicks,
        dataConfidence: confidence,
        exactFormulaExplanation: exactFormula,
        maskedFormulaExplanation: maskedFormula,
      });
      continue;
    }

    const branded = isBrandedKeyword(t.normalizedKeyword, params.ownBrandName);
    const holdsRank1Uncontested = shelf?.organicRank === 1 && shelf.competitorSponsoredCount === 0;
    // 3. SCALE_WINNER: ROAS > targetRoas AND In-Stock >= 85% AND budget-capped
    const budgetBase = t.latestDailyBudgetPaise > 0 ? t.latestDailyBudgetPaise : 0;
    const isBudgetCapped = budgetBase > 0 && avgDailySpendPaise >= Math.round(budgetBase * 0.85);
    const canGrow =
      params.allowGrowth !== false &&
      fresh &&
      daysCount >= 3 &&
      t.orders >= 3 &&
      t.city !== "Pan-India" &&
      stock.totalLocations > 0 &&
      !stock.limited &&
      stock.oosLocations === 0 &&
      currentRoas * 0.82 > Math.max(1, targetRoas) &&
      (margin?.preAdMarginRatio == null || currentRoas * 0.82 * margin.preAdMarginRatio > 1);
    if (
      canGrow &&
      !(branded && holdsRank1Uncontested) &&
      currentRoas > targetRoas &&
      stock.inStockSharePct >= 85 &&
      stock.oosSharePct < 15 &&
      (params.dailyHeadroomPaise ?? Infinity) >= Math.round(avgDailySpendPaise * 0.3) &&
      isBudgetCapped &&
      !exceedsBreakeven
    ) {
      const scalePct = 30;
      const baseCap = Math.max(budgetBase, avgDailySpendPaise);
      const addedDailySpendPaise = safe(Math.round(avgDailySpendPaise * (scalePct / 100)));
      const recommendedDailyBudgetPaise = safe(baseCap + addedDailySpendPaise);
      // Conservative 0.82 marginal ROAS decay factor on incremental budget
      const incrementalDailySalesPaise = safe(
        Math.round(addedDailySpendPaise * currentRoas * 0.82),
      );
      const netDailyGainPaise = safe(
        Math.max(0, incrementalDailySalesPaise - addedDailySpendPaise),
      );
      const estimatedMonthlyImpactPaise = safe(netDailyGainPaise * 30);
      const utilPct = Math.round((avgDailySpendPaise / budgetBase) * 100);
      const explanation = `Campaign "${t.campaignName}" delivers ${currentRoas.toFixed(2)}x ROAS (> ${targetRoas.toFixed(2)}x target) with ${stock.inStockSharePct}% dark-store stock health and ${utilPct}% daily budget utilization. Raising budget +${scalePct}% (+₹${fmtInrFromPaise(addedDailySpendPaise)}/day × ${currentRoas.toFixed(2)}x × 0.82 marginal decay - ad cost) × 30d yields +₹${fmtInrFromPaise(estimatedMonthlyImpactPaise)}/mo net attributed revenue lift.`;

      pushDraft({
        normalizedKeywordTarget: t.normalizedKeyword,
        actionType: "SCALE_WINNER",
        platform: t.platform,
        city: t.city,
        campaignName: t.campaignName,
        adGroupName: t.adGroupName,
        keyword: t.keyword,
        skuCode: t.skuCode,
        headline: `Scale "${t.campaignName}" budget +${scalePct}% on ${t.platform} ${t.city} (${currentRoas.toFixed(2)}x ROAS)`,
        recommendedConsoleStep: `Increase daily budget on "${t.campaignName}" from ₹${fmtInrFromPaise(baseCap)} to ₹${fmtInrFromPaise(recommendedDailyBudgetPaise)} (+15% top-of-search bid boost).`,
        currentDailySpendPaise: avgDailySpendPaise,
        recommendedDailyBudgetPaise,
        recommendedBidDeltaPct: 15,
        dailyBurnSavedPaise: 0,
        estimatedMonthlyImpactPaise,
        currentRoas,
        currentAcos: t.totalSalesPaise > 0 ? currentAcos : null,
        breakevenAcosPct,
        oosSharePct: stock.oosSharePct,
        inStockSharePct: stock.inStockSharePct,
        organicRank: shelf?.organicRank ?? null,
        sponsoredRank: shelf?.sponsoredRank ?? null,
        competitorSponsoredCount: shelf?.competitorSponsoredCount ?? 0,
        observedDaysCount: daysCount,
        observedClicksCount: t.clicks,
        dataConfidence: confidence,
        exactFormulaExplanation: explanation,
        maskedFormulaExplanation: explanation,
      });
      continue;
    }

    // 4. DEFEND_SHELF_RANK: Hero keyword organic rank slipped below #3 while competitor bids heavily
    if (
      canGrow &&
      (params.dailyHeadroomPaise ?? Infinity) >= Math.round(avgDailySpendPaise * 0.2) &&
      shelf &&
      shelf.rankDropTriggered &&
      shelf.organicRank !== null &&
      shelf.organicRank > 3 &&
      shelf.competitorSponsoredCount >= 1 &&
      stock.totalLocations > 0 &&
      stock.oosSharePct < 25
    ) {
      const addedDailySpendPaise = safe(Math.round(avgDailySpendPaise * 0.2));
      const recommendedDailyBudgetPaise = safe(
        Math.max(budgetBase, avgDailySpendPaise) + addedDailySpendPaise,
      );
      const effectiveDefenseRoas = currentRoas * 0.82;
      const incrementalDailySalesPaise = safe(
        Math.round(addedDailySpendPaise * effectiveDefenseRoas),
      );
      const estimatedMonthlyImpactPaise = safe(
        Math.max(0, incrementalDailySalesPaise - addedDailySpendPaise) * 30,
      );
      const orgLabel = shelf.organicRank !== null ? `#${shelf.organicRank}` : "Out of Top 20";
      const explanation = `Hero keyword "${t.keyword}" slipped to organic ${orgLabel} (below #3 Fold-1 anchor) on ${t.platform} ${t.city} while ${shelf.competitorSponsoredCount} competitor(s) bid in top sponsored slots. Deploying +₹${fmtInrFromPaise(addedDailySpendPaise)}/day sponsored defense (+25% bid) at ${effectiveDefenseRoas.toFixed(2)}x defense ROAS protects ₹${fmtInrFromPaise(estimatedMonthlyImpactPaise)}/mo in net shelf revenue.`;

      pushDraft({
        normalizedKeywordTarget: t.normalizedKeyword,
        actionType: "DEFEND_SHELF_RANK",
        platform: t.platform,
        city: t.city,
        campaignName: t.campaignName,
        adGroupName: t.adGroupName,
        keyword: t.keyword,
        skuCode: t.skuCode,
        headline: `Defend "${t.keyword}" on ${t.platform} ${t.city} (Organic ${orgLabel}, ${shelf.competitorSponsoredCount} rival ad(s))`,
        recommendedConsoleStep: `Raise exact-match CPC bid +25% on "${t.keyword}" and lift daily budget to ₹${fmtInrFromPaise(recommendedDailyBudgetPaise)} to hold Fold-1 Sponsored Top-2.`,
        currentDailySpendPaise: avgDailySpendPaise,
        recommendedDailyBudgetPaise,
        recommendedBidDeltaPct: 25,
        dailyBurnSavedPaise: 0,
        estimatedMonthlyImpactPaise,
        currentRoas,
        currentAcos: t.totalSalesPaise > 0 ? currentAcos : null,
        breakevenAcosPct,
        oosSharePct: stock.oosSharePct,
        inStockSharePct: stock.inStockSharePct,
        organicRank: shelf.organicRank,
        sponsoredRank: shelf.sponsoredRank,
        competitorSponsoredCount: shelf.competitorSponsoredCount,
        observedDaysCount: daysCount,
        observedClicksCount: t.clicks,
        dataConfidence: confidence,
        exactFormulaExplanation: explanation,
        maskedFormulaExplanation: explanation,
      });
    }

    // 5. TRIM_CANNIBALIZATION: Branded keyword where brand already holds #1 organic rank with minimal competitor pressure
    if (fresh && branded && holdsRank1Uncontested && avgDailySpendPaise >= 40_000) {
      const trimPct = 50;
      const dailyBurnSavedPaise = safe(Math.round(avgDailySpendPaise * 0.5));
      const recommendedDailyBudgetPaise = safe(
        Math.max(0, avgDailySpendPaise - dailyBurnSavedPaise),
      );
      const estimatedMonthlyImpactPaise = safe(dailyBurnSavedPaise * 30);
      const explanation = `Branded query "${t.keyword}" already holds #1 Organic Rank on ${t.platform} ${t.city} with ${shelf?.competitorSponsoredCount ?? 0} competitor sponsored ads, yet consumes ₹${fmtInrFromPaise(avgDailySpendPaise)}/day in paid clicks. Trimming sponsored spend by ${trimPct}% saves ₹${fmtInrFromPaise(dailyBurnSavedPaise)}/day × 30d = ₹${fmtInrFromPaise(estimatedMonthlyImpactPaise)}/mo while organic #1 retains intent traffic.`;

      pushDraft({
        normalizedKeywordTarget: t.normalizedKeyword,
        actionType: "TRIM_CANNIBALIZATION",
        platform: t.platform,
        city: t.city,
        campaignName: t.campaignName,
        adGroupName: t.adGroupName,
        keyword: t.keyword,
        skuCode: t.skuCode,
        headline: `Trim 50% branded ad cannibalization on "${t.keyword}" (${t.platform} ${t.city} · Organic #1)`,
        recommendedConsoleStep: `Lower branded keyword "${t.keyword}" bid by 50% and cap budget to ₹${fmtInrFromPaise(recommendedDailyBudgetPaise)}/day in "${t.campaignName}".`,
        currentDailySpendPaise: avgDailySpendPaise,
        recommendedDailyBudgetPaise,
        recommendedBidDeltaPct: -trimPct,
        dailyBurnSavedPaise,
        estimatedMonthlyImpactPaise,
        currentRoas,
        currentAcos: t.totalSalesPaise > 0 ? currentAcos : null,
        breakevenAcosPct,
        oosSharePct: stock.oosSharePct,
        inStockSharePct: stock.inStockSharePct,
        organicRank: shelf?.organicRank ?? 1,
        sponsoredRank: shelf?.sponsoredRank ?? null,
        competitorSponsoredCount: shelf?.competitorSponsoredCount ?? 0,
        observedDaysCount: daysCount,
        observedClicksCount: t.clicks,
        dataConfidence: confidence,
        exactFormulaExplanation: explanation,
        maskedFormulaExplanation: explanation,
      });
    }
  }

  return generated.sort((a, b) => b.estimatedMonthlyImpactPaise - a.estimatedMonthlyImpactPaise);
}

export function presentActionForRole(
  action: GrowthAdActionRecord,
  canViewCogs: boolean,
): Omit<GrowthAdActionRecord, "maskedFormulaExplanation"> {
  const { maskedFormulaExplanation, ...rest } = action;
  if (canViewCogs) {
    return rest;
  }
  return {
    ...rest,
    breakevenAcosPct: null,
    exactFormulaExplanation: maskedFormulaExplanation,
  };
}

export function buildAdConsoleActionSheetCsv(
  actions: Array<Omit<GrowthAdActionRecord, "maskedFormulaExplanation">>,
): string {
  const header = [
    "Platform",
    "City",
    "Campaign Name",
    "Ad Group",
    "Keyword",
    "SKU",
    "Action Type",
    "Status",
    "Data Confidence",
    "Current Daily Spend (INR)",
    "Recommended Daily Budget (INR)",
    "Recommended Bid Delta %",
    "Daily Burn Saved (INR)",
    "Est. Monthly Impact (INR)",
    "OOS Share %",
    "Console Execution Step",
    "Formula Explanation",
  ];
  const lines = [header.join(",")];
  for (const a of actions) {
    lines.push(
      [
        a.platform,
        a.city,
        a.campaignName,
        a.adGroupName,
        a.keyword,
        a.skuCode,
        a.actionType,
        a.status,
        a.dataConfidence,
        (a.currentDailySpendPaise / 100).toFixed(2),
        (a.recommendedDailyBudgetPaise / 100).toFixed(2),
        String(a.recommendedBidDeltaPct),
        (a.dailyBurnSavedPaise / 100).toFixed(2),
        (a.estimatedMonthlyImpactPaise / 100).toFixed(2),
        a.stockKnown ? a.oosSharePct.toFixed(1) : "",
        a.recommendedConsoleStep,
        a.exactFormulaExplanation,
      ]
        .map((v) => `"${sanitizeCsvCell(v).replace(/"/g, '""')}"`)
        .join(","),
    );
  }
  return lines.join("\r\n") + "\r\n";
}

export interface ManagedAdsMonthlySummary {
  month: string;
  config: GrowthManagedAdsConfigRecord;
  totalAuthorizedAdSpendPaise: number;
  monthlyAdBudgetPaise: number;
  budgetUtilizationPct: number;
  directSalesPaise: number;
  indirectSalesPaise: number;
  totalAttributedSalesPaise: number;
  blendedRoas: number | null;
  unsplitSalesPaise: number;
  blendedAcosPct: number | null;
  calculatedManagementFeePaise: number;
  salesLessSpendAndFeesPaise: number;
  channelBreakdown: Array<{
    platform: GrowthAdPlatform;
    spendPaise: number;
    totalSalesPaise: number;
    roas: number | null;
    orders: number;
  }>;
}

export function computeManagedAdsMonthlySummary(params: {
  month: string;
  config: GrowthManagedAdsConfigRecord;
  records: GrowthAdPerformanceRecord[];
  actions: GrowthAdActionRecord[];
}): ManagedAdsMonthlySummary {
  const monthPrefix = params.month.slice(0, 7);
  const monthRecords = params.records.filter((r) => r.date.startsWith(monthPrefix));

  let totalAuthorizedAdSpendPaise = 0;
  let directSalesPaise = 0;
  let indirectSalesPaise = 0;
  let totalAttributedSalesPaise = 0;

  const byPlatform = new Map<
    GrowthAdPlatform,
    { spendPaise: number; totalSalesPaise: number; orders: number }
  >();

  for (const r of monthRecords) {
    totalAuthorizedAdSpendPaise = safe(totalAuthorizedAdSpendPaise + r.spendPaise);
    if (r.attributionKnown) {
      directSalesPaise = safe(directSalesPaise + r.directSalesPaise);
      indirectSalesPaise = safe(indirectSalesPaise + r.indirectSalesPaise);
    }
    totalAttributedSalesPaise = safe(totalAttributedSalesPaise + r.totalSalesPaise);

    const p = byPlatform.get(r.platform) ?? { spendPaise: 0, totalSalesPaise: 0, orders: 0 };
    p.spendPaise = safe(p.spendPaise + r.spendPaise);
    p.totalSalesPaise = safe(p.totalSalesPaise + r.totalSalesPaise);
    p.orders += r.orders;
    byPlatform.set(r.platform, p);
  }

  const blendedRoas =
    totalAuthorizedAdSpendPaise > 0
      ? Math.round((totalAttributedSalesPaise / totalAuthorizedAdSpendPaise) * 100) / 100
      : null;
  const blendedAcosPct =
    totalAttributedSalesPaise > 0
      ? Math.round((totalAuthorizedAdSpendPaise / totalAttributedSalesPaise) * 10000) / 100
      : null;

  // Recommendations are forecasts. They cannot establish incremental lift or realized savings.
  const calculatedManagementFeePaise = params.config.enabled
    ? computeManagementFeePaise(totalAuthorizedAdSpendPaise, params.config.feePercentage)
    : 0;

  const budgetUtilizationPct =
    params.config.monthlyAdBudgetPaise > 0
      ? Math.round((totalAuthorizedAdSpendPaise * 1000) / params.config.monthlyAdBudgetPaise) / 10
      : 0;

  const salesLessSpendAndFeesPaise = safe(
    totalAttributedSalesPaise - totalAuthorizedAdSpendPaise - calculatedManagementFeePaise,
  );

  const platformsOrder: GrowthAdPlatform[] = ["Blinkit", "Zepto", "Instamart", "BigBasket"];
  const channelBreakdown = platformsOrder
    .filter((p) => byPlatform.has(p))
    .map((platform) => {
      const b = byPlatform.get(platform)!;
      return {
        platform,
        spendPaise: b.spendPaise,
        totalSalesPaise: b.totalSalesPaise,
        roas: b.spendPaise > 0 ? Math.round((b.totalSalesPaise / b.spendPaise) * 100) / 100 : null,
        orders: b.orders,
      };
    });

  return {
    month: monthPrefix,
    config: params.config,
    totalAuthorizedAdSpendPaise,
    monthlyAdBudgetPaise: params.config.monthlyAdBudgetPaise,
    budgetUtilizationPct,
    directSalesPaise,
    indirectSalesPaise,
    unsplitSalesPaise: totalAttributedSalesPaise - directSalesPaise - indirectSalesPaise,
    totalAttributedSalesPaise,
    blendedRoas,
    blendedAcosPct,
    calculatedManagementFeePaise,
    salesLessSpendAndFeesPaise,
    channelBreakdown,
  };
}

export function buildManagedAdsClientCsv(
  brandName: string,
  summary: ManagedAdsMonthlySummary,
): string {
  const rows: Array<[string, string]> = [
    ["Brand / Workspace", brandName],
    ["Performance Period", summary.month],
    ["Managed Ads Tier Status", summary.config.enabled ? "ENABLED" : "DISABLED"],
    ["Account Manager", summary.config.accountManager],
    ["Contracted Management Fee %", `${summary.config.feePercentage.toFixed(2)}%`],
    ["Monthly Ad Budget (INR)", (summary.monthlyAdBudgetPaise / 100).toFixed(2)],
    ["Total Authorized Ad Spend (INR)", (summary.totalAuthorizedAdSpendPaise / 100).toFixed(2)],
    ["Budget Utilization %", `${summary.budgetUtilizationPct.toFixed(1)}%`],
    ["Direct Attributed Sales (INR)", (summary.directSalesPaise / 100).toFixed(2)],
    ["Sales without attribution split (INR)", (summary.unsplitSalesPaise / 100).toFixed(2)],
    ["Indirect / Halo Sales (INR)", (summary.indirectSalesPaise / 100).toFixed(2)],
    ["Total Attributed Sales (INR)", (summary.totalAttributedSalesPaise / 100).toFixed(2)],
    [
      "Attributed sales less spend and fee (INR)",
      (summary.salesLessSpendAndFeesPaise / 100).toFixed(2),
    ],
    ["Blended ROAS", summary.blendedRoas == null ? "N/A" : `${summary.blendedRoas.toFixed(2)}x`],
    [
      "Blended ACOS %",
      summary.blendedAcosPct == null ? "N/A" : `${summary.blendedAcosPct.toFixed(2)}%`,
    ],
    ["Calculated Management Fee (INR)", (summary.calculatedManagementFeePaise / 100).toFixed(2)],
  ];

  const lines = [
    "Metric,Value",
    ...rows.map(
      ([k, v]) =>
        `"${sanitizeCsvCell(k).replace(/"/g, '""')}","${sanitizeCsvCell(v).replace(/"/g, '""')}"`,
    ),
    "",
    "Platform,Authorized Ad Spend (INR),Total Attributed Sales (INR),ROAS,Attributed Orders",
    ...summary.channelBreakdown.map((c) =>
      [
        c.platform,
        (c.spendPaise / 100).toFixed(2),
        (c.totalSalesPaise / 100).toFixed(2),
        c.roas == null ? "N/A" : `${c.roas.toFixed(2)}x`,
        String(c.orders),
      ]
        .map((v) => `"${sanitizeCsvCell(v).replace(/"/g, '""')}"`)
        .join(","),
    ),
  ];

  return lines.join("\r\n") + "\r\n";
}

export async function buildManagedAdsClientPdf(
  brandName: string,
  summary: ManagedAdsMonthlySummary,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 44 });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    // Executive header banner
    doc.rect(0, 0, doc.page.width, 92).fill("#062119");
    drawPulseShelfLogo(doc, 44, 16, 88);
    doc
      .fillColor("#10B981")
      .font("Helvetica-Bold")
      .fontSize(9)
      .text("MANAGED QUICK-COMMERCE AD PERFORMANCE STATEMENT", 142, 24);
    doc
      .fillColor("#FFFFFF")
      .font("Helvetica-Bold")
      .fontSize(18)
      .text(`${brandName} — ${summary.month} Ad ROAS & Fee Summary`, 44, 40);
    doc
      .fillColor("#A7F3D0")
      .font("Helvetica")
      .fontSize(9)
      .text(
        `Account Manager: ${summary.config.accountManager} · Target ROAS: ${summary.config.targetRoas.toFixed(2)}x · Fee Tier: ${summary.config.feePercentage.toFixed(2)}% (Non-SaaS Performance Statement)`,
        44,
        66,
      );

    let y = 114;
    const cards: Array<[string, string, string]> = [
      [
        "Authorized Ad Spend",
        `Rs. ${fmtInrFromPaise(summary.totalAuthorizedAdSpendPaise)}`,
        `${summary.budgetUtilizationPct.toFixed(1)}% of Rs. ${fmtInrFromPaise(summary.monthlyAdBudgetPaise)} budget`,
      ],
      [
        "Blended ROAS / ACOS",
        summary.blendedRoas == null ? "N/A" : `${summary.blendedRoas.toFixed(2)}x`,
        `ACOS ${summary.blendedAcosPct == null ? "N/A" : summary.blendedAcosPct.toFixed(1) + "%"} · Total Sales Rs. ${fmtInrFromPaise(summary.totalAttributedSalesPaise)}`,
      ],
      [
        "Sales less spend and fee",
        `Rs. ${fmtInrFromPaise(summary.salesLessSpendAndFeesPaise)}`,
        `Direct Rs. ${fmtInrFromPaise(summary.directSalesPaise)} + Halo Rs. ${fmtInrFromPaise(summary.indirectSalesPaise)} + Unsplit Rs. ${fmtInrFromPaise(summary.unsplitSalesPaise)}`,
      ],
      [
        `Managed Fee (${summary.config.feePercentage}%)`,
        `Rs. ${fmtInrFromPaise(summary.calculatedManagementFeePaise)}`,
        "Estimate at current terms. Excludes product costs.",
      ],
    ];

    const cardW = (doc.page.width - 88 - 14) / 2;
    cards.forEach(([label, val, sub], idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const cx = 44 + col * (cardW + 14);
      const cy = y + row * 72;
      doc.roundedRect(cx, cy, cardW, 62, 6).fillAndStroke("#F8FAFC", "#E2E8F0");
      doc
        .fillColor("#475569")
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .text(label.toUpperCase(), cx + 12, cy + 10);
      doc
        .fillColor("#0F172A")
        .font("Helvetica-Bold")
        .fontSize(14)
        .text(val, cx + 12, cy + 24);
      doc
        .fillColor("#64748B")
        .font("Helvetica")
        .fontSize(8)
        .text(sub, cx + 12, cy + 44, { width: cardW - 24 });
    });

    y += 162;
    doc
      .fillColor("#0F172A")
      .font("Helvetica-Bold")
      .fontSize(11)
      .text("Marketplace Channel Performance Breakdown", 44, y);
    y += 18;

    doc.rect(44, y, doc.page.width - 88, 22).fill("#0F172A");
    doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(8.5);
    doc.text("Platform", 52, y + 7);
    doc.text("Ad Spend (INR)", 175, y + 7);
    doc.text("Attributed Sales (INR)", 295, y + 7);
    doc.text("ROAS", 430, y + 7);
    doc.text("Orders", 495, y + 7);
    y += 22;

    if (summary.channelBreakdown.length === 0) {
      doc.rect(44, y, doc.page.width - 88, 26).stroke("#CBD5E1");
      doc
        .fillColor("#64748B")
        .font("Helvetica")
        .fontSize(9)
        .text("No ad spend observations ingested for this month yet.", 52, y + 8);
      y += 32;
    } else {
      for (const ch of summary.channelBreakdown) {
        doc.rect(44, y, doc.page.width - 88, 22).stroke("#E2E8F0");
        doc
          .fillColor("#0F172A")
          .font("Helvetica-Bold")
          .fontSize(8.5)
          .text(ch.platform, 52, y + 7);
        doc.font("Helvetica").text(`Rs. ${fmtInrFromPaise(ch.spendPaise)}`, 175, y + 7);
        doc.text(`Rs. ${fmtInrFromPaise(ch.totalSalesPaise)}`, 295, y + 7);
        doc
          .fillColor("#047857")
          .font("Helvetica-Bold")
          .text(ch.roas == null ? "N/A" : `${ch.roas.toFixed(2)}x`, 430, y + 7);
        doc
          .fillColor("#0F172A")
          .font("Helvetica")
          .text(String(ch.orders), 495, y + 7);
        y += 22;
      }
    }

    y += 24;
    doc
      .fillColor("#475569")
      .font("Helvetica")
      .fontSize(8.5)
      .text(
        "Note: This performance summary tracks optional managed quick-commerce ad operations in integer paise and is independent of your PulseShelf SaaS platform subscription.",
        44,
        y,
        { width: doc.page.width - 88 },
      );

    doc.end();
  });
}

import type {
  GrowthPriceObservationRecord as Quote,
  QCommPlatform,
} from "../../database/database.types";
import type { PricingSignalAlert } from "./growth-intelligence.engine";
import type { PriceEvent } from "./price-decisions";
import { sha256Hex } from "../../common/utils/crypto.util";

export type PriceFilters = {
  platform?: string;
  city?: string;
  pin?: string;
  sku?: string;
  brand?: string;
  undercutThresholdPct?: number;
  maxAuthorizedDiscountPct?: number;
  dispersionThresholdPct?: number;
};
const id = (...parts: unknown[]) => sha256Hex(JSON.stringify(parts));
const text = (s: string) => s.trim().toLowerCase();
const unique = (values: string[]) => [...new Set(values)].sort();
const local = (q: Quote) => id(q.platform, text(q.city), q.pinCode);
const identity = (q: Quote) =>
  id(local(q), q.isOwnBrand, q.isOwnBrand ? "" : text(q.brandName), q.skuCode);
const day = (iso: string, ago = 0) =>
  new Date(Date.parse(iso) + 19800000 - 86400000 * ago).toISOString().slice(0, 10);
const mean = (a: number[]) =>
  a.length ? Math.round((10 * a.reduce((x, y) => x + y, 0)) / a.length) / 10 : null;
const pct = (part: number, base: number) => Math.round((part * 1000) / base) / 10;
const unit = (q: Quote) => (q.packSizeUnit === "unit" ? "item" : "100" + q.packSizeUnit);
const pack = (q: Quote) => q.packSizeValue + q.packSizeUnit;
const samePack = (a: Quote, b: Quote) =>
  a.packSizeUnit === b.packSizeUnit && a.packSizeValue === b.packSizeValue;
const groups = <T>(a: T[], key: (x: T) => string) => {
  const map = new Map<string, T[]>();
  for (const x of a) {
    const k = key(x);
    const list = map.get(k);
    if (list) list.push(x);
    else map.set(k, [x]);
  }
  return map;
};
// Compare exact pack quantities before rounding to display paise.
const ratio = (own: Quote, rival: Quote) =>
  (rival.sellingPricePaisa * own.packSizeValue) / rival.packSizeValue;
export function computePricingDashboard({
  observations,
  filters: f = {},
  now = Date.now(),
  freshness = {},
  events = [],
}: {
  observations: Quote[];
  filters?: PriceFilters;
  now?: number;
  freshness?: Partial<Record<QCommPlatform, number>>;
  events?: PriceEvent[];
}) {
  const thresholds = {
    undercutThresholdPct: f.undercutThresholdPct ?? 8,
    maxAuthorizedDiscountPct: f.maxAuthorizedDiscountPct ?? 20,
    dispersionThresholdPct: f.dispersionThresholdPct ?? 5,
  };
  const log = groups(events, (e) => e.scope);
  const scoped = observations.filter(
    (q) =>
      (!f.platform || q.platform === f.platform) &&
      (!f.city || text(f.city) === text(q.city)) &&
      (!f.pin || f.pin === q.pinCode),
  );
  const valid = scoped.filter((q) => Date.parse(q.observedAt) <= now);
  const histories = [...groups(valid, identity)].map(([scope, quotes]) => {
    const records = (log.get(scope) ?? []).sort((a, b) => b.revision - a.revision);
    const revision = records[0]?.revision ?? 0;
    const rule = records.find((e) => e.payload.action === "rule")?.payload;
    const mapping = records.find((e) => e.payload.action === "map")?.payload;
    const decisions = records
      .filter((e) => ["plan", "measure", "cancel"].includes(e.payload.action))
      .map((e) => e.payload);
    const captures = [...groups(quotes, (q) => q.observedAt)]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([, list]) => {
        const keys = new Set(
          list.map((q) =>
            JSON.stringify([
              q.mrpPaisa,
              q.sellingPricePaisa,
              pack(q),
              q.inStock,
              q.promoTag,
              q.matchedOwnSku,
            ]),
          ),
        );
        return { q: list[0], conflict: keys.size > 1 };
      });
    const { q, conflict } = captures[0];
    const stale = now - Date.parse(q.observedAt) > (freshness[q.platform] ?? 1440) * 60000;
    const status = conflict
      ? "Conflict"
      : stale
        ? "Stale"
        : !q.inStock
          ? "Out of stock"
          : "Current";
    const timeline = captures.filter((c) => !c.conflict && samePack(c.q, q)).map((c) => c.q);
    const previous = timeline[1];
    const daily = new Map<string, Quote>();
    for (const r of timeline) {
      const k = day(r.observedAt);
      if (!daily.has(k)) daily.set(k, r);
    }
    const change = (r?: Quote) =>
      r && !conflict ? q.sellingPricePaisa - r.sellingPricePaisa : null;
    const month = [...daily].filter(([date]) => date > day(q.observedAt, 30)).map(([, r]) => r);
    const prices = month.map((r) => r.sellingPricePaisa);
    const promoted = (r: Quote) => !!r.promoTag || r.discountPaisa > 0;
    const promo = conflict
      ? "Unknown"
      : !previous
        ? promoted(q)
          ? "Observed"
          : "None"
        : !promoted(q) && promoted(previous)
          ? "Ended"
          : promoted(q) && !promoted(previous)
            ? "Started"
            : promoted(q) &&
                (q.promoTag !== previous.promoTag || q.discountPaisa !== previous.discountPaisa)
              ? "Changed"
              : promoted(q)
                ? "Continuing"
                : "None";
    const linkedSku = q.isOwnBrand ? q.skuCode : (mapping?.sku ?? q.matchedOwnSku ?? "");
    return {
      scope,
      revision,
      q,
      status,
      linkedSku,
      manual: !!mapping,
      rule,
      decisions,
      proof: id(scope, revision, captures[0].q.id, conflict),
      daily,
      movement: change(previous),
      priorPrice: previous?.sellingPricePaisa,
      priorAt: previous?.observedAt,
      delta7d: change(daily.get(day(q.observedAt, 7))),
      delta30d: change(daily.get(day(q.observedAt, 30))),
      promo,
      observedDays: month.length,
      promoDays: month.filter(promoted).length,
      min: prices.length ? Math.min(...prices) : null,
      max: prices.length ? Math.max(...prices) : null,
      history: captures.map(({ q: r, conflict: bad }) => ({
        at: r.observedAt,
        mrp: r.mrpPaisa,
        price: r.sellingPricePaisa,
        discount: r.discountPct,
        pack: pack(r),
        promo: r.promoTag,
        stock: r.stockKnown ? r.inStock : r.inStock ? null : false,
        conflict: bad,
        source: r.provider,
        batch: r.batchRef,
      })),
    };
  });
  const selected = histories.filter(
    (h) =>
      (!f.sku || h.linkedSku === f.sku.toUpperCase()) &&
      (!f.brand || h.q.isOwnBrand || text(h.q.brandName) === text(f.brand)),
  );
  const own = selected.filter((h) => h.q.isOwnBrand);
  const competitors = selected.filter((h) => !h.q.isOwnBrand);
  const byMarket = groups(competitors, (h) => id(local(h.q), h.linkedSku, h.q.packSizeUnit));
  const active = selected.filter((h) => h.status === "Current");
  const signals: PricingSignalAlert[] = [];
  const rows = own.map((h) => {
    const { q, scope, proof, revision, status, rule, decisions } = h;
    const undercut = rule?.undercut ?? thresholds.undercutThresholdPct;
    const cap = rule?.cap ?? thresholds.maxAuthorizedDiscountPct;
    const floor = Math.max(rule?.floor ?? 0, Math.ceil((q.mrpPaisa * (100 - cap)) / 100));
    const base = {
      platform: q.platform,
      city: q.city,
      pinCode: q.pinCode,
      ownSkuCode: q.skuCode,
      ownProductTitle: q.productTitle,
      ownSellingPricePaisa: q.sellingPricePaisa,
      ownMrpPaisa: q.mrpPaisa,
      ownDiscountPct: q.discountPct,
      ownEffectivePer100Paisa: q.effectivePer100Paisa,
      observedAt: q.observedAt,
      unit: unit(q),
    };
    const where = [q.platform, q.city, q.pinCode].join(" · ");
    const below = status === "Current" && q.sellingPricePaisa < floor;
    if (below)
      signals.push({
        ...base,
        id: id(scope, "floor"),
        signalType: "DEEP_PLATFORM_DISCOUNT",
        severity: q.discountPct >= cap + 6 ? "CRITICAL" : "HIGH",
        deltaPaisa: floor - q.sellingPricePaisa,
        deltaPct: pct(floor - q.sellingPricePaisa, q.mrpPaisa),
        headline: q.skuCode + " is below the allowed price floor at " + where,
      });
    const matches = byMarket.get(id(local(q), q.skuCode, q.packSizeUnit)) ?? [];
    const eligible =
      status === "Current"
        ? matches
            .filter((c) => c.status === "Current")
            .sort((a, b) => ratio(q, a.q) - ratio(q, b.q) || a.scope.localeCompare(b.scope))
        : [];
    const comparisons = eligible.map((c) => {
      const rival = c.q;
      const equivalent = ratio(q, rival);
      const gap = q.sellingPricePaisa - equivalent;
      const deltaPct = pct(gap, q.sellingPricePaisa);
      const flagged = gap * 100 >= q.sellingPricePaisa * undercut;
      if (
        c.priorPrice &&
        c.priorAt &&
        c.movement !== null &&
        -c.movement * 100 >= c.priorPrice * undercut
      ) {
        const cut = pct(-c.movement, c.priorPrice);
        signals.push({
          ...base,
          id: id(scope, c.scope, "cut"),
          signalType: "COMPETITOR_PRICE_CUT",
          severity: cut >= 20 ? "HIGH" : "MEDIUM",
          competitorBrand: rival.brandName,
          competitorSkuCode: rival.skuCode,
          competitorSellingPricePaisa: rival.sellingPricePaisa,
          competitorEffectivePer100Paisa: rival.effectivePer100Paisa,
          competitorPromoTag: rival.promoTag,
          deltaPaisa: -c.movement,
          deltaPct: cut,
          observedAt: rival.observedAt,
          headline:
            rival.brandName +
            " · " +
            rival.skuCode +
            " cut its price by " +
            cut +
            "% since " +
            day(c.priorAt) +
            " at " +
            where,
        });
      }
      if (flagged)
        signals.push({
          ...base,
          id: id(scope, c.scope),
          signalType: "COMPETITOR_UNDERCUT",
          severity: deltaPct >= 20 ? "CRITICAL" : deltaPct >= 12 ? "HIGH" : "MEDIUM",
          competitorBrand: rival.brandName,
          competitorSkuCode: rival.skuCode,
          competitorProductTitle: rival.productTitle,
          competitorSellingPricePaisa: rival.sellingPricePaisa,
          competitorEffectivePer100Paisa: rival.effectivePer100Paisa,
          competitorPromoTag: rival.promoTag,
          deltaPaisa: q.sellingPricePaisa - rival.sellingPricePaisa,
          deltaPct,
          equivalentGap: Math.round(gap),
          headline:
            rival.brandName +
            " · " +
            rival.skuCode +
            " is " +
            deltaPct +
            "% cheaper per " +
            unit(q) +
            " than " +
            q.skuCode +
            " at " +
            where,
        });
      return {
        scope: c.scope,
        brand: rival.brandName,
        sku: rival.skuCode,
        pack: pack(rival),
        price: rival.sellingPricePaisa,
        equivalent: Math.round(equivalent),
        unitPrice: rival.effectivePer100Paisa,
        stockKnown: !!rival.stockKnown,
        promo: rival.promoTag,
        observedAt: rival.observedAt,
        deltaPct,
        flagged,
      };
    });
    const best = comparisons[0];
    const recommendation =
      status !== "Current"
        ? "Verify a current, available listing before changing price."
        : below
          ? "Review the markdown and restore the approved floor."
          : !best
            ? "Link an available competitor in this PIN with the same measurement unit."
            : !best.flagged
              ? "Hold price and monitor the next capture."
              : best.equivalent < floor
                ? "Matching would breach the floor. Review pack value or placement."
                : "Model the margin before testing a price match.";
    return {
      ...base,
      scope,
      proof,
      revision,
      rule,
      decisions,
      status,
      floor,
      stockKnown: !!q.stockKnown,
      underCutPct: undercut,
      cap,
      below,
      recommendation,
      comparisons,
      packLabel: pack(q),
      ownDiscountPaisa: q.discountPaisa,
      ownPromoTag: q.promoTag,
      lowestCompetitorBrand: best?.brand ?? null,
      lowestCompetitorPricePaisa: best?.price ?? null,
      lowestCompetitorPer100Paisa: best?.unitPrice ?? null,
      lowestCompetitorPromoTag: best?.promo ?? "",
      priceGapPaisa: best ? q.sellingPricePaisa - best.price : null,
      unitParityGapPct: best?.deltaPct ?? null,
      undercutFlagged: best?.flagged ?? false,
    };
  });
  const current = rows.filter((r) => r.status === "Current");
  const spreads: {
    type: string;
    from: string;
    to: string;
    sku: string;
    low: number;
    high: number;
    pct: number;
    flagged: boolean;
  }[] = [];
  function spread(values: typeof rows, key: (r: (typeof rows)[number]) => string, type: string) {
    for (const list of groups(values, key).values()) {
      if (list.length < 2) continue;
      list.sort(
        (a, b) => a.ownSellingPricePaisa - b.ownSellingPricePaisa || a.scope.localeCompare(b.scope),
      );
      const low = list[0],
        high = list[list.length - 1];
      const diff = high.ownSellingPricePaisa - low.ownSellingPricePaisa;
      const deltaPct = pct(diff, low.ownSellingPricePaisa),
        flagged = diff * 100 >= low.ownSellingPricePaisa * thresholds.dispersionThresholdPct;
      const place = (r: typeof low) => [r.platform, r.city, r.pinCode].join(" · ");
      spreads.push({
        type,
        from: place(low),
        to: place(high),
        sku: low.ownSkuCode,
        low: low.ownSellingPricePaisa,
        high: high.ownSellingPricePaisa,
        pct: deltaPct,
        flagged,
      });
      if (flagged)
        signals.push({
          id: id(low.scope, high.scope, type),
          signalType:
            type === "City"
              ? "CITY_PRICE_DISPERSION"
              : type === "PIN"
                ? "PIN_SPREAD"
                : "PLATFORM_SPREAD",
          severity: deltaPct >= 12 ? "HIGH" : "MEDIUM",
          platform: low.platform,
          city: low.city,
          secondaryCity: high.city,
          pinCode: low.pinCode,
          ownSkuCode: low.ownSkuCode,
          ownProductTitle: low.ownProductTitle,
          ownSellingPricePaisa: low.ownSellingPricePaisa,
          ownMrpPaisa: low.ownMrpPaisa,
          ownDiscountPct: low.ownDiscountPct,
          ownEffectivePer100Paisa: low.ownEffectivePer100Paisa,
          unit: low.unit,
          deltaPaisa: diff,
          deltaPct,
          headline:
            low.ownSkuCode +
            " varies by " +
            deltaPct +
            "% between " +
            place(low) +
            " and " +
            place(high),
          observedAt: high.observedAt,
        });
    }
  }
  const cityKey = (r: (typeof rows)[number]) =>
    id(r.platform, text(r.city), r.ownSkuCode, r.packLabel);
  spread(current, cityKey, "PIN");
  spread(current, (r) => id(text(r.city), r.pinCode, r.ownSkuCode, r.packLabel), "Marketplace");
  // Use one city minimum so that two PINs in the same city never trigger a city alert.
  const cityMinimums = [...groups(current, cityKey).values()].map((list) =>
    list.reduce((a, b) => (a.ownSellingPricePaisa <= b.ownSellingPricePaisa ? a : b)),
  );
  spread(cityMinimums, (r) => id(r.platform, r.ownSkuCode, r.packLabel), "City");
  const days = new Map<string, { own: number[]; other: number[] }>();
  for (const h of selected)
    for (const [date, r] of h.daily) {
      const bucket = days.get(date) ?? { own: [], other: [] };
      bucket[r.isOwnBrand ? "own" : "other"].push(r.discountPct);
      days.set(date, bucket);
    }
  const discountTimeline = [...days]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({
      date,
      ownAvgDiscountPct: mean(v.own),
      competitorAvgDiscountPct: mean(v.other),
    }));
  const severity = { CRITICAL: 3, HIGH: 2, MEDIUM: 1 };
  signals.sort(
    (a, b) =>
      severity[b.severity] - severity[a.severity] ||
      b.deltaPct - a.deltaPct ||
      a.id.localeCompare(b.id),
  );
  const parityMatrix = rows.sort(
    (a, b) =>
      Number(b.below) - Number(a.below) ||
      Number(b.undercutFlagged) - Number(a.undercutFlagged) ||
      (b.unitParityGapPct ?? -Infinity) - (a.unitParityGapPct ?? -Infinity) ||
      a.scope.localeCompare(b.scope),
  );
  const options = groups(
    histories.filter((h) => h.q.isOwnBrand),
    (h) => id(local(h.q), h.q.packSizeUnit),
  );
  const listings = selected.map(
    ({ q, daily: _daily, decisions: _decisions, rule: _rule, ...h }) => ({
      ...h,
      brand: q.brandName,
      sku: q.skuCode,
      own: q.isOwnBrand,
      stockVerified: q.stockKnown === true,
      title: q.productTitle,
      platform: q.platform,
      city: q.city,
      pin: q.pinCode,
      pack: pack(q),
      unit: unit(q),
      unitPrice: q.effectivePer100Paisa,
      choices: q.isOwnBrand
        ? []
        : (options.get(id(local(q), q.packSizeUnit)) ?? []).map((x) => x.q.skuCode),
    }),
  );
  return {
    summary: {
      monitoredCellsCount: own.length,
      competitorObservationsCount: competitors.length,
      undercutAlertsCount: signals.filter((s) => s.signalType === "COMPETITOR_UNDERCUT").length,
      deepDiscountAlertsCount: rows.filter((r) => r.below).length,
      cityDispersionAlertsCount: signals.filter((s) => s.signalType === "CITY_PRICE_DISPERSION")
        .length,
      avgOwnDiscountPct: mean(active.filter((h) => h.q.isOwnBrand).map((h) => h.q.discountPct)),
      avgCompetitorDiscountPct: mean(
        active.filter((h) => !h.q.isOwnBrand).map((h) => h.q.discountPct),
      ),
    },
    thresholds,
    signals,
    parityMatrix,
    discountTimeline,
    listings,
    spreads,
    quality: {
      future: scoped.length - valid.length,
      stale: selected.filter((h) => h.status === "Stale").length,
      conflicts: selected.filter((h) => h.status === "Conflict").length,
      unavailable: selected.filter((h) => h.status === "Out of stock").length,
      unmatched: listings.filter((h) => !h.own && !h.choices.includes(h.linkedSku)).length,
    },
    availableFilters: {
      platforms: unique(observations.map((q) => q.platform)),
      cities: unique(observations.map((q) => q.city)),
      pins: unique(observations.map((q) => q.pinCode)),
      skus: unique(observations.filter((q) => q.isOwnBrand).map((q) => q.skuCode)),
      brands: unique(observations.filter((q) => !q.isOwnBrand).map((q) => q.brandName)),
    },
  };
}
export type PricingDashboard = ReturnType<typeof computePricingDashboard>;

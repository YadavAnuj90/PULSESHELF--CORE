import { safe } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import type {
  GrowthKeywordWatchlistRecord as Watch,
  GrowthRankObservationRecord as Row,
  QCommPlatform,
} from "../../database/database.types";
import type { KeywordRankCell } from "./growth-intelligence.engine";

export type ShelfFilters = {
  platform?: string;
  city?: string;
  pin?: string;
  keyword?: string;
  category?: string;
};
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const brand = (r: Row) => (r.isOwnBrand ? "own" : "other:" + norm(r.brandName));
const unique = (items: string[]) => [...new Set(items.filter(Boolean))].sort();
const pct = (n: number, total: number) => (total ? Math.round((n * 1000) / total) / 10 : null);
const mean = (vals: (number | null)[]) => {
  const v = vals.filter((x): x is number => x !== null);
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) * 10) / v.length) / 10 : null;
};
const day = (iso: string, days = 0) =>
  new Date(Date.parse(iso) + 19800000 - days * 86400000).toISOString().slice(0, 10);
const change = (a: number | null, b?: number | null) => (a == null || b == null ? null : b - a);
const rank = (rows: Row[], field: "organicRank" | "sponsoredRank") =>
  rows.reduce<number | null>(
    (v, r) => (r[field] === null ? v : Math.min(v ?? Infinity, r[field])),
    null,
  );
const stock = (rows: Row[]) => {
  const values = new Set(
    rows.filter((r) => r.stockKnown || r.inStock === false).map((r) => r.inStock),
  );
  return values.size === 1 ? [...values][0] : null;
};
function group<T>(rows: T[], key: (r: T) => string) {
  const map = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = map.get(k);
    if (list) list.push(r);
    else map.set(k, [r]);
  }
  return map;
}
function capture(raw: Row[]) {
  const slots = group(raw, (r) => String(r.slotPosition));
  const rows: Row[] = [];
  let conflicts = 0;
  for (const candidates of slots.values()) {
    const keys = new Set(
      candidates.map((r) =>
        JSON.stringify([
          brand(r),
          r.skuCode,
          r.slotType,
          r.organicRank,
          r.sponsoredRank,
          stock([r]),
        ]),
      ),
    );
    if (keys.size === 1) rows.push(candidates[0]);
    else conflicts++;
  }
  const own = rows.filter((r) => r.isOwnBrand);
  const organicRank = rank(own, "organicRank");
  // Missing from a partial capture is unknown. Only a complete organic list
  // can establish that the brand was outside the tracked range.
  const outside =
    organicRank === null &&
    !conflicts &&
    new Set(rows.map((r) => r.organicRank).filter((x) => x !== null)).size === 20;
  return {
    observedAt: raw[0].observedAt,
    rows,
    own,
    conflicts,
    organicRank,
    outside,
    comparisonRank: conflicts ? null : outside ? 21 : organicRank,
    sponsoredRank: rank(own, "sponsoredRank"),
  };
}

function shares(rows: Row[], name: string) {
  const top20 = rows.filter((r) => r.slotPosition <= 20);
  const counts = (list: Row[]) => ({
    top5Slots: list.filter((r) => r.slotPosition <= 5).length,
    top10Slots: list.filter((r) => r.slotPosition <= 10).length,
    top20Slots: list.length,
    organic: list.filter((r) => r.slotType === "ORGANIC").length,
    sponsored: list.filter((r) => r.slotType === "SPONSORED").length,
  });
  const totals = counts(top20);
  const byBrand = group(top20, brand);
  if (!byBrand.has("own")) byBrand.set("own", []);
  const brands = [...byBrand]
    .map(([key, list]) => {
      const c = counts(list);
      const organicSlotsTop10 = list.filter(
        (r) => r.slotType === "ORGANIC" && r.slotPosition <= 10,
      ).length;
      return {
        ...c,
        brandName: key === "own" ? name : list[0].brandName,
        isOwnBrand: key === "own",
        top5SharePct: pct(c.top5Slots, totals.top5Slots),
        top10SharePct: pct(c.top10Slots, totals.top10Slots),
        top20SharePct: pct(c.top20Slots, totals.top20Slots),
        organicSharePct: pct(c.organic, totals.organic),
        sponsoredSharePct: pct(c.sponsored, totals.sponsored),
        organicSlotsTop10,
        sponsoredSlotsTop10: c.top10Slots - organicSlotsTop10,
        pins: unique(list.map((r) => r.pinCode)),
        cities: unique(list.map((r) => r.city)),
        keywords: unique(list.map((r) => r.keyword)),
      };
    })
    .sort(
      (a, b) =>
        Number(b.isOwnBrand) - Number(a.isOwnBrand) ||
        b.top20Slots - a.top20Slots ||
        a.brandName.localeCompare(b.brandName),
    );
  return { totals, brands };
}

type Movement = {
  keyword: string;
  platform: string;
  city: string;
  pinCode: string;
  brandName: string;
  skuCode: string;
  productTitle: string;
  observedAt: string;
  priorAt: string | null;
  organicRank: number | null;
  sponsoredRank: number | null;
  delta: number | null;
  paidDelta: number | null;
  inStock: boolean | null;
  stockChanged: boolean;
  firstSeen: boolean;
  watched: boolean;
};
export function computeSearchRankDashboard(params: {
  ownBrandName: string;
  watchlist: Watch[];
  observations: Row[];
  filters?: ShelfFilters;
  now?: number;
  freshness?: Partial<Record<QCommPlatform, number>>;
}) {
  const { ownBrandName, observations, filters: f = {}, now = Date.now() } = params;
  const watches = new Map(
    params.watchlist.filter((w) => w.active).map((w) => [w.normalizedKeyword, w]),
  );
  const category = (r: Row) => watches.get(r.normalizedKeyword)?.niche ?? "unclassified";
  const matches = (r: Row) =>
    (!f.platform || r.platform === f.platform) &&
    (!f.city || norm(r.city) === norm(f.city)) &&
    (!f.pin || r.pinCode === f.pin) &&
    (!f.keyword || r.normalizedKeyword === norm(f.keyword)) &&
    (!f.category || category(r) === f.category);
  const filtered = observations.filter(matches);
  const future = filtered.filter((r) => Date.parse(r.observedAt) > now);
  const groups = group(
    filtered.filter((r) => Date.parse(r.observedAt) <= now),
    (r) => JSON.stringify([r.platform, norm(r.city), r.pinCode, r.normalizedKeyword]),
  );
  const latest: Row[] = [];
  const movements: Movement[] = [];
  const timeline = new Map<string, ReturnType<typeof capture>[]>();
  const discovery = new Map<
    string,
    {
      keyword: string;
      source: string;
      city: string;
      pinCode: string;
      platform: string;
      examples: number;
    }
  >();
  const idea = (keyword: string, source: string, r: Row) => {
    const key = norm(keyword);
    if (key.length < 2 || key.length > 100 || watches.has(key)) return;
    const prior = discovery.get(key);
    if (prior) {
      prior.examples++;
      if (source === "Observed query")
        Object.assign(prior, {
          source,
          keyword,
          city: r.city,
          pinCode: r.pinCode,
          platform: r.platform,
        });
      return;
    }
    discovery.set(key, {
      keyword,
      source,
      examples: 1,
      city: r.city,
      pinCode: r.pinCode,
      platform: r.platform,
    });
  };
  const rankCells = [...groups]
    .map(([key, list]) => {
      const sample = list[0];
      const { platform, city, pinCode, keyword, normalizedKeyword } = sample;
      const watch = watches.get(normalizedKeyword);
      const captures = [...group(list, (r) => r.observedAt).values()]
        .map(capture)
        .sort((a, b) => a.observedAt.localeCompare(b.observedAt));
      const byDay = new Map(captures.map((c) => [day(c.observedAt), c]));
      for (const [date, c] of byDay) {
        const points = timeline.get(date) ?? [];
        points.push(c);
        timeline.set(date, points);
      }
      const current = captures[captures.length - 1];
      const last = captures[captures.length - 2];
      const { observedAt, organicRank, sponsoredRank, rows, own } = current;
      latest.push(...rows);
      const prior = (n: number) => byDay.get(day(observedAt, n));
      const week = prior(7);
      const delta7d = change(current.comparisonRank, week?.comparisonRank);
      const leftTop20 = current.outside && week?.organicRank != null && !week.conflicts;
      const fold1Cutoff = watch?.fold1Cutoff ?? 6;
      const inFold1 = organicRank !== null && organicRank <= fold1Cutoff;
      const fell = delta7d !== null && !inFold1 && (week?.organicRank ?? Infinity) <= fold1Cutoff;
      const rankDropTriggered =
        delta7d !== null && (leftTop20 || fell || delta7d <= -(watch?.rankDropThreshold ?? 3));
      const dropReason = rankDropTriggered
        ? leftTop20
          ? "Fell outside the organic top 20 in 7d"
          : "Dropped " +
            Math.abs(delta7d!) +
            " spots in 7d" +
            (fell ? " and fell below Fold 1" : "")
        : null;
      const lead =
        own.find((r) => organicRank !== null && r.organicRank === organicRank) ??
        own.find((r) => sponsoredRank !== null && r.sponsoredRank === sponsoredRank) ??
        own[0];
      const skuCode = lead?.skuCode ?? "";
      const inStock = stock(own.filter((r) => r.skuCode === skuCode));
      const stale = now - Date.parse(observedAt) > (params.freshness?.[platform] ?? 1440) * 60000;
      const first = rows.filter((r) => r.slotPosition <= fold1Cutoff);
      const visible = first.some((r) => r.isOwnBrand)
        ? true
        : first.length === fold1Cutoff
          ? false
          : null;
      const pressure = (values: Row[]) =>
        new Set(
          values
            .filter(
              (r) => !r.isOwnBrand && r.slotType === "SPONSORED" && r.slotPosition <= fold1Cutoff,
            )
            .map(brand),
        ).size;
      const sponsoredRivals = pressure(rows);
      const previousStock = stock(week?.own.filter((r) => r.skuCode === skuCode) ?? []);
      const terms = normalizedKeyword.split(" ");
      const title = new Set(norm(lead?.productTitle ?? "").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
      const missing = terms.filter((word) => !title.has(word));
      const reasons: { points: number; signal: string; action: string }[] = [];
      if (inStock === false)
        reasons.push({
          points: 25,
          signal:
            previousStock === true
              ? "Moved from in stock to out of stock in 7d"
              : "Listing out of stock",
          action: "Verify local inventory and replenish before increasing bids.",
        });
      if (rankDropTriggered)
        reasons.push({
          points: 30,
          signal: dropReason!,
          action: "Compare listing edits and competing placements against last week.",
        });
      if (organicRank !== null && !inFold1)
        reasons.push({
          points: 20,
          signal: "Below organic cutoff",
          action: "Review product relevance and improve the main image.",
        });
      if (lead && missing.length)
        reasons.push({
          points: 15,
          signal: "Missing title terms: " + missing.join(", "),
          action: "Include relevant missing search terms in the product title.",
        });
      if (sponsoredRivals)
        reasons.push({
          points: 10,
          signal:
            sponsoredRivals +
            " sponsored rivals on first screen" +
            (week ? " (last week: " + pressure(week.rows) + ")" : ""),
          action: "Check paid visibility and ROAS before changing bids.",
        });
      const score =
        stale || !lead || current.conflicts || organicRank === null
          ? null
          : reasons.reduce((sum, r) => sum + r.points, 0);
      const estimatedDailyImpactPaisa =
        rankDropTriggered && !stale
          ? safe(
              Math.round(
                (watch?.estimatedDailyOrdersAtRank1 ?? 0) *
                  Math.min(0.65, Math.abs(delta7d!) * 0.09) *
                  (watch?.heroUnitPricePaisa || lead?.sellingPricePaisa || 0),
              ),
            )
          : 0;
      idea(keyword, "Observed query", sample);
      for (const r of rows) {
        const words: string[] = norm(r.productTitle).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
        if (words.length >= 3 && terms.some((t) => words.includes(t)))
          idea(words.slice(0, 5).join(" "), "Listing title", r);
      }
      const product = (r: Row) => JSON.stringify([brand(r), r.skuCode]);
      const seen = new Map<string, typeof current>();
      for (const c of captures.slice(0, -1)) for (const r of c.rows) seen.set(product(r), c);
      for (const [id, items] of group(
        rows.filter((r) => !r.isOwnBrand),
        product,
      )) {
        const r = items[0];
        const prev = seen.get(id);
        const before = prev?.rows.filter((p) => product(p) === id) ?? [];
        const available = stock(items),
          was = stock(before);
        const organic = rank(items, "organicRank"),
          paid = rank(items, "sponsoredRank");
        movements.push({
          platform,
          city,
          pinCode,
          keyword,
          brandName: r.brandName,
          skuCode: r.skuCode,
          productTitle: r.productTitle,
          observedAt,
          priorAt: prev?.observedAt ?? null,
          organicRank: organic,
          sponsoredRank: paid,
          delta: change(organic, rank(before, "organicRank")),
          paidDelta: change(paid, rank(before, "sponsoredRank")),
          inStock: available,
          stockChanged: available !== null && was !== null && was !== available,
          firstSeen: !!last && !prev && captures.slice(0, -1).some((c) => c.rows.length > 0),
          watched: watch?.competitorBrands.some((b) => norm(b) === norm(r.brandName)) ?? false,
        });
      }
      const cell: KeywordRankCell = {
        platform,
        city,
        pinCode,
        keyword,
        normalizedKeyword,
        skuCode,
        productTitle: lead?.productTitle ?? "",
        organicRank,
        sponsoredRank,
        organicDisplay: organicRank
          ? "#" + organicRank
          : current.outside
            ? "Outside top 20"
            : "Unknown",
        sponsoredDisplay: sponsoredRank ? "#" + sponsoredRank : "Unknown",
        observedAt,
        fold1Cutoff,
        inFold1,
        delta7d,
        delta14d: change(current.comparisonRank, prior(14)?.comparisonRank),
        delta30d: change(current.comparisonRank, prior(30)?.comparisonRank),
        sponsoredDelta7d: change(sponsoredRank, week?.sponsoredRank),
        rankDropTriggered,
        dropReason,
        estimatedDailyImpactPaisa,
      };
      return {
        ...cell,
        scope: sha256Hex(key),
        proof: sha256Hex(
          JSON.stringify([
            observedAt,
            rows.map((r) => r.id).sort(),
            watch?.updatedAt,
            current.conflicts,
          ]),
        ),
        outside: current.outside,
        category: category(sample),
        stale,
        conflicts: current.conflicts,
        visible,
        inStock,
        score,
        reasons,
        sponsoredRivals,
        history: captures
          .map((c) => ({
            observedAt: c.observedAt,
            organicRank: c.organicRank,
            sponsoredRank: c.sponsoredRank,
            slots: c.rows.length,
            conflicts: c.conflicts,
          }))
          .reverse(),
      };
    })
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.scope.localeCompare(b.scope));
  const losingRank = rankCells
    .filter((r) => r.rankDropTriggered)
    .sort((a, b) => b.estimatedDailyImpactPaisa - a.estimatedDailyImpactPaisa);
  const trendline = [...timeline]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, points]) => {
      const slots = points.flatMap((p) => p.rows.filter((r) => r.slotPosition <= 10));
      return {
        date,
        avgOrganicRank: mean(points.map((p) => p.organicRank)),
        avgSponsoredRank: mean(points.map((p) => p.sponsoredRank)),
        ownTop10SharePct: pct(slots.filter((r) => r.isOwnBrand).length, slots.length) ?? 0,
      };
    });
  const { brands, totals } = shares(latest, ownBrandName);
  const shareOfShelf = brands.slice(0, 6).map((b) => ({
    ...b,
    top10SharePct: b.top10SharePct ?? 0,
    top20SharePct: b.top20SharePct ?? 0,
  }));
  const assessed = rankCells.filter((r) => r.visible !== null);
  const shelf = {
    brands,
    totals,
    movements,
    discovery: [...discovery.values()].sort(
      (a, b) => b.examples - a.examples || a.keyword.localeCompare(b.keyword),
    ),
    pins: unique(latest.filter((r) => r.slotPosition <= 20).map((r) => r.pinCode)).length,
    firstScreenPct: pct(assessed.filter((r) => r.visible).length, assessed.length),
    assessed: assessed.length,
    stale: rankCells.filter((r) => r.stale).length,
    conflicts: rankCells.reduce((s, r) => s + r.conflicts, 0),
    future: future.length,
  };
  return {
    shelf,
    summary: {
      trackedKeywordsCount: watches.size,
      evaluatedCellsCount: rankCells.length,
      ownTop10SharePct: shareOfShelf[0].top10SharePct,
      ownTop20SharePct: shareOfShelf[0].top20SharePct,
      fold1PresencePct:
        pct(
          rankCells.filter((c) => c.inFold1).length,
          rankCells.filter((c) => c.organicRank !== null || c.outside).length,
        ) ?? 0,
      avgOrganicRank: mean(rankCells.map((c) => c.organicRank)),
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
      platforms: unique(observations.map((r) => r.platform)),
      cities: unique(observations.map((r) => r.city)),
      keywords: unique(observations.map((r) => r.keyword)),
      pins: unique(observations.map((r) => r.pinCode)),
      categories: unique(observations.map(category)),
    },
  };
}
export type ShelfCell = ReturnType<typeof computeSearchRankDashboard>["rankCells"][number];

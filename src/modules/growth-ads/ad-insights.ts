import { BadRequestException } from "@nestjs/common";
import { safe } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import { sanitizeCsvCell } from "../../common/utils/csv-sanitize.util";
import type {
  GrowthAdPerformanceRecord as Ad,
  GrowthAdActionRecord as Action,
  GrowthManagedAdsConfigRecord as Config,
} from "../../database/database.types";
import {
  classifyAdDataConfidence,
  computeManagementFeePaise,
  resolveStockSignal,
  resolveShelfSignal,
  isBrandedKeyword,
  type SkuMarginSignal,
  type StockAvailabilitySignal,
  type ShelfCompetitiveSignal,
} from "./growth-ads.engine";

export type AdFilters = {
  platform?: string;
  city?: string;
  sku?: string;
  campaign?: string;
  group?: string;
  keyword?: string;
  dateFrom?: string;
  dateTo?: string;
};
export type AdContext = {
  usingDefaults?: boolean;
  records: Ad[];
  config: Config;
  stock: StockAvailabilitySignal[];
  shelf: ShelfCompetitiveSignal[];
  margins: Map<string, SkuMarginSignal>;
  canViewCogs: boolean;
  brand: string;
  now: number;
  freshness: Record<string, number>;
};
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const DAY = 86400000;
export const ist = (ms: number) => new Date(ms + 19800000).toISOString().slice(0, 10);
export const shift = (day: string, n: number) =>
  new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);
const valid = (date: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && shift(date, 0) === date;
type Target = Pick<
  Ad,
  "platform" | "city" | "campaignName" | "adGroupName" | "skuCode" | "keyword"
>;
export const targetId = (r: Target) =>
  sha256Hex(
    JSON.stringify([
      r.platform,
      norm(r.city),
      norm(r.campaignName),
      norm(r.adGroupName),
      norm(r.keyword),
      r.skuCode.toUpperCase(),
    ]),
  );
export function filterAds(f: AdFilters = {}) {
  for (const v of Object.values(f))
    if (v != null && (typeof v !== "string" || v.length > 300))
      throw new BadRequestException("Invalid report filter.");
  const { dateFrom: a, dateTo: b } = f;
  if ((a && !valid(a)) || (b && !valid(b)) || (a && b && a > b))
    throw new BadRequestException("Check the report date range.");
  return (r: Target) =>
    (!f.platform || r.platform === f.platform) &&
    (!f.city || norm(r.city) === norm(f.city)) &&
    (!f.sku || norm(f.sku) === norm(r.skuCode)) &&
    (!f.campaign || norm(r.campaignName) === norm(f.campaign)) &&
    (!f.group || norm(r.adGroupName) === norm(f.group)) &&
    (!f.keyword || norm(r.keyword) === norm(f.keyword));
}
export function actionMatches(a: Action, f: AdFilters = {}) {
  return (
    filterAds(f)(a) &&
    (!f.dateFrom || (!!a.reportTo && a.reportTo >= f.dateFrom)) &&
    (!f.dateTo || (!!a.reportFrom && a.reportFrom <= f.dateTo))
  );
}
const sum = (values: number[]) => values.reduce((s, n) => safe(s + n), 0);
const ratio = (n: number, d: number, factor = 1) =>
  d > 0 ? Math.round((n / d) * 100 * factor) / 100 : null;
export const sorted = (a: string[]) => [...new Set(a)].sort();
const group = (rows: Ad[], key: (a: Ad) => string) => {
  const map = new Map<string, Ad[]>();
  for (const r of rows) {
    const k = key(r);
    const arr = map.get(k);
    if (arr) arr.push(r);
    else map.set(k, [r]);
  }
  return map;
};
export function metrics(rows: Ad[]) {
  const spend = sum(rows.map((r) => r.spendPaise)),
    sales = sum(rows.map((r) => r.totalSalesPaise)),
    orders = sum(rows.map((r) => r.orders)),
    clicks = sum(rows.map((r) => r.clicks)),
    impressions = sum(rows.map((r) => r.impressions));
  const dates = sorted(rows.map((r) => r.date));
  const split = rows.filter((r) => r.attributionKnown === true);
  const direct = sum(split.map((r) => r.directSalesPaise)),
    indirect = sum(split.map((r) => r.indirectSalesPaise));
  const clicksKnown = rows.every((r) => r.clicksKnown !== false),
    impressionsKnown = rows.every((r) => r.impressionsKnown !== false);
  return {
    days: dates.length,
    from: dates[0] ?? null,
    to: dates.at(-1) ?? null,
    spend,
    sales,
    orders,
    direct,
    indirect,
    unsplit: sales - direct - indirect,
    impressions: impressionsKnown ? impressions : null,
    clicks: clicksKnown ? clicks : null,
    roas: ratio(sales, spend),
    acos: ratio(spend, sales, 100),
    ctr: impressionsKnown && clicksKnown ? ratio(clicks, impressions, 100) : null,
    cvr: clicksKnown ? ratio(orders, clicks, 100) : null,
    cpc: clicksKnown && clicks ? Math.round(spend / clicks) : null,
    cpo: orders ? Math.round(spend / orders) : null,
  };
}
export const freshAd = (
  last: string,
  platform: string,
  ctx: Pick<AdContext, "now" | "freshness">,
) => {
  const elapsed = ctx.now - Date.parse(last + "T00:00:00+05:30");
  return last <= ist(ctx.now) && elapsed <= (ctx.freshness[platform] ?? 2880) * 60000;
};
export function diagnose(rows: Ad[], ctx: AdContext) {
  const r = rows[0],
    m = metrics(rows);
  const stock = resolveStockSignal(ctx.stock, r.platform, r.city, r.skuCode);
  const shelf = resolveShelfSignal(ctx.shelf, r.platform, r.city, r.normalizedKeyword, r.skuCode);
  const margin = ctx.margins.get(r.skuCode.toUpperCase());
  const stockPct = stock.totalLocations ? stock.oosSharePct : null;
  const risk =
    stockPct !== null ? Math.round((m.spend * stock.oosLocations) / stock.totalLocations) : null;
  const confidence = classifyAdDataConfidence(m.days, m.clicks ?? 0);
  const fresh = freshAd(m.to!, r.platform, ctx);
  const zero = m.spend > 0 && !m.sales && !m.orders;
  const branded =
    !!shelf &&
    shelf.organicRank === 1 &&
    shelf.competitorSponsoredCount === 0 &&
    isBrandedKeyword(r.normalizedKeyword, ctx.brand);
  const contribution =
    margin?.preAdMarginRatio != null
      ? safe(Math.round(m.sales * margin.preAdMarginRatio) - m.spend)
      : null;
  const low = m.spend > 0 && m.sales < m.spend * ctx.config.targetRoas;
  const flags: string[] = [];
  if (!fresh) flags.push("Stale report");
  if (stockPct === null) flags.push("Stock unknown");
  else if (stockPct > 0) flags.push("Stockouts");
  if (stock.limited) flags.push("Stock at risk");
  if (zero) flags.push("No attributed sales");
  else if (low) flags.push("Below ROAS target");
  if (branded) flags.push("Possible paid overlap");
  if (shelf?.rankDropTriggered) flags.push("Organic rank drop");
  if (contribution !== null && contribution < 0 && ctx.canViewCogs) flags.push("Below break-even");
  const reason = !fresh
    ? "Refresh the ad report"
    : zero
      ? "Review targeting before spending more"
      : stockPct !== null && stockPct >= 25
        ? "Restore availability or pause the affected geography"
        : branded
          ? "Test a lower branded bid"
          : low
            ? "Review bids and conversion"
            : stockPct === null
              ? "Collect local stock evidence"
              : stockPct > 0 || stock.limited
                ? "Check stock before adding spend"
                : confidence === "COLD_START"
                  ? "Collect more performance data"
                  : "Monitor against the ROAS target";
  return {
    id: targetId(r),
    platform: r.platform,
    city: r.city,
    sku: r.skuCode,
    productTitle: r.productTitle,
    keyword: r.keyword,
    campaign: r.campaignName,
    group: r.adGroupName,
    metrics: m,
    confidence,
    stockPct,
    limited: !!stock.limited,
    locations: stock.totalLocations,
    unavailable: stock.oosLocations,
    risk,
    organic: shelf?.organicRank ?? null,
    sponsored: shelf?.sponsoredRank ?? null,
    rivals: shelf?.competitorSponsoredCount ?? null,
    flags,
    reason,
    zero,
    low,
    branded,
    fresh,
    contribution: ctx.canViewCogs ? contribution : null,
    breakeven: ctx.canViewCogs ? (margin?.breakevenAcosPct ?? null) : null,
  };
}
export function analyze(ctx: AdContext, filters: AdFilters = {}) {
  const match = filterAds(filters),
    today = ist(ctx.now);
  const pool = ctx.records.filter((r) => r.date <= today && match(r));
  const rows = pool.filter(
    (r) =>
      (!filters.dateFrom || r.date >= filters.dateFrom) &&
      (!filters.dateTo || r.date <= filters.dateTo),
  );
  const total = metrics(rows);
  const from = filters.dateFrom || total.from,
    to = filters.dateTo || total.to;
  const span = from && to ? (Date.parse(to) - Date.parse(from)) / DAY + 1 : 0;
  const priorFrom = span ? shift(from!, -span) : null,
    priorTo = span ? shift(from!, -1) : null;
  const priorRows =
    priorFrom && priorTo ? pool.filter((r) => r.date >= priorFrom && r.date <= priorTo) : [];
  const prior = metrics(priorRows);
  const comparable = span > 0 && total.days === span && prior.days === span;
  const targets = [...group(rows, targetId).values()]
    .map((rs) => diagnose(rs, ctx))
    .sort((a, b) => b.metrics.spend - a.metrics.spend || a.id.localeCompare(b.id));
  const rollup = (
    by: "campaignName" | "city" | "skuCode" | "normalizedKeyword" | "adGroupName",
  ) => {
    const key = (r: Ad) =>
      JSON.stringify([r.platform, by === "adGroupName" ? norm(r.campaignName) : "", norm(r[by])]);
    const previous = group(priorRows, key);
    return [...group(rows, key)]
      .map(([k, v]) => {
        const m = metrics(v),
          last = metrics(previous.get(k) ?? []);
        return {
          platform: v[0].platform,
          name:
            (by === "adGroupName" ? v[0].campaignName + " / " : "") +
            (v[0][by] || "Product targeting"),
          ...m,
          priorRoas: comparable && last.days === span && m.days === span ? last.roas : null,
        };
      })
      .sort((a, b) => b.spend - a.spend);
  };
  const unknownStockSpend = sum(
    targets.filter((t) => t.stockPct === null).map((t) => t.metrics.spend),
  );
  const exposure = sum(targets.map((t) => t.risk ?? 0));
  const noSalesSpend = sum(targets.filter((t) => t.zero).map((t) => t.metrics.spend));
  const underTargetSpend = sum(targets.filter((t) => t.low).map((t) => t.metrics.spend));
  const staleSpend = sum(targets.filter((t) => !t.fresh).map((t) => t.metrics.spend));
  const fee = ctx.config.enabled
    ? computeManagementFeePaise(total.spend, ctx.config.feePercentage)
    : 0;
  const contribution =
    targets.length && targets.every((t) => t.contribution !== null)
      ? safe(sum(targets.map((t) => t.contribution!)) - fee)
      : null;
  return {
    rows,
    analysis: {
      total,
      prior,
      from,
      to,
      priorFrom,
      priorTo,
      span,
      comparable,
      targets,
      noSalesSpend,
      underTargetSpend,
      exposure,
      unknownStockSpend,
      staleSpend,
      contribution,
      campaigns: rollup("campaignName"),
      cities: rollup("city"),
      skus: rollup("skuCode"),
      keywords: rollup("normalizedKeyword"),
      groups: rollup("adGroupName"),
    },
  };
}
export function performanceCsv(analysis: ReturnType<typeof analyze>["analysis"]) {
  const inr = (n: number | null) => (n === null ? "" : (n / 100).toFixed(2));
  const data = analysis.targets.map((t) => {
    const m = t.metrics;
    return [
      t.platform,
      t.city,
      t.campaign,
      t.group,
      t.keyword,
      t.sku,
      m.from,
      m.to,
      m.days,
      inr(m.spend),
      inr(m.sales),
      inr(m.direct),
      inr(m.indirect),
      inr(m.unsplit),
      m.orders,
      m.impressions,
      m.clicks,
      m.ctr,
      m.cvr,
      inr(m.cpc),
      inr(m.cpo),
      m.roas,
      m.acos,
      t.stockPct,
      inr(t.risk),
      t.organic,
      t.sponsored,
      t.confidence,
      t.flags.join(" | "),
      t.reason,
    ];
  });
  return (
    [
      [
        "Platform",
        "City",
        "Campaign",
        "Group",
        "Keyword",
        "SKU",
        "From",
        "To",
        "Days",
        "Spend INR",
        "Attributed INR",
        "Direct INR",
        "Indirect INR",
        "Unsplit INR",
        "Orders",
        "Impressions",
        "Clicks",
        "CTR %",
        "CVR %",
        "CPC INR",
        "Cost per order INR",
        "ROAS",
        "ACOS %",
        "Current OOS %",
        "Current stock exposure INR",
        "Organic rank",
        "Paid rank",
        "Confidence",
        "Signals",
        "Suggested review",
      ],
      ...data,
    ]
      .map((row) =>
        row.map((v) => '"' + sanitizeCsvCell(v ?? "").replace(/"/g, '""') + '"').join(","),
      )
      .join("\r\n") + "\r\n"
  );
}

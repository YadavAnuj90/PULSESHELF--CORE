import { BadRequestException } from "@nestjs/common";
import type { DatabaseService } from "../../database/database.service";
import type { Organization } from "../../database/database.types";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import { growthScope } from "../growth-intelligence/growth-scope";
import { computeSearchRankDashboard } from "../growth-intelligence/digital-shelf";
import { computePricingDashboard } from "../growth-intelligence/price-intelligence";
import { intelligence, summary } from "../simulator/pin-intelligence";
import { storeReport } from "../simulator/store-intelligence";
import { ist, shift, metrics, targetId } from "../growth-ads/ad-insights";

const day = 86400000;
const platforms = ["Blinkit", "Zepto", "Instamart", "BigBasket"] as const;
export function monday(now: number) {
  const date = ist(now);
  return shift(date, -((new Date(date).getUTCDay() + 6) % 7));
}
export function weekStart(raw?: string, now = Date.now()) {
  const latest = shift(monday(now), -7);
  if (raw === undefined) return latest;
  if (
    typeof raw !== "string" ||
    !/^\d{4}-\d\d-\d\d$/.test(raw) ||
    !Number.isFinite(Date.parse(raw)) ||
    shift(raw, 0) !== raw ||
    new Date(raw).getUTCDay() !== 1 ||
    raw > latest ||
    raw < shift(latest, -7 * 51)
  )
    throw new BadRequestException("Choose a completed Monday–Sunday week from the last 52 weeks.");
  return raw;
}
export function deliveryDue(now: number) {
  const local = new Date(now + 19800000);
  return local.getUTCDay() === 1 && local.getUTCHours() >= 9;
}
export const rupees = (n: number) =>
  "₹" + (n / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export type Task = {
  key: string;
  title: string;
  detail: string;
  href: string;
  priority: "High" | "Review";
};
async function inputs(db: DatabaseService, org: Organization) {
  const f = { organizationId: growthScope(org) };
  const [monitors, runs, events, stocks, watchlist, ranks, prices, rules, ads, policies] =
    await Promise.all([
      db.findMany("pinCodeMonitors", { ...f, enabled: true }),
      db.findMany("marketplaceRuns", f),
      db.findMany("operationsEvents", f, { sort: { sequence: 1 } }),
      db.findMany("darkStoreStocks", f),
      db.findMany("growthKeywords", f),
      db.findMany("growthRankObservations", f),
      db.findMany("growthPriceObservations", f),
      db.findMany("growthPriceEvents", f),
      db.findMany("growthAdRecords", f),
      db.findMany("collectionStates", f),
    ]);
  return {
    monitors,
    runs,
    events,
    stocks,
    watchlist,
    ranks,
    prices,
    rules,
    ads,
    policies,
    minutes: org.pinSchedule?.minutes || 0,
    name: org.name,
  };
}
type Inputs = Awaited<ReturnType<typeof inputs>>;
export function summarizeWeek(data: Inputs, from: string) {
  const to = shift(from, 6);
  const start = Date.parse(from + "T00:00:00+05:30"),
    now = start + 7 * day - 1;
  const inside = (at: string) => Date.parse(at) >= start && Date.parse(at) <= now;
  const freshness = (k: "stock" | "rank" | "price") =>
    Object.fromEntries(data.policies.map((s) => [s.platform, s.payload.rules[k]]));
  const monitors = data.monitors.filter((m) => Date.parse(m.createdAt) <= now);
  const events = data.events.filter(
    (e) => e.payload.kind !== "storeProfile" || Date.parse(e.createdAt) <= now,
  );
  const pins = intelligence(
    monitors,
    data.runs,
    events,
    data.minutes,
    now,
    7,
    false,
    freshness("stock"),
  ).filter((r) => r.observed != null && r.observed >= start);
  const stores = storeReport(
    events,
    data.runs,
    monitors,
    data.stocks,
    now,
    data.minutes,
  ).stores.flatMap((s) =>
    s.profile?.active === false
      ? []
      : s.lines
          .filter((l) => l.reportCurrent && l.available !== null)
          .map((l) => ({
            store: s.store,
            platform: s.platform,
            sku: l.sku,
            out: l.available === 0,
          })),
  );
  const ads = data.ads.filter((r) => r.date >= from && r.date <= to);
  const actions: Task[] = [];
  const task = (
    key: string,
    title: string,
    detail: string,
    href: string,
    priority: Task["priority"] = "High",
  ) => actions.push({ key, title, detail, href, priority });
  const outage = pins.find((p) => p.status === "OOS");
  if (outage)
    task(
      "stock",
      "Restock " + outage.sku,
      [outage.platform, outage.city, outage.pin, outage.store].filter(Boolean).join(" · ") +
        ". Verify the shelf and request replenishment.",
      "/availability",
    );
  const store = stores.find((s) => s.out);
  if (store)
    task(
      "store",
      "Review " + store.sku + " at " + store.store,
      store.platform + " · Zero available units. Check blocked stock and transfer options.",
      "/dark-stores",
    );
  const targets = new Map<string, typeof ads>();
  for (const ad of ads) {
    const k = targetId(ad),
      bucket = targets.get(k) ?? [];
    bucket.push(ad);
    targets.set(k, bucket);
  }
  const wasted = [...targets.values()]
    .map((rs) => ({ r: rs[0], m: metrics(rs) }))
    .filter((t) => t.m.spend > 0 && !t.m.sales && !t.m.orders)
    .sort((a, b) => b.m.spend - a.m.spend);
  const top = wasted[0];
  if (top)
    task(
      "ads",
      "Review " + top.r.campaignName + " spend",
      [
        top.r.platform,
        top.r.city,
        top.r.skuCode,
        top.r.keyword,
        rupees(top.m.spend) +
          " with no attributed orders or sales over " +
          top.m.days +
          " reported days.",
      ]
        .filter(Boolean)
        .join(" · "),
      "/growth/ads?tab=efficiency",
    );
  const ranks = data.ranks.filter((r) => inside(r.observedAt));
  const prices = data.prices.filter((r) => inside(r.observedAt));
  const rank = computeSearchRankDashboard({
    observations: ranks,
    watchlist: data.watchlist,
    ownBrandName: data.name,
    now,
    freshness: freshness("rank"),
  });
  const pricing = computePricingDashboard({
    observations: prices,
    events: data.rules.filter((r) => Date.parse(r.payload.at) <= now),
    now,
    freshness: freshness("price"),
  });
  const signal = pricing.signals[0];
  if (signal)
    task(
      "price",
      "Check " + signal.ownSkuCode + " pricing",
      signal.headline,
      "/growth/pricing",
      "Review",
    );
  const drop = rank.losingRank.find((r) => !r.stale);
  if (drop)
    task(
      "rank",
      "Investigate rank loss for “" + drop.keyword + "”",
      [drop.platform, drop.city, drop.pinCode, drop.organicDisplay].join(" · "),
      "/growth/search-rank",
      "Review",
    );
  const build = (platform?: string) => {
    const matches = (x: { platform: string }) => !platform || x.platform === platform;
    const stock = summary(pins.filter(matches));
    const lines = stores.filter(matches);
    const a = metrics(ads.filter(matches));
    const shelf = platform
      ? computeSearchRankDashboard({
          observations: ranks.filter(matches),
          watchlist: data.watchlist,
          ownBrandName: data.name,
          now,
          freshness: freshness("rank"),
        })
      : rank;
    const quotes = pricing.parityMatrix.filter(matches);
    const pairs = quotes.filter((r) => r.comparisons.length);
    return {
      platform: platform ?? "All",
      availability: stock.availability,
      known: stock.known,
      unknown: stock.total - stock.known,
      outages: stock.known - stock.ready,
      stores: lines.length,
      storeOutages: lines.filter((l) => l.out).length,
      slots: shelf.shelf.totals.top10Slots,
      share: shelf.shelf.totals.top10Slots ? shelf.summary.ownTop10SharePct : null,
      staleRank: shelf.shelf.stale,
      rank: shelf.summary.avgOrganicRank,
      drops: shelf.losingRank.filter((c) => !c.stale).length,
      quotes: quotes.length,
      pairs: pairs.length,
      undercuts: pairs.filter((r) => r.undercutFlagged).length,
      discounts: quotes.filter((r) => r.below).length,
      days: a.days,
      spend: a.spend,
      sales: a.sales,
      orders: a.orders,
      roas: a.roas,
      noSales: wasted.filter((t) => matches(t.r)).reduce((s, t) => s + t.m.spend, 0),
    };
  };
  const total = build(),
    channels = platforms.map(build);
  const gaps = [
    !total.known ? "No fresh PIN listings" : null,
    !total.stores ? "No current store reports" : null,
    !total.slots ? "No Top 10 captures" : null,
    total.staleRank ? total.staleRank + " stale rank cells" : null,
    !total.pairs ? "No current comparable prices" : null,
    !total.days ? "No ad reports" : null,
    ...channels
      .filter((c) => c.days > 0 && c.days < 7)
      .map((c) => c.platform + " ad reports for " + c.days + "/7 days"),
  ].filter((s): s is string => !!s);
  if (gaps.length)
    task("data", "Fill reporting gaps", gaps.join(" · "), "/growth/collection", "Review");
  return { from, to, total, channels, actions, gaps };
}
export async function weeklyReport(db: DatabaseService, org: Organization, from: string) {
  const data = await inputs(db, org);
  return {
    name: org.name,
    sandbox: org.workspaceMode === "SANDBOX",
    capturedAt: new Date().toISOString(),
    week: summarizeWeek(data, from),
    previous: summarizeWeek(data, shift(from, -7)),
  };
}
export type Report = Awaited<ReturnType<typeof weeklyReport>>;
export type TaskChange = {
  key: string;
  owner: string;
  due: string;
  status: "Open" | "In progress" | "Done";
  note: string;
  at: string;
  by: string;
};
export type WeeklyRecord = {
  id: string;
  organizationId: string;
  from: string;
  revision: number;
  report: Report;
  changes: TaskChange[];
};
export function scorecard(r: Report) {
  const a = r.week.total,
    b = r.previous.total;
  const comparableAds =
    a.days === 7 &&
    b.days === 7 &&
    r.week.channels.every((c) => {
      const prior = r.previous.channels.find((p) => p.platform === c.platform);
      return (c.days === 0 && prior?.days === 0) || (c.days === 7 && prior?.days === 7);
    });
  const rate = (n: number | null, suffix: string) => (n === null ? "—" : n + suffix);
  const diff = (n: number | null, p: number | null, unit: string) =>
    n === null || p === null ? null : (n > p ? "+" : "") + Number((n - p).toFixed(2)) + unit;
  return [
    [
      "PIN availability",
      rate(a.availability, "%"),
      rate(b.availability, "%"),
      diff(a.availability, b.availability, " pp"),
      a.known
        ? a.known + " known listings · " + a.outages + " out of stock"
        : "No current PIN evidence",
    ],
    [
      "Store stockouts",
      a.stores ? String(a.storeOutages) : "—",
      b.stores ? String(b.storeOutages) : "—",
      diff(a.stores ? a.storeOutages : null, b.stores ? b.storeOutages : null, ""),
      a.stores + " reported store SKU lines",
    ],
    [
      "Top 10 shelf share",
      rate(a.share, "%"),
      rate(b.share, "%"),
      diff(a.share, b.share, " pp"),
      a.slots + " observed slots · " + a.drops + " current rank drops",
    ],
    [
      "Price undercuts",
      a.pairs ? String(a.undercuts) : "—",
      b.pairs ? String(b.undercuts) : "—",
      diff(a.pairs ? a.undercuts : null, b.pairs ? b.undercuts : null, ""),
      a.pairs + " comparable listings · " + a.discounts + " floor breaches",
    ],
    [
      "Ad spend",
      a.days ? rupees(a.spend) : "—",
      b.days ? rupees(b.spend) : "—",
      comparableAds ? rupees(a.spend - b.spend) : null,
      a.days
        ? a.days + "/7 days · " + rupees(a.noSales) + " without sales or orders"
        : "No ad reports",
    ],
    [
      "Ad ROAS",
      rate(a.roas, "×"),
      rate(b.roas, "×"),
      comparableAds ? diff(a.roas, b.roas, "×") : null,
      a.days ? rupees(a.sales) + " attributed · " + a.orders + " orders" : "No reports",
    ],
  ] as const;
}
export function briefText(r: Report) {
  const w = r.week;
  return [
    "PulseShelf · " +
      r.name +
      (r.sandbox ? " (sandbox)" : "") +
      " · " +
      w.from +
      " to " +
      w.to +
      " IST",
    "Growth priorities",
    ...w.actions.map((a, i) => i + 1 + ". " + a.title + " — " + a.detail),
    ...(!w.actions.length ? ["No priority exceptions detected."] : []),
    "Previous week from " + r.previous.from,
    ...scorecard(r).map(
      ([name, v, p, delta, detail]) =>
        name + " " + v + " · previous " + p + (delta ? " · " + delta : "") + " · " + detail,
    ),
    "Missing readings are shown as —. Compare coverage before acting.",
  ].join("\n");
}
export function reportCsv(r: Report, changes: TaskChange[]) {
  const rows: unknown[][] = [
    ["Workspace", r.name, r.sandbox ? "Sandbox" : "Live", "Captured", r.capturedAt],
    ["Metric", r.week.from, r.previous.from, "Change", "Coverage"],
    ...scorecard(r).map((row) => [...row]),
    [],
    [
      "From",
      "Through",
      "Platform",
      "Known PIN listings",
      "PIN OOS",
      "Available %",
      "Store lines",
      "Store OOS",
      "Top 10 slots",
      "Share %",
      "Rank drops",
      "Comparable prices",
      "Undercuts",
      "Ad days",
      "Spend INR",
      "Attributed INR",
      "ROAS",
      "Orders",
    ],
  ];
  for (const w of [r.week, r.previous])
    for (const c of w.channels)
      rows.push([
        w.from,
        w.to,
        c.platform,
        c.known,
        c.known ? c.outages : "",
        c.availability,
        c.stores,
        c.stores ? c.storeOutages : "",
        c.slots,
        c.share,
        c.drops,
        c.pairs,
        c.pairs ? c.undercuts : "",
        c.days,
        c.days ? (c.spend / 100).toFixed(2) : "",
        c.days ? (c.sales / 100).toFixed(2) : "",
        c.roas,
        c.days ? c.orders : "",
      ]);
  rows.push([], ["Priority", "Action", "Evidence", "Owner", "Due", "Status", "Note", "Path"]);
  for (const a of r.week.actions) {
    const change = changes.filter((c) => c.key === a.key).at(-1);
    rows.push([
      a.priority,
      a.title,
      a.detail,
      change?.owner,
      change?.due,
      change?.status ?? "Open",
      change?.note,
      a.href,
    ]);
  }
  return "\uFEFF" + rows.map(toSafeCsvRow).join("\r\n") + "\r\n";
}

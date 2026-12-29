import { coverage } from "../connectors/coverage";
import type { Organization } from "../../database/database.types";
import type { DatabaseService } from "../../database/database.service";
import { safe } from "../../common/finance";
import { summary } from "../simulator/pin-intelligence";
import { computePricingDashboard, computeSearchRankDashboard } from "./growth-intelligence.engine";
import { availabilityForGrowth, growthScope } from "./growth-scope";

export async function growthOverview(
  db: DatabaseService,
  org: Organization,
  role: string,
  showCollection = true,
) {
  const f = { organizationId: growthScope(org) };
  const showLocations = role !== "agency" && org.workspaceMode !== "SANDBOX";
  const [stock, watchlist, ranks, prices, adRows, queue, skuCount, states] = await Promise.all([
    showLocations ? availabilityForGrowth(db, org) : null,
    db.findMany("growthKeywords", f),
    db.findMany("growthRankObservations", f),
    db.findMany("growthPriceObservations", f),
    db.findMany("growthAdRecords", f),
    db.findMany(
      "growthAdActions",
      { ...f, status: "OPEN" },
      { sort: { estimatedMonthlyImpactPaise: -1 } },
    ),
    db.count("skus", { organizationId: org.id }),
    db.findMany("collectionStates", f),
  ]);
  const ownBrandName = org.name;
  const rank = computeSearchRankDashboard({ ownBrandName, watchlist, observations: ranks, freshness:Object.fromEntries(states.map(s=>[s.platform,s.payload.rules.rank])) });
  const price = computePricingDashboard({
    observations: prices,
    events: await db.findMany("growthPriceEvents", f),
    freshness: Object.fromEntries(states.map(s=>[s.platform,s.payload.rules.price])),
  });
  const pins = stock?.pins ?? [];
  const latest = (values: string[]) =>
    values.reduce((last, s) => (last > s ? last : s), "") || null;
  const todayIST=new Date(Date.now()+19800000).toISOString().slice(0,10);
  const ads=adRows.filter(r=>r.date<=todayIST);
  const adEnd = latest(ads.map((r) => r.date));
  const adStart = adEnd
    ? new Date(Date.parse(adEnd) - 6 * 86400000).toISOString().slice(0, 10)
    : null;
  const recent = ads.filter((r) => adStart && r.date >= adStart);
  function performance(rows: typeof ads) {
    const spend = rows.reduce((n, r) => safe(n + r.spendPaise), 0);
    const sales = rows.reduce((n, r) => safe(n + r.totalSalesPaise), 0);
    return { spend, sales, roas: spend ? Math.round((sales * 100) / spend) / 100 : null };
  }
  const channels = Array.from(
    new Set([...pins, ...ranks, ...prices, ...recent].map((r) => r.platform)),
  )
    .sort()
    .map((platform) => {
      const locations = summary(pins.filter((p) => p.platform === platform));
      const cells = rank.rankCells.filter((r) => r.platform === platform);
      return {
        platform,
        ...locations,
        rankDrops: cells.filter((c) => c.rankDropTriggered).length,
        keywords: cells.length,
        priceAlerts: price.signals.filter((s) => s.platform === platform).length,
        ...performance(recent.filter((a) => a.platform === platform)),
      };
    });
  const tasks: { title: string; detail: string; href: string }[] = [];
  const outages = pins.filter((p) => p.status === "OOS");
  const first = outages[0];
  if (first)
    tasks.push({
      title: "Check " + first.sku + " in " + first.pin,
      detail: [first.platform, first.city, first.store, "Out of stock"].filter(Boolean).join(" · "),
      href: "/availability",
    });
  const store = stock?.stores.stores.find(
    (s) => s.profile?.active !== false && s.lines.some((l) => l.status === "Out of stock"),
  );
  if (store)
    tasks.push({
      title: "Review replenishment for " + store.store,
      detail: [
        store.platform,
        store.city,
        store.lines.find((l) => l.status === "Out of stock")?.sku,
      ].join(" · "),
      href: "/dark-stores",
    });
  if (queue.length)
    tasks.push({
      title: queue[0].headline,
      detail: queue.length + " ad recommendations awaiting review",
      href: "/growth/ads?tab=actions",
    });
  const slip = rank.losingRank.find(c=>!c.stale);
  if (slip)
    tasks.push({
      title: "Investigate rank loss for “" + slip.keyword + "”",
      detail: [slip.platform, slip.city, slip.pinCode, slip.organicDisplay].join(" · "),
      href: "/growth/search-rank",
    });
  const signal = price.signals[0];
  if (signal)
    tasks.push({
      title: signal.headline,
      detail: [signal.platform, signal.city, signal.ownSkuCode].join(" · "),
      href: "/growth/pricing",
    });
  const steps = [
    { title: "Add your SKUs", href: "/skus", done: skuCount > 0 },
    ...(showLocations
      ? [
          {
            title: "Monitor a PIN or store",
            href: role === "ops" ? "/operations?tab=pins" : "/availability",
            done: !!pins.length || !!stock?.stores.summary.totalSkusTracked,
          },
        ]
      : []),
    { title: "Track a search term", href: "/growth/search-rank", done: !!watchlist.length },
    { title: "Import shelf observations", href: "/growth/search-rank", done: !!ranks.length },
    { title: "Compare prices", href: "/growth/pricing", done: !!prices.length },
    { title: "Import an ad report", href: "/growth/ads", done: !!ads.length },
  ];
  const health =
    showLocations && showCollection
      ? coverage({ stock, watchlist, ranks, prices, ads, states })
      : null;
  return {
    dataHealth: health
      ? {
          expected: health.reduce((n, h) => n + h.rows.length, 0),
          gaps: health.reduce((n, h) => n + h.gaps, 0),
          stale: health.flatMap((h) => h.byKind).filter((k) => k.stale).length,
          below: health.filter((h) => h.below).length,
          failed: states
            .flatMap((s) => Object.values(s.payload.sources))
            .filter(
              (s) =>
                s?.outcome === "Failed" ||
                s?.outcome === "Review" ||
                (s?.lease && s.lease.until <= Date.now()),
            ).length,
        }
      : null,
    tasks,
    channels,
    steps: role === "agency" ? [] : steps,
    pins: stock
      ? {
          ...summary(pins),
          outages: outages.length,
          stores: stock.stores.summary.openVerifiedStores,
          storeOutages: stock.stores.summary.oosCount,
          storeLines: stock.stores.summary.totalSkusTracked,
          unknown: pins.filter((p) => p.status === "UNKNOWN").length,
        }
      : null,
    search: {
      latest: latest(rank.rankCells.map((r) => r.observedAt)),
      share: rank.shelf.totals.top10Slots ? rank.summary.ownTop10SharePct : null,
      drops: rank.summary.rankDropAlertsCount,
      keywords: watchlist.length,
      rank: rank.summary.avgOrganicRank,
    },
    pricing: {
      latest: latest(price.listings.map((r) => r.history[0].at)),
      alerts: price.signals.length,
      undercuts: price.summary.undercutAlertsCount,
    },
    ads: { start: adStart, end: adEnd, ...performance(recent), open: queue.length },
  };
}

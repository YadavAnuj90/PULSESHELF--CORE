import { lossLedger, opportunities, decisionReview } from "./advisory";
import { evaluate, sourcesFor } from "../connectors/reliability";
import { configuredSources } from "../connectors/partner-collection";
import { coverage, coverageScopes } from "../connectors/coverage";
import { BadRequestException } from "@nestjs/common";
import { z } from "zod";
import { sha256Hex } from "../../common/utils/crypto.util";
import { hours, open, paisa } from "../../common/finance";
import type { DatabaseService } from "../../database/database.service";
import type { Organization, User } from "../../database/database.types";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { ist, shift, metrics, targetId, freshAd } from "../growth-ads/ad-insights";
import { intelligence, summary } from "../simulator/pin-intelligence";
import { storeReport } from "../simulator/store-intelligence";
import { computeSearchRankDashboard } from "./digital-shelf";
import { computePricingDashboard } from "./price-intelligence";
import { growthScope } from "./growth-scope";
import { GROWTH_PLATFORMS } from "./dto/growth-intelligence.dto";
const date = z
  .string()
  .regex(/^\d{4}-\d\d-\d\d$/)
  .refine((d) => Number.isFinite(Date.parse(d)) && shift(d, 0) === d, "Invalid date");
const key = z.string().regex(/^[a-f0-9]{64}$/);
const market = z.enum(GROWTH_PLATFORMS);
const range = z.object({ from: date.optional(), to: date.optional(), platform: market.optional() });
const text = z.string().trim().min(2).max(80);
const list = z.array(text).max(15);
export const commandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("profile"),
    revision: z.number().int().nonnegative(),
    category: z.enum(["snacks", "beauty", "supplements", "general"]),
    platforms: z.array(market).min(1).max(5),
    city: text,
    pin: z.string().regex(/^[1-9]\d{5}$/),
    competitors: list,
    keywords: z.array(text).min(1).max(10),
    sku: z.string().trim().min(1).max(80),
  }),
  z.object({ kind: z.literal("view"), label: text, ...range.shape }),
  z.object({ kind: z.literal("forget"), id: key }),
  z.object({
    kind: z.literal("task"),
    key,
    revision: z.number().int().nonnegative(),
    action: z.enum(["Assign", "Snooze", "Dismiss", "Resolve", "Reopen"]),
    owner: z.string().trim().min(1).max(150).optional(),
    due: date.optional(),
    until: date.optional(),
    note: z.string().trim().max(500).default(""),
    evidence: z.string().trim().max(300).default(""),
    after: z.number().int().min(0).max(1e12).optional(),
  }),
]);
export type Command = z.infer<typeof commandSchema>;
export type Query = z.infer<typeof range> & { view?: "overview" };
export type Issue = {
  key: string;
  area: "Inventory" | "Shelf" | "Price" | "Ads" | "Finance" | "Orders";
  platform: string;
  title: string;
  detail: string;
  href: string;
  impact: number | null;
  basis: string;
  urgent: boolean;
  asOf: string;
};
type Change = Extract<Command, { kind: "task" }> & {
  actor: string;
  at: string;
  baseline: number | null;
  delta: number | null;
};
export type DeskRecord = {
  id: string;
  organizationId: string;
  revision: number;
  payload:
    | { kind: "profile"; config: Extract<Command, { kind: "profile" }> }
    | { kind: "view"; user: string; config: Extract<Command, { kind: "view" }> }
    | { kind: "task"; issue: Issue; changes: Change[] };
};
export const hash = (...values: unknown[]) => sha256Hex(JSON.stringify(values));
export function bounds(input: Query, now = Date.now()) {
  const result = range.safeParse(input);
  if (!result.success)
    throw new BadRequestException("Choose a valid marketplace and reporting period.");
  const to = result.data.to ?? ist(now),
    from = result.data.from ?? shift(to, -6);
  const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  if (to > ist(now) || days < 1 || days > 90)
    throw new BadRequestException("Choose 1 to 90 days ending by today in India.");
  return {
    from,
    to,
    platform: result.data.platform,
    days,
    end: Math.min(now, Date.parse(to + "T23:59:59.999+05:30")),
    start: Date.parse(from + "T00:00:00+05:30"),
  };
}
export function permissions(org: Organization, user: User) {
  const role = resolveEffectiveRole(user, org),
    rule = org.accessRules?.find((r) => r.userId === user.id);
  const can = (key: string) => !rule || rule.read.includes(key);
  const live = org.workspaceMode !== "SANDBOX";
  return {
    role,
    coverage:
      live &&
      role !== "agency" &&
      [
        "connectors",
        "connectors/marketplace",
        "operations",
        "simulator",
        "skus",
        "growth/ads",
      ].every(can),
    saveViews: !rule || rule.write.includes("growth"),
    importSku: live && ["founder", "ca"].includes(role) && (!rule || rule.write.includes("skus")),
    finance: live && ["founder", "ca"].includes(role) && can("reconciliation") && can("claims"),
    stock: live && role !== "agency" && can("operations") && can("simulator"),
    catalog: live && can("skus"),
    ads: can("growth/ads"),
    manage: role !== "agency" && (!rule || rule.write.includes("growth")),
    setup:
      live &&
      role !== "agency" &&
      can("skus") &&
      can("operations") &&
      can("simulator") &&
      (!rule || rule.write.includes("simulator")) &&
      (!rule || rule.write.includes("growth")),
    live,
  };
}
// Identical store/SKU intervals can be served through several PINs. Count each instant once.
export function estimateLoss(
  rows: {
    platform: string;
    store: string;
    pin: string;
    sku: string;
    oos: number;
    intervals: { start: number; end: number; dailyPaisa: number }[];
  }[],
) {
  return lossLedger(rows).summary;
}
export function taskState(record: DeskRecord | undefined, today: string) {
  if (!record || record.payload.kind !== "task")
    return { status: "New", overdue: false, changes: [], revision: 0 };
  const changes = record.payload.changes,
    last = changes.at(-1)!;
  const status =
    last.action === "Resolve"
      ? "Resolved"
      : last.action === "Dismiss"
        ? "Dismissed"
        : last.action === "Snooze" && last.until! > today
          ? "Snoozed"
          : "Open";
  const overdue = !!last.due && last.due < today && ["Open", "Snoozed"].includes(status);
  return {
    status: overdue ? "Escalated" : status,
    overdue,
    changes,
    revision: record.revision,
    owner: last.owner,
    due: last.due,
    until: last.until,
  };
}
// Prior captures are comparison anchors only. A keyword with no observations
// inside the selected window must not contribute to share or rank.
export function rankWindow<
  T extends {
    platform: string;
    city: string;
    pinCode: string;
    normalizedKeyword: string;
    observedAt: string;
  },
>(rows: T[], start: number, end: number) {
  const key = (r: T) =>
    JSON.stringify([
      r.platform,
      r.city.trim().toLowerCase().replace(/\s+/g, " "),
      r.pinCode,
      r.normalizedKeyword,
    ]);
  const past = rows.filter(
    (r) => Date.parse(r.observedAt) <= end && Date.parse(r.observedAt) >= start - 30 * 86400000,
  );
  const current = new Set(past.filter((r) => Date.parse(r.observedAt) >= start).map(key));
  return past.filter((r) => current.has(key(r)));
}

export async function commandData(
  db: DatabaseService,
  org: Organization,
  user: User,
  query: Query = {},
  now = Date.now(),
) {
  const access = permissions(org, user),
    organizationId = growthScope(org),
    f = { organizationId };
  const { from, to, platform, days, end, start } = bounds(query, now);
  const today = ist(now);
  const indexed = db.driverInfo?.activeDriver === "mongodb";
  const includeSetup = access.setup && query.view !== "overview";
  const scope = { ...f, ...(platform ? { platform } : {}) };
  const window = (at: number) =>
    indexed
      ? {
          ...scope,
          observedAt: { $gte: new Date(at).toISOString(), $lte: new Date(end).toISOString() },
        }
      : f;
  const within = (at: string) => Date.parse(at) >= start && Date.parse(at) <= end;
  const match = (v: { platform: string }) => !platform || v.platform === platform;
  const [
    monitors,
    runs,
    events,
    stocks,
    ranks,
    prices,
    rules,
    watches,
    ads,
    configs,
    states,
    recs,
    orders,
    records,
    catalog,
  ] = await Promise.all([
    access.stock ? db.findMany("pinCodeMonitors", { ...f, enabled: true }) : [],
    access.stock ? db.findMany("marketplaceRuns", f) : [],
    access.stock ? db.findMany("operationsEvents", f, { sort: { sequence: 1 } }) : [],
    access.stock ? db.findMany("darkStoreStocks", f) : [],
    db.findMany("growthRankObservations", window(start - 30 * 86400000)),
    db.findMany("growthPriceObservations", window(start)),
    db.findMany("growthPriceEvents", f),
    db.findMany("growthKeywords", f),
    access.ads
      ? db.findMany("growthAdRecords", indexed ? { ...scope, date: { $gte: from, $lte: to } } : f)
      : [],
    access.ads ? db.findOne("growthManagedAdsConfigs", f) : null,
    db.findMany("collectionStates", f),
    access.finance ? db.findMany("reconciliations", f) : [],
    access.stock ? db.findMany("poRecords", f) : [],
    db.findMany("growthDesk", f),
    includeSetup && access.catalog ? db.findMany("skus", f) : [],
  ]);
  const freshness = (k: "rank" | "price" | "stock" | "ads") =>
    Object.fromEntries(states.map((s) => [s.platform, s.payload.rules[k]]));
  const minutes = org.pinSchedule?.minutes || 0;
  const pinData = intelligence(
    monitors.filter((m) => Date.parse(m.createdAt) <= end),
    runs,
    events,
    minutes,
    end,
    (end - start + 1) / 86400000,
    access.finance,
    freshness("stock"),
  );
  const pins = pinData
    .filter(match)
    .map((p) => ((p.observed ?? 0) < start ? { ...p, status: "UNKNOWN" } : p));
  const storeData = storeReport(
    events.filter((e) => e.payload.kind !== "storeProfile" || Date.parse(e.createdAt) <= end),
    runs,
    monitors,
    stocks,
    end,
    minutes,
  );
  const healthRows =
    access.coverage && to === today
      ? coverage(
          {
            stock: { pins: pinData, stores: storeData },
            watchlist: watches,
            ...(indexed
              ? await db.coverageEvidence(
                  organizationId,
                  now,
                  coverageScopes({ states, watchlist: watches }, platform),
                )
              : { ranks, prices, ads }),
            states,
          },
          now,
        ).filter(match)
      : null;
  const reliability = () => {
    if (!healthRows) return [];
    let config: ReturnType<typeof configuredSources>;
    try {
      config = configuredSources();
    } catch {
      return [
        { platform: platform ?? "All", state: "Configuration error", issues: 1, expiring: 0 },
      ];
    }
    const replayed = new Set(runs.map((r) => r.payload.replay));
    return healthRows.flatMap((m) => {
      const p = states.find((r) => r.platform === m.platform)?.payload;
      const review = runs.filter(
        (r) => r.platform === m.platform && r.payload.status === "Review" && !replayed.has(r.id),
      ).length;
      const result = evaluate(m, sourcesFor(config, org, m.platform, p, now), review, now);
      return !result.issues.length && !result.forecast.length
        ? []
        : [
            {
              platform: m.platform,
              state: result.state,
              issues: result.issues.length,
              expiring: result.forecast.reduce((n, r) => n + r.count, 0),
            },
          ];
    });
  };
  const dataHealth = healthRows
    ? {
        reliability: reliability(),
        expected: healthRows.reduce((n, h) => n + h.rows.length, 0),
        gaps: healthRows.reduce((n, h) => n + h.gaps, 0),
      }
    : null;
  const lines = storeData.stores
    .filter((s) => match(s) && s.profile?.active !== false)
    .flatMap((s) =>
      s.lines
        .filter((l) => l.reportCurrent && l.available !== null && (l.observed ?? 0) >= start)
        .map((l) => ({
          platform: s.platform,
          sku: l.sku,
          store: s.store,
          out: l.available === 0,
          at: new Date(l.observed!).toISOString(),
        })),
    );
  const rankRows = rankWindow(ranks.filter(match), start, end),
    priceRows = prices.filter((p) => match(p) && within(p.observedAt));
  const shelf = (observations: typeof ranks) =>
    computeSearchRankDashboard({
      observations,
      watchlist: watches,
      ownBrandName: org.name,
      now: end,
      freshness: freshness("rank"),
    });
  const rank = shelf(rankRows);
  const price = computePricingDashboard({
    observations: priceRows,
    events: rules.filter((r) => Date.parse(r.payload.at) <= end),
    now: end,
    freshness: freshness("price"),
  });
  const adRows = ads.filter((a) => match(a) && a.date >= from && a.date <= to);
  const target = configs?.targetRoas ?? 4;
  const issues: Issue[] = [];
  const add = (identity: unknown[], issue: Omit<Issue, "key">) =>
    issues.push({ ...issue, key: hash(organizationId, issue.area, issue.platform, ...identity) });
  const outages = pins.filter((p) => p.status === "OOS");
  for (const p of outages)
    add([p.store, p.pin, p.sku], {
      area: "Inventory",
      platform: p.platform,
      title: "Restock " + p.sku,
      detail: [p.city, p.pin, p.store].filter(Boolean).join(" · "),
      href: "/availability?q=" + encodeURIComponent(p.pin),
      impact: p.exposure,
      basis: "Estimated daily sales at risk",
      urgent: true,
      asOf: new Date(p.observed!).toISOString(),
    });
  for (const l of lines.filter((l) => l.out))
    if (!outages.some((p) => p.store === l.store && p.sku === l.sku && p.platform === l.platform))
      add([l.store, l.sku], {
        area: "Inventory",
        platform: l.platform,
        title: "Review " + l.sku + " at " + l.store,
        detail: "No available units in the store report",
        href: "/dark-stores",
        impact: null,
        basis: "Stockout",
        urgent: true,
        asOf: l.at,
      });
  for (const c of rank.losingRank.filter((x) => !x.stale))
    add([c.normalizedKeyword, c.pinCode, c.city, c.skuCode], {
      area: "Shelf",
      platform: c.platform,
      title: "Investigate “" + c.keyword + "”",
      detail: [c.city, c.pinCode, c.organicDisplay].join(" · "),
      href: "/growth/search-rank",
      impact: c.estimatedDailyImpactPaisa || null,
      basis: "Estimated daily sales at risk",
      urgent: false,
      asOf: c.observedAt,
    });
  for (const s of price.signals)
    add([s.id], {
      area: "Price",
      platform: s.platform,
      title: s.headline,
      detail: [s.ownSkuCode, s.city, s.pinCode].join(" · "),
      href: "/growth/pricing",
      impact: null,
      basis: "Price signal",
      urgent: s.severity === "CRITICAL",
      asOf: s.observedAt,
    });
  const byTarget = new Map<string, typeof ads>();
  for (const r of adRows) {
    const k = targetId(r),
      rs = byTarget.get(k) ?? [];
    rs.push(r);
    byTarget.set(k, rs);
  }
  const fresh = (at: string, p: string) =>
    freshAd(at, p, { now: end, freshness: freshness("ads") });
  for (const [id, rows] of byTarget) {
    const m = metrics(rows),
      r = rows[0];
    if (m.spend > 0 && m.sales < target * m.spend && fresh(m.to!, r.platform))
      add([id], {
        area: "Ads",
        platform: r.platform,
        title: "Review " + r.campaignName,
        detail: [r.city, r.keyword, r.skuCode, m.roas + "× ROAS vs " + target + "× goal"]
          .filter(Boolean)
          .join(" · "),
        href: "/growth/ads?tab=efficiency",
        impact: Math.round(m.spend / m.days),
        basis: "Daily spend below ROAS goal",
        urgent: !m.sales,
        asOf: m.to!,
      });
  }
  // Operational queues always use live balances and deadlines, never historical approximations.
  for (const r of recs.filter((r) => match(r) && !r.inactive && open(r) > 0)) {
    const h = hours(r, now);
    add([r.id], {
      area: "Finance",
      platform: r.platform,
      title: "Review claim " + r.poNumber,
      detail: r.issueType + " · " + (h <= 0 ? "Deadline reached" : h + "h left"),
      href: "/claims",
      impact: paisa(open(r)),
      basis: "Outstanding claim",
      urgent: h <= 24,
      asOf: r.createdAt,
    });
  }
  for (const o of orders.filter((o) => match(o) && o.status !== "FULFILLED")) {
    const remaining = o.expiryDaysLeft - Math.floor((now - Date.parse(o.createdAt)) / 86400000);
    if (remaining <= 3)
      add([o.id], {
        area: "Orders",
        platform: o.platform,
        title: "Check order " + o.poNumber,
        detail:
          o.internalSku + " · " + (remaining <= 0 ? "Due or expired" : remaining + " days left"),
        href: "/oms?q=" + encodeURIComponent(o.poNumber),
        impact: null,
        basis: "PO expiry",
        urgent: remaining <= 1,
        asOf: o.createdAt,
      });
  }
  const changes = price.listings
    .filter(
      (r) =>
        !r.own &&
        r.status === "Current" &&
        r.priorPrice !== undefined &&
        r.priorPrice !== r.history[0]?.price,
    )
    .map((r) => ({
      platform: r.platform,
      brand: r.brand,
      sku: r.sku,
      city: r.city,
      pin: r.pin,
      from: r.priorPrice,
      to: r.history[0].price,
      at: r.history[0].at,
    }))
    .sort((a, b) => Math.abs(b.to - b.from!) - Math.abs(a.to - a.from!));
  const latest = (s: string[]) => s.sort().at(-1) ?? null;
  const build = (p?: string) => {
    const test = (r: { platform: string }) => !p || p === r.platform;
    const loc = pins.filter(test),
      stock = summary(loc),
      stores = lines.filter(test);
    const search = p ? shelf(rankRows.filter(test)) : rank;
    const pairs = price.parityMatrix.filter((r) => test(r) && r.comparisons.length);
    const reports = adRows.filter(test),
      m = metrics(reports);
    return {
      platform: p ?? "All",
      availability: stock.availability,
      known: stock.known,
      outages: stock.known - stock.ready,
      unknown: stock.total - stock.known,
      stores: stores.length,
      storeOut: stores.filter((s) => s.out).length,
      slots: search.shelf.totals.top10Slots,
      share: search.shelf.totals.top10Slots ? search.summary.ownTop10SharePct : null,
      drops: search.losingRank.filter((c) => !c.stale).length,
      stale: search.shelf.stale,
      pairs: pairs.length,
      undercuts: pairs.filter((r) => r.undercutFlagged).length,
      spend: m.spend,
      sales: m.sales,
      roas: m.roas,
      days: m.days,
      staleAds:
        reports.length > 0 &&
        [...byTarget.values()].some((rs) => test(rs[0]) && !fresh(metrics(rs).to!, rs[0].platform)),
      stockAt: latest(loc.flatMap((l) => (l.observed ? [new Date(l.observed).toISOString()] : []))),
      rankAt: latest(search.rankCells.map((c) => c.observedAt)),
      priceAt: latest(priceRows.filter(test).map((r) => r.observedAt)),
      adAt: m.to,
      storeAt: latest(stores.map((s) => s.at)),
    };
  };
  const total = build(),
    channels = GROWTH_PLATFORMS.filter((p) => !platform || p === platform).map((p) => build(p));
  const factors = [
    { name: "PIN availability", value: total.availability },
    {
      name: "Store availability",
      value: total.stores ? 100 * (1 - total.storeOut / total.stores) : null,
    },
    { name: "Top 10 share", value: total.stale ? null : total.share },
    {
      name: "Listings without undercuts",
      value: total.pairs ? 100 * (1 - total.undercuts / total.pairs) : null,
    },
    {
      name: "ROAS vs goal",
      value:
        total.staleAds || total.roas === null ? null : Math.min(100, (100 * total.roas) / target),
    },
  ];
  const known = factors.flatMap((x) => (x.value == null ? [] : [x.value]));
  const health = {
    factors,
    score: known.length >= 2 ? Math.round(known.reduce((n, x) => n + x, 0) / known.length) : null,
  };
  const saved = records.find((r) => r.payload.kind === "profile")?.payload;
  const views = records.flatMap((r) =>
    r.payload.kind === "view" && r.payload.user === user.id
      ? [{ id: r.id, ...r.payload.config }]
      : [],
  );
  const tracked = records.filter((r) => r.payload.kind === "task");
  const actionsByKey = new Map(tracked.map((r) => [r.id, r]));
  const eligible = (s: Issue) =>
    s.area === "Finance"
      ? access.finance
      : s.area === "Inventory" || s.area === "Orders"
        ? access.stock
        : s.area === "Ads"
          ? access.ads
          : true;
  const liveKeys = new Set(issues.map((i) => i.key));
  const all = [
    ...issues,
    ...tracked.flatMap((r) =>
      r.payload.kind === "task" &&
      eligible(r.payload.issue) &&
      match(r.payload.issue) &&
      !liveKeys.has(r.id)
        ? [r.payload.issue]
        : [],
    ),
  ];
  const tasks = [...new Map(all.map((i) => [i.key, i])).values()]
    .map((i) => {
      const rec = actionsByKey.get(i.key);
      const state = taskState(access.manage ? rec : undefined, today);
      if (!access.finance && i.area === "Inventory")
        return {
          ...i,
          ...state,
          impact: null,
          changes: state.changes.map((c) => ({
            ...c,
            baseline: null,
            after: undefined,
            delta: null,
          })),
          observed: liveKeys.has(i.key),
          priority: state.overdue ? 3 : i.urgent ? 2 : 1,
        };
      return {
        ...i,
        ...state,
        observed: liveKeys.has(i.key),
        priority: state.overdue ? 3 : i.urgent ? 2 : 1,
      };
    })
    .sort(
      (a, b) =>
        b.priority - a.priority || (b.impact ?? 0) - (a.impact ?? 0) || a.key.localeCompare(b.key),
    );
  const members = (org.members ?? [])
    .filter((m) => org.memberIds.includes(m.userId) && m.role !== "agency_buyer")
    .map((m) => ({ id: m.userId, name: m.name, role: m.role }));
  if (access.manage && !members.some((m) => m.id === user.id))
    members.push({
      id: user.id,
      name: user.name,
      role: access.role === "founder" ? "founder" : access.role === "ca" ? "ca" : "ops",
    });
  const ledger = access.finance ? lossLedger(pins) : null;
  const opportunity = opportunities(price, rank.rankCells, adRows, access.finance ? pins : [], end);
  return {
    opportunity,
    review: access.manage && to === today ? decisionReview(tasks, end) : null,
    dataHealth,
    access,
    today,
    from,
    to,
    platform,
    days,
    total,
    channels,
    changes: changes.slice(0, 10),
    health,
    target,
    loss: ledger?.summary ?? null,
    pinLoss: ledger?.pins.slice(0, 100) ?? [],
    lossRows: ledger?.rows.sort((a, b) => b.value - a.value).slice(0, 500) ?? [],
    tasks: access.manage
      ? tasks
      : tasks
          .filter((t) => t.observed)
          .map((t) => ({
            ...t,
            changes: [],
            owner: undefined,
            due: undefined,
            until: undefined,
            revision: 0,
            status: "New",
          })),
    members: access.manage ? members : [],
    views,
    profileSaved: access.setup && saved?.kind === "profile",
    setup: includeSetup
      ? {
          config: saved?.kind === "profile" ? saved.config : null,
          revision: records.find((r) => r.payload.kind === "profile")?.revision ?? 0,
          catalog: catalog.map((s) => s.internalSku).sort(),
          monitors: monitors.length,
          keywords: watches.filter((w) => w.active).length,
          ads: indexed && access.ads ? await db.count("growthAdRecords", f) : ads.length,
          shelf: indexed ? await db.count("growthRankObservations", f) : ranks.length,
          prices: indexed ? await db.count("growthPriceObservations", f) : prices.length,
        }
      : null,
  };
}

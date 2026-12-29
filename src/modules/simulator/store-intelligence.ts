import Papa from "papaparse";
import { z } from "zod";
import type {
  DarkStoreStockRecord,
  PinCodeMonitorRecord,
  QCommPlatform,
} from "../../database/database.types";
import { effectiveRuns, platformSchema, type FeedRun } from "../connectors/marketplace";
import { check } from "../tax/finance";
import { analyse, day, directory, type Reading } from "./pin-intelligence";
import type { OperationsEvent } from "./operations";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";

export type ConfidenceLevel = "HIGH" | "MEDIUM" | "LOW" | "NONE";
export type PerformanceTier = "TOP" | "HEALTHY" | "WATCH" | "CRITICAL" | "INSUFFICIENT_DATA";
export type PriorityLevel = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
export type ExpiryStatus = "EXPIRED" | "CRITICAL_7D" | "COVER_EXCEEDS_EXPIRY" | "OK" | "UNKNOWN";

const code = z
  .string()
  .trim()
  .regex(/^[\w.:-]{1,80}$/)
  .transform((v) => v.toUpperCase());
const reference = z.string().trim().min(3).max(180);
export const profile = z.object({
  platform: platformSchema,
  store: code,
  storeName: z.string().trim().min(2).max(100).optional(),
  zone: z.string().trim().min(2).max(60).optional(),
  city: z.string().trim().min(2).max(80),
  pins: z.array(z.string().regex(/^[1-9]\d{5}$/)).max(1000),
  capacity: z.number().int().positive().max(1000000000),
  leadDays: z.number().int().min(0).max(60),
  safetyDays: z.number().int().min(1).max(60),
  active: z.boolean(),
  verified: z.boolean(),
  evidence: reference,
});
export type Profile = z.infer<typeof profile>;
const rev = z.number().int().nonnegative();
export const request = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("profile"), revision: rev, value: profile }),
  z.object({
    kind: z.literal("report"),
    revision: rev,
    evidence: reference,
    csv: z.string().min(1).max(600000),
  }),
]);
export const template =
  "platform,store,sku,observed,physical,reserved,blocked,inbound,sold,days,requested,filled,earliest_expiry";
const units = z
  .string()
  .regex(/^\d{1,8}$/)
  .transform(Number);
const stock = z.object({
  platform: platformSchema,
  store: code,
  sku: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .transform((s) => s.toUpperCase()),
  observed: z
    .string()
    .datetime({ offset: true })
    .transform((t) => new Date(t).toISOString()),
  physical: units,
  reserved: units,
  blocked: units,
  inbound: units,
  sold: units,
  days: units.refine((n) => n >= 1 && n <= 90),
  requested: units,
  filled: units,
  expiry: z.union([z.literal(""), z.string().date()]),
});
export type Stock = z.infer<typeof stock>;
export type StoreChange =
  | { kind: "storeProfile"; value: Profile }
  | { kind: "storeReport"; digest: string; rows: Stock[]; evidence: string };
export const storeKey = (platform: string, store: string) => platform + "/" + store.toUpperCase();
export function parseStock(csv: string, now = Date.now()) {
  const { data, errors } = Papa.parse<string[]>(csv.trim(), {
    delimiter: ",",
    skipEmptyLines: "greedy",
  });
  check(
    !errors.length &&
      data
        .shift()
        ?.map((v) => v.trim().toLowerCase())
        .join(",") === template &&
      data.length &&
      data.length <= 500,
    "Use the store report template with 1–500 rows",
  );
  const seen = new Set<string>();
  return data.map((row, i) => {
    const label = "Row " + (i + 2) + " · ";
    const parsed = stock.safeParse(
      Object.fromEntries(Object.keys(stock.shape).map((k, j) => [k, row[j]?.trim()])),
    );
    check(
      row.length === 13 && parsed.success,
      label + "check codes, counts, dates and reporting window",
    );
    const r = parsed.data;
    check(Date.parse(r.observed) <= now, label + "future reading");
    check(
      r.reserved + r.blocked <= r.physical && r.filled <= r.requested,
      label + "reserved and blocked exceed physical stock, or filled exceeds requested",
    );
    const id = storeKey(r.platform, r.store) + "/" + r.sku;
    check(!seen.has(id), label + "duplicate store and SKU");
    seen.add(id);
    return r;
  });
}
export function setupStore(events: OperationsEvent[]) {
  const profiles = new Map<string, Profile>(),
    last = new Map<string, Stock>();
  let revision = 0;
  for (const { payload: p } of events) {
    if (p.kind === "storeProfile") {
      revision++;
      profiles.set(storeKey(p.value.platform, p.value.store), p.value);
    }
    if (p.kind === "storeReport") {
      revision++;
      for (const r of p.rows) last.set(storeKey(r.platform, r.store) + "/" + r.sku, r);
    }
  }
  return { profiles, last, revision };
}
type ReadingWithStock = Reading & { stock?: Stock; velocity?: number };
type Group = {
  platform: QCommPlatform;
  store: string;
  city: string;
  inferred: Set<string>;
  lines: Map<string, ReadingWithStock[]>;
  history: {
    at: string;
    active: boolean;
    verified: boolean;
    pins: string[];
    city: string;
    capacity: number;
    actor: string;
    evidence: string;
  }[];
};
const isoDay = (ms: number) => new Date(ms + 19800000).toISOString().slice(0, 10);
function assess(sku: string, history: ReadingWithStock[], now: number, p?: Profile, reopenedAt = 0) {
  history.sort((a, b) => a.at - b.at);
  const metrics = analyse(history, undefined, now, 30);
  const latest = history.at(-1);
  if (latest && latest.at < reopenedAt) {
    metrics.status = "UNKNOWN";
    metrics.stale = true;
  }
  const detail = [...history].reverse().find((r) => r.stock)?.stock;
  const r = latest?.at === Date.parse(detail?.observed || "") ? detail : undefined;
  const known =
    metrics.status === "OOS" || metrics.status === "IN_STOCK" || metrics.status === "LOW_STOCK";
  const available = known ? (metrics.qty ?? (metrics.status === "OOS" ? 0 : null)) : null;
  const velocity = !known ? null : r ? r.sold / r.days : (latest?.velocity ?? null);
  const cover = available !== null && velocity ? available / velocity : null;
  const coverWithInbound =
    available !== null && r && velocity ? (available + r.inbound) / velocity : cover;
  const daysToExpiry = r?.expiry
    ? Math.round((Date.parse(r.expiry) - Date.parse(isoDay(now))) / day)
    : null;
  const expired = daysToExpiry !== null && daysToExpiry <= 0 && !!available;
  const shelfRisk =
    available !== null &&
    available > 0 &&
    daysToExpiry !== null &&
    (daysToExpiry <= 7 || velocity === 0 || (cover !== null && cover >= daysToExpiry));
  const expiryStatus: ExpiryStatus = expired
    ? "EXPIRED"
    : daysToExpiry === null
      ? "UNKNOWN"
      : daysToExpiry <= 7
        ? "CRITICAL_7D"
        : available !== null &&
            available > 0 &&
            (velocity === 0 || (cover !== null && cover >= daysToExpiry))
          ? "COVER_EXCEEDS_EXPIRY"
          : "OK";
  const eligible = !!p?.verified && p.active && !!r && available !== null && !expired;
  const targetDays = p ? Math.max(7, p.leadDays + p.safetyDays) : 7;
  const target = r ? Math.ceil((r.sold * targetDays) / r.days) : null;
  const need =
    eligible && r && target !== null && available !== null
      ? Math.max(0, target - available - r.inbound)
      : null;
  const excess =
    eligible && available !== null && target !== null ? Math.max(0, available - target) : null;
  const dead = !!r && r.days >= 30 && r.sold === 0 && !!available;
  const salesWindowDays = r ? r.days : null;
  const uncertaintyReasons: string[] = [];
  if (!p) uncertaintyReasons.push("Store inferred from feed (not registered)");
  else if (!p.verified) uncertaintyReasons.push("Store profile & PINs unverified");
  if (!r) {
    uncertaintyReasons.push(
      detail
        ? "Latest stock report superseded by another reading"
        : "No verified stock report (PIN feed only)",
    );
  }
  if (metrics.stale) uncertaintyReasons.push("Availability observation is stale");
  if (r && r.days < 7) uncertaintyReasons.push(`Short velocity window (${r.days}d < 7d)`);
  if (r && !r.expiry && available !== null && available > 0)
    uncertaintyReasons.push("Earliest expiry date missing");
  if (r && r.requested > 0 && r.requested < 10)
    uncertaintyReasons.push(`Low fill-rate sample (${r.requested} requested)`);
  if (metrics.observations < 3)
    uncertaintyReasons.push(
      `Limited 30d history (${metrics.observations} known reading${metrics.observations === 1 ? "" : "s"})`,
    );

  const confidence: ConfidenceLevel = !known
    ? "NONE"
    : p?.verified && r && !metrics.stale && r.days >= 7 && metrics.observations >= 3
      ? "HIGH"
      : r && !metrics.stale
        ? "MEDIUM"
        : "LOW";

  const forecast7d = velocity === null ? null : Math.ceil(velocity * 7);
  const forecast14d = velocity === null ? null : Math.ceil(velocity * 14);
  const forecast30d = velocity === null ? null : Math.ceil(velocity * 30);
  const spread = !r ? 0.35 : r.days >= 30 ? 0.12 : r.days >= 14 ? 0.2 : r.days >= 7 ? 0.28 : 0.42;
  const forecast7dLow = forecast7d === null ? null : Math.max(0, Math.floor(forecast7d * (1 - spread)));
  const forecast7dHigh = forecast7d === null ? null : Math.ceil(forecast7d * (1 + spread));
  const forecastConfidence: ConfidenceLevel =
    velocity === null
      ? "NONE"
      : r && !metrics.stale && r.days >= 14
        ? "HIGH"
        : r && !metrics.stale && r.days >= 7
          ? "MEDIUM"
          : "LOW";

  const status = expired
    ? "Expiry hold"
    : metrics.stale
      ? "Stale"
      : metrics.status === "UNKNOWN"
        ? "Unknown"
        : metrics.status === "DELISTED"
          ? "Delisted"
          : metrics.status === "NON_SERVICEABLE"
            ? "Non-serviceable"
            : available === 0
              ? "Out of stock"
              : dead
                ? "Dead stock"
                : shelfRisk
                  ? "Shelf risk"
                  : metrics.status === "LOW_STOCK" || (cover !== null && cover <= 2)
                    ? "Low stock"
                    : need
                      ? "Reorder"
                      : excess
                        ? "Excess"
                        : "Available";
  return {
    sku,
    status,
    available: expired ? null : available,
    physical: r ? r.physical : null,
    reserved: r ? r.reserved : null,
    blocked: r ? r.blocked : null,
    inbound: r ? r.inbound : null,
    requested: r ? r.requested : null,
    filled: r ? r.filled : null,
    salesWindowDays,
    velocity,
    cover: expired ? null : cover,
    coverWithInbound: expired ? null : coverWithInbound,
    daysToExpiry,
    expiryStatus,
    shelfRisk,
    dead,
    targetDays,
    target,
    need,
    excess,
    forecast: forecast7d,
    forecast7dLow,
    forecast7dHigh,
    forecast14d,
    forecast30d,
    forecastConfidence,
    confidence,
    uncertaintyReasons,
    fill: r && r.requested ? (100 * r.filled) / r.requested : null,
    lastReport: detail,
    reportCurrent: !!r && known && !metrics.stale,
    observed: metrics.observed,
    source: metrics.source,
    episodes: metrics.episodes,
    oos: metrics.oos,
    covered: metrics.covered,
    observations: metrics.observations,
    availability: metrics.covered ? 100 * (1 - metrics.oos / metrics.covered) : null,
    history: history
      .slice(-100)
      .reverse()
      .map((x) => ({ at: x.at, status: x.status, qty: x.qty, source: x.source, stock: x.stock })),
  };
}
export function storeReport(
  events: OperationsEvent[],
  runs: FeedRun[],
  monitors: PinCodeMonitorRecord[],
  stocks: DarkStoreStockRecord[],
  now = Date.now(),
  minutes = 0,
) {
  const { profiles, revision } = setupStore(events);
  const groups = new Map<string, Group>();
  function group(platform: QCommPlatform, store: string, city = "") {
    const id = storeKey(platform, store);
    if (!groups.has(id))
      groups.set(id, {
        store: store.toUpperCase(),
        platform,
        city,
        inferred: new Set(),
        lines: new Map(),
        history: [],
      });
    const g = groups.get(id)!;
    if (!g.city) g.city = city;
    return g;
  }
  function add(g: Group, code: string, r?: ReadingWithStock) {
    const sku = code.toUpperCase();
    if (!g.lines.has(sku)) g.lines.set(sku, []);
    if (r && Number.isFinite(r.at) && r.at <= now) g.lines.get(sku)!.push(r);
  }
  const ttl = (minutes || 1440) * 60000;
  const refs = new Map<string, Group>();
  for (const m of monitors) {
    const g = group(m.platform, m.darkStoreCode, m.city);
    refs.set(m.id, g);
    g.inferred.add(m.pinCode);
    add(
      g,
      m.internalSku,
      m.lastCheckedAt && m.observationSource && m.lastStatus
        ? {
            at: Date.parse(m.lastCheckedAt),
            status: m.lastStatus,
            qty: m.lastOnHandEstimate,
            source: m.observationSource,
            ttl,
          }
        : undefined,
    );
  }
  for (const { payload: p, createdAt, actor } of events) {
    if (p.kind === "stock") {
      const g = refs.get(p.monitor);
      if (g)
        add(g, p.sku, { at: Date.parse(p.at), status: p.status, qty: p.qty, source: p.source, ttl });
    }
    if (p.kind === "storeProfile") {
      const v = p.value;
      group(v.platform, v.store, v.city).history.push({
        at: createdAt,
        active: v.active,
        verified: v.verified,
        pins: v.pins,
        capacity: v.capacity,
        city: v.city,
        actor,
        evidence: v.evidence,
      });
    }
    if (p.kind === "storeReport")
      for (const r of p.rows) {
        const qty = r.physical - r.reserved - r.blocked;
        add(group(r.platform, r.store), r.sku, {
          at: Date.parse(r.observed),
          status: qty ? "IN_STOCK" : "OOS",
          qty,
          stock: r,
          source: p.evidence,
          ttl: day,
        });
      }
  }
  for (const run of effectiveRuns(runs))
    if (run.payload.status === "Success")
      for (const l of run.payload.lines) {
        if (!l.sku || !l.store) continue;
        const g = group(run.platform, l.store);
        if (l.pin) g.inferred.add(l.pin);
        if (l.status !== "UNKNOWN" || l.pin)
          add(g, l.sku, {
            at: Date.parse(l.observed),
            qty: l.qty,
            status: l.status,
            source: l.revisionId ? "Seller correction · " + l.revisionId : run.source + " · " + run.id,
            ttl: l.pin ? ttl : day,
          });
      }
  for (const s of stocks) {
    if (!s.observationSource) continue;
    const g = group(s.platform, s.darkStoreCode, s.city);
    if (
      g.lines
        .get(s.internalSku.toUpperCase())
        ?.some((r) => r.at === Date.parse(s.lastSyncedAt) && r.qty === s.onHandUnits)
    )
      continue;
    add(g, s.internalSku, {
      at: Date.parse(s.lastSyncedAt),
      qty: s.onHandUnits,
      velocity: s.dailyRunRate,
      status: s.onHandUnits ? "IN_STOCK" : "OOS",
      ttl: day,
      source: s.observationSource,
    });
  }
  const stores = [...groups.entries()].map(([id, g]) => {
    const p = profiles.get(id);
    const reopening = g.history.filter((h, i) => h.active && g.history[i - 1]?.active === false).at(-1);
    const lines = [...g.lines.entries()].map(([sku, history]) =>
      assess(sku, history, now, p, reopening ? Date.parse(reopening.at) : 0),
    );
    const reports = lines.flatMap((l) => (l.reportCurrent && l.lastReport ? [l.lastReport] : []));
    const physical = reports.reduce((n, r) => n + r.physical, 0),
      reserved = reports.reduce((n, r) => n + r.reserved, 0),
      blocked = reports.reduce((n, r) => n + r.blocked, 0),
      inbound = reports.reduce((n, r) => n + r.inbound, 0);
    const requested = reports.reduce((n, r) => n + r.requested, 0),
      filled = reports.reduce((n, r) => n + r.filled, 0);
    const covered = lines.reduce((n, l) => n + l.covered, 0),
      out = lines.reduce((n, l) => n + l.oos, 0);
    const availableTotal = lines.reduce((n, l) => n + (l.available ?? 0), 0);
    const excessUnits = lines.reduce((n, l) => n + (l.excess ?? 0), 0);
    const deadSkuCount = lines.filter((l) => l.dead).length;
    const shelfRiskSkuCount = lines.filter((l) => l.shelfRisk).length;
    const expiredSkuCount = lines.filter((l) => l.expiryStatus === "EXPIRED").length;
    const stockoutEpisodesTotal = lines.reduce((n, l) => n + l.episodes, 0);
    const recurring = lines.filter((l) => l.episodes >= 2).length;
    const availability = covered ? 100 * (1 - out / covered) : null;
    const fill = requested ? (100 * filled) / requested : null;
    const utilizationPct =
      p && p.capacity > 0 && reports.length > 0
        ? Math.round(((physical + inbound) / p.capacity) * 1000) / 10
        : null;
    const overCapacityBy = p ? Math.max(0, physical + inbound - p.capacity) : 0;

    // Lifecycle transitions (chronological g.history before reverse)
    const chrono = [...g.history];
    const openedAt = chrono.find((h) => h.active)?.at ?? null;
    let closedAt: string | null = null;
    let lastLifecycleAction: "OPENED" | "REOPENED" | "CLOSED" | "UPDATED" | "INFERRED" = chrono.length
      ? "OPENED"
      : "INFERRED";
    for (let i = 0; i < chrono.length; i += 1) {
      const cur = chrono[i];
      const prev = i > 0 ? chrono[i - 1] : undefined;
      if (!cur.active) {
        closedAt = cur.at;
        lastLifecycleAction = "CLOSED";
      } else if (prev && !prev.active) {
        closedAt = null;
        lastLifecycleAction = "REOPENED";
      } else if (i === 0) {
        lastLifecycleAction = "OPENED";
      } else {
        lastLifecycleAction = "UPDATED";
      }
    }

    const inferredPins = [...g.inferred].filter((pin) => !p?.pins.includes(pin));
    const uncertaintyReasons: string[] = [];
    if (!p) uncertaintyReasons.push("Store inferred from feed (unregistered)");
    else if (!p.verified) uncertaintyReasons.push("Store identity & PINs not yet verified");
    if (inferredPins.length > 0)
      uncertaintyReasons.push(
        `${inferredPins.length} inferred PIN mapping${inferredPins.length === 1 ? "" : "s"} pending verification`,
      );
    if (lines.length === 0) uncertaintyReasons.push("No SKU availability readings yet");
    else if (reports.length < lines.length)
      uncertaintyReasons.push(
        `${lines.length - reports.length} of ${lines.length} SKU${lines.length === 1 ? "" : "s"} missing fresh 24h stock report`,
      );
    if (lines.some((l) => l.expiryStatus === "UNKNOWN" && (l.available ?? 0) > 0))
      uncertaintyReasons.push("Some active SKUs are missing earliest expiry date");
    const enoughHistory = lines.length > 0 && lines.every((l) => l.observations >= 3);
    if (!enoughHistory) uncertaintyReasons.push("Limited 30d observation sample");

    const confidence: ConfidenceLevel =
      lines.length === 0 && !p
        ? "NONE"
        : p?.verified &&
            p.active &&
            lines.length > 0 &&
            reports.length === lines.length &&
            inferredPins.length === 0 &&
            enoughHistory
          ? "HIGH"
          : p?.verified || reports.length > 0
            ? "MEDIUM"
            : "LOW";

    // Composite store performance score (0–100) only when sufficient real data exists
    let performanceScore: number | null = null;
    if (availability !== null || fill !== null) {
      let weightedSum = 0;
      let totalWeight = 0;
      if (availability !== null) {
        weightedSum += availability * 0.45;
        totalWeight += 0.45;
      }
      if (fill !== null) {
        weightedSum += fill * 0.3;
        totalWeight += 0.3;
      }
      const oosPenaltyScore = Math.max(
        0,
        100 - recurring * 20 - Math.max(0, stockoutEpisodesTotal - 1) * 5,
      );
      weightedSum += oosPenaltyScore * 0.15;
      totalWeight += 0.15;
      const healthPenaltyScore = Math.max(
        0,
        100 - shelfRiskSkuCount * 15 - deadSkuCount * 15 - expiredSkuCount * 30,
      );
      weightedSum += healthPenaltyScore * 0.1;
      totalWeight += 0.1;
      performanceScore = totalWeight > 0 ? Math.round((weightedSum / totalWeight) * 10) / 10 : null;
    }
    const performanceTier: PerformanceTier =
      performanceScore === null
        ? "INSUFFICIENT_DATA"
        : performanceScore >= 85
          ? "TOP"
          : performanceScore >= 70
            ? "HEALTHY"
            : performanceScore >= 50
              ? "WATCH"
              : "CRITICAL";

    return {
      id,
      platform: g.platform,
      store: g.store,
      city: p?.city || g.city,
      profile: p,
      history: g.history.reverse(),
      inferred: inferredPins,
      lines,
      availability,
      fill,
      requestedTotal: requested,
      filledTotal: filled,
      physical,
      reserved,
      blocked,
      availableTotal,
      inbound,
      excessUnits,
      deadSkuCount,
      shelfRiskSkuCount,
      expiredSkuCount,
      utilizationPct,
      overCapacityBy,
      reported: reports.length,
      room:
        p && reports.length === lines.length && lines.length
          ? Math.max(0, p.capacity - physical - inbound)
          : null,
      forecast: reports.length
        ? reports.reduce((n, r) => n + Math.ceil((7 * r.sold) / r.days), 0)
        : null,
      forecast14d: reports.length
        ? reports.reduce((n, r) => n + Math.ceil((14 * r.sold) / r.days), 0)
        : null,
      forecast30d: reports.length
        ? reports.reduce((n, r) => n + Math.ceil((30 * r.sold) / r.days), 0)
        : null,
      recurring,
      stockoutEpisodesTotal,
      openedAt,
      closedAt,
      lastLifecycleAction,
      confidence,
      uncertaintyReasons,
      performanceScore,
      performanceTier,
    };
  });

  const alloc = allocation(stores);
  const imbalances = buildImbalances(stores, alloc.priorities);
  const pinCoverage = buildPinCoverage(stores);
  const performance = buildPerformanceSummary(stores);

  const openStores = stores.filter((s) => s.profile?.active !== false);
  const allOpenLines = openStores.flatMap((s) => s.lines);
  const availVals = openStores.flatMap((s) => (s.availability === null ? [] : [s.availability]));
  const fillVals = openStores.flatMap((s) => (s.fill === null ? [] : [s.fill]));

  const summary = {
    totalStores: stores.length,
    openVerifiedStores: openStores.filter((s) => s.profile?.verified).length,
    unverifiedStores: openStores.filter((s) => s.profile && !s.profile.verified).length,
    inferredStores: openStores.filter((s) => !s.profile).length,
    closedStores: stores.filter((s) => s.profile?.active === false).length,
    verifiedPinCount: pinCoverage.filter((p) => p.verifiedCount > 0).length,
    inferredPinCount: pinCoverage.filter((p) => p.verifiedCount === 0 && p.inferredCount > 0).length,
    overlapPinCount: pinCoverage.filter((p) => p.isManyToMany).length,
    totalSkusTracked: allOpenLines.length,
    totalPhysicalUnits: openStores.reduce((n, s) => n + s.physical, 0),
    totalAvailableUnits: openStores.reduce((n, s) => n + s.availableTotal, 0),
    totalReservedUnits: openStores.reduce((n, s) => n + s.reserved, 0),
    totalBlockedUnits: openStores.reduce((n, s) => n + s.blocked, 0),
    totalInboundUnits: openStores.reduce((n, s) => n + s.inbound, 0),
    oosCount: allOpenLines.filter((l) => l.status === "Out of stock").length,
    lowStockCount: allOpenLines.filter((l) => l.status === "Low stock").length,
    shelfRiskCount: allOpenLines.filter((l) => l.shelfRisk).length,
    expiredCount: allOpenLines.filter((l) => l.expiryStatus === "EXPIRED").length,
    deadStockCount: allOpenLines.filter((l) => l.dead).length,
    excessUnits: openStores.reduce((n, s) => n + s.excessUnits, 0),
    transferableUnits: alloc.priorities.reduce((n, p) => n + p.allowed - p.buy, 0),
    buyUnits: alloc.priorities.reduce((n, p) => n + p.buy, 0),
    heldUnits: alloc.priorities.reduce((n, p) => n + p.held, 0),
    imbalanceCount: imbalances.length,
    avgAvailability: availVals.length
      ? Math.round((availVals.reduce((a, b) => a + b, 0) / availVals.length) * 10) / 10
      : null,
    avgFillRate: fillVals.length
      ? Math.round((fillVals.reduce((a, b) => a + b, 0) / fillVals.length) * 10) / 10
      : null,
  };

  return { stores, revision, template, ...alloc, imbalances, pinCoverage, performance, summary };
}

type StoreRow = ReturnType<typeof storeReport>["stores"][number];

function buildPinCoverage(
  stores: Array<{
    id: string;
    platform: QCommPlatform;
    store: string;
    city: string;
    profile?: Profile;
    inferred: string[];
    availability: number | null;
  }>,
) {
  let pinDir: Record<string, [string, string, string, number | null, number | null, string[]]> = {};
  try {
    pinDir = directory();
  } catch {
    pinDir = {};
  }
  const map = new Map<
    string,
    {
      pin: string;
      state: string;
      district: string;
      area: string;
      lat: number | null;
      lng: number | null;
      stores: Array<{
        id: string;
        platform: QCommPlatform;
        store: string;
        city: string;
        mappingStatus: "VERIFIED" | "DECLARED" | "INFERRED";
        active: boolean;
        availability: number | null;
      }>;
    }
  >();

  const ensure = (pin: string) => {
    let entry = map.get(pin);
    if (!entry) {
      const meta = pinDir[pin];
      entry = {
        pin,
        state: meta?.[0] ?? "",
        district: meta?.[1] ?? "",
        area: meta?.[2] ?? "",
        lat: meta?.[3] ?? null,
        lng: meta?.[4] ?? null,
        stores: [],
      };
      map.set(pin, entry);
    }
    return entry;
  };

  for (const s of stores) {
    const active = s.profile?.active !== false;
    if (s.profile) {
      for (const pin of s.profile.pins) {
        ensure(pin).stores.push({
          id: s.id,
          platform: s.platform,
          store: s.store,
          city: s.city,
          mappingStatus: s.profile.verified ? "VERIFIED" : "DECLARED",
          active,
          availability: s.availability,
        });
      }
    }
    for (const pin of s.inferred) {
      ensure(pin).stores.push({
        id: s.id,
        platform: s.platform,
        store: s.store,
        city: s.city,
        mappingStatus: "INFERRED",
        active,
        availability: s.availability,
      });
    }
  }

  return [...map.values()]
    .map((entry) => {
      const verifiedCount = entry.stores.filter(
        (x) => x.mappingStatus === "VERIFIED" && x.active,
      ).length;
      const declaredCount = entry.stores.filter(
        (x) => x.mappingStatus === "DECLARED" && x.active,
      ).length;
      const inferredCount = entry.stores.filter(
        (x) => x.mappingStatus === "INFERRED" && x.active,
      ).length;
      return {
        ...entry,
        totalStores: entry.stores.length,
        verifiedCount,
        declaredCount,
        inferredCount,
        isManyToMany: entry.stores.filter((x) => x.active).length >= 2,
        hasUncertainty: verifiedCount === 0 || inferredCount > 0,
      };
    })
    .sort(
      (a, b) =>
        b.totalStores - a.totalStores ||
        Number(b.hasUncertainty) - Number(a.hasUncertainty) ||
        a.pin.localeCompare(b.pin),
    );
}

function buildPerformanceSummary(
  stores: Array<{
    id: string;
    platform: QCommPlatform;
    store: string;
    city: string;
    profile?: Profile;
    availability: number | null;
    fill: number | null;
    recurring: number;
    stockoutEpisodesTotal: number;
    performanceScore: number | null;
    performanceTier: PerformanceTier;
    confidence: ConfidenceLevel;
  }>,
) {
  const open = stores.filter((s) => s.profile?.active !== false);
  const scored = open.filter((s) => s.performanceScore !== null);
  const slim = (s: (typeof open)[number]) => ({
    id: s.id,
    platform: s.platform,
    store: s.store,
    city: s.city,
    score: s.performanceScore,
    tier: s.performanceTier,
    availability: s.availability,
    fill: s.fill,
    recurring: s.recurring,
    stockoutEpisodesTotal: s.stockoutEpisodesTotal,
    confidence: s.confidence,
  });
  const bestStores = [...scored]
    .sort((a, b) => (b.performanceScore ?? 0) - (a.performanceScore ?? 0) || a.id.localeCompare(b.id))
    .slice(0, 5)
    .map(slim);
  const worstStores = [...scored]
    .sort(
      (a, b) => (a.performanceScore ?? 100) - (b.performanceScore ?? 100) || a.id.localeCompare(b.id),
    )
    .slice(0, 5)
    .map(slim);
  const repeatedStockouts = open
    .filter((s) => s.recurring > 0 || s.stockoutEpisodesTotal >= 2)
    .sort(
      (a, b) =>
        b.recurring - a.recurring ||
        b.stockoutEpisodesTotal - a.stockoutEpisodesTotal ||
        a.id.localeCompare(b.id),
    )
    .map(slim);
  return {
    bestStores,
    worstStores,
    repeatedStockouts,
    insufficientDataStores: open.length - scored.length,
  };
}

function buildImbalances(stores: Candidate[], priorities: ReturnType<typeof allocation>["priorities"]) {
  const allocated = new Map<string, number>();
  for (const p of priorities) {
    const key = JSON.stringify([p.platform, p.city.trim().toUpperCase(), p.sku]);
    allocated.set(key, (allocated.get(key) ?? 0) + p.allowed - p.buy);
  }
  const groups = new Map<
    string,
    {
      platform: QCommPlatform;
      city: string;
      sku: string;
      deficitStores: Array<{
        id: string;
        store: string;
        available: number | null;
        need: number;
        cover: number | null;
      }>;
      surplusStores: Array<{
        id: string;
        store: string;
        available: number | null;
        excess: number;
        daysToExpiry: number | null;
      }>;
    }
  >();

  for (const s of stores) {
    const p = s.profile;
    if (!p?.active || !p.verified) continue;
    for (const l of s.lines) {
      const k = JSON.stringify([p.platform, p.city.trim().toUpperCase(), l.sku]);
      if (
        (l.need ?? 0) > 0 ||
        ((l.excess ?? 0) > 0 && !l.shelfRisk && (l.daysToExpiry ?? 0) > l.targetDays)
      ) {
        if (!groups.has(k)) {
          groups.set(k, {
            platform: p.platform,
            city: p.city,
            sku: l.sku,
            deficitStores: [],
            surplusStores: [],
          });
        }
        const g = groups.get(k)!;
        const shortCode = s.id.split("/")[1] || s.id;
        if ((l.need ?? 0) > 0) {
          g.deficitStores.push({
            id: s.id,
            store: shortCode,
            available: l.available,
            need: l.need!,
            cover: l.cover,
          });
        }
        if ((l.excess ?? 0) > 0 && !l.shelfRisk && (l.daysToExpiry ?? 0) > l.targetDays) {
          g.surplusStores.push({
            id: s.id,
            store: shortCode,
            available: l.available,
            excess: l.excess!,
            daysToExpiry: l.daysToExpiry,
          });
        }
      }
    }
  }

  return [...groups.entries()]
    .filter(([, g]) => g.deficitStores.length > 0 && g.surplusStores.length > 0)
    .map(([key, g]) => {
      const totalExcess = g.surplusStores.reduce((n, x) => n + x.excess, 0);
      const totalShortfall = g.deficitStores.reduce((n, x) => n + x.need, 0);
      return {
        key,
        platform: g.platform,
        city: g.city,
        sku: g.sku,
        totalExcess,
        totalShortfall,
        transferableUnits: allocated.get(key) ?? 0,
        deficitStores: g.deficitStores.sort((a, b) => (a.cover ?? Infinity) - (b.cover ?? Infinity)),
        surplusStores: g.surplusStores.sort((a, b) => (a.daysToExpiry ?? 0) - (b.daysToExpiry ?? 0)),
      };
    })
    .sort((a, b) => b.transferableUnits - a.transferableUnits || b.totalShortfall - a.totalShortfall);
}

type Assessed = ReturnType<typeof assess>;
type Candidate = { id: string; profile?: Profile; room: number | null; lines: Assessed[] };
function allocation(stores: Candidate[]) {
  const room = new Map(stores.map((s) => [s.id, s.room ?? 0]));
  const donors = new Map<
    string,
    { store: string; left: number; expiry: number; initialExcess: number }[]
  >();
  const needs: { id: string; profile: Profile; line: Assessed; room: number | null }[] = [];
  const key = (p: Profile, sku: string) =>
    JSON.stringify([p.platform, p.city.trim().toUpperCase(), sku]);
  for (const s of stores) {
    const p = s.profile;
    if (!p?.active || !p.verified) continue;
    for (const l of s.lines) {
      if (l.need) needs.push({ id: s.id, profile: p, line: l, room: s.room });
      if (!l.excess || l.shelfRisk || !l.daysToExpiry || l.daysToExpiry <= l.targetDays) continue;
      const k = key(p, l.sku);
      if (!donors.has(k)) donors.set(k, []);
      donors.get(k)!.push({
        store: s.id,
        left: l.excess,
        expiry: l.daysToExpiry,
        initialExcess: l.excess,
      });
    }
  }
  for (const list of donors.values())
    list.sort((a, b) => a.expiry - b.expiry || a.store.localeCompare(b.store));
  needs.sort(
    (a, b) =>
      (a.line.cover ?? Infinity) - (b.line.cover ?? Infinity) ||
      (b.line.need || 0) - (a.line.need || 0) ||
      a.id.localeCompare(b.id) ||
      a.line.sku.localeCompare(b.line.sku),
  );
  const priorities = needs.map(({ id, profile: p, line: l, room: capacity }) => {
    const needed = l.need!,
      allowed = Math.min(needed, room.get(id)!);
    room.set(id, room.get(id)! - allowed);
    let buy = allowed;
    const transfers: { from: string; qty: number }[] = [];
    const donorDetails: Array<{
      from: string;
      qty: number;
      donorExpiryDays: number;
      donorExcessBefore: number;
      donorExcessAfter: number;
      safeToMove: boolean;
    }> = [];
    for (const donor of donors.get(key(p, l.sku)) || []) {
      if (!buy) break;
      if (donor.store === id || !donor.left || donor.expiry <= l.targetDays + p.leadDays) continue;
      const qty = Math.min(buy, donor.left);
      const before = donor.left;
      transfers.push({ from: donor.store, qty });
      donorDetails.push({
        from: donor.store,
        qty,
        donorExpiryDays: donor.expiry,
        donorExcessBefore: before,
        donorExcessAfter: before - qty,
        safeToMove: donor.expiry > l.targetDays + p.leadDays,
      });
      buy -= qty;
      donor.left -= qty;
    }
    const coverVal = l.cover;
    const priorityLevel: PriorityLevel =
      l.available === 0 || (coverVal !== null && coverVal <= 1)
        ? "CRITICAL"
        : (coverVal !== null && coverVal <= 3) || l.episodes >= 2
          ? "HIGH"
          : coverVal !== null && coverVal <= 7
            ? "MEDIUM"
            : "LOW";
    const urgencyScore = Math.min(
      100,
      Math.round(
        (l.available === 0 ? 55 : coverVal !== null ? Math.max(0, 45 - coverVal * 4) : 20) +
          Math.min(25, needed / 4) +
          Math.min(20, l.episodes * 7),
      ),
    );
    const priorityReason =
      l.available === 0
        ? `Out of stock (${l.episodes} recent episode${l.episodes === 1 ? "" : "s"})`
        : coverVal !== null && coverVal <= p.leadDays
          ? `Cover (${coverVal.toFixed(1)}d) is below lead time (${p.leadDays}d)`
          : l.episodes >= 2
            ? `Repeat stockout location (${l.episodes} outages)`
            : `Below ${l.targetDays}d target buffer`;
    return {
      id,
      platform: p.platform,
      city: p.city,
      sku: l.sku,
      cover: l.cover,
      target: l.target,
      needed,
      allowed,
      held: needed - allowed,
      incomplete: capacity === null,
      transfers,
      donorDetails,
      buy,
      priorityLevel,
      urgencyScore,
      priorityReason,
      confidence: l.confidence,
    };
  });
  return { priorities };
}

export function buildStoreExportCsv(
  report: ReturnType<typeof storeReport>,
  type: "network" | "inventory" | "transfers",
): { fileName: string; csv: string } {
  const line = toSafeCsvRow;
  if (type === "transfers") {
    const rows = [
      line([
        "Priority",
        "Urgency Score",
        "Destination Store",
        "Platform",
        "City",
        "SKU",
        "Cover (Days)",
        "Target Units",
        "Shortfall",
        "Allowed (Capacity)",
        "Transfer From",
        "Transfer Qty",
        "Donor Expiry (Days)",
        "Buy Qty",
        "Held Qty",
        "Confidence",
        "Reason",
      ]),
    ];
    for (const p of report.priorities) {
      // One row per donor. Destination totals appear once so a CSV sum stays accurate.
      const donors = p.donorDetails.length ? p.donorDetails : [null];
      donors.forEach((d, index) => {
        rows.push(
          line([
            p.priorityLevel,
            p.urgencyScore,
            p.id,
            p.platform,
            p.city,
            p.sku,
            p.cover === null ? "" : p.cover.toFixed(1),
            index ? "" : (p.target ?? ""),
            index ? "" : p.needed,
            index ? "" : p.allowed,
            d?.from ?? "",
            d?.qty ?? 0,
            d?.donorExpiryDays ?? "",
            index ? "" : p.buy,
            index ? "" : p.held,
            p.confidence,
            p.priorityReason,
          ]),
        );
      });
    }
    return { fileName: "PulseShelf_DarkStore_Transfers.csv", csv: rows.join("\n") };
  }

  if (type === "inventory") {
    const rows = [
      line([
        "Store ID",
        "Platform",
        "Store Code",
        "City",
        "SKU",
        "Status",
        "Available",
        "Physical",
        "Reserved",
        "Blocked",
        "In-Transit",
        "Daily Velocity",
        "Cover (Days)",
        "Cover + Inbound (Days)",
        "7d Forecast",
        "14d Forecast",
        "30d Forecast",
        "Days To Expiry",
        "Expiry Status",
        "Excess Units",
        "Need Units",
        "Dead Stock",
        "Fill Rate %",
        "30d Availability %",
        "OOS Episodes",
        "Confidence",
        "Uncertainty Reasons",
      ]),
    ];
    for (const s of report.stores) {
      for (const l of s.lines) {
        rows.push(
          line([
            s.id,
            s.platform,
            s.store,
            s.city,
            l.sku,
            l.status,
            l.available ?? "",
            l.physical ?? "",
            l.reserved ?? "",
            l.blocked ?? "",
            l.inbound ?? "",
            l.velocity === null ? "" : l.velocity.toFixed(2),
            l.cover === null ? "" : l.cover.toFixed(1),
            l.coverWithInbound === null ? "" : l.coverWithInbound.toFixed(1),
            l.forecast ?? "",
            l.forecast14d ?? "",
            l.forecast30d ?? "",
            l.daysToExpiry ?? "",
            l.expiryStatus,
            l.excess ?? "",
            l.need ?? "",
            l.dead ? "YES" : "NO",
            l.fill === null ? "" : l.fill.toFixed(1),
            l.availability === null ? "" : l.availability.toFixed(1),
            l.episodes,
            l.confidence,
            l.uncertaintyReasons.join(" | "),
          ]),
        );
      }
    }
    return { fileName: "PulseShelf_DarkStore_Inventory.csv", csv: rows.join("\n") };
  }

  const rows = [
    line([
      "Store ID",
      "Platform",
      "Store Code",
      "City",
      "Lifecycle",
      "Verified",
      "Performance Score",
      "Performance Tier",
      "Availability %",
      "Fill Rate %",
      "Verified PINs",
      "Inferred PINs",
      "SKUs Tracked",
      "Fresh Reports",
      "Capacity Units",
      "Utilization %",
      "Physical Units",
      "Reserved Units",
      "Blocked Units",
      "Available Units",
      "Inbound Units",
      "Free Room",
      "Excess Units",
      "7d Forecast",
      "Recurring OOS SKUs",
      "Confidence",
      "Uncertainty Reasons",
    ]),
  ];
  for (const s of report.stores as StoreRow[]) {
    rows.push(
      line([
        s.id,
        s.platform,
        s.store,
        s.city,
        s.lastLifecycleAction,
        s.profile?.verified ? "YES" : "NO",
        s.performanceScore ?? "",
        s.performanceTier,
        s.availability === null ? "" : s.availability.toFixed(1),
        s.fill === null ? "" : s.fill.toFixed(1),
        s.profile?.pins.length ?? 0,
        s.inferred.length,
        s.lines.length,
        s.reported,
        s.profile?.capacity ?? "",
        s.utilizationPct ?? "",
        s.physical,
        s.reserved,
        s.blocked,
        s.availableTotal,
        s.inbound,
        s.room ?? "",
        s.excessUnits,
        s.forecast ?? "",
        s.recurring,
        s.confidence,
        s.uncertaintyReasons.join(" | "),
      ]),
    );
  }
  return { fileName: "PulseShelf_DarkStore_Network.csv", csv: rows.join("\n") };
}

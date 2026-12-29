import { safe } from "../../common/finance";
import type { PricingDashboard } from "./price-intelligence";
import type { ShelfCell } from "./digital-shelf";
import type { GrowthAdPerformanceRecord } from "../../database/database.types";
import { ist } from "../growth-ads/ad-insights";

const day = 86400000;
const id = (...xs: string[]) => JSON.stringify(xs);
const norm = (x: string) => x.trim().toUpperCase();
type Interval = {
  start: number;
  end: number;
  dailyPaisa: number;
  basis?: string;
  factor?: number;
  samples?: number;
  radiusPaisa?: number;
};
type Site = {
  platform: string;
  sku: string;
  pin: string;
  store: string;
  city?: string;
  oos: number;
  intervals: Interval[];
  latestRestock?: number;
  status?: string;
};
type Segment = Interval & { site: Site };
type LossRow = {
  platform: string;
  sku: string;
  store: string;
  city: string;
  pins: string[];
  date: string;
  durationMs: number;
  value: number;
  restoredDaily: number | null;
  basis: string;
  samples: number;
  factor: number;
  radiusPaisa: number | null;
  allocation: Record<string, number>;
};
// A store may serve multiple PINs. Integrate the maximum concurrent rate once.
// Round the cumulative total, allocating any rounding residue to the current row.
export function lossLedger(sites: Site[]) {
  const groups = new Map<string, Segment[]>();
  let missing = 0;
  for (const site of sites) {
    if (site.oos && !site.intervals.length) missing++;
    if (!site.intervals.length) continue;
    const key = id(site.platform, site.store ? "store" : "pin", site.store || site.pin, site.sku);
    const list = groups.get(key) ?? [];
    for (const interval of site.intervals)
      if (interval.end > interval.start) list.push({ ...interval, site });
    if (list.length) groups.set(key, list);
  }
  const rows: LossRow[] = [];
  let numerator = 0n;
  const rounded = () => safe(Number((numerator + 43200000n) / 86400000n));
  for (const key of [...groups.keys()].sort()) {
    const events = groups
      .get(key)!
      .flatMap((item) => [
        { at: item.start, item, opening: true },
        { at: item.end, item, opening: false },
      ])
      .sort((a, b) => a.at - b.at);
    const active = new Set<Segment>();
    let t = events[0].at;
    const daily = new Map<string, LossRow>();
    for (const e of events) {
      if (t < e.at && active.size) {
        const best = [...active].reduce((a, b) => (a.dailyPaisa >= b.dailyPaisa ? a : b));
        const { city, sku, store, platform } = best.site;
        while (t < e.at) {
          const date = ist(t),
            until = Math.min(e.at, Date.parse(date) + day - 19800000);
          const row: LossRow = daily.get(date) ?? {
            platform,
            sku,
            store,
            city: city ?? "",
            pins: [],
            date,
            durationMs: 0,
            value: 0,
            restoredDaily: null,
            basis: best.basis ?? "Run rate",
            samples: best.samples ?? 0,
            factor: best.factor ?? 1,
            radiusPaisa: 0,
            allocation: {},
          };
          const before = rounded();
          numerator += BigInt(best.dailyPaisa) * BigInt(until - t);
          const value = rounded() - before;
          row.value += value;
          if (row.radiusPaisa !== null)
            row.radiusPaisa =
              best.radiusPaisa === undefined
                ? null
                : row.radiusPaisa + Math.ceil((best.radiusPaisa * (until - t)) / day);
          const locations = [...new Set([...active].map((a) => a.site.pin || "Unmapped"))].sort();
          // No per-PIN demand weights exist. Split only the overlapping segment and assign residual paise deterministically.
          locations.forEach((pin, i) => {
            row.allocation[pin] =
              (row.allocation[pin] ?? 0) +
              Math.floor(value / locations.length) +
              Number(i < value % locations.length);
          });
          row.durationMs += until - t;
          for (const a of active) if (!row.pins.includes(a.site.pin)) row.pins.push(a.site.pin);
          daily.set(date, row);
          t = until;
        }
      }
      t = e.at;
      if (e.opening) active.add(e.item);
      else active.delete(e.item);
    }
    const last = events.at(-1)!.item;
    const finalRow = [...daily.values()].at(-1);
    const recovered = events.some(
      (e) =>
        e.item.site.latestRestock === last.end &&
        ["IN_STOCK", "LOW_STOCK", "AT_RISK"].includes(e.item.site.status ?? ""),
    );
    if (finalRow && recovered && !events.some((e) => e.item.site.status === "OOS"))
      finalRow.restoredDaily = last.dailyPaisa;
    rows.push(...daily.values());
  }
  const allocated = new Map<string, { platform: string; pin: string; value: number }>();
  for (const row of rows)
    for (const [pin, value] of Object.entries(row.allocation)) {
      const k = id(row.platform, pin);
      const cell = allocated.get(k) ?? { platform: row.platform, pin, value: 0 };
      cell.value += value;
      allocated.set(k, cell);
    }
  return {
    summary: { value: groups.size ? rounded() : null, missing, priced: groups.size },
    rows,
    pins: [...allocated.values()].sort((a, b) => b.value - a.value),
  };
}
export function opportunities(
  pricing: PricingDashboard,
  rank: ShelfCell[],
  ads: GrowthAdPerformanceRecord[],
  sites: Site[],
  now: number,
) {
  const local = (r: PricingDashboard["listings"][number]) =>
    id(r.platform, norm(r.city), r.pin, r.linkedSku, r.unit);
  const confirmed = pricing.listings.filter(
    (r) => ["Current", "Out of stock"].includes(r.status) && r.stockVerified && r.pin,
  );
  const own = new Map(confirmed.filter((r) => r.own).map((r) => [local(r), r]));
  const cities = new Map<
    string,
    {
      city: string;
      platform: string;
      matched: number;
      cheaper: number;
      promos: number;
      openings: number;
      firstSeen: number;
    }
  >();
  const openings = [];
  const current = confirmed.filter((r) => !r.own);
  const coverage = new Map<string, Set<string>>();
  for (const r of confirmed.filter((r) => r.own)) {
    const key = id(r.platform, r.sku);
    const pins = coverage.get(key) ?? new Set<string>();
    pins.add(r.pin);
    coverage.set(key, pins);
  }
  const gaps = [];
  for (const rival of current) {
    const key = id(rival.platform, norm(rival.city));
    const city = cities.get(key) ?? {
      city: rival.city,
      platform: rival.platform,
      matched: 0,
      cheaper: 0,
      promos: 0,
      openings: 0,
      firstSeen: 0,
    };
    cities.set(key, city);
    if (rival.history.length === 1) city.firstSeen++;
    if (["Observed", "Continuing", "Started", "Changed"].includes(rival.promo)) city.promos++;
    if (!rival.linkedSku) continue;
    const product = own.get(local(rival));
    if (!product) {
      if (rival.status === "Current" && coverage.has(id(rival.platform, rival.linkedSku)))
        gaps.push({
          platform: rival.platform,
          city: rival.city,
          pin: rival.pin,
          sku: rival.linkedSku,
          brand: rival.brand,
        });
      continue;
    }
    if (product.status !== "Current") continue;
    if (rival.status === "Out of stock") {
      city.openings++;
      openings.push({
        platform: rival.platform,
        city: rival.city,
        pin: rival.pin,
        sku: product.sku,
        brand: rival.brand,
        competitor: rival.sku,
        at: rival.history[0]?.at,
        source: rival.history[0]?.source,
      });
    } else {
      city.matched++;
      if (product.unitPrice > rival.unitPrice) city.cheaper++;
    }
  }
  const search = rank
    .filter((r) => !r.stale && r.visible !== null && r.organicRank != null && r.organicRank > 3)
    .map((r) => ({
      platform: r.platform,
      city: r.city,
      pin: r.pinCode,
      sku: r.skuCode,
      keyword: r.keyword,
      organic: r.organicRank,
      sponsored: r.sponsoredRank,
      score: Math.min(
        100,
        Math.round((r.organicRank! - 3) * 5) +
          (r.sponsoredRank != null && r.sponsoredRank <= 3 ? 15 : 0),
      ),
      at: r.observedAt,
    }))
    .sort((a, b) => b.score - a.score);
  // Daily reports have no hourly or PIN attribution. Show overlapping spend as exposure only.
  const overlaps = new Set<string>();
  for (const s of sites)
    for (const i of s.intervals) {
      for (let t = i.start; t < i.end; t = Date.parse(ist(t)) + day - 19800000) {
        overlaps.add(id(s.platform, norm(s.city ?? ""), norm(s.sku), ist(t)));
      }
    }
  const spend = new Map<
    string,
    {
      platform: string;
      city: string;
      sku: string;
      campaign: string;
      exposed: number;
      latest: string;
    }
  >();
  for (const a of ads) {
    if (
      !a.skuCode ||
      !a.city ||
      !a.spendPaise ||
      !overlaps.has(id(a.platform, norm(a.city), norm(a.skuCode), a.date))
    )
      continue;
    const key = id(a.platform, a.city, a.skuCode, a.campaignName);
    const hit = spend.get(key) ?? {
      platform: a.platform,
      city: a.city,
      sku: a.skuCode,
      campaign: a.campaignName,
      exposed: 0,
      latest: a.date,
    };
    hit.exposed = safe(hit.exposed + a.spendPaise);
    if (a.date > hit.latest) hit.latest = a.date;
    spend.set(key, hit);
  }
  return {
    asOf: now,
    cities: [...cities.values()]
      .sort((a, b) => b.openings - a.openings || b.cheaper - a.cheaper)
      .slice(0, 100),
    openings: openings.slice(0, 100),
    gaps: gaps.slice(0, 100),
    search: search.slice(0, 100),
    spend: [...spend.values()].sort((a, b) => b.exposed - a.exposed).slice(0, 100),
  };
}

type Decision = {
  key: string;
  platform: string;
  area: string;
  title: string;
  detail: string;
  href: string;
  basis: string;
  impact: number | null;
  asOf: string;
  observed: boolean;
  status: string;
  priority: number;
  changes: {
    action: string;
    at: string;
    delta: number | null;
    after?: number;
    baseline: number | null;
    evidence?: string;
  }[];
};
// Beta(1,1) prior. Estimate the frequency of a lower reported impact for
// comparable actions, never a probability of incremental sales or a causal lift.
export function decisionReview(tasks: Decision[], end: number) {
  const areas = ["Ads", "Shelf", "Inventory", "Price"];
  const relevant = tasks.filter((t) => areas.includes(t.area));
  const stats = new Map<string, { n: number; improved: number; tested: number; error: number }>();
  const group = (t: Decision) => id(t.platform, t.area, t.basis);
  const results = relevant
    .flatMap((t) => {
      const last = t.changes.at(-1);
      if (
        last?.action !== "Resolve" ||
        !last.evidence ||
        last.delta == null ||
        !last.baseline ||
        last.after == null ||
        Date.parse(last.at) > end
      )
        return [];
      return [
        {
          key: t.key,
          scope: group(t),
          area: t.area,
          platform: t.platform,
          basis: t.basis,
          at: last.at,
          baseline: last.baseline,
          after: last.after,
          improved: last.delta > 0,
        },
      ];
    })
    .sort((a, b) => a.at.localeCompare(b.at));
  const history = results.map((r) => {
    const state = stats.get(r.scope) ?? { n: 0, improved: 0, tested: 0, error: 0 };
    const probability = state.n >= 5 ? (state.improved + 1) / (state.n + 2) : null;
    if (probability !== null) {
      state.tested++;
      state.error += (probability - Number(r.improved)) ** 2;
    }
    state.n++;
    if (r.improved) state.improved++;
    stats.set(r.scope, state);
    const { scope, ...record } = r;
    return { ...record, prior: state.n - 1, probability };
  });
  const recommendations = relevant
    .filter((t) => t.observed && ["Open", "New"].includes(t.status) && Date.parse(t.asOf) <= end)
    .map((t) => {
      const state = stats.get(group(t));
      const probability = state && state.n >= 5 ? (state.improved + 1) / (state.n + 2) : null;
      const { key, platform, title, area, detail, href, asOf, impact, basis, priority } = t;
      return {
        key,
        platform,
        title,
        area,
        detail,
        href,
        asOf,
        impact,
        basis,
        priority,
        probability,
        measured: state?.n ?? 0,
        improved: state?.improved ?? 0,
        tested: state?.tested ?? 0,
        brier: state?.tested ? state.error / state.tested : null,
        guidance:
          area === "Ads"
            ? "Check stock and margin before reallocating spend."
            : area === "Inventory"
              ? "Confirm free stock and inbound supply before ordering."
              : area === "Shelf"
                ? "Compare availability and organic position before raising a bid."
                : "Check pack parity and contribution before changing the offer.",
      };
    })
    .sort(
      (a, b) =>
        b.priority - a.priority ||
        (b.impact ?? 0) * (b.probability ?? 0.5) - (a.impact ?? 0) * (a.probability ?? 0.5) ||
        a.key.localeCompare(b.key),
    );
  const acted = relevant.filter((t) =>
    t.changes.some(
      (c) => Date.parse(c.at) <= end && ["Assign", "Resolve", "Dismiss"].includes(c.action),
    ),
  );
  return {
    decisions: acted.length,
    accepted: acted.filter((t) =>
      t.changes.some((c) => Date.parse(c.at) <= end && ["Assign", "Resolve"].includes(c.action)),
    ).length,
    measured: results.length,
    improved: results.filter((r) => r.improved).length,
    history: history.slice(-500),
    recommendations: recommendations.slice(0, 25),
  };
}

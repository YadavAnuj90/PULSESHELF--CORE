import Papa from "papaparse";
import { z } from "zod";
import { check, norm } from "../tax/finance";
import { platformSchema } from "../connectors/marketplace";
import type { OperationsEvent } from "./operations";
import type { QCommPlatform } from "../../database/database.types";

const day = 86400000,
  ist = 19800000;
const date = (ms: number) => new Date(ms + ist).toISOString().slice(0, 10);
const key = (platform: string, store: string, sku: string) =>
  JSON.stringify([platform, norm(store), norm(sku)]);
export const forecastHeader = "platform,store,sku,date,units,season_pct,promotion_pct";
export const forecastRequest = z
  .object({
    revision: z.number().int().nonnegative(),
    evidence: z.string().trim().min(3).max(180),
    csv: z.string().min(1).max(500000),
  })
  .strict();
const percent = z
  .string()
  .regex(/^-?\d{1,3}$/)
  .transform(Number)
  .pipe(z.number().min(-90).max(300));
const demand = z.object({
  platform: platformSchema,
  store: z.string().min(1).max(80).transform(norm),
  sku: z.string().min(1).max(100).transform(norm),
  date: z.string().date(),
  units: z.union([
    z.literal("").transform(() => null),
    z
      .string()
      .regex(/^\d{1,7}$/)
      .transform(Number),
  ]),
  season: percent,
  promo: percent,
});
export type DemandDay = z.infer<typeof demand>;
export type AvailabilityDemand = {
  kind: "availabilityDemand";
  rows: DemandDay[];
  evidence: string;
};
export function parseDemand(csv: string, now: number) {
  const { data, errors } = Papa.parse<string[]>(csv.trim().replace(/^\uFEFF/, ""), {
    delimiter: ",",
    skipEmptyLines: "greedy",
  });
  check(
    !errors.length &&
      data.shift()?.join(",") === forecastHeader &&
      data.length > 0 &&
      data.length <= 3000,
    "Use the demand template and 1–3,000 rows.",
  );
  const seen = new Set<string>();
  return data.map((line, i) => {
    const [platform, store, sku, at, units, season, promo] = line.map((s) => s.trim());
    const row = demand.safeParse({ platform, store, sku, date: at, units, season, promo });
    const prefix = "Row " + (i + 2) + " · ";
    check(
      line.length === 7 && row.success,
      prefix + "Check platform, SKU, store, date, whole units and percentages (-90 to 300).",
    );
    const r = row.data;
    check(
      r.date >= date(now - 90 * day) && r.date <= date(now + 120 * day),
      prefix + "Use the last 90 or next 120 days.",
    );
    check(
      r.date < date(now) ? r.units !== null : r.units === null,
      prefix +
        "Supply units for completed days only. Leave units blank for today and future dates.",
    );
    const k = key(platform, store, sku) + r.date;
    check(!seen.has(k), prefix + "Duplicate store, SKU and day.");
    seen.add(k);
    return r;
  });
}

type Point = {
  platform: QCommPlatform;
  store: string;
  sku: string;
  qty: number | null;
  rate: number;
  lead: number;
  safety: number;
  inbound: number;
  cap: number | null;
};
const ratio = (pct: number) => 1 + pct / 100;
const round = (n: number) => Math.round(n * 100) / 100;
const average = (ns: number[]) => ns.reduce((a, b) => a + b, 0) / ns.length;
export function demandIndex(events: OperationsEvent[], now: number) {
  const byStore = new Map<string, Map<string, DemandDay>>();
  const daily = new Map<string, Map<string, { at: number; units: number }>>();
  const today = date(now),
    earliest = date(now - 90 * day);
  let revision = 0;
  let lastImport: { at: string; evidence: string; count: number } | null = null;
  for (const { payload: p, createdAt } of events) {
    if (p.kind === "availabilityDemand") {
      revision++;
      lastImport = { at: createdAt, evidence: p.evidence, count: p.rows.length };
      for (const r of p.rows) {
        if (r.date < earliest) continue;
        const k = key(r.platform, r.store, r.sku);
        if (!byStore.has(k)) byStore.set(k, new Map());
        byStore.get(k)!.set(r.date, r);
      }
    }
    if (p.kind === "storeReport")
      for (const r of p.rows) {
        // Rolling multi-day totals cannot be apportioned to individual weekdays.
        const at = Date.parse(r.observed),
          d = date(at);
        if (r.days !== 1 || d >= today || d < earliest || at > now) continue;
        const k = key(r.platform, r.store, r.sku);
        if (!daily.has(k)) daily.set(k, new Map());
        const rows = daily.get(k)!;
        if ((rows.get(d)?.at ?? 0) < at) rows.set(d, { at, units: r.sold });
      }
  }
  const scheduled = [...byStore.values()].flatMap((rs) =>
    [...rs.values()].filter((r) => r.date >= today && (r.season || r.promo)),
  );
  const forecast = (p: Point) => {
    const k = key(p.platform, p.store, p.sku),
      calendar = byStore.get(k);
    const units = new Map<string, number>();
    for (const [d, r] of daily.get(k) ?? []) units.set(d, r.units);
    for (const r of calendar?.values() ?? [])
      if (r.date < today) {
        // Normalize past event days to avoid applying the uplift twice.
        const n = r.units ?? units.get(r.date);
        if (n != null) units.set(r.date, n / (ratio(r.season) * ratio(r.promo)));
      }
    const dates = [...units.keys()].sort();
    const last = dates.at(-1);
    const use = last && last >= date(now - 7 * day);
    const recent = use ? dates.slice(-28) : [];
    const base = recent.length
      ? average(recent.map((d) => units.get(d)!))
      : p.rate > 0
        ? p.rate
        : null;
    const weekdays = Array.from({ length: 7 }, (_, i) =>
      recent.filter((d) => new Date(d).getUTCDay() === i).map((d) => units.get(d)!),
    );
    const seasonal = weekdays.every((values) => values.length >= 2);
    const confidence = !recent.length
      ? base === null
        ? "Unavailable"
        : "Low"
      : seasonal && recent.length >= 21
        ? "High"
        : recent.length >= 7
          ? "Medium"
          : "Low";
    const start = Date.parse(today) - ist;
    const horizon = Math.max(7, Math.min(120, Math.ceil(p.lead + p.safety)));
    const dailyPlan = [];
    let required = 0,
      week = 0,
      cumulative = 0,
      empty: number | null = p.qty === 0 ? now : null;
    for (let i = 0; i <= 120; i++) {
      const t = start + i * day,
        d = date(t),
        dow = new Date(t + ist).getUTCDay();
      const special = calendar?.get(d);
      const normal = seasonal ? average(weekdays[dow]) : base;
      const factor = ratio(special?.season ?? 0) * ratio(special?.promo ?? 0);
      const amount = normal === null ? null : normal * factor;
      if (i < 14)
        dailyPlan.push({
          date: d,
          units: amount === null ? null : round(amount),
          weekend: dow === 0 || dow === 6,
          season: special?.season ?? 0,
          promo: special?.promo ?? 0,
        });
      if (amount === null) break;
      // The balance is a snapshot at evaluation. Only consume the remainder of today.
      const from = Math.max(t, now);
      const span = (end: number) => Math.max(0, Math.min(t + day, now + end * day) - from) / day;
      required += span(horizon) * amount;
      week += span(7) * amount;
      const segment = span(120) * amount;
      if (empty === null && p.qty !== null && amount > 0 && cumulative + segment >= p.qty - 1e-9)
        empty = Math.round(from + (Math.max(0, p.qty - cumulative) * day) / amount);
      cumulative += segment;
      if (i >= Math.max(13, horizon) && empty !== null) break;
    }
    const target = base === null ? null : Math.ceil(required - 1e-8);
    const need = target === null || p.qty === null ? null : Math.max(0, target - p.qty - p.inbound);
    const recommend = need === null ? null : p.cap === null ? need : Math.min(p.cap, need);
    return {
      model: seasonal
        ? "Weekday pattern"
        : recent.length
          ? "Recent mean"
          : base === null
            ? "No demand history"
            : "Run rate",
      confidence,
      observedDays: recent.length,
      lastSaleDay: last ?? null,
      normal: base === null ? null : round(base),
      week: base === null ? null : round(week),
      empty,
      cover: empty === null ? null : (empty - now) / 3600000,
      orderBy: empty === null || p.lead === 0 ? null : empty - p.lead * day,
      horizon,
      lead: p.lead,
      inbound: p.inbound,
      cap: p.cap,
      target,
      need,
      recommend,
      dailyPlan,
    };
  };
  return { forecast, revision, lastImport, scheduled };
}
export type Forecast = ReturnType<ReturnType<typeof demandIndex>["forecast"]>;
export type ForecastLocation = Forecast & {
  locationKey: string;
  platform: string;
  city: string;
  store: string;
  pin: string;
  sku: string;
  status: string;
  qty: number | null;
  observed: string | null;
  reason: string;
};

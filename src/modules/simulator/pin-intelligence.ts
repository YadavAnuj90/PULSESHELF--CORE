import { demandIndex } from "./availability-forecast";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PinCodeMonitorRecord as Monitor, QCommPlatform } from "../../database/database.types";
import type { FeedRun } from "../connectors/marketplace";
import type { OperationsEvent } from "./operations";
import { check } from "../tax/finance";
import Papa from "papaparse";
import { z } from "zod";
import { platformSchema, effectiveRuns } from "../connectors/marketplace";

type Place = [string, string, string, number | null, number | null, string[]];
let index: Record<string, Place>;
export function directory() {
  return (index ??= JSON.parse(
    readFileSync(join(__dirname, "../../../scripts/india-pins.json"), "utf8"),
  ));
}
export function place(pin: string) {
  const [state, district, area, lat, lng, offices] = directory()[pin] || [
    "",
    "",
    "",
    null,
    null,
    [],
  ];
  return { pin, state, district, area, lat, lng, offices };
}
let points: number[][] | undefined;
export function baseMap() {
  return (points ??= Object.values(directory()).flatMap(([, , , lat, lng]) =>
    lat && lng ? [[lat, lng]] : [],
  ));
}
export const template = "pin,city,platform,sku,store,daily_units,safety_days";
export function parsePins(csv: string) {
  const { data, errors } = Papa.parse<string[]>(csv.trim(), {
    delimiter: ",",
    skipEmptyLines: "greedy",
  });
  check(
    !errors.length &&
      data
        .shift()
        ?.map((s) => s.toLowerCase().trim())
        .join(",") === template &&
      data.length &&
      data.length <= 500,
    "Use the PIN template with 1–500 rows.",
  );
  const seen = new Set<string>();
  return data.map((row, i) => {
    const [pinCode, city, p, sku, store, units, days] = row.map((s) => s.trim());
    const platform = platformSchema.safeParse(p);
    const msg = "Row " + (i + 2) + " · ";
    check(
      row.length === 7 && /^[1-9]\d{5}$/.test(pinCode) && directory()[pinCode],
      msg + "PIN not found in the postal directory",
    );
    check(
      platform.success &&
        city.length >= 2 &&
        city.length <= 80 &&
        sku.length > 0 &&
        sku.length <= 100 &&
        /^[\w.:-]{2,80}$/.test(store),
      msg + "check city, platform, SKU and store",
    );
    check(
      /^\d{1,6}(\.\d{1,3})?$/.test(units) && /^\d{1,2}$/.test(days) && +days >= 1 && +days <= 60,
      msg + "daily units or safety days invalid",
    );
    const internalSku = sku.toUpperCase(),
      darkStoreCode = store.toUpperCase();
    const key = JSON.stringify([pinCode, p, internalSku]);
    check(!seen.has(key), msg + "duplicate PIN, platform and SKU");
    seen.add(key);
    return {
      pinCode,
      city,
      platform: platform.data,
      internalSku,
      darkStoreCode,
      dailyRunRate: +units,
      safetyStockDays: +days,
    };
  });
}
export const change = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bulk"), csv: z.string().min(1).max(300000) }),
  z.object({
    kind: z.literal("territory"),
    name: z.string().trim().min(2).max(60),
    pins: z
      .array(z.string().regex(/^[1-9]\d{5}$/))
      .min(1)
      .max(2000),
    id: z.string().uuid().optional(),
    revision: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("remove"),
    id: z.string().uuid(),
    revision: z.number().int().nonnegative(),
  }),
]);
export type PinChange = {
  kind: "pinSetup";
  action: "bulk" | "territory" | "remove";
  id: string;
  name: string;
  pins: string[];
  count: number;
  digest?: string;
};
export const day = 86400000;
export type Reading = {
  at: number;
  status: string;
  qty?: number;
  price?: number;
  source: string;
  ttl: number;
};
const available = (s: string) => ["IN_STOCK", "LOW_STOCK", "AT_RISK"].includes(s);
export function summary(rows: { status: string }[]) {
  const known = rows.filter((r) => available(r.status) || r.status === "OOS");
  const ready = known.filter((r) => available(r.status)).length;
  return {
    total: rows.length,
    known: known.length,
    ready,
    availability: known.length ? Math.round((ready * 1000) / known.length) / 10 : null,
  };
}
export function analyse(
  readings: Reading[],
  rate: number | undefined,
  now: number,
  days: number,
  demand?: (at: number) => ReturnType<ReturnType<typeof demandIndex>["historical"]>,
) {
  const sorted = readings.filter((r) => r.at <= now).sort((a, b) => a.at - b.at);
  const timeline: Reading[] = [];
  for (const item of sorted) {
    const last = timeline.at(-1);
    if (last?.at !== item.at) {
      timeline.push({ ...item });
      continue;
    }
    if (
      last.status !== item.status ||
      (last.qty !== undefined && item.qty !== undefined && last.qty !== item.qty)
    ) {
      Object.assign(last, {
        status: "UNKNOWN",
        source: "Conflicting evidence",
        qty: undefined,
        price: undefined,
      });
    } else {
      last.qty ??= item.qty;
      last.price ??= item.price;
      last.ttl = Math.min(last.ttl, item.ttl);
    }
  }
  const start = now - days * day;
  let oos = 0,
    covered = 0,
    episodes = 0,
    began: number | undefined,
    restocked = 0,
    recoveryTime = 0,
    latestRestock: number | undefined;
  const intervals: {
    start: number;
    end: number;
    dailyPaisa: number;
    radiusPaisa?: number;
    basis?: string;
    factor?: number;
    samples?: number;
  }[] = [];
  let lost = 0,
    priced = 0;
  for (let i = 0; i < timeline.length; i++) {
    const r = timeline[i],
      next = timeline[i + 1],
      prev = timeline[i - 1];
    if (prev && prev.at + prev.ttl < r.at) began = undefined;
    const duration = Math.max(
      0,
      Math.min(now, r.at + r.ttl, next?.at ?? now) - Math.max(start, r.at),
    );
    if (available(r.status) || r.status === "OOS") covered += duration;
    if (r.status === "OOS") {
      if (began === undefined) {
        began = r.at;
        if (r.at >= start) episodes++;
      }
      oos += duration;
      if (r.price && duration > 0) {
        let t = Math.max(start, r.at);
        const end = t + duration;
        while (t < end) {
          const until = demand
            ? Math.min(end, (Math.floor((t + 19800000) / day) + 1) * day - 19800000)
            : end;
          const projection = demand?.(t);
          const baseline = projection?.rate ?? rate;
          if (baseline && baseline > 0) {
            const dailyPaisa = Math.round(baseline * r.price);
            intervals.push({
              start: t,
              end: until,
              dailyPaisa,
              ...(projection
                ? {
                    basis: projection.basis,
                    factor: projection.factor,
                    samples: projection.samples,
                    radiusPaisa:
                      projection.spread === null
                        ? undefined
                        : Math.round(projection.spread * r.price),
                  }
                : {}),
            });
            lost += (dailyPaisa * (until - t)) / day;
            priced += until - t;
          }
          t = until;
        }
      }
    } else {
      if (available(r.status) && began !== undefined && r.at >= start) {
        recoveryTime += r.at - began;
        restocked++;
        latestRestock = r.at;
      }
      began = undefined;
    }
  }
  function point(at: number) {
    const r = [...timeline].reverse().find((x) => x.at <= at);
    const fresh = !!r && at - r.at <= r.ttl;
    const remaining = fresh && r.qty !== undefined && rate ? (r.qty * 24) / rate : null;
    const status = !fresh
      ? "UNKNOWN"
      : r.status === "IN_STOCK" && remaining !== null && remaining <= 48
        ? "AT_RISK"
        : r.status;
    return {
      status,
      source: r?.source,
      observed: r?.at,
      qty: fresh ? r.qty : undefined,
      price: fresh ? r.price : undefined,
      remaining,
      stale: !!r && !fresh,
    };
  }
  const current = point(now);
  const exposure =
    current.status === "OOS" && rate && current.price ? Math.round(rate * current.price) : null;
  return {
    ...current,
    previous: point(start).status,
    observations: timeline.filter(
      (r) => r.at >= start && (available(r.status) || r.status === "OOS"),
    ).length,
    episodes,
    oos,
    covered,
    restocked,
    latestRestock,
    meanRestock: restocked ? Math.round(recoveryTime / restocked) : null,
    intervals: priced === oos ? intervals : [],
    lost: oos && priced === oos ? Math.round(lost) : null,
    exposure,
    history: timeline
      .filter((r) => r.at >= start)
      .slice(-50)
      .reverse()
      .map(({ at, status, qty, source }) => ({ at, status, qty, source })),
  };
}

export function intelligence(
  monitors: Monitor[],
  runs: FeedRun[],
  events: OperationsEvent[],
  minutes: number,
  now: number,
  days: number,
  finance: boolean,
  freshness: Partial<Record<QCommPlatform, number>> = {},
) {
  type Series = {
    pin: string;
    platform: QCommPlatform;
    sku: string;
    store: string;
    monitor?: Monitor;
    readings: Reading[];
  };
  const series = new Map<string, Series>();
  const group = (pin: string, platform: QCommPlatform, sku: string, store: string) => {
    sku = sku.toUpperCase();
    store = store.toUpperCase();
    const key = JSON.stringify([pin, platform, sku, store]);
    if (!series.has(key)) series.set(key, { pin, platform, sku, store, readings: [] });
    return series.get(key)!;
  };
  const byId = new Map<string, Series>();
  const ttl = (minutes || 1440) * 60000;
  for (const m of monitors) {
    const s = group(m.pinCode, m.platform, m.internalSku, m.darkStoreCode);
    s.monitor = m;
    byId.set(m.id, s);
    if (m.lastCheckedAt && m.observationSource && m.lastStatus)
      s.readings.push({
        at: Date.parse(m.lastCheckedAt),
        source: m.observationSource,
        status: m.lastStatus,
        qty: m.lastOnHandEstimate,
        ttl,
      });
  }
  const effective = effectiveRuns(runs);
  const replaced = new Set<string>();
  const eventKey = (source: string, at: string, s: Series) =>
    JSON.stringify([source, at, s.platform, s.pin, s.store, s.sku]);
  if (effective !== runs)
    for (const run of effective)
      for (const l of run.payload.lines) {
        if (l.revisionId && l.pin && l.sku)
          replaced.add(
            eventKey(
              run.source + " · " + run.id,
              l.observed,
              group(l.pin, run.platform, l.sku, l.store),
            ),
          );
      }
  for (const e of events) {
    const p = e.payload;
    if (
      p.kind === "stock" &&
      byId.has(p.monitor) &&
      !replaced.has(eventKey(p.source, p.at, byId.get(p.monitor)!))
    )
      byId.get(p.monitor)?.readings.push({
        at: Date.parse(p.at),
        status: p.status,
        qty: p.qty,
        source: p.source,
        ttl,
      });
  }
  for (const run of effective) {
    if (run.payload.status !== "Success") continue;
    for (const l of run.payload.lines) {
      if (!l.pin || !l.sku) continue;
      const s = group(l.pin, run.platform, l.sku, l.store);
      s.readings.push({
        at: Date.parse(l.observed),
        status: l.status,
        qty: l.qty,
        price: finance ? l.price : undefined,
        source: l.revisionId ? "Seller correction · " + l.revisionId : run.source + " · " + run.id,
        ttl: s.monitor ? ttl : day,
      });
    }
  }
  const demand = finance ? demandIndex(events, now) : null;
  const rows = [...series.values()]
    .map((s) => {
      const { pin, platform, sku, store, monitor: m } = s;
      const location = place(pin);
      const limit = (freshness[platform] ?? 1440) * 60000;
      const metrics = analyse(
        s.readings.map((r) => ({ ...r, ttl: Math.min(limit, r.ttl) })),
        m?.dailyRunRate,
        now,
        days,
        demand && store
          ? (t) => demand.historical(platform, store, sku, t, m?.dailyRunRate)
          : undefined,
      );
      const priority =
        (
          {
            OOS: 6,
            DELISTED: 5,
            LOW_STOCK: 4,
            AT_RISK: 3,
            UNKNOWN: 2,
            NON_SERVICEABLE: 1,
            IN_STOCK: 0,
          } as Record<string, number>
        )[metrics.status] ?? 2;
      return {
        pin,
        platform,
        sku,
        store,
        city: m?.city || location.area,
        postalArea: !m,
        monitor: m?.id,
        rate: m?.dailyRunRate,
        priority,
        ...metrics,
      };
    })
    .sort(
      (a, b) =>
        b.priority - a.priority ||
        (b.exposure || 0) - (a.exposure || 0) ||
        b.oos - a.oos ||
        a.pin.localeCompare(b.pin),
    );
  return rows;
}

import { z } from "zod";
import { norm, today } from "../tax/finance";
import { safe, paisa } from "../../common/finance";
import { allocate } from "../profitability/margins";
import { prorate } from "../reconciliation/intelligence";
import type { DarkStoreStockRecord as Store } from "../../database/database.types";
import { project, report, remaining, threshold, Data, SupplyEvent } from "./supply";

export const scenario = z
  .object({
    horizon: z.coerce.number().int().min(1).max(90).default(14),
    delay: z.coerce.number().int().min(0).max(90).default(0),
    demand: z.coerce.number().int().min(0).max(300).default(100),
    carrying: z.coerce.number().int().min(0).max(100).default(18),
  })
  .strict();
type Input = SupplyEvent["payload"]["input"];
type Policy = Extract<Input, { kind: "planning" }>;
type Receipt = Extract<Input, { kind: "vendorReceipt" }>;
const sum = (v: number[]) => v.reduce((a, n) => safe(a + n), 0);
const day = 86400000;
const pct = (a: number, b: number) => (b ? Math.round((1000 * a) / b) / 10 : null);
const round = (n: number) => Math.round(n * 100) / 100;
function group<T>(rows: T[], fn: (x: T) => string) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = fn(row);
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(row);
  }
  return map;
}
function performance(receipts: Receipt[], ships: ReturnType<typeof project>["ships"]) {
  const vendors = [...group(receipts, (r) => r.supplier)].map(([name, items]) => {
    const accepted = sum(items.map((x) => Math.min(x.ordered, x.received - x.rejected)));
    const reasons = [
      ...group(
        items.filter((x) => x.rejected),
        (x) => norm(x.reason!),
      ),
    ].map(([reason, rows]) => ({
      reason,
      units: sum(rows.map((x) => x.rejected)),
      lines: rows.length,
    }));
    return {
      name,
      lines: items.length,
      fill: pct(accepted, sum(items.map((r) => r.ordered))),
      onTime: pct(items.filter((x) => x.arrived <= x.due).length, items.length),
      rejection: pct(sum(items.map((r) => r.rejected)), sum(items.map((r) => r.received))),
      reasons,
    };
  });
  const picks = [...ships.values()]
    .filter((s) => s.state === "Received" && s.accepted)
    .flatMap((s) =>
      s.picks.map((p, i) => ({
        asn: s.asn,
        sku: norm(s.po.internalSku),
        warehouse: p.warehouse,
        qty: p.qty,
        accepted: s.accepted![i],
        timely: s.delivery! <= s.appointment,
      })),
    );
  const warehouses = [...group(picks, (p) => p.warehouse)].map(([name, items]) => {
    const shipments = [...group(items, (p) => p.asn).values()];
    const issues = [
      ...group(
        items.filter((i) => i.qty > i.accepted),
        (i) => i.sku,
      ),
    ].map(([sku, rows]) => ({
      sku,
      units: sum(rows.map((x) => x.qty - x.accepted)),
      shipments: new Set(rows.map((x) => x.asn)).size,
    }));
    return {
      name,
      shipments: shipments.length,
      onTime: pct(shipments.filter((x) => x[0].timely).length, shipments.length),
      fill: pct(sum(items.map((p) => p.accepted)), sum(items.map((p) => p.qty))),
      issues,
    };
  });
  return { vendors, warehouses };
}

export function planning(
  d: Data,
  stocks: Store[],
  finance: boolean,
  q: z.infer<typeof scenario>,
  clock = Date.now(),
  predictive?: (sku:string,history:Map<string,number>,fallback:number|null)=> {
    rate:number|null;
    cumulative:(days:number,multiplier:number,activeDays:number)=>number;
    deviation:number;
    serviceZ:number;
    source:string;
  },
) {
  const now = today(),
    stamp = Date.parse(now);
  const base = report(d, false),
    { products, plans, lots, bins, recalls, ships } = project(d);
  const policies = new Map<string, Policy>(),
    routes = new Map<string, string>(),
    receipts: Receipt[] = [];
  for (const {
    payload: { input: a },
  } of d.supplyEvents) {
    if (a.kind === "planning") policies.set(a.sku, a);
    if (a.kind === "route") {
      if (a.warehouse) routes.set(a.city, a.warehouse);
      else routes.delete(a.city);
    }
    if (a.kind === "vendorReceipt") receipts.push(a);
  }
  const latest = new Map<string, Store>();
  for (const row of stocks) {
    const k = JSON.stringify([row.platform, norm(row.internalSku), norm(row.darkStoreCode)]);
    if (!latest.has(k) || Date.parse(row.lastSyncedAt) > Date.parse(latest.get(k)!.lastSyncedAt))
      latest.set(k, row);
  }
  const fresh = [...latest.values()]
    .filter((x) => {
      const age = clock - Date.parse(x.lastSyncedAt);
      return (
        age >= 0 &&
        age <= day &&
        Number.isFinite(x.dailyRunRate) &&
        x.dailyRunRate >= 0 &&
        Number.isSafeInteger(x.onHandUnits) &&
        x.onHandUnits >= 0
      );
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const byStore = group(fresh, (x) => norm(x.internalSku));
  const series = new Map(
    base.forecasts.map((f) => {
      const daily = new Map(f.history);
      const window = Array.from({ length: 28 }, (_, i) =>
        daily.get(new Date(stamp - day * i).toISOString().slice(0, 10)),
      );
      const values = window.map((x) => x ?? 0);
      const mean = sum(values) / 28;
      return [
        f.sku,
        {
          daily,
          mean,
          sd: Math.sqrt(values.reduce((v, x) => v + (x - mean) ** 2, 0) / 28),
          days: window.filter((x) => x != null).length,
          values,
        },
      ];
    }),
  );
  const byBin = group([...bins.values()], (b) => norm(lots.get(b.lot)!.internalSku));
  const skus = [...new Set([...series.keys(), ...byStore.keys(), ...policies.keys()])].sort();
  const rows = skus.map((sku) => {
    const plan = plans.get(sku),
      product = products.get(sku),
      policy = policies.get(sku);
    const stores = byStore.get(sku) || [],
      local = series.get(sku),
      analog = policy?.analog ? series.get(policy.analog) : undefined;
    const storeRate = stores.reduce((a, x) => a + x.dailyRunRate, 0);
    const recent = !predictive || [...(local?.daily.keys()??[])].some(date=>date<=now && stamp-Date.parse(date)<7*day);
    const history = local?.days && recent
      ? local
      : stores.length
        ? undefined
        : analog?.days
          ? analog
          : undefined;
    const scale = history && history !== local ? policy!.scale : 1;
    const baseSource =
      history === local && history
        ? "Order history"
        : stores.length
          ? "Store rates"
          : history
            ? "Reference " + policy!.analog
            : "No demand data";
    const baseRate = history ? history.mean * scale : stores.length ? storeRate : null;
    const prediction=predictive?.(sku,local?.daily??new Map(),baseRate);
    const rate=prediction ? prediction.rate : baseRate;
    const source=prediction?.source || baseSource;
    const lead = plan ? plan.lead + q.delay : null;
    const active = plan && plan.until >= now ? plan : undefined;
    const promotionDays = active ? 1 + (Date.parse(active.until) - stamp) / day : 0;
    const season = active?.season ?? 1,
      festival = active?.festival ?? 1,
      promo = active?.promotion ?? 1;
    // Blend weekday demand with the four-week mean only for well-observed histories.
    const pattern = Array.from({ length: 7 }, (_, i) =>
      history && history.days >= 21 && history.mean
        ? 0.5 + (0.5 * sum(history.values.filter((_, j) => (j + i) % 7 === 0))) / (4 * history.mean)
        : 1,
    );
    function units(n: number, r:number|undefined=undefined, mult = season * festival * promo) {
      if(prediction && r===undefined) return safe(Math.ceil(round(prediction.cumulative(n,mult,promotionDays)*q.demand/100)));
      r ??= rate??0;
      const days = Math.min(n, promotionDays);
      const weighted = (v: number) =>
        Math.floor(v / 7) * 7 + pattern.slice(0, v % 7).reduce((s, x) => s + x, 0);
      return safe(
        Math.ceil(round(((r * q.demand) / 100) * (weighted(n) + (mult - 1) * weighted(days)))),
      );
    }
    const forecast = rate == null ? null : units(q.horizon);
    const baseline = rate == null ? null : units(q.horizon, undefined, 1);
    const leadDemand = lead && rate != null ? units(lead) : null;
    const safety =
      lead && rate != null
        ? Math.ceil(
            (((prediction?.serviceZ ?? 1.65) *
              (prediction ? (rate===0 ? 0 : prediction.deviation) : Math.max((history?.sd ?? 0) * scale, Math.sqrt(rate))) *
              Math.sqrt(lead) *
              q.demand) /
              100) *
              (1 + (season * festival * promo - 1) * Math.min(1, promotionDays / lead)),
          )
        : null;
    const reorder = safety != null && leadDemand != null ? safe(leadDemand + safety) : null;
    const stock = (byBin.get(sku) || [])
      .map((b) => ({ ...b, record: lots.get(b.lot)! }))
      .sort(
        (a, b) =>
          a.record.expiryDate.localeCompare(b.record.expiryDate) ||
          a.lot.localeCompare(b.lot) ||
          a.warehouse.localeCompare(b.warehouse),
      );
    const eligible = stock.filter(
      (b) =>
        b.free > 0 &&
        !recalls.has(b.lot) &&
        b.record.expiryDate > now &&
        b.record.manufacturedDate <= now,
    );
    const free = sum(eligible.map((x) => x.free)),
      held = sum(stock.map((x) => x.held)),
      physical = sum(stock.map((x) => x.free + x.held + x.quarantine + x.damaged));
    let consumed = 0,
      expiry = 0;
    for (const b of stock) {
      const left = Math.floor((Date.parse(b.record.expiryDate.slice(0, 10)) - stamp) / day);
      if (left <= 0) {
        expiry += b.free + b.held + b.quarantine + b.damaged;
        continue;
      }
      if (!eligible.includes(b) || rate == null) continue;
      const used = Math.min(b.free, Math.max(0, units(left) - consumed));
      consumed += used;
      expiry += b.free - used;
    }
    const usable = rate == null ? null : consumed;
    const target = lead && safety != null ? safe(units(lead + q.horizon) + safety) : null;
    const shortage =
      target != null && usable != null && usable <= reorder! ? Math.max(0, target - usable) : null;
    const pack = policy?.pack || product?.unitsPerCarton || 1,
      moq = policy?.moq || 1;
    const order =
      target == null ? null : shortage ? safe(Math.ceil(Math.max(moq, shortage) / pack) * pack) : 0;
    const gap = leadDemand != null && usable != null ? Math.max(0, leadDemand - usable) : null;
    const cost = finance && product?.baseCogs ? paisa(product.baseCogs) : null;
    const price = finance && product?.mrp ? paisa(product.mrp) : null;
    const capital = cost == null ? null : safe(cost * physical);
    const carry = capital == null ? null : prorate(capital, q.carrying * q.horizon, 36500);
    const profit =
      cost != null && price != null && forecast != null && carry != null
        ? safe(Math.min(forecast, usable!) * (price - cost) - carry)
        : null;
    const financial = finance
      ? {
          capital,
          carry,
          expiry: cost != null && (rate != null || !free) ? safe(cost * expiry) : null,
          lost: gap != null && price != null ? safe(price * gap) : null,
          roi: profit != null && capital ? pct(profit, capital) : null,
        }
      : null;
    const status = !free
      ? "No free stock"
      : rate == null
        ? "No demand data"
        : rate === 0
          ? local?.days === 28
            ? "Dead stock"
            : "Check inactivity"
          : free > rate * 90
            ? "Slow moving"
            : "Active";
    const destinations = stores.map((x) => {
      const city = norm(x.city),
        need = Math.max(
          0,
          units(q.horizon + Math.ceil(x.safetyStockDays), x.dailyRunRate) - x.onHandUnits,
        );
      return {
        sku,
        platform: x.platform,
        city,
        store: x.darkStoreCode,
        warehouse: routes.get(city),
        onHand: x.onHandUnits,
        forecast: units(q.horizon, x.dailyRunRate),
        minimum: threshold(x, d.rateCards, now),
        need,
        assigned: 0,
        picks: [] as { from: string; batch: string; qty: number }[],
      };
    });
    const weights = destinations.map((x) => (x.minimum == null ? 0 : x.need));
    const total = sum(weights);
    const quotas = total ? allocate(Math.min(total, free), weights) : weights;
    const stockPool = eligible.map((b) => ({ ...b }));
    // Reserve a proportional share first, then redistribute unused units to eligible destinations.
    const ranked = destinations
      .map((x, i) => ({ x, i }))
      .sort((a, b) => (b.x.minimum ?? 0) - (a.x.minimum ?? 0));
    for (const pass of [0, 1])
      for (const localOnly of [true, false])
        for (const { x, i } of ranked) {
          if (x.minimum == null) continue;
          let left = (pass ? x.need : quotas[i]) - x.assigned;
          for (const bin of stockPool) {
            if (!left) break;
            if (
              !bin.free ||
              (localOnly && bin.warehouse !== x.warehouse) ||
              remaining(bin.record, now) < x.minimum
            )
              continue;
            const qty = Math.min(left, bin.free);
            bin.free -= qty;
            left -= qty;
            x.assigned += qty;
            x.picks.push({ from: bin.warehouse, batch: bin.record.batchNumber, qty });
          }
        }
    return {
      sku,
      source,
      observed: local?.days || 0,
      plan,
      policy,
      lead,
      pack,
      moq,
      rate: rate == null ? null : round(rate),
      forecast,
      baseline,
      festivalLift: baseline == null ? null : units(q.horizon, undefined, festival) - baseline,
      promotionLift: baseline == null ? null : units(q.horizon, undefined, promo) - baseline,
      seasonLift: baseline == null ? null : units(q.horizon, undefined, season) - baseline,
      free,
      held,
      physical,
      usable,
      expiry: rate != null || !free ? expiry : null,
      status,
      safety,
      reorder,
      target,
      order,
      gap,
      financial,
      destinations,
    };
  });
  const destinations = rows.flatMap((x) => x.destinations);
  const aggregate = (by: "platform" | "city") =>
    [...group(destinations, (x) => x[by])].map(([name, items]) => ({
      name,
      forecast: sum(items.map((x) => x.forecast)),
      need: sum(items.map((x) => x.need)),
      assigned: sum(items.map((x) => x.assigned)),
    }));
  return {
    revision: base.revision,
    asOf: now,
    scenario: q,
    finance,
    rows,
    cities: aggregate("city"),
    markets: aggregate("platform"),
    excluded: latest.size - fresh.length,
    routes: [...routes],
    locations: [...new Set([...bins.values()].map((b) => b.warehouse))].sort(),
    ...performance(receipts, ships),
  };
}

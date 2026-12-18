import { today, norm, check } from "../tax/finance";
import { paisa, safe } from "../../common/finance";
import type { report } from "./supply";
import type { OperationsEvent, watch } from "./operations";

type Supply = ReturnType<typeof report>;
const horizons = [7, 15, 30, 90];
const daysFrom = (date: string, day: string) =>
  Math.floor((Date.parse(date) - Date.parse(day)) / 86400000);
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
export function forecast(f: Supply["forecasts"][number], day = today()) {
  // Ignore today (incomplete) and keep gaps distinct from recorded zero demand.
  const series = Array<number | undefined>(365).fill(undefined);
  for (const [date, units] of f.history) {
    const i = daysFrom(day, date) - 1;
    if (i >= 0 && i < 365) series[i] = units;
  }
  function baseline(offset: number) {
    const samples = [0, 1, 2, 3]
      .map((i) => series[offset + 7 * i])
      .filter((n): n is number => n != null);
    return samples.length >= 2 ? avg(samples) : null;
  }
  const week = Array.from({ length: 7 }, (_, i) => baseline(6 - i));
  let absolute = 0,
    actual = 0,
    tested = 0;
  for (let i = 0; i < 56; i++) {
    const y = series[i],
      pred = baseline(i + 7);
    if (y == null || pred == null) continue;
    tested++;
    actual += y;
    absolute += Math.abs(y - pred);
  }
  const plan = f.plan;
  const through = plan ? daysFrom(plan.until, day) : -1;
  const factor = (i: number) =>
    plan && i <= through ? plan.season * plan.festival * plan.promotion : 1;
  const projections = horizons.map((days) => {
    let units = 0;
    let known = true;
    for (let i = 0; i < days; i++) {
      const daily = week[i % 7];
      if (daily === null) known = false;
      else units += daily * factor(i);
    }
    // Non-overlapping windows keep samples independent of each other in time.
    let windows = 0,
      exceeded = 0;
    for (let i = 0; i + days <= series.length; i += days) {
      const past = series.slice(i, i + days);
      if (past.some((n) => n == null)) continue;
      windows++;
      if (past.reduce<number>((sum, n, j) => sum + n! * factor(days - 1 - j), 0) > f.available)
        exceeded++;
    }
    return {
      days,
      units: known ? Math.ceil(units) : null,
      windows,
      risk: windows >= 3 ? Math.round((100 * exceeded) / windows) : null,
    };
  });
  return {
    sku: f.sku,
    available: f.available,
    safety: f.safety,
    reorder: f.reorder,
    suggested: f.suggested,
    excess: f.excess,
    projections,
    tested,
    wape: actual ? Math.round((1000 * absolute) / actual) / 10 : null,
    mae: tested ? Math.round((100 * absolute) / tested) / 100 : null,
    dormant: f.available > 0 && series.slice(0, 90).every((y) => y === 0),
  };
}
export function localDemand(alerts: ReturnType<typeof watch>[], supply: Supply, day = today()) {
  const plans = new Map(supply.forecasts.map((f) => [f.sku, f.plan]));
  return alerts.map((a) => {
    const plan = plans.get(norm(a.internalSku));
    return {
      id: a.id,
      sku: a.internalSku,
      pin: a.pinCode,
      platform: a.platform,
      store: a.darkStoreCode,
      projections: horizons.map((days) => {
        const adjusted = plan
          ? Math.max(0, Math.min(days, 1 + (Date.parse(plan.until) - Date.parse(day)) / 86400000))
          : 0;
        const units =
          a.status === "UNKNOWN" || !a.dailyRunRate
            ? null
            : Math.ceil(
                a.dailyRunRate *
                  (days -
                    adjusted +
                    adjusted * (plan ? plan.season * plan.promotion * plan.festival : 1)),
              );
        return {
          days,
          units,
          gap:
            units != null && a.lastOnHandEstimate != null
              ? Math.max(0, units - a.lastOnHandEstimate)
              : null,
        };
      }),
    };
  });
}
export function returns(history: OperationsEvent[], finance: boolean) {
  const result = new Map<
    string,
    {
      id: string;
      direction: string;
      party: string;
      lot: string;
      warehouse: string;
      asn?: string;
      qty: number;
      reason: string;
      reference: string;
      expected: number | null;
      settled: number | null;
      stage: string;
      tracking?: string;
      timeline: { stage: string; at: string; by: string; ref: string; amount: number | null }[];
    }
  >();
  for (const e of history) {
    const a = e.payload;
    if (a.kind === "rma") {
      result.set(e.id, {
        id: e.id,
        direction: a.direction,
        party: a.party,
        lot: a.lot,
        warehouse: a.warehouse,
        asn: a.asn,
        qty: a.qty,
        reason: a.reason,
        reference: a.evidence,
        expected: finance ? paisa(a.expected) : null,
        settled: finance ? 0 : null,
        stage: "Opened",
        timeline: [
          { stage: "Opened", at: e.createdAt, by: e.actor, ref: a.evidence, amount: null },
        ],
      });
    } else if (a.kind === "returnStep") {
      const r = result.get(a.id);
      check(r, "Return history incomplete");
      if (a.stage === "In transit") r.tracking = a.evidence;
      const amount = finance && a.amount ? paisa(a.amount) : null;
      if (amount != null) r.settled = safe(r.settled! + amount);
      r.stage = a.stage;
      r.timeline.push({ stage: a.stage, by: e.actor, at: e.createdAt, ref: a.evidence, amount });
    }
  }
  return [...result.values()].reverse();
}

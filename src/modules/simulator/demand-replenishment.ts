import { z } from "zod";
import { paisa, safe } from "../../common/finance";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import type { DarkStoreStockRecord, PinCodeMonitorRecord } from "../../database/database.types";
import { norm, today } from "../tax/finance";
import { purchases, type OperationsEvent } from "./operations";
import { planning, scenario } from "./planning";
import type { Data } from "./supply";

export const FORECAST_MODELS = ["MOVING_AVG_7D", "WEEKDAY_SEASONAL", "EXPONENTIAL_SMOOTHING"] as const;
export type ForecastModelName = (typeof FORECAST_MODELS)[number];

export type ForecastOverrideRecord = {
  sku: string;
  overrideDailyRate: number;
  horizonDays: number;
  reason: string;
  expiresOn: string;
  createdBy: string;
  createdAt: string;
};

export type OptimizationConfig = {
  orderingCostInr: number;
  carryingRatePct: number;
  workingCapitalBudgetInr: number;
  serviceLevelZ: number; // 1.65 = 95%, 1.28 = 90%, 2.05 = 98%
  driftThresholdPct: number;
  updatedBy: string;
  updatedAt: string;
};

export const DEFAULT_OPT_CONFIG: OptimizationConfig = {
  orderingCostInr: 2500,
  carryingRatePct: 18,
  workingCapitalBudgetInr: 2_500_000,
  serviceLevelZ: 1.65,
  driftThresholdPct: 25,
  updatedBy: "system",
  updatedAt: "",
};

export type ReplenishmentProposal = {
  id: string;
  sku: string;
  supplier: string;
  recommendedQty: number;
  capitalConstrainedQty: number;
  eoqQty: number;
  moq: number;
  pack: number;
  unitCostInr: number | null;
  estimatedSpendPaisa: number | null;
  rationale: string;
  modelUsed: ForecastModelName | "HUMAN_OVERRIDE" | "COLD_START";
  status:
    | "PENDING_APPROVAL"
    | "APPROVED"
    | "CANCELLED"
    | "REJECTED"
    | "SUPPLIER_NOTIFIED"
    | "DISPATCHED"
    | "VERIFIED_RESTOCKED";
  requesterId?: string;
  requestScenario?: { horizon: number; delay: number; demand: number };
  requestedBy: string;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  supplierEmail?: string;
  supplierNotifiedAt?: string;
  notifyStartedAt?: string;
  notificationAttempt?: string;
  supplierNotificationStatus?: string;
  dispatch?: {
    carrier: string;
    trackingRef: string;
    dispatchedQty: number;
    dispatchedAt: string;
    etaDate: string;
  };
  receipts?: Receipt[];
  restock?: {
    receivedQty: number;
    grnRef: string;
    batchNumber: string;
    verifiedAt: string;
    verifiedBy: string;
    varianceQty: number;
  };
};

type Receipt = z.infer<typeof VerifyRestockSchema> & {
  lotId: string;
  verifiedAt: string;
  verifiedBy: string;
};
export type ModelVersionRecord = {
  id: string;
  version: string;
  sku: string;
  selectedModel: ForecastModelName;
  wapePct: number | null;
  biasPct: number | null;
  mae: number | null;
  rmse: number | null;
  driftStatus: "STABLE" | "DRIFT_UP" | "DRIFT_DOWN" | "INSUFFICIENT_DATA";
  evaluatedAt: string;
  evaluatedBy: string;
  testedDays?: number;
  forecastUnits?: number;
  horizon?: number;
  forecastModel?: ReplenishmentProposal["modelUsed"];
};

export type DemandReplenishmentEvent =
  | { kind: "drConfig"; config: OptimizationConfig }
  | { kind: "drOverride"; override: ForecastOverrideRecord }
  | { kind: "drOverrideRemove"; sku: string }
  | { kind: "drProposal"; proposal: ReplenishmentProposal }
  | { kind: "drModelVersion"; record: ModelVersionRecord };

// === Zod Schemas ===

export const OptConfigSchema = z.object({
  orderingCostInr: z.number().min(0).max(1_000_000),
  carryingRatePct: z.number().min(1).max(100),
  workingCapitalBudgetInr: z.number().min(0).max(1_000_000_000),
  serviceLevelZ: z.number().min(0.5).max(3.5).default(1.65),
  driftThresholdPct: z.number().min(5).max(200).default(25),
});

export const OverrideSchema = z.object({
  sku: z.string().trim().min(1).max(80),
  overrideDailyRate: z.number().min(0).max(100_000),
  horizonDays: z.number().int().min(1).max(90).default(14),
  reason: z.string().trim().min(3).max(400),
  expiresOn: z.string().date(),
});

export const CreateProposalSchema = z.object({
  sku: z.string().trim().min(1).max(80),
  supplier: z.string().trim().min(2).max(120),
  recommendedQty: z.number().int().positive().max(10_000_000),
  rationale: z.string().trim().min(3).max(500).optional(),
  supplierEmail: z.string().trim().email().optional(),
  scenario: scenario.pick({ horizon: true, delay: true, demand: true }).optional(),
});

export const BatchProposalSchema = z.object({
  items: z
    .array(CreateProposalSchema.omit({ scenario: true }))
    .min(1)
    .max(100),
  scenario: scenario.pick({ horizon: true, delay: true, demand: true }),
});
export const ProposalDecisionSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  note: z.string().trim().min(2).max(400),
});

export const CancelProposalSchema = z.object({ note: z.string().trim().min(3).max(400) });
export const SupplierNotifySchema = z.object({
  supplierEmail: z.string().trim().email(),
  message: z.string().trim().max(800).optional(),
});

export const DispatchProposalSchema = z.object({
  carrier: z.string().trim().min(2).max(80),
  trackingRef: z.string().trim().min(2).max(100),
  dispatchedQty: z.number().int().positive().max(10_000_000),
  etaDate: z.string().date(),
});

export const VerifyRestockSchema = z.object({
  receivedQty: z.number().int().positive().max(10_000_000),
  warehouse: z.string().trim().min(2).max(80),
  manufacturedDate: z.string().date(),
  expiryDate: z.string().date(),
  closeShort: z.boolean().default(false),
  shortReason: z.string().trim().min(3).max(200).optional(),
  grnRef: z.string().trim().min(2).max(100),
  batchNumber: z.string().trim().min(1).max(80),
});

// === State Reconstruction ===

export const isOpen = (p: Pick<ReplenishmentProposal, "status">) =>
  !["REJECTED", "VERIFIED_RESTOCKED", "CANCELLED"].includes(p.status);
// Legacy purchase requests and forecast proposals draw on the same open-order budget.
export function outstandingOrders(history: OperationsEvent[]) {
  const state = reconstructDrState(history);
  const proposals = state.proposals.filter(isOpen);
  let committed = proposals.reduce((s, p) => safe(s + (p.estimatedSpendPaisa ?? 0)), 0);
  const legacy = new Map<string, number>();
  for (const p of purchases(history)) {
    if (p.request.kind !== "requisition" || p.remaining <= 0 || p.decision === "reject") continue;
    committed = safe(committed + safe(paisa(p.request.rate) * p.remaining));
    legacy.set(p.request.sku, (legacy.get(p.request.sku) ?? 0) + p.remaining);
  }
  return { state, committed, legacy, proposals };
}

export function reconstructDrState(history: OperationsEvent[]) {
  let config: OptimizationConfig = { ...DEFAULT_OPT_CONFIG };
  const overrides = new Map<string, ForecastOverrideRecord>();
  const proposals = new Map<string, ReplenishmentProposal>();
  const modelVersions: ModelVersionRecord[] = [];

  for (const e of history) {
    const p = e.payload;
    if (p.kind === "drConfig") config = p.config;
    else if (p.kind === "drOverride") overrides.set(norm(p.override.sku), p.override);
    else if (p.kind === "drOverrideRemove") overrides.delete(norm(p.sku));
    else if (p.kind === "drProposal") proposals.set(p.proposal.id, p.proposal);
    else if (p.kind === "drModelVersion") modelVersions.push(p.record);
  }

  return {
    config,
    overrides,
    proposals: [...proposals.values()].reverse(),
    modelVersions: [...modelVersions].reverse(),
  };
}

// === Statistical Helpers: Backtesting, WAPE, Bias, Drift, EOQ, Weekday/Weekend ===

export type ModelScore = {
  model: ForecastModelName;
  testedDays: number;
  wapePct: number | null;
  biasPct: number | null;
  mae: number | null;
  rmse: number | null;
  accuracyPct: number | null;
};

export function backtestModels(
  dailySeries: Array<{ date: string; qty: number }>,
  threshold = 25,
): {
  models: ModelScore[];
  bestModel: ForecastModelName;
  weekdayAvg: number | null;
  weekendAvg: number | null;
  weekendLiftPct: number | null;
  driftStatus: "STABLE" | "DRIFT_UP" | "DRIFT_DOWN" | "INSUFFICIENT_DATA";
  driftPct: number | null;
  stdDev: number;
} {
  const sorted = [...dailySeries].sort((a, b) => a.date.localeCompare(b.date));
  const values = sorted.map((x) => x.qty);
  const mean = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const stdDev = values.length
    ? Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length)
    : 0;

  // Weekday vs weekend split (UTC date parsed)
  const weekdayVals: number[] = [];
  const weekendVals: number[] = [];
  for (const pt of sorted) {
    const dow = new Date(pt.date + "T00:00:00Z").getUTCDay();
    if (dow === 0 || dow === 6) weekendVals.push(pt.qty);
    else weekdayVals.push(pt.qty);
  }
  const weekdayAvg = weekdayVals.length
    ? Math.round((weekdayVals.reduce((a, b) => a + b, 0) / weekdayVals.length) * 100) / 100
    : null;
  const weekendAvg = weekendVals.length
    ? Math.round((weekendVals.reduce((a, b) => a + b, 0) / weekendVals.length) * 100) / 100
    : null;
  const weekendLiftPct =
    weekdayAvg && weekendAvg !== null && weekdayAvg > 0
      ? Math.round(((weekendAvg - weekdayAvg) / weekdayAvg) * 1000) / 10
      : null;

  // Rolling one-step-ahead backtest for 3 models (start after day 7)
  const evalBuckets: Record<
    ForecastModelName,
    { absErr: number; signedErr: number; sqErr: number; actual: number; count: number }
  > = {
    MOVING_AVG_7D: { absErr: 0, signedErr: 0, sqErr: 0, actual: 0, count: 0 },
    WEEKDAY_SEASONAL: { absErr: 0, signedErr: 0, sqErr: 0, actual: 0, count: 0 },
    EXPONENTIAL_SMOOTHING: { absErr: 0, signedErr: 0, sqErr: 0, actual: 0, count: 0 },
  };

  let ema = sorted.length ? sorted[0].qty : 0;
  const alpha = 0.35;

  for (let i = 0; i < sorted.length; i++) {
    const y = sorted[i].qty;
    if (i >= 7) {
      // Model 1: 7-day moving average
      const win = sorted.slice(i - 7, i);
      const pMa = win.reduce((s, x) => s + x.qty, 0) / win.length;
      // Model 2: weekday-seasonal (same day-of-week mean or fallback to 7d MA)
      const dow = new Date(sorted[i].date + "T00:00:00Z").getUTCDay();
      const sameDow = sorted.slice(0, i).filter((x) => new Date(x.date + "T00:00:00Z").getUTCDay() === dow);
      const pWk = sameDow.length >= 2 ? sameDow.reduce((s, x) => s + x.qty, 0) / sameDow.length : pMa;
      // Model 3: Exponential smoothing
      const pEma = ema;

      for (const [name, pred] of [
        ["MOVING_AVG_7D", pMa],
        ["WEEKDAY_SEASONAL", pWk],
        ["EXPONENTIAL_SMOOTHING", pEma],
      ] as [ForecastModelName, number][]) {
        const err = pred - y;
        const b = evalBuckets[name];
        b.absErr += Math.abs(err);
        b.signedErr += err;
        b.sqErr += err * err;
        b.actual += y;
        b.count += 1;
      }
    }
    ema = alpha * y + (1 - alpha) * ema;
  }

  const models: ModelScore[] = FORECAST_MODELS.map((model) => {
    const b = evalBuckets[model];
    const wapePct = b.actual > 0 ? Math.round((b.absErr / b.actual) * 1000) / 10 : null;
    const biasPct = b.actual > 0 ? Math.round((b.signedErr / b.actual) * 1000) / 10 : null;
    const mae = b.count > 0 ? Math.round((b.absErr / b.count) * 100) / 100 : null;
    const rmse = b.count > 0 ? Math.round(Math.sqrt(b.sqErr / b.count) * 100) / 100 : null;
    const accuracyPct = wapePct !== null ? Math.max(0, Math.round((100 - wapePct) * 10) / 10) : null;
    return { model, testedDays: b.count, wapePct, biasPct, mae, rmse, accuracyPct };
  });

  const ranked = [...models].filter((m) => m.wapePct !== null).sort((a, b) => a.wapePct! - b.wapePct!);
  const bestModel: ForecastModelName = ranked[0]?.model ?? "MOVING_AVG_7D";

  // Drift detection: compare last 7 days vs prior baseline
  let driftStatus: "STABLE" | "DRIFT_UP" | "DRIFT_DOWN" | "INSUFFICIENT_DATA" = "INSUFFICIENT_DATA";
  let driftPct: number | null = null;
  if (sorted.length >= 14) {
    const recent = sorted.slice(-7);
    const prior = sorted.slice(0, -7);
    const rMean = recent.reduce((s, x) => s + x.qty, 0) / recent.length;
    const pMean = prior.reduce((s, x) => s + x.qty, 0) / prior.length;
    if (pMean > 0) {
      driftPct = Math.round(((rMean - pMean) / pMean) * 1000) / 10;
      if (driftPct >= threshold) driftStatus = "DRIFT_UP";
      else if (driftPct <= -threshold) driftStatus = "DRIFT_DOWN";
      else driftStatus = "STABLE";
    }
  }

  return {
    models,
    bestModel,
    weekdayAvg,
    weekendAvg,
    weekendLiftPct,
    driftStatus,
    driftPct,
    stdDev,
  };
}

export function computeEoq(
  dailyRate: number,
  orderingCostInr: number,
  unitCostInr: number | null,
  carryingRatePct: number,
  moq: number,
  pack: number,
): number {
  if (dailyRate <= 0) return 0;
  if (!unitCostInr || unitCostInr <= 0 || orderingCostInr <= 0) {
    return Math.ceil(Math.max(moq, dailyRate * 14) / pack) * pack;
  }
  const annualDemand = dailyRate * 365;
  const annualHolding = unitCostInr * (carryingRatePct / 100);
  if (annualHolding <= 0) return Math.ceil(Math.max(moq, dailyRate * 14) / pack) * pack;
  const raw = Math.sqrt((2 * annualDemand * orderingCostInr) / annualHolding);
  return Math.ceil(Math.max(moq, raw) / pack) * pack;
}

export function buildDemandReplenishmentSnapshot(input: {
  d: Data;
  stocks: DarkStoreStockRecord[];
  monitors: PinCodeMonitorRecord[];
  history: OperationsEvent[];
  finance: boolean;
  horizon?: number;
  delay?: number;
  demand?: number;
}) {
  const { state: drState, committed: committedPaisa, legacy } = outstandingOrders(input.history);
  const cfg = drState.config;
  const q = scenario.parse({
    horizon: input.horizon ?? 14,
    delay: input.delay ?? 0,
    demand: input.demand ?? 100,
    carrying: Math.round(cfg.carryingRatePct),
  });
  const nowDay = today();
  const day = 86400000,
    stamp = Date.parse(nowDay);
  const analyses = new Map<string, ReturnType<typeof analyze>>();
  function analyze(sku: string, daily: Map<string, number>, fallback: number | null) {
    const series = [...daily]
      .filter(([date]) => date <= nowDay && stamp - Date.parse(date) < 90 * day)
      .map(([date, qty]) => ({ date, qty }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const bt = backtestModels(series, cfg.driftThresholdPct);
    const score = bt.models.find((m) => m.model === bt.bestModel)!;
    const fresh = !!series.length && stamp - Date.parse(series[series.length - 1].date) < 7 * day;
    const cold = series.length < 8 || !fresh;
    const override = drState.overrides.get(sku);
    const start = override
      ? Date.parse(new Date(Date.parse(override.createdAt) + 19800000).toISOString().slice(0, 10))
      : 0;
    const overrideDays = override
      ? Math.max(
          0,
          Math.min(
            override.horizonDays - (stamp - start) / day,
            (Date.parse(override.expiresOn) - stamp) / day + 1,
          ),
        )
      : 0;
    const active = overrideDays > 0 ? override : null;
    const recent = series.slice(-7);
    const ma = recent.reduce((n, r) => n + r.qty, 0) / (recent.length || 1);
    const ema = series.reduce((n, r) => 0.35 * r.qty + 0.65 * n, series[0]?.qty ?? 0);
    const weekday = Array.from({ length: 7 }, (_, i) => {
      const dow = new Date(stamp + i * day).getUTCDay();
      const same = series.filter((r) => new Date(r.date).getUTCDay() === dow);
      return same.length >= 2 ? same.reduce((n, r) => n + r.qty, 0) / same.length : ma;
    });
    const pattern = weekday.map((v) =>
      cold
        ? fresh
          ? ma
          : (fallback ?? 0)
        : bt.bestModel === "WEEKDAY_SEASONAL"
          ? v
          : bt.bestModel === "EXPONENTIAL_SMOOTHING"
            ? ema
            : ma,
    );
    const total = (days: number) =>
      Math.floor(days / 7) * pattern.reduce((a, b) => a + b, 0) +
      pattern.slice(0, days % 7).reduce((a, b) => a + b, 0);
    // Overrides replace the final daily demand only inside their configured window.
    function cumulative(n: number, mult: number, activeDays: number) {
      const covered = Math.min(n, overrideDays);
      return (
        covered * (active?.overrideDailyRate ?? 0) +
        total(n) -
        total(covered) +
        (mult - 1) * (total(Math.min(n, activeDays)) - total(Math.min(covered, activeDays)))
      );
    }
    const rate = active || fresh || fallback !== null ? cumulative(q.horizon, 1, 0) / q.horizon : null;
    const modelUsed: ReplenishmentProposal["modelUsed"] = active
      ? "HUMAN_OVERRIDE"
      : cold
        ? "COLD_START"
        : bt.bestModel;
    const deviation = score.rmse ?? bt.stdDev;
    return {
      series,
      bt,
      score,
      active,
      overrideDays,
      cold,
      modelUsed,
      rate,
      cumulative,
      deviation,
      serviceZ: cfg.serviceLevelZ,
      source: active ? "Manual override" : fresh ? "Recorded demand" : "",
    };
  }
  const basePlan = planning(input.d, input.stocks, input.finance, q, Date.now(), (sku, daily, fallback) => {
    const model = analyze(sku, daily, fallback);
    analyses.set(sku, model);
    return model;
  });
  const pinAgg = new Map<
    string,
    {
      pinCode: string;
      city: string;
      platform: string;
      sku: string;
      dailyRunRate: number;
      onHand: number | null;
      store: string;
      checkedAt?: string;
      need: number | null;
    }
  >();
  for (const m of input.monitors) {
    if (!m.enabled) continue;
    const key = JSON.stringify([m.pinCode, m.platform, norm(m.internalSku), m.darkStoreCode || ""]);
    const existing = pinAgg.get(key);
    if (existing && (existing.checkedAt ?? "") >= (m.lastCheckedAt ?? "")) continue;
    const age = Date.now() - Date.parse(m.lastCheckedAt ?? "");
    const onHand = age >= 0 && age <= day && m.lastOnHandEstimate != null ? m.lastOnHandEstimate : null;
    pinAgg.set(key, {
      pinCode: m.pinCode,
      city: m.city,
      platform: m.platform,
      sku: norm(m.internalSku),
      store: m.darkStoreCode || "",
      checkedAt: m.lastCheckedAt,
      dailyRunRate: m.dailyRunRate,
      onHand,
      need:
        onHand === null
          ? null
          : Math.max(
              0,
              Math.ceil((m.dailyRunRate * (q.horizon + m.safetyStockDays) * q.demand) / 100) - onHand,
            ),
    });
  }

  const skuMasterMap = new Map(input.d.skus.map((s) => [norm(s.internalSku), s]));

  // Enrich rows with confidence intervals, backtesting, EOQ, drift, override, cold-start
  const rawRows = basePlan.rows.map((row) => {
    const skuKey = norm(row.sku);
    const skuObj = skuMasterMap.get(skuKey);
    const {
      series,
      bt,
      score,
      active: overrideActive,
      overrideDays,
      cold: isColdStart,
      modelUsed,
      deviation,
    } = analyses.get(skuKey)!;
    const forecastMean = row.forecast ?? 0;
    const effectiveRate = forecastMean / q.horizon;
    const confidencePct = overrideActive || isColdStart ? null : score.accuracyPct;
    const spread =
      confidencePct === null
        ? null
        : Math.ceil((cfg.serviceLevelZ * deviation * Math.sqrt(q.horizon) * q.demand) / 100);
    const forecastLow = spread === null ? null : Math.max(0, forecastMean - spread);
    const forecastHigh = spread === null ? null : forecastMean + spread;
    const unitCostInr = skuObj?.baseCogs ?? null;
    const eoqQty = computeEoq(
      effectiveRate,
      cfg.orderingCostInr,
      unitCostInr,
      cfg.carryingRatePct,
      row.moq,
      row.pack,
    );

    const open = drState.proposals.find((p) => p.sku === skuKey && isOpen(p));
    const recommendedQty = open || legacy.has(skuKey) ? 0 : (row.order ?? 0);
    const estimatedSpendPaisa = input.finance ? 0 : null;
    const explainability = [
      `${row.source} · ${series.length} observations`,
      overrideActive
        ? `Override ${overrideActive.overrideDailyRate}/day for ${overrideDays} more days`
        : null,
      row.lead === null
        ? "Set supplier and lead time in Supply"
        : `Lead ${row.lead}d · safety ${row.safety ?? "—"} · usable ${row.usable ?? "—"}`,
      `MOQ ${row.moq} · pack ${row.pack}`,
      legacy.has(skuKey) ? `Open purchase request · ${legacy.get(skuKey)} units pending` : null,
      open ? `Open PO ${open.id} · ${open.status}` : null,
      bt.driftPct !== null ? `Drift ${bt.driftPct}%` : null,
      row.expiry ? `${row.expiry} at expiry risk` : null,
    ].filter(Boolean) as string[];
    return {
      sku: row.sku,
      skuTitle: skuObj?.title || row.sku,
      source: row.source,
      modelUsed,
      isColdStart,
      observedDays: series.length,
      rate: row.rate,
      effectiveDailyRate: Math.round(effectiveRate * 100) / 100,
      forecastMean,
      hasDemand: row.forecast !== null,
      forecastLow,
      forecastHigh,
      confidencePct,
      weekdayAvg: bt.weekdayAvg,
      weekendAvg: bt.weekendAvg,
      weekendLiftPct: bt.weekendLiftPct,
      festivalLift: row.festivalLift,
      promotionLift: row.promotionLift,
      seasonLift: row.seasonLift,
      driftStatus: bt.driftStatus,
      driftPct: bt.driftPct,
      backtestModels: bt.models,
      safetyStock: row.safety,
      reorderPoint: row.reorder,
      eoqQty: input.finance ? eoqQty : null,
      leadDays: row.lead,
      moq: row.moq,
      pack: row.pack,
      freeStock: row.free,
      usableStock: row.usable,
      expiryAtRiskUnits: row.expiry,
      recommendedQty,
      capitalConstrainedQty: recommendedQty,
      capitalDeferredQty: 0,
      unitCostInr: input.finance ? unitCostInr : null,
      estimatedSpendPaisa: estimatedSpendPaisa as number | null,
      estimatedSpendInr: estimatedSpendPaisa !== null ? estimatedSpendPaisa / 100 : null,
      override: overrideActive,
      status: row.status,
      supplier: row.plan?.supplier || "",
      explainability,
      destinations: row.destinations,
    };
  });

  // Allocate whole packs by reorder shortfall, breaking ties by SKU.

  let budgetLeftPaisa = Math.max(0, paisa(cfg.workingCapitalBudgetInr) - committedPaisa);
  const sortedForCap = [...rawRows].sort(
    (a, b) =>
      (b.reorderPoint ?? 0) - (b.usableStock ?? 0) - ((a.reorderPoint ?? 0) - (a.usableStock ?? 0)) ||
      a.sku.localeCompare(b.sku),
  );
  for (const r of sortedForCap) {
    if (!r.recommendedQty) continue;
    const cost = paisa(skuMasterMap.get(norm(r.sku))?.baseCogs ?? 0);
    const affordable = cost > 0 ? Math.floor(budgetLeftPaisa / cost / r.pack) * r.pack : 0;
    r.capitalConstrainedQty = affordable >= r.moq ? Math.min(affordable, r.recommendedQty) : 0;
    r.capitalDeferredQty = r.recommendedQty - r.capitalConstrainedQty;
    const spend = safe(cost * r.capitalConstrainedQty);
    budgetLeftPaisa -= spend;
    if (input.finance) {
      r.estimatedSpendPaisa = spend;
      r.estimatedSpendInr = spend / 100;
    }
    if (r.capitalDeferredQty)
      r.explainability.push(
        cost > 0 ? `${r.capitalDeferredQty} deferred by budget or pack size` : "Enter a positive unit cost",
      );
  }

  // Transfer recommendations (surplus warehouse -> deficit destinations)
  const transferRecommendations = basePlan.rows.flatMap((r) =>
    r.destinations.flatMap((d) =>
      d.picks.map((p) => ({
        sku: r.sku,
        platform: d.platform,
        city: d.city,
        darkStoreCode: d.store,
        fromWarehouse: p.from,
        batchNumber: p.batch,
        recommendedDispatchQty: p.qty,
      })),
    ),
  );

  return {
    ok: true,
    asOf: basePlan.asOf,
    scenario: q,
    config: input.finance ? cfg : null,
    canConfigure: input.finance,
    summary: {
      committedInr: input.finance ? committedPaisa / 100 : null,
      remainingInr: input.finance ? budgetLeftPaisa / 100 : null,
      totalSkus: rawRows.length,
      coldStartSkus: rawRows.filter((r) => r.isColdStart).length,
      driftAlerts: rawRows.filter((r) => r.driftStatus === "DRIFT_UP" || r.driftStatus === "DRIFT_DOWN")
        .length,
      activeOverrides: rawRows.filter((r) => Boolean(r.override)).length,
      pendingProposals: drState.proposals.filter((p) => p.status === "PENDING_APPROVAL").length,
      totalRecommendedUnits: rawRows.reduce((s, r) => s + r.recommendedQty, 0),
      totalCapitalConstrainedUnits: rawRows.reduce((s, r) => s + r.capitalConstrainedQty, 0),
      totalDeferredUnits: rawRows.reduce((s, r) => s + r.capitalDeferredQty, 0),
      workingCapitalBudgetInr: input.finance ? cfg.workingCapitalBudgetInr : null,
      totalEstimatedSpendInr: input.finance
        ? rawRows.reduce((s, r) => safe(s + (r.estimatedSpendPaisa ?? 0)), 0) / 100
        : null,
    },
    rows: rawRows,
    pinDemand: [...pinAgg.values()].sort((a, b) => (b.need ?? -1) - (a.need ?? -1)),
    platformDemand: basePlan.markets,
    cityDemand: basePlan.cities,
    transferRecommendations,
    proposals: drState.proposals.map((p) => ({
      ...p,
      rationale: input.finance ? p.rationale : "",
      eoqQty: input.finance ? p.eoqQty : null,
      unitCostInr: input.finance ? p.unitCostInr : null,
      estimatedSpendPaisa: input.finance ? p.estimatedSpendPaisa : null,
      estimatedSpendInr: input.finance && p.estimatedSpendPaisa !== null ? p.estimatedSpendPaisa / 100 : null,
    })),
    modelVersions: drState.modelVersions.slice(0, 50),
  };
}

export function buildDrExportCsv(
  type: "forecasts" | "proposals" | "backtest",
  snap: ReturnType<typeof buildDemandReplenishmentSnapshot>,
  includeFinance: boolean,
): { fileName: string; csv: string } {
  const row = toSafeCsvRow;
  if (type === "proposals") {
    const header = [
      "ID",
      "SKU",
      "Supplier",
      "Status",
      "Recommended Qty",
      "Capital Capped Qty",
      ...(includeFinance ? ["Est. Spend (INR)"] : []),
      "Model",
      "Requested By",
      "Decided By",
      "Tracking Ref",
      "GRN Ref",
    ];
    return {
      fileName: "pulseshelf-replenishment-proposals.csv",
      csv: [
        row(header),
        ...snap.proposals.map((p) =>
          row([
            p.id,
            p.sku,
            p.supplier,
            p.status,
            p.recommendedQty,
            p.capitalConstrainedQty,
            ...(includeFinance ? [p.estimatedSpendInr?.toFixed(2) ?? ""] : []),
            p.modelUsed,
            p.requestedBy,
            p.decidedBy ?? "",
            p.dispatch?.trackingRef ?? "",
            p.restock?.grnRef ?? "",
          ]),
        ),
      ].join("\n"),
    };
  }
  if (type === "backtest") {
    const header = [
      "SKU",
      "Model",
      "Tested Days",
      "WAPE %",
      "Bias %",
      "MAE",
      "RMSE",
      "Accuracy %",
      "Drift Status",
    ];
    const lines = snap.rows.flatMap((r) =>
      r.backtestModels.map((m) =>
        row([
          r.sku,
          m.model,
          m.testedDays,
          m.wapePct ?? "",
          m.biasPct ?? "",
          m.mae ?? "",
          m.rmse ?? "",
          m.accuracyPct ?? "",
          r.driftStatus,
        ]),
      ),
    );
    return { fileName: "pulseshelf-forecast-backtest.csv", csv: [row(header), ...lines].join("\n") };
  }
  const header = [
    "SKU",
    "Model",
    "Cold Start",
    "Forecast Mean",
    "CI Low",
    "CI High",
    "Backtest accuracy %",
    "Weekday Avg",
    "Weekend Avg",
    "EOQ",
    "Safety Stock",
    "Reorder Point",
    "Recommended Qty",
    "Capital Constrained",
    "Deferred",
    ...(includeFinance ? ["Est. Spend (INR)"] : []),
  ];
  return {
    fileName: "pulseshelf-demand-forecasts.csv",
    csv: [
      row(header),
      ...snap.rows.map((r) =>
        row([
          r.sku,
          r.modelUsed,
          r.isColdStart ? "YES" : "NO",
          r.hasDemand ? r.forecastMean : "",
          r.forecastLow,
          r.forecastHigh,
          r.confidencePct,
          r.weekdayAvg ?? "",
          r.weekendAvg ?? "",
          r.eoqQty,
          r.safetyStock ?? "",
          r.reorderPoint ?? "",
          r.recommendedQty,
          r.capitalConstrainedQty,
          r.capitalDeferredQty,
          ...(includeFinance ? [r.estimatedSpendInr?.toFixed(2) ?? ""] : []),
        ]),
      ),
    ].join("\n"),
  };
}

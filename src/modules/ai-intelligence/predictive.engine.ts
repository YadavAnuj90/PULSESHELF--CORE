import { balance, hours, paisa, safe } from "../../common/finance";
import type {
  AiEvidenceRef,
  DarkStoreStockRecord,
  InventoryBatchRecord,
  PayoutRecord,
  PoRecord,
  QCommPlatform,
  RateCard,
  ReconciliationItem,
  SkuMaster,
} from "../../database/database.types";

export interface PredictiveDataset {
  invoices: ReturnType<typeof import("../tax/finance").scheduledInvoices>;
  now: number;
  asOfDate: string; // YYYY-MM-DD
  canViewCogs: boolean;
  reconciliations: ReconciliationItem[];
  payoutRecords: PayoutRecord[];

  poRecords: PoRecord[];

  rateCards: RateCard[];
  skus: SkuMaster[];
  inventoryBatches: InventoryBatchRecord[];
  darkStoreStocks: DarkStoreStockRecord[];
}

export interface ClaimRecoveryPrediction {
  claimId: string;
  poNumber: string;
  platform: QCommPlatform;
  sku: string;
  issueType: string;
  status: string;
  outstandingPaisa: number;
  outstandingInr: number;
  hoursRemaining: number;
  evidenceReadinessPct: number;
  recoveryProbabilityPct: number;
  expectedRecoveryPaisa: number;
  expectedRecoveryInr: number;
  priorityScore: number;
  explanation: string;
  formula: string;
  sourceRefs: AiEvidenceRef[];
}

export interface PlatformLeakageForecast {
  platform: QCommPlatform;
  historicalSalesPaisa: number;
  historicalLeakagePaisa: number;
  historicalLeakagePct: number;
  predictedNext30dLeakagePaisa: number;
  predictedNext30dLeakageInr: number;
  trendDirection: "RISING" | "STABLE" | "IMPROVING";
  confidencePct: number;
  sampleCount: number;
  formula: string;
  sourceRefs: AiEvidenceRef[];
}

export interface PaymentDelayForecast {
  platform: QCommPlatform;
  contractedCreditDays: number;
  medianSettlementDays: number;
  p75SettlementDays: number;
  predictedDelayDays: number;
  riskLevel: "HIGH" | "MEDIUM" | "LOW";
  sampleSize: number;
  formula: string;
  sourceRefs: AiEvidenceRef[];
}

export interface CashFlowBucket {
  horizonDays: 7 | 14 | 30 | 60;
  expectedPayoutInflowPaisa: number;
  expectedClaimRecoveryPaisa: number;
  totalProjectedInflowPaisa: number;
  totalProjectedInflowInr: number;
  openItemCount: number;
}

export interface StockoutPrediction {
  id: string;
  platform: QCommPlatform;
  city: string;
  darkStoreCode: string;
  internalSku: string;
  skuTitle: string;
  onHandUnits: number;
  dailyRunRate: number;
  daysUntilStockout: number;
  predictedStockoutDate: string;
  riskTier: "CRITICAL_48H" | "HIGH_7D" | "WATCH_14D" | "HEALTHY";
  projectedLostGmv14dPaisa: number;
  projectedAdWaste14dPaisa: number;
  formula: string;
  sourceRefs: AiEvidenceRef[];
}

export interface ExpiryLossForecast {
  batchId: string;
  batchNumber: string;
  internalSku: string;
  skuTitle: string;
  warehouseLocation: string;
  expiryDate: string;
  daysToExpiry: number;
  remainingShelfLifePct: number;
  minGatePct: number;
  qtyAvailable: number;
  atRiskUnits: number;
  projectedExpiryLossPaisa: number;
  projectedExpiryLossInr: number;
  riskWindow: "EXPIRED_OR_BLOCKED" | "BREACH_15D" | "BREACH_30D" | "BREACH_60D" | "SAFE";
  formula: string;
  sourceRefs: AiEvidenceRef[];
}

export interface MarginDeteriorationAlert {
  id: string;
  scope: "SKU" | "PLATFORM";
  label: string;
  platform?: QCommPlatform;
  internalSku?: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM";
  grossSalesPaisa: number;
  deductionRatePct: number;
  adAcosPct: number;
  estimatedMonthlyErosionPaisa: number;
  estimatedMonthlyErosionInr: number;
  netMarginPct?: number; // stripped when !canViewCogs
  reason: string;
  formula: string;
  sourceRefs: AiEvidenceRef[];
}

export interface AbnormalDeductionAnomaly {
  claimId: string;
  poNumber: string;
  platform: QCommPlatform;
  sku: string;
  issueType: string;
  amountPaisa: number;
  amountInr: number;
  peerMedianPaisa: number;
  madThresholdPaisa: number;
  deviationMultiple: number;
  peerCount: number;
  explanation: string;
  formula: string;
  sourceRefs: AiEvidenceRef[];
}

export interface PredictiveIntelligenceReport {
  asOfDate: string;
  summary: {
    predicted30dLeakagePaisa: number;
    predicted30dLeakageInr: number;
    totalOpenClaimsPaisa: number;
    expectedRecoveryPaisa: number;
    expectedRecoveryInr: number;
    conservativeRecoveryPaisa: number;
    optimisticRecoveryPaisa: number;
    avgRecoveryProbabilityPct: number;
    projected30dCashInflowPaisa: number;
    projected30dCashInflowInr: number;
    criticalStockoutCount: number;
    projectedExpiryLossPaisa: number;
    projectedExpiryLossInr: number;
    marginAlertCount: number;
    abnormalDeductionCount: number;
  };
  revenueLeakageForecast: PlatformLeakageForecast[];
  claimRecoveryPredictions: ClaimRecoveryPrediction[];
  cashFlowForecast: {
    buckets: CashFlowBucket[];
    overdueReceivablesPaisa: number;
    invoiceCount: number;
    overdueRefs: AiEvidenceRef[];
    scheduledRefs: AiEvidenceRef[];
    overdueReceivablesInr: number;
    formula: string;
  };
  paymentDelayPredictions: PaymentDelayForecast[];
  stockoutPredictions: StockoutPrediction[];
  expiryLossForecasts: ExpiryLossForecast[];
  marginDeteriorationAlerts: MarginDeteriorationAlert[];
  abnormalDeductions: AbnormalDeductionAnomaly[];
}

const DAY_MS = 86_400_000;

// Leave-one-out median on sorted inputs, preserving ties. Removing one value
// yields at most three different medians, so we reuse the sorted deviations.
export function peerDistribution(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const deviations = new Map<number, number[]>();
  const without = (rows: number[], excluded: number) => {
    const n = rows.length - 1;
    const at = (i: number) => (rows[i] < excluded ? rows[i] : rows[i + 1]);
    const m = Math.floor(n / 2);
    return n % 2 ? at(m) : Math.round((at(m - 1) + at(m)) / 2);
  };
  return (value: number) => {
    const med = without(sorted, value);
    let delta = deviations.get(med);
    if (!delta) {
      delta = sorted.map((n) => Math.abs(n - med)).sort((a, b) => a - b);
      deviations.set(med, delta);
    }
    return { med, mad: without(delta, Math.abs(value - med)) };
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function addDaysIso(baseIso: string, days: number): string {
  const ts = Date.parse(`${baseIso}T00:00:00.000Z`);
  return new Date(ts + Math.round(days) * DAY_MS).toISOString().slice(0, 10);
}

function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso.slice(0, 10)}T00:00:00.000Z`);
  const b = Date.parse(`${toIso.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / DAY_MS);
}

function roundPct(n: number): number {
  return Math.round(n * 10) / 10;
}

function toInr(p: number): number {
  return Math.round(p) / 100;
}

export function recoveryScorer(activeClaims: ReconciliationItem[], now: number) {
  const stats = new Map<string, { count: number; claimed: number; recovered: number }>();
  for (const c of activeClaims) {
    const b = balance(c);
    if (b.outstandingPaisa || !b.amountPaisa) continue;
    for (const key of [c.platform, c.platform + "|" + c.issueType]) {
      const item = stats.get(key) ?? { count: 0, claimed: 0, recovered: 0 };
      item.count++;
      item.claimed = safe(item.claimed + b.amountPaisa);
      item.recovered = safe(item.recovered + b.recoveredPaisa);
      stats.set(key, item);
    }
  }
  const winStats = (platform: string, issue: string) => {
    const exact = stats.get(platform + "|" + issue);
    const pool = exact && exact.count >= 2 ? exact : stats.get(platform);
    return pool
      ? {
          baseRate: Math.min(0.95, Math.max(0.25, pool.recovered / pool.claimed)),
          sampleSize: pool.count,
        }
      : { baseRate: 0.68, sampleSize: 0 };
  };

  return (c: ReconciliationItem) => {
    const bal = balance(c);
    const hrs = hours(c, now);
    const { baseRate, sampleSize } = winStats(c.platform, c.issueType);

    // Evidence readiness score (0..100)
    const hasPodOrQc = (c.evidenceAttachments?.length ?? 0) > 0;
    const hasSourceBatch = (c.sourceBatches?.length ?? 0) > 0;
    const hasDebitOrPo = Boolean(c.debitNoteNumber || c.poNumber);
    const hasWorkflowApproved = Boolean(c.approvedByUserId || c.status === "DISPUTE_SUBMITTED");
    const evidenceReadinessPct =
      (hasDebitOrPo ? 35 : 0) +
      (hasSourceBatch ? 25 : 0) +
      (hasPodOrQc ? 25 : 0) +
      (hasWorkflowApproved ? 15 : 0);

    // Evidence boost + SLA decay
    const evidenceAdj = ((evidenceReadinessPct - 50) / 50) * 0.14; // -0.14 .. +0.14
    const slaPenalty = hrs <= 0 ? -0.22 : hrs <= 24 ? -0.1 : hrs <= 72 ? -0.04 : 0.03;
    const issueBonus = /double|duplicate|rate|margin|commission/i.test(c.issueType)
      ? 0.08
      : /expiry/i.test(c.issueType)
        ? -0.07
        : 0;

    const prob = Math.min(0.96, Math.max(0.12, baseRate + evidenceAdj + slaPenalty + issueBonus));
    const recoveryProbabilityPct = roundPct(prob * 100);
    const expectedRecoveryPaisa = Math.round(bal.outstandingPaisa * prob);

    // Priority score 0..100 combining urgency + expected ₹ impact + evidence readiness
    const urgencyWeight = hrs <= 0 ? 35 : hrs <= 24 ? 40 : hrs <= 72 ? 32 : hrs <= 168 ? 22 : 12;
    const impactWeight = Math.min(
      45,
      Math.round((expectedRecoveryPaisa / 100_000_00) * 45) +
        Math.min(25, Math.round(expectedRecoveryPaisa / 200_000)),
    );
    const readinessWeight = Math.round((evidenceReadinessPct / 100) * 15);
    const priorityScore = Math.min(
      100,
      Math.max(10, urgencyWeight + Math.min(45, impactWeight) + readinessWeight),
    );

    return {
      claimId: c.id,
      poNumber: c.poNumber,
      platform: c.platform,
      sku: c.internalSku,
      issueType: c.issueType,
      status: c.status,
      outstandingPaisa: bal.outstandingPaisa,
      outstandingInr: toInr(bal.outstandingPaisa),
      hoursRemaining: hrs,
      evidenceReadinessPct,
      recoveryProbabilityPct,
      expectedRecoveryPaisa,
      expectedRecoveryInr: toInr(expectedRecoveryPaisa),
      priorityScore,
      explanation: `${c.platform} ${c.issueType} (${c.poNumber}): ${recoveryProbabilityPct}% win probability (${sampleSize > 0 ? `${sampleSize} historical peer claims` : "category baseline"}, ${evidenceReadinessPct}% evidence ready, ${hrs <= 0 ? "SLA breached" : `${hrs}h SLA left`}).`,
      formula:
        "Expected Recovery = Outstanding Paise × clamp(PeerWinRate + EvidenceAdj + SLADecay + IssueBias, 12%, 96%)",
      sourceRefs: [
        {
          collection: "reconciliations",
          id: c.id,
          label: `${c.platform} ${c.poNumber} · ${c.issueType}`,
          platform: c.platform,
          amountPaisa: bal.outstandingPaisa,
          route: "/reconciliation",
        },
      ],
    };
  };
}

export function computePredictiveIntelligence(
  data: PredictiveDataset,
): PredictiveIntelligenceReport {
  const asOf = data.asOfDate.slice(0, 10);
  const activeClaims = data.reconciliations.filter((r) => !r.inactive);
  const skuByCode = new Map(data.skus.map((s) => [s.internalSku.toUpperCase(), s]));

  // 1. Historical win-rate lookup by (platform, issueType) & platform
  // 2 & 3. Recovery Probability & Expected Recovery Estimation
  const openClaims = activeClaims.filter((c) => balance(c).outstandingPaisa > 0);
  const claimRecoveryPredictions: ClaimRecoveryPrediction[] = openClaims
    .map(recoveryScorer(activeClaims, data.now))

    .sort(
      (a, b) =>
        b.priorityScore - a.priorityScore || b.expectedRecoveryPaisa - a.expectedRecoveryPaisa,
    );

  // 1. Revenue Leakage Prediction per platform
  const platformSet = new Set<QCommPlatform>();
  for (const r of activeClaims) platformSet.add(r.platform);
  for (const p of data.payoutRecords) platformSet.add(p.platform);
  for (const po of data.poRecords) platformSet.add(po.platform);
  for (const rc of data.rateCards) platformSet.add(rc.platform);

  const revenueLeakageForecast: PlatformLeakageForecast[] = [...platformSet]
    .map((platform) => {
      const platPayouts = data.payoutRecords.filter((p) => p.platform === platform);
      const platPos = data.poRecords.filter((p) => p.platform === platform);
      const platClaims = activeClaims.filter((c) => c.platform === platform);

      const salesFromPayouts = platPayouts.reduce((s, p) => safe(s + paisa(p.grossSalesInr)), 0);
      const salesFromPos = platPos.reduce(
        (s, po) => safe(s + paisa(po.poQty * po.unitLandingPriceInr)),
        0,
      );
      const historicalSalesPaisa = Math.max(salesFromPayouts, salesFromPos);
      const historicalLeakagePaisa = platClaims.reduce(
        (s, c) => safe(s + balance(c).amountPaisa),
        0,
      );

      const rate =
        historicalSalesPaisa > 0
          ? Math.min(0.25, historicalLeakagePaisa / historicalSalesPaisa)
          : platClaims.length > 0
            ? 0.032
            : 0;

      // Compare recent 30d vs earlier claims for trend direction
      const cutoff30 = addDaysIso(asOf, -30);
      const recentLeak = platClaims
        .filter((c) => (c.docDate || c.createdAt).slice(0, 10) >= cutoff30)
        .reduce((s, c) => safe(s + balance(c).amountPaisa), 0);
      const earlierLeak = Math.max(0, historicalLeakagePaisa - recentLeak);
      const trendMultiplier =
        recentLeak > earlierLeak * 1.15 && earlierLeak > 0
          ? 1.12
          : earlierLeak > recentLeak * 1.15 && recentLeak > 0
            ? 0.9
            : 1.0;
      const trendDirection: "RISING" | "STABLE" | "IMPROVING" =
        trendMultiplier > 1.05 ? "RISING" : trendMultiplier < 0.95 ? "IMPROVING" : "STABLE";

      const baseline30d =
        recentLeak > 0
          ? recentLeak
          : historicalSalesPaisa > 0
            ? Math.round(historicalSalesPaisa * rate)
            : historicalLeakagePaisa;
      const predictedNext30dLeakagePaisa = Math.round(baseline30d * trendMultiplier);
      const sampleCount = platClaims.length + platPayouts.length;
      const confidencePct = Math.min(92, Math.max(40, 42 + sampleCount * 4));

      return {
        platform,
        historicalSalesPaisa,
        historicalLeakagePaisa,
        historicalLeakagePct: roundPct(rate * 100),
        predictedNext30dLeakagePaisa,
        predictedNext30dLeakageInr: toInr(predictedNext30dLeakagePaisa),
        trendDirection,
        confidencePct,
        sampleCount,
        formula:
          "Predicted 30d Leakage = Recent30dLeakage (or GrossSales × HistoricalLeakageRate) × TrendMultiplier",
        sourceRefs: platClaims.slice(0, 5).map((c) => ({
          collection: "reconciliations",
          id: c.id,
          label: `${c.poNumber} · ${c.issueType}`,
          platform,
          amountPaisa: balance(c).amountPaisa,
          route: "/reconciliation",
        })),
      };
    })
    .sort((a, b) => b.predictedNext30dLeakagePaisa - a.predictedNext30dLeakagePaisa);

  // 5. Payment Delay Prediction per platform
  const paymentDelayPredictions: PaymentDelayForecast[] = [...platformSet]
    .filter((platform) =>
      data.rateCards.some((r) => r.platform === platform && r.creditDays != null),
    )
    .map((platform) => {
      const rc = data.rateCards.find((r) => r.platform === platform);
      const contractedCreditDays = rc!.creditDays;
      const poDateByNum = new Map(
        data.poRecords
          .filter((po) => po.platform === platform)
          .map((po) => [po.poNumber.toUpperCase(), po.createdAt.slice(0, 10)]),
      );

      const observedLags: number[] = [];
      for (const p of data.payoutRecords.filter((x) => x.platform === platform)) {
        const poDate = poDateByNum.get(p.poNumber.toUpperCase());
        if (poDate && p.payoutDate) {
          const lag = daysBetween(poDate, p.payoutDate);
          if (lag >= 0 && lag <= 180) observedLags.push(lag);
        }
      }
      const medianSettlementDays =
        observedLags.length > 0 ? median(observedLags) : contractedCreditDays;
      const p75SettlementDays =
        observedLags.length > 0 ? percentile(observedLags, 75) : contractedCreditDays;
      const predictedDelayDays = Math.max(0, medianSettlementDays - contractedCreditDays);
      const riskLevel: "HIGH" | "MEDIUM" | "LOW" =
        predictedDelayDays >= 7 ? "HIGH" : predictedDelayDays >= 3 ? "MEDIUM" : "LOW";

      return {
        platform,
        contractedCreditDays,
        medianSettlementDays,
        p75SettlementDays,
        predictedDelayDays,
        riskLevel,
        sampleSize: observedLags.length,
        formula: "Predicted Delay = max(0, Median(PayoutDate − PoDate) − ContractedCreditDays)",
        sourceRefs: data.payoutRecords
          .filter((x) => x.platform === platform)
          .slice(0, 4)
          .map((p) => ({
            collection: "payoutRecords",
            id: p.id,
            label: `${p.poNumber} · Payout ${p.payoutDate}`,
            platform,
            amountPaisa: paisa(p.netPaidInr),
            route: "/reconciliation?tab=bank-utr",
          })),
      };
    });

  // 4. Cash-Flow Forecasting (7 / 14 / 30 / 60 days)
  let overdueReceivablesPaisa = 0;
  const overdueRefs: AiEvidenceRef[] = [],
    scheduledRefs: AiEvidenceRef[] = [];
  const expectedCashItems: Array<{
    expectedDate: string;
    amountPaisa: number;
    kind: "PAYOUT" | "CLAIM";
  }> = [];
  for (const row of data.invoices) {
    if (row.balance <= 0) continue;
    const overdue = row.due < asOf;
    const refs = overdue ? overdueRefs : scheduledRefs;
    if (refs.length < 8 && (overdue || row.due <= addDaysIso(asOf, 30)))
      refs.push({
        collection: "financeEvents",
        id: row.id,
        platform: row.platform,
        label: row.invoice + " · " + row.gstin + " · due " + row.due,
        amountPaisa: row.balance,
        route: "/finance",
      });
    if (overdue) overdueReceivablesPaisa = safe(overdueReceivablesPaisa + row.balance);
    else
      expectedCashItems.push({ expectedDate: row.due, amountPaisa: row.balance, kind: "PAYOUT" });
  }
  for (const pred of claimRecoveryPredictions) {
    const settleDays =
      pred.status === "DISPUTE_SUBMITTED" ? 12 : pred.status === "CLAIMS_SUSPENSE" ? 18 : 28;
    expectedCashItems.push({
      expectedDate: addDaysIso(asOf, settleDays),
      amountPaisa: pred.expectedRecoveryPaisa,
      kind: "CLAIM",
    });
  }

  const horizons: readonly (7 | 14 | 30 | 60)[] = [7, 14, 30, 60];
  const cashFlowBuckets: CashFlowBucket[] = horizons.map((horizonDays) => {
    const horizonDate = addDaysIso(asOf, horizonDays);
    const inWindow = expectedCashItems.filter(
      (i) => i.expectedDate >= asOf && i.expectedDate <= horizonDate,
    );
    const expectedPayoutInflowPaisa = inWindow
      .filter((i) => i.kind === "PAYOUT")
      .reduce((s, i) => safe(s + i.amountPaisa), 0);
    const expectedClaimRecoveryPaisa = inWindow
      .filter((i) => i.kind === "CLAIM")
      .reduce((s, i) => safe(s + i.amountPaisa), 0);
    const totalProjectedInflowPaisa = expectedPayoutInflowPaisa;
    return {
      horizonDays,
      expectedPayoutInflowPaisa,
      expectedClaimRecoveryPaisa,
      totalProjectedInflowPaisa,
      totalProjectedInflowInr: toInr(totalProjectedInflowPaisa),
      openItemCount: inWindow.filter((x) => x.kind === "PAYOUT").length,
    };
  });

  // 6. Stockout Prediction
  const stockoutPredictions: StockoutPrediction[] = data.darkStoreStocks
    .map((ds) => {
      const sku = skuByCode.get(ds.internalSku.toUpperCase());
      const drr = Math.max(0, ds.dailyRunRate);
      const daysUntilStockout =
        drr > 0 ? roundPct(ds.onHandUnits / drr) : ds.onHandUnits === 0 ? 0 : 99;
      const predictedStockoutDate = addDaysIso(asOf, Math.min(90, Math.floor(daysUntilStockout)));
      const riskTier: StockoutPrediction["riskTier"] =
        daysUntilStockout <= 2
          ? "CRITICAL_48H"
          : daysUntilStockout <= 7
            ? "HIGH_7D"
            : daysUntilStockout <= 14
              ? "WATCH_14D"
              : "HEALTHY";
      const oosDaysIn14 = Math.max(0, 14 - daysUntilStockout);
      const unitMrpPaisa = paisa(sku?.mrp ?? 0);
      const projectedLostGmv14dPaisa = Math.round(oosDaysIn14 * drr * unitMrpPaisa);
      const projectedAdWaste14dPaisa = Math.round(oosDaysIn14 * paisa(ds.dailyAdSpendInr ?? 0));

      return {
        id: ds.id,
        platform: ds.platform,
        city: ds.city,
        darkStoreCode: ds.darkStoreCode,
        internalSku: ds.internalSku,
        skuTitle: ds.skuTitle || sku?.title || ds.internalSku,
        onHandUnits: ds.onHandUnits,
        dailyRunRate: drr,
        daysUntilStockout,
        predictedStockoutDate,
        riskTier,
        projectedLostGmv14dPaisa,
        projectedAdWaste14dPaisa,
        formula:
          "DaysToStockout = OnHandUnits / DailyRunRate; LostGMV14d = max(0, 14 − Days) × DRR × MRP",
        sourceRefs: [
          {
            collection: "darkStoreStocks",
            id: ds.id,
            label: `${ds.platform} ${ds.darkStoreCode} (${ds.city}) · ${ds.internalSku}`,
            platform: ds.platform,
            amountPaisa: projectedLostGmv14dPaisa,
            route: "/stockouts?tab=radar",
          },
        ],
      };
    })
    .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);

  // 7. Expiry Loss Forecasting
  const drrBySku = new Map<string, number>();
  for (const ds of data.darkStoreStocks) {
    const k = ds.internalSku.toUpperCase();
    drrBySku.set(k, (drrBySku.get(k) ?? 0) + Math.max(0, ds.dailyRunRate));
  }
  const minGateDefault = data.rateCards.reduce(
    (max, rc) => Math.max(max, rc.minShelfLifePct ?? 65),
    65,
  );

  const expiryLossForecasts: ExpiryLossForecast[] = data.inventoryBatches
    .filter((b) => b.qtyAvailable > 0)
    .map((b) => {
      const sku = skuByCode.get(b.internalSku.toUpperCase());
      const totalShelfDays = Math.max(1, daysBetween(b.manufacturedDate, b.expiryDate));
      const daysToExpiry = daysBetween(asOf, b.expiryDate);
      const remainingShelfLifePct = roundPct(Math.max(0, (daysToExpiry / totalShelfDays) * 100));
      const minGatePct = minGateDefault;
      const gateBreachDaysLeft = Math.floor(daysToExpiry - (totalShelfDays * minGatePct) / 100);
      const skuDrr = drrBySku.get(b.internalSku.toUpperCase()) ?? 0;
      const sellableBeforeGate = Math.max(0, Math.floor(Math.max(0, gateBreachDaysLeft) * skuDrr));
      const atRiskUnits =
        gateBreachDaysLeft <= 0 ? b.qtyAvailable : Math.max(0, b.qtyAvailable - sellableBeforeGate);

      // Value at MRP when !canViewCogs, or landed COGS when canViewCogs
      const unitValuePaisa =
        data.canViewCogs && sku?.baseCogs != null
          ? paisa(sku.baseCogs)
          : paisa(b.mrpInr ?? sku?.mrp ?? 0);
      const projectedExpiryLossPaisa = Math.round(atRiskUnits * unitValuePaisa);

      const riskWindow: ExpiryLossForecast["riskWindow"] =
        gateBreachDaysLeft <= 0
          ? "EXPIRED_OR_BLOCKED"
          : gateBreachDaysLeft <= 15
            ? "BREACH_15D"
            : gateBreachDaysLeft <= 30
              ? "BREACH_30D"
              : gateBreachDaysLeft <= 60
                ? "BREACH_60D"
                : "SAFE";

      return {
        batchId: b.id,
        batchNumber: b.batchNumber,
        internalSku: b.internalSku,
        skuTitle: sku?.title || b.internalSku,
        warehouseLocation: b.warehouseLocation,
        expiryDate: b.expiryDate,
        daysToExpiry,
        remainingShelfLifePct,
        minGatePct,
        qtyAvailable: b.qtyAvailable,
        atRiskUnits,
        projectedExpiryLossPaisa,
        projectedExpiryLossInr: toInr(projectedExpiryLossPaisa),
        riskWindow,
        formula:
          "AtRiskUnits = max(0, QtyAvailable − max(0, DaysUntilShelfLifeGateBreach) × SKU_DRR)",
        sourceRefs: [
          {
            collection: "inventoryBatches",
            id: b.id,
            label: `Batch ${b.batchNumber} · ${b.internalSku} (Exp ${b.expiryDate})`,
            amountPaisa: projectedExpiryLossPaisa,
            route: "/stockouts?tab=batches",
          },
        ],
      };
    })
    .filter((f) => f.riskWindow !== "SAFE" || f.atRiskUnits > 0)
    .sort((a, b) => b.projectedExpiryLossPaisa - a.projectedExpiryLossPaisa);

  // 8. Margin Deterioration Alerts
  const marginDeteriorationAlerts: MarginDeteriorationAlert[] = [];
  const salesBySku = new Map<
    string,
    { grossPaisa: number; commPaisa: number; adPaisa: number; units: number; ids: string[] }
  >();
  for (const p of data.payoutRecords) {
    const k = p.internalSku.toUpperCase();
    const cur = salesBySku.get(k) ?? { grossPaisa: 0, commPaisa: 0, adPaisa: 0, units: 0, ids: [] };
    cur.grossPaisa = safe(cur.grossPaisa + paisa(p.grossSalesInr));
    cur.commPaisa = safe(cur.commPaisa + paisa(p.commissionInr ?? 0));
    cur.adPaisa = safe(cur.adPaisa + paisa(p.adSpendInr ?? 0));
    const skuRef = skuByCode.get(k);
    const estUnits = skuRef?.mrp ? Math.max(0, Math.round(p.grossSalesInr / skuRef.mrp)) : 0;
    cur.units += estUnits;
    cur.ids.push(p.id);
    salesBySku.set(k, cur);
  }
  const leakBySku = new Map<string, { leakPaisa: number; ids: string[] }>();
  for (const c of activeClaims) {
    const k = c.internalSku.toUpperCase();
    const cur = leakBySku.get(k) ?? { leakPaisa: 0, ids: [] };
    cur.leakPaisa = safe(cur.leakPaisa + balance(c).outstandingPaisa);
    cur.ids.push(c.id);
    leakBySku.set(k, cur);
  }

  for (const sku of data.skus) {
    const k = sku.internalSku.toUpperCase();
    const s = salesBySku.get(k);
    const l = leakBySku.get(k);
    const grossPaisa = s?.grossPaisa ?? 0;
    const leakPaisa = l?.leakPaisa ?? 0;
    if (grossPaisa <= 0 && leakPaisa <= 0) continue;

    const commPaisa = s?.commPaisa ?? 0;
    const adPaisa = s?.adPaisa ?? 0;
    const deductionRatePct =
      grossPaisa > 0 ? roundPct(((commPaisa + leakPaisa) / grossPaisa) * 100) : 100;
    const adAcosPct = grossPaisa > 0 ? roundPct((adPaisa / grossPaisa) * 100) : 0;

    const cogsPaisa = data.canViewCogs ? Math.round((s?.units ?? 0) * paisa(sku.baseCogs)) : 0;
    const netContributionPaisa = grossPaisa - commPaisa - adPaisa - leakPaisa - cogsPaisa;
    const netMarginPct =
      grossPaisa > 0 ? roundPct((netContributionPaisa / grossPaisa) * 100) : -100;

    const isEroding =
      (data.canViewCogs && netContributionPaisa < 0) ||
      deductionRatePct >= 28 ||
      adAcosPct >= 25 ||
      (grossPaisa > 0 && leakPaisa / grossPaisa >= 0.08);

    if (isEroding) {
      const erosionPaisa =
        data.canViewCogs && netContributionPaisa < 0
          ? Math.abs(netContributionPaisa)
          : safe(leakPaisa + Math.max(0, adPaisa - Math.round(grossPaisa * 0.15)));
      const severity: MarginDeteriorationAlert["severity"] =
        (data.canViewCogs && netContributionPaisa < 0) || deductionRatePct >= 35
          ? "CRITICAL"
          : deductionRatePct >= 28 || adAcosPct >= 25
            ? "HIGH"
            : "MEDIUM";
      marginDeteriorationAlerts.push({
        id: `margin-sku-${sku.id}`,
        scope: "SKU",
        label: `${sku.internalSku} · ${sku.title}`,
        internalSku: sku.internalSku,
        severity,
        grossSalesPaisa: grossPaisa,
        deductionRatePct,
        adAcosPct,
        estimatedMonthlyErosionPaisa: erosionPaisa,
        estimatedMonthlyErosionInr: toInr(erosionPaisa),
        ...(data.canViewCogs ? { netMarginPct } : {}),
        reason:
          data.canViewCogs && netContributionPaisa < 0
            ? `Negative net contribution (${netMarginPct}%) driven by ${deductionRatePct}% combined deductions & ${adAcosPct}% ACOS.`
            : `Elevated channel deductions (${deductionRatePct}%) and/or ad spend (${adAcosPct}% ACOS) eroding SKU margin.`,
        formula: data.canViewCogs
          ? "NetContribution = GrossSales − Commissions − AdSpend − OpenLeakage − LandedCOGS"
          : "DeductionRate = (Commissions + OpenLeakage) / GrossSales",
        sourceRefs: [
          {
            collection: "skus",
            id: sku.id,
            label: `${sku.internalSku} · ${sku.title}`,
            amountPaisa: erosionPaisa,
            route: "/profitability",
          },
          ...(l?.ids.slice(0, 2).map((cid) => ({
            collection: "reconciliations",
            id: cid,
            label: `Open claim ${cid}`,
            route: "/reconciliation",
          })) ?? []),
        ],
      });
    }
  }
  marginDeteriorationAlerts.sort(
    (a, b) => b.estimatedMonthlyErosionPaisa - a.estimatedMonthlyErosionPaisa,
  );

  // 9. Abnormal Deduction Detection (Median + 3 × 1.4826 × MAD)
  const abnormalDeductions: AbnormalDeductionAnomaly[] = [];
  const groups = new Map<string, number[]>();
  const distributions = new Map<string, ReturnType<typeof peerDistribution>>();
  for (const c of activeClaims) {
    const amount = balance(c).amountPaisa;
    for (const key of [c.platform, c.platform + "|" + c.issueType]) {
      const group = groups.get(key) ?? [];
      group.push(amount);
      groups.set(key, group);
    }
  }
  for (const c of activeClaims) {
    const amountPaisa = balance(c).amountPaisa;
    if (amountPaisa <= 0) continue;
    const exact = c.platform + "|" + c.issueType;
    const key = groups.get(exact)!.length >= 3 ? exact : c.platform;
    const peers = groups.get(key)!;
    if (peers.length < 3) continue;
    let distribution = distributions.get(key);
    if (!distribution) {
      distribution = peerDistribution(peers);
      distributions.set(key, distribution);
    }
    const { med, mad } = distribution(amountPaisa);
    // Robust threshold: median + max(0.8 * median, 3 * 1.4826 * MAD)
    const threshold = Math.round(med + Math.max(med * 0.8, 3 * 1.4826 * mad));
    if (med > 0 && amountPaisa > threshold) {
      const multiple = roundPct(amountPaisa / med);
      abnormalDeductions.push({
        claimId: c.id,
        poNumber: c.poNumber,
        platform: c.platform,
        sku: c.internalSku,
        issueType: c.issueType,
        amountPaisa,
        amountInr: toInr(amountPaisa),
        peerMedianPaisa: med,
        madThresholdPaisa: threshold,
        deviationMultiple: multiple,
        peerCount: peers.length - 1,
        explanation: `${c.platform} ${c.issueType} on ${c.poNumber} is ${multiple}× the peer median (₹${toInr(med).toLocaleString("en-IN")}) across ${peers.length - 1} comparable records.`,
        formula: "Outlier if Amount > Median + max(0.8 × Median, 3 × 1.4826 × MAD)",
        sourceRefs: [
          {
            collection: "reconciliations",
            id: c.id,
            label: `${c.platform} ${c.poNumber} · ₹${toInr(amountPaisa).toLocaleString("en-IN")}`,
            platform: c.platform,
            amountPaisa,
            route: "/reconciliation",
          },
        ],
      });
    }
  }
  abnormalDeductions.sort((a, b) => b.amountPaisa - a.amountPaisa);

  // Portfolio rollup summary
  const predicted30dLeakagePaisa = revenueLeakageForecast.reduce(
    (s, r) => safe(s + r.predictedNext30dLeakagePaisa),
    0,
  );
  const totalOpenClaimsPaisa = claimRecoveryPredictions.reduce(
    (s, c) => safe(s + c.outstandingPaisa),
    0,
  );
  const expectedRecoveryPaisa = claimRecoveryPredictions.reduce(
    (s, c) => safe(s + c.expectedRecoveryPaisa),
    0,
  );
  const conservativeRecoveryPaisa = Math.round(expectedRecoveryPaisa * 0.78);
  const optimisticRecoveryPaisa = Math.min(
    totalOpenClaimsPaisa,
    Math.round(expectedRecoveryPaisa * 1.15),
  );
  const avgRecoveryProbabilityPct =
    totalOpenClaimsPaisa > 0 ? roundPct((expectedRecoveryPaisa / totalOpenClaimsPaisa) * 100) : 0;
  const bucket30 = cashFlowBuckets.find((b) => b.horizonDays === 30);
  const projected30dCashInflowPaisa = bucket30?.totalProjectedInflowPaisa ?? 0;
  const projectedExpiryLossPaisa = expiryLossForecasts.reduce(
    (s, e) => safe(s + e.projectedExpiryLossPaisa),
    0,
  );

  return {
    asOfDate: asOf,
    summary: {
      predicted30dLeakagePaisa,
      predicted30dLeakageInr: toInr(predicted30dLeakagePaisa),
      totalOpenClaimsPaisa,
      expectedRecoveryPaisa,
      expectedRecoveryInr: toInr(expectedRecoveryPaisa),
      conservativeRecoveryPaisa,
      optimisticRecoveryPaisa,
      avgRecoveryProbabilityPct,
      projected30dCashInflowPaisa,
      projected30dCashInflowInr: toInr(projected30dCashInflowPaisa),
      criticalStockoutCount: stockoutPredictions.filter(
        (s) => s.riskTier === "CRITICAL_48H" || s.riskTier === "HIGH_7D",
      ).length,
      projectedExpiryLossPaisa,
      projectedExpiryLossInr: toInr(projectedExpiryLossPaisa),
      marginAlertCount: marginDeteriorationAlerts.length,
      abnormalDeductionCount: abnormalDeductions.length,
    },
    revenueLeakageForecast,
    claimRecoveryPredictions,
    cashFlowForecast: {
      buckets: cashFlowBuckets,
      invoiceCount: data.invoices.length,
      overdueRefs,
      scheduledRefs,
      overdueReceivablesPaisa,
      overdueReceivablesInr: toInr(overdueReceivablesPaisa),
      formula:
        "Scheduled = open invoice balances due in the window. Claim estimates are separate and excluded from totals.",
    },
    paymentDelayPredictions,
    stockoutPredictions,
    expiryLossForecasts,
    marginDeteriorationAlerts,
    abnormalDeductions,
  };
}

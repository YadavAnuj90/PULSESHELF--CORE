import { balance, paisa, safe } from "../../common/finance";
import type {
  AiEvidenceRef,
  EffectiveRole,
  PayoutRecord,
  QCommPlatform,
  ReconciliationItem,
  SkuMaster,
} from "../../database/database.types";
import type { ContractRenewalReminder } from "./agreement.engine";
import type { PredictiveIntelligenceReport } from "./predictive.engine";

export interface CopilotContext {
  organizationName: string;
  asOfDate: string;
  role: EffectiveRole;
  canViewCogs: boolean;
  reconciliations: ReconciliationItem[];
  payoutRecords: PayoutRecord[];
  skus: SkuMaster[];
  predictive: PredictiveIntelligenceReport;
  renewals: ContractRenewalReminder[];
}

export interface CopilotKeyMetric {
  label: string;
  value: string;
  amountPaisa?: number;
  tone?: "emerald" | "amber" | "rose" | "neutral";
}

export interface CopilotAnswer {
  question: string;
  intent:
    | "PLATFORM_PROFITABILITY_DECLINE"
    | "DISPUTE_TODAY"
    | "OVERDUE_MONEY"
    | "LOSING_SKUS"
    | "HIGHEST_DEDUCTIONS_MARKETPLACE"
    | "LAST_MONTH_MARGIN_DECLINE"
    | "CASHFLOW_FORECAST"
    | "STOCKOUT_EXPIRY_RISK"
    | "AGREEMENT_RENEWALS"
    | "GENERAL_BRIEF";
  answer: string;
  keyMetrics: CopilotKeyMetric[];
  formula: string;
  confidencePct: number;
  cogsRestricted: boolean;
  evidenceRefs: AiEvidenceRef[];
  recommendedRoute: string;
  suggestedFollowUps: string[];
  asOfDate: string;
}

export interface ExecutiveReport {
  generatedAt: string;
  asOfDate: string;
  organizationName: string;
  persona: EffectiveRole;
  cogsIncluded: boolean;
  headline: string;
  sections: Array<{
    title: string;
    narrative: string;
    metrics: CopilotKeyMetric[];
    evidenceRefs: AiEvidenceRef[];
  }>;
  topDecisionsToday: string[];
  markdownReport: string;
}

function fmtInrPaisa(p: number): string {
  const sign = p < 0 ? "-" : "";
  const abs = Math.abs(p) / 100;
  return `${sign}₹${abs.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

export function isOverdueQuestion(question: string) {
  const q = question.toLowerCase();
  return (
    !/(dispute|claim).*(today|now|urgent|first|priorit)|which deductions/.test(q) &&
    /(overdue|past due|unpaid|receivable|owes|pending cash)/.test(q)
  );
}

export function detectPlatform(question: string, explicit?: QCommPlatform): QCommPlatform | null {
  if (explicit) return explicit;
  const q = question.toLowerCase();
  if (/\bblinkit\b/.test(q)) return "Blinkit";
  if (/\bzepto\b/.test(q)) return "Zepto";
  if (/\b(instamart|swiggy)\b/.test(q)) return "Instamart";
  if (/\b(minutes|flipkart)\b/.test(q)) return "Minutes";
  if (/\b(bigbasket|bb)\b/.test(q)) return "BigBasket";
  return null;
}

export function answerFinancialQuestion(
  ctx: CopilotContext,
  question: string,
  options?: { platform?: QCommPlatform; month?: string },
): CopilotAnswer {
  const q = question.toLowerCase();
  const targetPlatform = detectPlatform(question, options?.platform);
  const activeClaims = ctx.reconciliations.filter((r) => !r.inactive);
  const skuByCode = new Map(ctx.skus.map((s) => [s.internalSku.toUpperCase(), s]));

  // 1. "Which deductions should I dispute today?"
  if (/(dispute|claim).*(today|now|urgent|first|priorit)|which deductions/.test(q)) {
    const ranked = ctx.predictive.claimRecoveryPredictions
      .filter((c) => (!targetPlatform || c.platform === targetPlatform) && c.hoursRemaining > 0)
      .slice(0, 6);
    const totalExpected = ranked.reduce((s, r) => safe(s + r.expectedRecoveryPaisa), 0);
    const urgent48 = ranked.filter((r) => r.hoursRemaining <= 48);

    const topLine =
      ranked.length === 0
        ? `No open dispute-eligible deductions found${targetPlatform ? ` for ${targetPlatform}` : ""}.`
        : `Prioritize ${ranked.length} claim(s) today (${urgent48.length} within 48h SLA), representing ${fmtInrPaisa(totalExpected)} in probability-weighted expected recovery. Top action: ${ranked[0].platform} ${ranked[0].poNumber} (${ranked[0].issueType}) — ${fmtInrPaisa(ranked[0].outstandingPaisa)} open, ${ranked[0].recoveryProbabilityPct}% win probability, Priority ${ranked[0].priorityScore}/100.`;

    return {
      question,
      intent: "DISPUTE_TODAY",
      answer: topLine,
      keyMetrics: [
        { label: "Top Claims Ranked", value: String(ranked.length), tone: "neutral" },
        {
          label: "Urgent (<48h SLA)",
          value: String(urgent48.length),
          tone: urgent48.length > 0 ? "rose" : "emerald",
        },
        {
          label: "Expected Recovery",
          value: fmtInrPaisa(totalExpected),
          amountPaisa: totalExpected,
          tone: "emerald",
        },
      ],
      formula:
        "PriorityScore = SLAUrgencyWeight(0–40) + ExpectedRecoveryImpact(0–45) + EvidenceReadiness(0–15)",
      confidencePct: ranked.length > 0 ? 89 : 70,
      cogsRestricted: false,
      evidenceRefs: ranked.flatMap((r) => r.sourceRefs),
      recommendedRoute: "/reconciliation",
      suggestedFollowUps: [
        "How much money is overdue?",
        "Which marketplace has the highest deductions?",
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // 2. "How much money is overdue?"
  if (isOverdueQuestion(q)) {
    const flow = ctx.predictive.cashFlowForecast;
    const amount = flow.overdueReceivablesPaisa;

    return {
      question,
      intent: "OVERDUE_MONEY",
      answer:
        (flow.invoiceCount
          ? fmtInrPaisa(amount) + " overdue on posted invoices"
          : "No invoices posted. Overdue balance unavailable") +
        (targetPlatform ? " for " + targetPlatform : "") +
        ". Claim deadlines are tracked separately.",
      keyMetrics: [
        {
          label: "Overdue invoices",
          value: flow.invoiceCount ? fmtInrPaisa(amount) : "No data",
          amountPaisa: amount,
          tone: amount ? "rose" : ("emerald" as const),
        },
      ],
      formula:
        "Sum of open ledger balances with invoice due date before today (IST). Claim deadlines excluded.",
      confidencePct: flow.invoiceCount ? 100 : 0,
      cogsRestricted: false,
      evidenceRefs: flow.overdueRefs,
      recommendedRoute: "/finance",
      suggestedFollowUps: [
        "Which deductions should I dispute today?",
        "What is our 30-day cash-flow forecast?",
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // 3. "Which SKUs are losing money?"
  if (/(losing money|loss[- ]?making|unprofitable|negative margin|worst sku)/.test(q)) {
    if (!ctx.canViewCogs) {
      return {
        question,
        intent: "LOSING_SKUS",
        answer:
          "SKU-level landed COGS and net profit figures are restricted for your role (COGS masking enforced server-side). You can still review high-deduction and OOS ad-waste SKUs on the Supply & Claims desks.",
        keyMetrics: [
          { label: "COGS Access", value: "Restricted by Role", tone: "amber" },
          {
            label: "High-Deduction Alerts",
            value: String(ctx.predictive.marginDeteriorationAlerts.length),
            tone: "amber",
          },
        ],
        formula: "RBAC Policy: COGS & Net Margin fields are stripped for ops / agency_buyer seats.",
        confidencePct: 100,
        cogsRestricted: true,
        evidenceRefs: ctx.predictive.marginDeteriorationAlerts
          .slice(0, 5)
          .flatMap((a) => a.sourceRefs),
        recommendedRoute: "/reconciliation",
        suggestedFollowUps: [
          "Which deductions should I dispute today?",
          "Which marketplace has the highest deductions?",
        ],
        asOfDate: ctx.asOfDate,
      };
    }

    function bySku<T extends { internalSku: string }>(rows: T[]) {
      const grouped = new Map<string, T[]>();
      for (const row of rows) {
        const key = row.internalSku.toUpperCase();
        const bucket = grouped.get(key) ?? [];
        bucket.push(row);
        grouped.set(key, bucket);
      }
      return grouped;
    }
    const sales = bySku(ctx.payoutRecords),
      cases = bySku(activeClaims);
    const skuStats = ctx.skus
      .filter((s) => s.mrp > 0)
      .map((sku) => {
        const payouts = sales.get(sku.internalSku.toUpperCase()) ?? [];
        const claims = cases.get(sku.internalSku.toUpperCase()) ?? [];
        const gross = payouts.reduce((s, p) => safe(s + paisa(p.grossSalesInr)), 0);
        const fees = payouts.reduce(
          (s, p) => safe(s + paisa(p.commissionInr ?? 0) + paisa(p.adSpendInr ?? 0)),
          0,
        );
        const unitPrice = sku.mrp;
        const units = payouts.reduce(
          (s, p) => s + Math.max(0, Math.round((p.grossSalesInr || 0) / unitPrice)),
          0,
        );
        const leak = claims.reduce((s, c) => safe(s + balance(c).outstandingPaisa), 0);
        const cogs = Math.round(units * paisa(sku.baseCogs));
        const net = gross - fees - leak - cogs;
        return { sku, gross, fees, leak, cogs, net, claimIds: claims.map((c) => c.id) };
      })
      .filter((x) => x.net < 0 || (x.gross === 0 && x.leak > 0))
      .sort((a, b) => a.net - b.net);

    const totalLossPaisa = skuStats.reduce((s, x) => safe(s + Math.abs(x.net)), 0);
    const answer =
      skuStats.length === 0
        ? `All active SKUs currently show non-negative net contribution${targetPlatform ? ` on ${targetPlatform}` : ""}.`
        : `${skuStats.length} SKU(s) are currently losing money (combined net loss ${fmtInrPaisa(totalLossPaisa)}). Worst performer: ${skuStats[0].sku.internalSku} (${skuStats[0].sku.title}) at ${fmtInrPaisa(skuStats[0].net)} net contribution, driven by ${fmtInrPaisa(skuStats[0].fees)} in fees/ads and ${fmtInrPaisa(skuStats[0].leak)} in open deduction leakage.`;

    return {
      question,
      intent: "LOSING_SKUS",
      answer,
      keyMetrics: [
        {
          label: "Loss-Making SKUs",
          value: String(skuStats.length),
          tone: skuStats.length > 0 ? "rose" : "emerald",
        },
        {
          label: "Combined Net Loss",
          value: fmtInrPaisa(totalLossPaisa),
          amountPaisa: totalLossPaisa,
          tone: totalLossPaisa > 0 ? "rose" : "emerald",
        },
        ...(skuStats[0]
          ? [{ label: "Worst SKU", value: skuStats[0].sku.internalSku, tone: "rose" as const }]
          : []),
      ],
      formula:
        "SKU Net Contribution = GrossSales − (Commissions + Handling + Ads) − OpenLeakage − (SettledUnits × LandedCOGS)",
      confidencePct: 92,
      cogsRestricted: false,
      evidenceRefs: skuStats.slice(0, 6).map((x) => ({
        collection: "skus",
        id: x.sku.id,
        label: `${x.sku.internalSku} · Net ${fmtInrPaisa(x.net)} (Leak ${fmtInrPaisa(x.leak)})`,
        amountPaisa: x.net,
        route: "/profitability",
      })),
      recommendedRoute: "/profitability",
      suggestedFollowUps: [
        "Why did my Blinkit profitability decrease?",
        "What caused last month's margin decline?",
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // 4. "Which marketplace has the highest deductions?"
  if (/(highest|most|largest|top).*(deduct|leak|shortage|rtv)|marketplace.*deduct/.test(q)) {
    const byPlatform = new Map<
      QCommPlatform,
      {
        totalPaisa: number;
        openPaisa: number;
        grossPaisa: number;
        count: number;
        topIssue: string;
        refs: AiEvidenceRef[];
      }
    >();
    const issueBuckets = new Map<string, number>();

    for (const c of activeClaims) {
      const b = balance(c);
      const cur = byPlatform.get(c.platform) ?? {
        totalPaisa: 0,
        openPaisa: 0,
        grossPaisa: 0,
        count: 0,
        topIssue: c.issueType,
        refs: [],
      };
      cur.totalPaisa = safe(cur.totalPaisa + b.amountPaisa);
      cur.openPaisa = safe(cur.openPaisa + b.outstandingPaisa);
      cur.count += 1;
      if (cur.refs.length < 3) {
        cur.refs.push({
          collection: "reconciliations",
          id: c.id,
          label: `${c.platform} ${c.poNumber} · ${c.issueType}`,
          platform: c.platform,
          amountPaisa: b.amountPaisa,
          route: "/reconciliation",
        });
      }
      byPlatform.set(c.platform, cur);
      const ik = `${c.platform}::${c.issueType}`;
      issueBuckets.set(ik, safe((issueBuckets.get(ik) ?? 0) + b.amountPaisa));
    }
    for (const p of ctx.payoutRecords) {
      const cur = byPlatform.get(p.platform);
      if (cur) cur.grossPaisa = safe(cur.grossPaisa + paisa(p.grossSalesInr));
    }

    const ranked = [...byPlatform.entries()]
      .map(([platform, stats]) => {
        const topIss = [...issueBuckets.entries()]
          .filter(([k]) => k.startsWith(`${platform}::`))
          .sort((a, b) => b[1] - a[1])[0];
        return {
          platform,
          ...stats,
          topIssue: topIss ? topIss[0].split("::")[1] : stats.topIssue,
          ratePct:
            stats.grossPaisa > 0
              ? Math.round((stats.totalPaisa / stats.grossPaisa) * 1000) / 10
              : null,
        };
      })
      .sort((a, b) => b.totalPaisa - a.totalPaisa);

    const leader = ranked[0];
    const answer = leader
      ? `${leader.platform} has the highest recorded deductions at ${fmtInrPaisa(leader.totalPaisa)} across ${leader.count} claim(s) (${fmtInrPaisa(leader.openPaisa)} still open${leader.ratePct !== null ? `, ${leader.ratePct}% of gross sales` : ""}). Primary driver: ${leader.topIssue}.`
      : "No marketplace deductions recorded yet in this workspace.";

    return {
      question,
      intent: "HIGHEST_DEDUCTIONS_MARKETPLACE",
      answer,
      keyMetrics: ranked.slice(0, 3).map((r, i) => ({
        label: `#${i + 1} ${r.platform}`,
        value: `${fmtInrPaisa(r.totalPaisa)} (${r.count})`,
        amountPaisa: r.totalPaisa,
        tone: i === 0 ? "rose" : "amber",
      })),
      formula:
        "Marketplace Deductions = Sum(Original Discrepancy Paise across active PO/GRN/RTV claims per platform)",
      confidencePct: 95,
      cogsRestricted: false,
      evidenceRefs: ranked.flatMap((r) => r.refs).slice(0, 8),
      recommendedRoute: "/reconciliation",
      suggestedFollowUps: [
        "Which deductions should I dispute today?",
        `Why did my ${leader?.platform ?? "Blinkit"} profitability decrease?`,
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // 5. "Why did my Blinkit profitability decrease?" (Platform-specific or general profitability)
  if (targetPlatform && /(profit|margin|decreas|drop|fall|down|erod|why)/.test(q)) {
    const platPayouts = ctx.payoutRecords.filter((p) => p.platform === targetPlatform);
    const platClaims = activeClaims.filter((c) => c.platform === targetPlatform);
    const grossPaisa = platPayouts.reduce((s, p) => safe(s + paisa(p.grossSalesInr)), 0);
    const commPaisa = platPayouts.reduce((s, p) => safe(s + paisa(p.commissionInr ?? 0)), 0);
    const adPaisa = platPayouts.reduce((s, p) => safe(s + paisa(p.adSpendInr ?? 0)), 0);
    const leakPaisa = platClaims.reduce((s, c) => safe(s + balance(c).outstandingPaisa), 0);
    const cogsPaisa = ctx.canViewCogs
      ? platPayouts.reduce((s, p) => {
          const sku = skuByCode.get(p.internalSku.toUpperCase());
          const estUnits = sku?.mrp ? Math.max(0, Math.round(p.grossSalesInr / sku.mrp)) : 0;
          return safe(s + Math.round(estUnits * paisa(sku?.baseCogs ?? 0)));
        }, 0)
      : 0;

    const drivers = [
      { name: "Unresolved GRN/RTV Deductions", amountPaisa: leakPaisa },
      { name: "Marketplace Commissions & Handling", amountPaisa: commPaisa },
      { name: "Sponsored Ad Spend", amountPaisa: adPaisa },
      ...(ctx.canViewCogs ? [{ name: "Landed COGS", amountPaisa: cogsPaisa }] : []),
    ].sort((a, b) => b.amountPaisa - a.amountPaisa);

    const netPaisa = grossPaisa - commPaisa - adPaisa - leakPaisa - cogsPaisa;
    const marginPct = grossPaisa > 0 ? Math.round((netPaisa / grossPaisa) * 1000) / 10 : 0;
    const abnormalCount = ctx.predictive.abnormalDeductions.filter(
      (a) => a.platform === targetPlatform,
    ).length;

    const topDriver = drivers[0];
    const answer =
      grossPaisa === 0 && leakPaisa === 0
        ? `No ${targetPlatform} settlement or deduction records found yet. Import ${targetPlatform} payout sheets to diagnose profitability drivers.`
        : `${targetPlatform} profitability pressure is led by ${topDriver.name} (${fmtInrPaisa(topDriver.amountPaisa)}), alongside ${fmtInrPaisa(leakPaisa)} in unresolved GRN/RTV leakage across ${platClaims.length} open claims (${abnormalCount} statistical anomalies) and ${fmtInrPaisa(adPaisa)} in ad spend${ctx.canViewCogs ? `. Net contribution currently stands at ${fmtInrPaisa(netPaisa)} (${marginPct}% of ${fmtInrPaisa(grossPaisa)} gross sales).` : " (COGS redacted for your role)."}`;

    return {
      question,
      intent: "PLATFORM_PROFITABILITY_DECLINE",
      answer,
      keyMetrics: [
        {
          label: `${targetPlatform} Gross Sales`,
          value: fmtInrPaisa(grossPaisa),
          amountPaisa: grossPaisa,
          tone: "neutral",
        },
        {
          label: "Open Leakage",
          value: fmtInrPaisa(leakPaisa),
          amountPaisa: leakPaisa,
          tone: leakPaisa > 0 ? "rose" : "emerald",
        },
        {
          label: "Commissions + Ads",
          value: fmtInrPaisa(safe(commPaisa + adPaisa)),
          amountPaisa: safe(commPaisa + adPaisa),
          tone: "amber",
        },
        ...(ctx.canViewCogs
          ? [
              {
                label: "Net Contribution",
                value: `${fmtInrPaisa(netPaisa)} (${marginPct}%)`,
                amountPaisa: netPaisa,
                tone: netPaisa >= 0 ? ("emerald" as const) : ("rose" as const),
              },
            ]
          : []),
      ],
      formula: ctx.canViewCogs
        ? "Platform Net Contribution = GrossSales − Commissions − Handling − AdSpend − OpenLeakage − LandedCOGS"
        : "Platform Margin Pressure = Commissions + Handling + AdSpend + OpenLeakage",
      confidencePct: 90,
      cogsRestricted: !ctx.canViewCogs,
      evidenceRefs: [
        ...platClaims.slice(0, 4).map((c) => ({
          collection: "reconciliations",
          id: c.id,
          label: `${c.platform} ${c.poNumber} · ${c.issueType}`,
          platform: c.platform,
          amountPaisa: balance(c).outstandingPaisa,
          route: "/reconciliation",
        })),
        ...platPayouts.slice(0, 3).map((p) => ({
          collection: "payoutRecords",
          id: p.id,
          label: `${p.platform} ${p.poNumber} · Gross ${fmtInrPaisa(paisa(p.grossSalesInr))}`,
          platform: p.platform,
          amountPaisa: paisa(p.netPaidInr),
          route: "/profitability",
        })),
      ],
      recommendedRoute: "/profitability",
      suggestedFollowUps: [
        "Which SKUs are losing money?",
        "Which deductions should I dispute today?",
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // 6. "What caused last month's margin decline?"
  if (
    /(last month|margin decline|margin drop|margin fall|profit.*decreas|caused.*margin)/.test(q)
  ) {
    const byMonth = new Map<
      string,
      { gross: number; comm: number; ads: number; leak: number; cogs: number }
    >();
    const touch = (m: string) => {
      if (!byMonth.has(m)) byMonth.set(m, { gross: 0, comm: 0, ads: 0, leak: 0, cogs: 0 });
      return byMonth.get(m)!;
    };

    for (const p of ctx.payoutRecords) {
      const m = (p.payoutDate || ctx.asOfDate).slice(0, 7);
      const b = touch(m);
      b.gross = safe(b.gross + paisa(p.grossSalesInr));
      b.comm = safe(b.comm + paisa(p.commissionInr ?? 0));
      b.ads = safe(b.ads + paisa(p.adSpendInr ?? 0));
      if (ctx.canViewCogs) {
        const sku = skuByCode.get(p.internalSku.toUpperCase());
        const estUnits = sku?.mrp ? Math.max(0, Math.round(p.grossSalesInr / sku.mrp)) : 0;
        b.cogs = safe(b.cogs + Math.round(estUnits * paisa(sku?.baseCogs ?? 0)));
      }
    }
    for (const c of activeClaims) {
      const m = (c.docDate || c.createdAt).slice(0, 7);
      const b = touch(m);
      b.leak = safe(b.leak + balance(c).outstandingPaisa);
    }

    const months = [...byMonth.keys()].sort();
    const curMonth = options?.month ?? months[months.length - 1] ?? ctx.asOfDate.slice(0, 7);
    const prevMonth = months.length >= 2 ? months[months.length - 2] : null;
    const cur = byMonth.get(curMonth) ?? { gross: 0, comm: 0, ads: 0, leak: 0, cogs: 0 };
    const prev = prevMonth ? byMonth.get(prevMonth)! : null;

    const deltas = prev
      ? [
          { name: "GRN/RTV Deduction Leakage", delta: cur.leak - prev.leak },
          { name: "Commissions & Handling", delta: cur.comm - prev.comm },
          { name: "Sponsored Ad Spend", delta: cur.ads - prev.ads },
          ...(ctx.canViewCogs ? [{ name: "Landed COGS", delta: cur.cogs - prev.cogs }] : []),
        ].sort((a, b) => b.delta - a.delta)
      : [
          { name: "GRN/RTV Deduction Leakage", delta: cur.leak },
          { name: "Commissions & Handling", delta: cur.comm },
          { name: "Sponsored Ad Spend", delta: cur.ads },
        ].sort((a, b) => b.delta - a.delta);

    const curNet = cur.gross - cur.comm - cur.ads - cur.leak - cur.cogs;
    const prevNet = prev ? prev.gross - prev.comm - prev.ads - prev.leak - prev.cogs : null;
    const marginShift = prevNet !== null ? curNet - prevNet : null;

    const answer = prev
      ? `Comparing ${curMonth} vs. ${prevMonth}: net contribution shifted by ${fmtInrPaisa(marginShift ?? 0)}. Largest cost increase came from ${deltas[0].name} (${deltas[0].delta >= 0 ? "+" : ""}${fmtInrPaisa(deltas[0].delta)}). Current open deduction leakage is ${fmtInrPaisa(cur.leak)} and ad spend is ${fmtInrPaisa(cur.ads)}.`
      : `In ${curMonth} (single active period on record), margin erosion is primarily driven by ${deltas[0].name} (${fmtInrPaisa(deltas[0].delta)}), with ${ctx.predictive.marginDeteriorationAlerts.length} SKU margin alert(s) flagged.`;

    return {
      question,
      intent: "LAST_MONTH_MARGIN_DECLINE",
      answer,
      keyMetrics: [
        {
          label: `Period (${curMonth})`,
          value: fmtInrPaisa(cur.gross),
          amountPaisa: cur.gross,
          tone: "neutral",
        },
        {
          label: "Top Cost Driver",
          value: `${deltas[0].name}: ${fmtInrPaisa(deltas[0].delta)}`,
          amountPaisa: deltas[0].delta,
          tone: "rose",
        },
        {
          label: "Open Leakage",
          value: fmtInrPaisa(cur.leak),
          amountPaisa: cur.leak,
          tone: "amber",
        },
        ...(ctx.canViewCogs
          ? [
              {
                label: "Net Contribution",
                value: fmtInrPaisa(curNet),
                amountPaisa: curNet,
                tone: curNet >= 0 ? ("emerald" as const) : ("rose" as const),
              },
            ]
          : []),
      ],
      formula:
        "Period Variance = (CurrentMonth CostDriver − PriorMonth CostDriver) across Payouts & Reconciliations",
      confidencePct: prev ? 91 : 76,
      cogsRestricted: !ctx.canViewCogs,
      evidenceRefs: [
        ...ctx.predictive.marginDeteriorationAlerts.slice(0, 4).flatMap((a) => a.sourceRefs),
        ...activeClaims.slice(0, 3).map((c) => ({
          collection: "reconciliations",
          id: c.id,
          label: `${c.platform} ${c.poNumber} · ${c.issueType}`,
          platform: c.platform,
          amountPaisa: balance(c).outstandingPaisa,
          route: "/reconciliation",
        })),
      ].slice(0, 8),
      recommendedRoute: "/margins",
      suggestedFollowUps: [
        "Which SKUs are losing money?",
        "Which marketplace has the highest deductions?",
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // 7. Cashflow / Payment Delay
  if (/(cash|forecast|inflow|delay|payout timing)/.test(q)) {
    const b30 = ctx.predictive.cashFlowForecast.buckets.find((b) => b.horizonDays === 30);
    const slow = ctx.predictive.paymentDelayPredictions
      .filter((p) => p.sampleSize > 0)
      .sort((a, b) => b.predictedDelayDays - a.predictedDelayDays)[0];
    return {
      question,
      intent: "CASHFLOW_FORECAST",
      answer:
        (ctx.predictive.cashFlowForecast.invoiceCount
          ? fmtInrPaisa(b30?.totalProjectedInflowPaisa ?? 0) +
            " scheduled on invoices over 30 days."
          : "No posted invoices to forecast.") +
        " Separate estimated claim recoveries: " +
        fmtInrPaisa(b30?.expectedClaimRecoveryPaisa ?? 0) +
        ".",
      keyMetrics: [
        {
          label: "30-Day scheduled invoices",
          value: fmtInrPaisa(b30?.totalProjectedInflowPaisa ?? 0),
          amountPaisa: b30?.totalProjectedInflowPaisa ?? 0,
          tone: "emerald",
        },
        {
          label: "Overdue Balance",
          value: fmtInrPaisa(ctx.predictive.cashFlowForecast.overdueReceivablesPaisa),
          amountPaisa: ctx.predictive.cashFlowForecast.overdueReceivablesPaisa,
          tone: "rose",
        },
        ...(slow
          ? [
              {
                label: "Slowest Channel",
                value: `${slow.platform} (+${slow.predictedDelayDays}d)`,
                tone: "amber" as const,
              },
            ]
          : []),
      ],
      formula: ctx.predictive.cashFlowForecast.formula,
      confidencePct: 86,
      cogsRestricted: false,
      evidenceRefs: ctx.predictive.cashFlowForecast.scheduledRefs,
      recommendedRoute: "/finance",
      suggestedFollowUps: [
        "How much money is overdue?",
        "Which deductions should I dispute today?",
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // 8. Stockout / Expiry
  if (/(stockout|expiry|batch|fefo|inventory|replenish)/.test(q)) {
    const critical = ctx.predictive.stockoutPredictions.filter(
      (s) => s.riskTier === "CRITICAL_48H" || s.riskTier === "HIGH_7D",
    );
    const expiryLoss = ctx.predictive.summary.projectedExpiryLossPaisa;
    return {
      question,
      intent: "STOCKOUT_EXPIRY_RISK",
      answer: `${critical.length} dark-store SKU cluster(s) face stockout within 7 days, and ${ctx.predictive.expiryLossForecasts.length} warehouse batch(es) carry ${fmtInrPaisa(expiryLoss)} in projected shelf-life gate expiry exposure.`,
      keyMetrics: [
        {
          label: "7-Day Stockout Risks",
          value: String(critical.length),
          tone: critical.length > 0 ? "rose" : "emerald",
        },
        {
          label: "Projected Expiry Loss",
          value: fmtInrPaisa(expiryLoss),
          amountPaisa: expiryLoss,
          tone: expiryLoss > 0 ? "amber" : "emerald",
        },
      ],
      formula:
        "DaysToStockout = OnHand / DRR; ExpiryLoss = UnitsBreachingShelfLifeGateBeforeSellThrough × UnitValue",
      confidencePct: 88,
      cogsRestricted: false,
      evidenceRefs: [
        ...critical.slice(0, 4).flatMap((s) => s.sourceRefs),
        ...ctx.predictive.expiryLossForecasts.slice(0, 4).flatMap((e) => e.sourceRefs),
      ],
      recommendedRoute: "/stockouts",
      suggestedFollowUps: [
        "Which deductions should I dispute today?",
        "What is our 30-day cash-flow forecast?",
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // 9. Agreement renewals
  if (/(contract|agreement|renewal|expir.*rate|clause)/.test(q)) {
    const urgent = ctx.renewals.filter((r) =>
      ["EXPIRED", "CRITICAL_15D", "UPCOMING_30D"].includes(r.urgency),
    );
    return {
      question,
      intent: "AGREEMENT_RENEWALS",
      answer:
        urgent.length > 0
          ? `${urgent.length} marketplace agreement(s) require renewal attention (${urgent.map((u) => `${u.platform}: ${u.urgency}`).join(", ")}).`
          : `${ctx.renewals.length} commercial rate card(s)/agreement(s) tracked with no immediate <30d expiry.`,
      keyMetrics: [
        { label: "Contracts Tracked", value: String(ctx.renewals.length), tone: "neutral" },
        {
          label: "Urgent (<30d/Expired)",
          value: String(urgent.length),
          tone: urgent.length > 0 ? "amber" : "emerald",
        },
      ],
      formula:
        "DaysRemaining = EffectiveTo − AsOfDate across active RateCards and approved Investigation Agreements",
      confidencePct: 96,
      cogsRestricted: false,
      evidenceRefs: ctx.renewals.slice(0, 5).flatMap((r) => r.sourceRefs),
      recommendedRoute: "/intelligence?tab=agreements",
      suggestedFollowUps: [
        "Which marketplace has the highest deductions?",
        "Which deductions should I dispute today?",
      ],
      asOfDate: ctx.asOfDate,
    };
  }

  // Fallback executive overview grounded in workspace records
  return {
    question,
    intent: "GENERAL_BRIEF",
    answer: `Workspace snapshot (${ctx.organizationName}): ${fmtInrPaisa(ctx.predictive.summary.totalOpenClaimsPaisa)} open claims with ${fmtInrPaisa(ctx.predictive.summary.expectedRecoveryPaisa)} expected recovery (${ctx.predictive.summary.avgRecoveryProbabilityPct}% avg win probability), ${fmtInrPaisa(ctx.predictive.summary.predicted30dLeakagePaisa)} projected 30d leakage, and ${ctx.predictive.summary.criticalStockoutCount} critical dark-store stockout alert(s).`,
    keyMetrics: [
      {
        label: "Expected Recovery",
        value: fmtInrPaisa(ctx.predictive.summary.expectedRecoveryPaisa),
        amountPaisa: ctx.predictive.summary.expectedRecoveryPaisa,
        tone: "emerald",
      },
      {
        label: "30d Leakage Forecast",
        value: fmtInrPaisa(ctx.predictive.summary.predicted30dLeakagePaisa),
        amountPaisa: ctx.predictive.summary.predicted30dLeakagePaisa,
        tone: "rose",
      },
      {
        label: "30d Cash Inflow",
        value: fmtInrPaisa(ctx.predictive.summary.projected30dCashInflowPaisa),
        amountPaisa: ctx.predictive.summary.projected30dCashInflowPaisa,
        tone: "emerald",
      },
    ],
    formula:
      "Grounded rollup across active reconciliations, payout records, warehouse batches, and dark-store stocks.",
    confidencePct: 88,
    cogsRestricted: !ctx.canViewCogs,
    evidenceRefs: ctx.predictive.claimRecoveryPredictions.slice(0, 5).flatMap((c) => c.sourceRefs),
    recommendedRoute: "/dashboard",
    suggestedFollowUps: [
      "Why did my Blinkit profitability decrease?",
      "Which deductions should I dispute today?",
      "How much money is overdue?",
      "Which SKUs are losing money?",
    ],
    asOfDate: ctx.asOfDate,
  };
}

export function generatePersonalizedExecutiveReport(ctx: CopilotContext): ExecutiveReport {
  const s = ctx.predictive.summary;
  const topClaims = ctx.predictive.claimRecoveryPredictions.slice(0, 3);
  const topAnomaly = ctx.predictive.abnormalDeductions[0];
  const urgentRenewals = ctx.renewals.filter((r) =>
    ["EXPIRED", "CRITICAL_15D", "UPCOMING_30D"].includes(r.urgency),
  );

  const personaTitle =
    ctx.role === "founder"
      ? "Founder / CFO Executive Financial Intelligence Brief"
      : ctx.role === "ca"
        ? "Chartered Accountant Recovery, Tax & Controls Brief"
        : "Supply, Warehouse & Growth Ops Action Brief";

  const headline =
    ctx.role === "ops"
      ? `${ctx.organizationName}: ${s.criticalStockoutCount} critical stockout risk(s), ${ctx.predictive.expiryLossForecasts.length} expiring lot alert(s), and ${topClaims.length} priority claim proof packs to assemble today.`
      : `${ctx.organizationName}: ${fmtInrPaisa(s.expectedRecoveryPaisa)} expected cash recovery from ${fmtInrPaisa(s.totalOpenClaimsPaisa)} open claims, ${fmtInrPaisa(s.projected30dCashInflowPaisa)} scheduled on invoices over 30 days, and ${s.abnormalDeductionCount} abnormal deduction outlier(s).`;

  const sections: ExecutiveReport["sections"] = [
    {
      title: "1. Leakage Forecast & Priority Recovery Queue",
      narrative: `Next-30-day projected deduction leakage is ${fmtInrPaisa(s.predicted30dLeakagePaisa)}. Across open disputes, PulseShelf estimates ${fmtInrPaisa(s.expectedRecoveryPaisa)} in probability-weighted cash recovery (${s.avgRecoveryProbabilityPct}% weighted win rate).${topAnomaly ? ` Highest outlier: ${topAnomaly.platform} ${topAnomaly.poNumber} at ${topAnomaly.deviationMultiple}× peer median (${fmtInrPaisa(topAnomaly.amountPaisa)}).` : ""}`,
      metrics: [
        {
          label: "Expected Recovery",
          value: fmtInrPaisa(s.expectedRecoveryPaisa),
          amountPaisa: s.expectedRecoveryPaisa,
          tone: "emerald",
        },
        {
          label: "30d Leakage Forecast",
          value: fmtInrPaisa(s.predicted30dLeakagePaisa),
          amountPaisa: s.predicted30dLeakagePaisa,
          tone: "rose",
        },
        {
          label: "Abnormal Outliers",
          value: String(s.abnormalDeductionCount),
          tone: s.abnormalDeductionCount > 0 ? "amber" : "emerald",
        },
      ],
      evidenceRefs: topClaims.flatMap((c) => c.sourceRefs),
    },
    {
      title: "2. Cash-Flow & Settlement Timing Outlook",
      narrative: `Scheduled 30-day invoice balance stands at ${fmtInrPaisa(s.projected30dCashInflowPaisa)}, with ${fmtInrPaisa(ctx.predictive.cashFlowForecast.overdueReceivablesPaisa)} currently overdue past contractual credit windows.`,
      metrics: ctx.predictive.cashFlowForecast.buckets.slice(0, 3).map((b) => ({
        label: `${b.horizonDays}-Day scheduled invoices`,
        value: fmtInrPaisa(b.totalProjectedInflowPaisa),
        amountPaisa: b.totalProjectedInflowPaisa,
        tone: "emerald",
      })),
      evidenceRefs: [
        ...ctx.predictive.cashFlowForecast.overdueRefs,
        ...ctx.predictive.cashFlowForecast.scheduledRefs,
      ].slice(0, 8),
    },
    {
      title: "3. Supply Chain, Expiry & Margin Guardrails",
      narrative: `${s.criticalStockoutCount} dark-store cluster(s) face stockout within 7 days, and warehouse FEFO lots carry ${fmtInrPaisa(s.projectedExpiryLossPaisa)} in shelf-life gate exposure. ${s.marginAlertCount} margin deterioration alert(s) active${ctx.canViewCogs ? " (full COGS waterfall included)." : " (COGS masked per RBAC policy)."}`,
      metrics: [
        {
          label: "Stockout Risks (<=7d)",
          value: String(s.criticalStockoutCount),
          tone: s.criticalStockoutCount > 0 ? "rose" : "emerald",
        },
        {
          label: "Expiry Loss Forecast",
          value: fmtInrPaisa(s.projectedExpiryLossPaisa),
          amountPaisa: s.projectedExpiryLossPaisa,
          tone: "amber",
        },
        {
          label: "Margin Alerts",
          value: String(s.marginAlertCount),
          tone: s.marginAlertCount > 0 ? "amber" : "emerald",
        },
      ],
      evidenceRefs: [
        ...ctx.predictive.stockoutPredictions.slice(0, 2).flatMap((x) => x.sourceRefs),
        ...ctx.predictive.expiryLossForecasts.slice(0, 2).flatMap((x) => x.sourceRefs),
      ],
    },
    {
      title: "4. Commercial Agreement & Renewal Watch",
      narrative:
        urgentRenewals.length > 0
          ? `${urgentRenewals.length} commercial agreement(s) are expired or renewing within 30 days—initiate renegotiation before auto-renewal locks unfavorable terms.`
          : `${ctx.renewals.length} active rate-card/agreement track(s) monitored with no immediate <30d expiry.`,
      metrics: [
        { label: "Tracked Contracts", value: String(ctx.renewals.length), tone: "neutral" },
        {
          label: "Renewals <=30d",
          value: String(urgentRenewals.length),
          tone: urgentRenewals.length > 0 ? "amber" : "emerald",
        },
      ],
      evidenceRefs: urgentRenewals.slice(0, 3).flatMap((r) => r.sourceRefs),
    },
  ];

  const topDecisionsToday: string[] = [];
  if (topClaims[0]) {
    topDecisionsToday.push(
      `Review in Claims: ${topClaims[0].platform} claim ${topClaims[0].poNumber} (${fmtInrPaisa(topClaims[0].expectedRecoveryPaisa)} expected recovery, ${topClaims[0].hoursRemaining}h SLA left).`,
    );
  }
  if (topAnomaly) {
    topDecisionsToday.push(
      `Investigate ${topAnomaly.deviationMultiple}× abnormal deduction on ${topAnomaly.platform} ${topAnomaly.poNumber} (${fmtInrPaisa(topAnomaly.amountPaisa)}).`,
    );
  }
  if (
    ctx.predictive.stockoutPredictions[0] &&
    ctx.predictive.stockoutPredictions[0].riskTier !== "HEALTHY"
  ) {
    const st = ctx.predictive.stockoutPredictions[0];
    topDecisionsToday.push(
      `Replenish or pause ads for ${st.platform} ${st.darkStoreCode} (${st.internalSku} · ${st.daysUntilStockout}d cover left).`,
    );
  }
  if (topDecisionsToday.length === 0) {
    topDecisionsToday.push(
      "No urgent exceptions today — continue weekly rate-card and UTR reconciliation cadence.",
    );
  }

  const mdLines = [
    `# ${personaTitle}`,
    `**Organization:** ${ctx.organizationName} | **As Of:** ${ctx.asOfDate} | **Role:** ${ctx.role.toUpperCase()}`,
    "",
    `> ${headline}`,
    "",
    ...sections.flatMap((sec) => [
      `## ${sec.title}`,
      sec.narrative,
      ...sec.metrics.map((m) => `- **${m.label}:** ${m.value}`),
      "",
    ]),
    "## Top Decisions for Today",
    ...topDecisionsToday.map((d, i) => `${i + 1}. ${d}`),
  ];

  return {
    generatedAt: new Date().toISOString(),
    asOfDate: ctx.asOfDate,
    organizationName: ctx.organizationName,
    persona: ctx.role,
    cogsIncluded: ctx.canViewCogs,
    headline,
    sections,
    topDecisionsToday,
    markdownReport: mdLines.join("\n"),
  };
}

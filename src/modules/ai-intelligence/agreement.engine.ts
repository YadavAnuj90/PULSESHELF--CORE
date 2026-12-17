import { paisa, safe } from "../../common/finance";
import type {
  AiEvidenceRef,
  InvestigationEvent,
  QCommPlatform,
  RateCard,
} from "../../database/database.types";
import { policies } from "../reconciliation/intelligence";

export interface ExtractedClause {
  termKey:
    | "commissionPct"
    | "handlingFeePerUnitInr"
    | "creditDays"
    | "disputeWindowDays"
    | "minShelfLifePct"
    | "damageExpiryCapPct"
    | "fillRateSlaPct"
    | "dispatchSlaHours"
    | "promoCoopPct"
    | "unilateralChangeNoticeDays"
    | "autoRenewalNoticeDays"
    | "rtvFreightLiability"
    | "effectiveFrom"
    | "effectiveTo";
  label: string;
  value: number | string;
  unit: string;
  sourceQuote: string;
  confidencePct: number;
}

export interface UnfavorableClauseFinding {
  id: string;
  termKey: string;
  severity: "HIGH" | "MEDIUM" | "LOW";
  title: string;
  extractedValue: string;
  marketBenchmark: string;
  explanation: string;
  estimatedAnnualImpactPaisa: number;
  estimatedAnnualImpactInr: number;
  sourceQuote: string;
}

export interface NegotiationOpportunity {
  id: string;
  priority: "HIGH" | "MEDIUM" | "LOW";
  lever: string;
  currentTerm: string;
  targetTerm: string;
  estimatedAnnualSavingsPaisa: number;
  estimatedAnnualSavingsInr: number;
  talkingPoint: string;
}

export interface AgreementAnalysisResult {
  platform: QCommPlatform;
  title: string;
  extractedTerms: Record<string, number | string | null>;
  clauses: ExtractedClause[];
  unfavorableClauses: UnfavorableClauseFinding[];
  negotiationOpportunities: NegotiationOpportunity[];
  overallRiskScore: number; // 0 (best) .. 100 (riskiest)
  riskGrade: "FAVORABLE" | "BALANCED" | "CAUTION" | "HIGH_RISK";
  annualGmvBaselinePaisa: number;
  estimatedTotalNegotiableSavingsPaisa: number;
  estimatedTotalNegotiableSavingsInr: number;
}

export interface AgreementTermDiff {
  termKey: string;
  label: string;
  baseValue: number | string | null;
  candidateValue: number | string | null;
  changeType: "INCREASED_COST" | "IMPROVED" | "ADDED" | "REMOVED" | "MODIFIED" | "UNCHANGED";
  annualizedImpactPaisa: number;
  annualizedImpactInr: number;
  explanation: string;
}

export interface AgreementComparisonResult {
  platform: QCommPlatform;
  baseTitle: string;
  candidateTitle: string;
  annualGmvBaselinePaisa: number;
  diffs: AgreementTermDiff[];
  netAnnualizedImpactPaisa: number; // negative = worse for brand, positive = savings
  netAnnualizedImpactInr: number;
  summary: string;
  baseAnalysis: AgreementAnalysisResult;
  candidateAnalysis: AgreementAnalysisResult;
}

export interface ContractRenewalReminder {
  id: string;
  source: "RATE_CARD" | "AGREEMENT_DRAFT";
  platform: QCommPlatform;
  name: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  daysRemaining: number | null;
  urgency: "EXPIRED" | "CRITICAL_15D" | "UPCOMING_30D" | "UPCOMING_60D" | "HEALTHY" | "OPEN_ENDED";
  recommendedAction: string;
  sourceRefs: AiEvidenceRef[];
}

const BENCHMARKS: Record<
  QCommPlatform,
  {
    commissionPct: number;
    creditDays: number;
    disputeWindowDays: number;
    minShelfLifePct: number;
    damageExpiryCapPct: number;
  }
> = {
  Blinkit: {
    commissionPct: 16.5,
    creditDays: 15,
    disputeWindowDays: 15,
    minShelfLifePct: 70,
    damageExpiryCapPct: 2.0,
  },
  Zepto: {
    commissionPct: 16.0,
    creditDays: 15,
    disputeWindowDays: 15,
    minShelfLifePct: 65,
    damageExpiryCapPct: 2.0,
  },
  Instamart: {
    commissionPct: 16.5,
    creditDays: 15,
    disputeWindowDays: 14,
    minShelfLifePct: 65,
    damageExpiryCapPct: 2.0,
  },
  Minutes: {
    commissionPct: 15.5,
    creditDays: 15,
    disputeWindowDays: 15,
    minShelfLifePct: 65,
    damageExpiryCapPct: 2.0,
  },
  BigBasket: {
    commissionPct: 15.0,
    creditDays: 21,
    disputeWindowDays: 15,
    minShelfLifePct: 65,
    damageExpiryCapPct: 2.0,
  },
};

function findLine(lines: string[], regex: RegExp): { line: string; match: RegExpMatchArray } | null {
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(regex);
    if (match) return { line, match };
  }
  return null;
}

export function analyzeCommercialAgreement(input: {
  platform: QCommPlatform;
  title: string;
  text: string;
  annualGmvInr?: number;
}): AgreementAnalysisResult {
  const lines = input.text.split(/\r?\n/);
  const clauses: ExtractedClause[] = [];
  const extractedTerms: Record<string, number | string | null> = {
    commissionPct: null,
    handlingFeePerUnitInr: null,
    creditDays: null,
    disputeWindowDays: null,
    minShelfLifePct: null,
    damageExpiryCapPct: null,
    fillRateSlaPct: null,
    dispatchSlaHours: null,
    promoCoopPct: null,
    unilateralChangeNoticeDays: null,
    autoRenewalNoticeDays: null,
    rtvFreightLiability: null,
    effectiveFrom: null,
    effectiveTo: null,
  };

  // Commission / Trade Margin %
  const comm = findLine(
    lines,
    /(?:commission|platform\s+fee|trade\s+margin|margin\s+slab|take[- ]?rate)\D{0,35}(\d+(?:\.\d+)?)\s*%/i,
  );
  if (comm) {
    const val = Number(comm.match[1]);
    extractedTerms.commissionPct = val;
    clauses.push({
      termKey: "commissionPct",
      label: "Marketplace Commission / Trade Margin",
      value: val,
      unit: "%",
      sourceQuote: comm.line,
      confidencePct: 93,
    });
  }

  // Handling / Logistics per-unit fee
  const handling = findLine(
    lines,
    /(?:handling|fulfillment|inwarding|picking|logistics)\D{0,30}(?:rs\.?|inr|₹)?\s*(\d+(?:\.\d+)?)\s*(?:\/|per)\s*(?:unit|piece|qty|sku)/i,
  );
  if (handling) {
    const val = Number(handling.match[1]);
    extractedTerms.handlingFeePerUnitInr = val;
    clauses.push({
      termKey: "handlingFeePerUnitInr",
      label: "Per-Unit Handling / Inwarding Fee",
      value: val,
      unit: "INR/unit",
      sourceQuote: handling.line,
      confidencePct: 90,
    });
  }

  // Payment / Credit days
  const credit = findLine(
    lines,
    /(?:credit\s+period|credit\s+days|payment\s+terms|settlement\s+cycle|payout\s+within|net)\D{0,25}(\d{1,3})\s*days/i,
  );
  if (credit) {
    const val = Number(credit.match[1]);
    extractedTerms.creditDays = val;
    clauses.push({
      termKey: "creditDays",
      label: "Payment Settlement Cycle",
      value: val,
      unit: "days",
      sourceQuote: credit.line,
      confidencePct: 92,
    });
  }

  // Dispute Window Days
  const dispute = findLine(
    lines,
    /(?:dispute|claim|debit\s+note\s+contest|reconciliation\s+window)\D{0,35}(\d{1,3})\s*(?:calendar\s+|business\s+)?days/i,
  );
  if (dispute) {
    const val = Number(dispute.match[1]);
    extractedTerms.disputeWindowDays = val;
    clauses.push({
      termKey: "disputeWindowDays",
      label: "Deduction Dispute Window",
      value: val,
      unit: "days",
      sourceQuote: dispute.line,
      confidencePct: 91,
    });
  }

  // Minimum Shelf-Life Gate %
  const shelf = findLine(
    lines,
    /(?:shelf[- ]?life|remaining\s+life|residual\s+life)\D{0,30}(\d{2}(?:\.\d+)?)\s*%/i,
  );
  if (shelf) {
    const val = Number(shelf.match[1]);
    extractedTerms.minShelfLifePct = val;
    clauses.push({
      termKey: "minShelfLifePct",
      label: "Minimum Dispatch Shelf-Life Gate",
      value: val,
      unit: "%",
      sourceQuote: shelf.line,
      confidencePct: 94,
    });
  }

  // Damage / Expiry RTV Cap %
  const dmg = findLine(
    lines,
    /(?:damage|expiry|shrinkage|rtv)\s*(?:and\s+expiry\s*)?(?:cap|allowance|limit|liability)\D{0,25}(\d+(?:\.\d+)?)\s*%/i,
  );
  if (dmg) {
    const val = Number(dmg.match[1]);
    extractedTerms.damageExpiryCapPct = val;
    clauses.push({
      termKey: "damageExpiryCapPct",
      label: "Damage & Expiry RTV Cap",
      value: val,
      unit: "%",
      sourceQuote: dmg.line,
      confidencePct: 89,
    });
  }

  // Fill-Rate SLA %
  const fill = findLine(
    lines,
    /(?:fill[- ]?rate|fulfillment\s+sla)\D{0,25}(\d{2}(?:\.\d+)?)\s*%/i,
  );
  if (fill) {
    const val = Number(fill.match[1]);
    extractedTerms.fillRateSlaPct = val;
    clauses.push({
      termKey: "fillRateSlaPct",
      label: "PO Fill-Rate SLA",
      value: val,
      unit: "%",
      sourceQuote: fill.line,
      confidencePct: 90,
    });
  }

  // Dispatch SLA Hours
  const disp = findLine(
    lines,
    /(?:dispatch|delivery|turnaround)\s*(?:sla|within|window)\D{0,20}(\d{1,3})\s*(?:hours|hrs)/i,
  );
  if (disp) {
    const val = Number(disp.match[1]);
    extractedTerms.dispatchSlaHours = val;
    clauses.push({
      termKey: "dispatchSlaHours",
      label: "PO Dispatch Turnaround SLA",
      value: val,
      unit: "hours",
      sourceQuote: disp.line,
      confidencePct: 88,
    });
  }

  // Promo Co-Op Funding %
  const promo = findLine(
    lines,
    /(?:promo|promotional|marketing|co-?op|visibility)\D{0,30}(\d+(?:\.\d+)?)\s*%/i,
  );
  if (promo) {
    const val = Number(promo.match[1]);
    extractedTerms.promoCoopPct = val;
    clauses.push({
      termKey: "promoCoopPct",
      label: "Promotional / Visibility Co-Op Spend",
      value: val,
      unit: "%",
      sourceQuote: promo.line,
      confidencePct: 86,
    });
  }

  // Unilateral Rate Change Notice
  const unilateral = findLine(
    lines,
    /(?:unilateral|sole\s+discretion|revise\s+(?:fees|rates|commission)|modify\s+commercial\s+terms)\D{0,45}(\d{1,3})\s*days/i,
  );
  const unilateralNoNotice =
    !unilateral &&
    findLine(
      lines,
      /(?:sole\s+discretion|without\s+prior\s+(?:written\s+)?notice|unilaterally\s+(?:revise|modify|deduct))/i,
    );
  if (unilateral) {
    const val = Number(unilateral.match[1]);
    extractedTerms.unilateralChangeNoticeDays = val;
    clauses.push({
      termKey: "unilateralChangeNoticeDays",
      label: "Commercial Term Change Notice Period",
      value: val,
      unit: "days",
      sourceQuote: unilateral.line,
      confidencePct: 88,
    });
  } else if (unilateralNoNotice) {
    extractedTerms.unilateralChangeNoticeDays = 0;
    clauses.push({
      termKey: "unilateralChangeNoticeDays",
      label: "Commercial Term Change Notice Period",
      value: 0,
      unit: "days",
      sourceQuote: unilateralNoNotice.line,
      confidencePct: 85,
    });
  }

  // Auto-Renewal Notice Days
  const autoRenew = findLine(
    lines,
    /(?:auto[- ]?renew|automatically\s+renew)\D{0,55}(\d{1,3})\s*days/i,
  );
  if (autoRenew) {
    const val = Number(autoRenew.match[1]);
    extractedTerms.autoRenewalNoticeDays = val;
    clauses.push({
      termKey: "autoRenewalNoticeDays",
      label: "Auto-Renewal Opt-Out Window",
      value: val,
      unit: "days",
      sourceQuote: autoRenew.line,
      confidencePct: 87,
    });
  }

  // RTV Freight Liability
  const rtvFreight = findLine(
    lines,
    /(?:rtv|return\s+to\s+vendor|reverse\s+logistics).{0,50}(?:borne\s+by\s+(?:brand|vendor|seller)|100%\s+vendor|at\s+vendor['’]s\s+cost)/i,
  );
  if (rtvFreight) {
    extractedTerms.rtvFreightLiability = "BRAND_100_PCT";
    clauses.push({
      termKey: "rtvFreightLiability",
      label: "RTV Reverse Logistics Freight Liability",
      value: "BRAND_100_PCT",
      unit: "party",
      sourceQuote: rtvFreight.line,
      confidencePct: 88,
    });
  }

  // Effective Dates (YYYY-MM-DD)
  const dates = input.text.match(/\b20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g) ?? [];
  const firstDate = dates[0];
  if (firstDate) {
    extractedTerms.effectiveFrom = firstDate;
    clauses.push({
      termKey: "effectiveFrom",
      label: "Effective Start Date",
      value: firstDate,
      unit: "date",
      sourceQuote: firstDate,
      confidencePct: 95,
    });
  }
  const secondDate = dates[1];
  if (secondDate) {
    extractedTerms.effectiveTo = secondDate;
    clauses.push({
      termKey: "effectiveTo",
      label: "Contract Expiry / Renewal Date",
      value: secondDate,
      unit: "date",
      sourceQuote: secondDate,
      confidencePct: 95,
    });
  }

  // Evaluate unfavorable clauses & negotiation opportunities against benchmark
  const bench = BENCHMARKS[input.platform] ?? BENCHMARKS.Blinkit;
  const annualGmvPaisa = paisa(input.annualGmvInr ?? 0);
  const unfavorableClauses: UnfavorableClauseFinding[] = [];
  const negotiationOpportunities: NegotiationOpportunity[] = [];
  let riskScore = 15;

  const commVal = extractedTerms.commissionPct as number | null;
  if (commVal !== null && commVal > bench.commissionPct + 0.5) {
    const excessPct = Math.round((commVal - bench.commissionPct) * 10) / 10;
    const impactPaisa = Math.round((annualGmvPaisa * excessPct) / 100);
    riskScore += excessPct >= 2 ? 25 : 15;
    unfavorableClauses.push({
      id: "risk-commission",
      termKey: "commissionPct",
      severity: excessPct >= 2 ? "HIGH" : "MEDIUM",
      title: `Commission Above Model Assumption (${commVal}%)`,
      extractedValue: `${commVal}%`,
      marketBenchmark: `≤ ${bench.commissionPct}% (${input.platform} model assumption)`,
      explanation: `Commission exceeds ${input.platform} model assumption by +${excessPct}%, costing ~₹${Math.round(impactPaisa / 100).toLocaleString("en-IN")}/yr.`,
      estimatedAnnualImpactPaisa: impactPaisa,
      estimatedAnnualImpactInr: impactPaisa / 100,
      sourceQuote: clauses.find((c) => c.termKey === "commissionPct")?.sourceQuote ?? "",
    });
    negotiationOpportunities.push({
      id: "neg-commission",
      priority: excessPct >= 2 ? "HIGH" : "MEDIUM",
      lever: "Volume-Tiered Commission Reduction",
      currentTerm: `${commVal}% flat`,
      targetTerm: `${bench.commissionPct}% (or tiered step-down at monthly GMV milestones)`,
      estimatedAnnualSavingsPaisa: impactPaisa,
      estimatedAnnualSavingsInr: impactPaisa / 100,
      talkingPoint: `Anchor to ${bench.commissionPct}% category slab or propose a 1.0%–${excessPct}% volume rebate above current monthly GMV run-rate.`,
    });
  }

  const disputeDays = extractedTerms.disputeWindowDays as number | null;
  if (disputeDays !== null && disputeDays < 10) {
    const impactPaisa = Math.round(annualGmvPaisa * 0.008);
    riskScore += 20;
    unfavorableClauses.push({
      id: "risk-dispute-window",
      termKey: "disputeWindowDays",
      severity: "HIGH",
      title: `Short Deduction Dispute Window (${disputeDays} Days)`,
      extractedValue: `${disputeDays} days`,
      marketBenchmark: `≥ ${bench.disputeWindowDays} days`,
      explanation: `A ${disputeDays}-day dispute window causes legitimate GRN/RTV claims to expire before monthly bank/ERP reconciliation completes.`,
      estimatedAnnualImpactPaisa: impactPaisa,
      estimatedAnnualImpactInr: impactPaisa / 100,
      sourceQuote: clauses.find((c) => c.termKey === "disputeWindowDays")?.sourceQuote ?? "",
    });
    negotiationOpportunities.push({
      id: "neg-dispute-window",
      priority: "HIGH",
      lever: "Extend Deduction Dispute Window",
      currentTerm: `${disputeDays} days`,
      targetTerm: `${bench.disputeWindowDays}–30 days from debit note receipt`,
      estimatedAnnualSavingsPaisa: impactPaisa,
      estimatedAnnualSavingsInr: impactPaisa / 100,
      talkingPoint: `Request minimum 15 business days from actual debit-note PDF availability to eliminate time-barred forfeitures.`,
    });
  }

  const creditDays = extractedTerms.creditDays as number | null;
  if (creditDays !== null && creditDays > 30) {
    const extraDays = creditDays - bench.creditDays;
    // Working capital financing cost at 12% p.a.
    const impactPaisa = Math.round((annualGmvPaisa * (extraDays / 365)) * 0.12);
    riskScore += 14;
    unfavorableClauses.push({
      id: "risk-credit-days",
      termKey: "creditDays",
      severity: creditDays >= 45 ? "HIGH" : "MEDIUM",
      title: `Extended Settlement Cycle (${creditDays} Days)`,
      extractedValue: `${creditDays} days`,
      marketBenchmark: `≤ ${bench.creditDays}–21 days`,
      explanation: `Settlement cycle is ${extraDays} days longer than the model assumption, increasing working-capital lockup.`,
      estimatedAnnualImpactPaisa: impactPaisa,
      estimatedAnnualImpactInr: impactPaisa / 100,
      sourceQuote: clauses.find((c) => c.termKey === "creditDays")?.sourceQuote ?? "",
    });
    negotiationOpportunities.push({
      id: "neg-credit-days",
      priority: "MEDIUM",
      lever: "Shorten Payout Cycle to T+15",
      currentTerm: `${creditDays} days`,
      targetTerm: `${bench.creditDays} days (fortnightly settlement)`,
      estimatedAnnualSavingsPaisa: impactPaisa,
      estimatedAnnualSavingsInr: impactPaisa / 100,
      talkingPoint: `Cite 95%+ fill-rate performance to transition from ${creditDays}-day net terms to standard fortnightly payouts.`,
    });
  }

  const shelfPct = extractedTerms.minShelfLifePct as number | null;
  if (shelfPct !== null && shelfPct > 75) {
    const impactPaisa = Math.round(annualGmvPaisa * 0.012);
    riskScore += 15;
    unfavorableClauses.push({
      id: "risk-shelf-life",
      termKey: "minShelfLifePct",
      severity: "HIGH",
      title: `Strict Pre-Dispatch Shelf-Life Gate (${shelfPct}%)`,
      extractedValue: `${shelfPct}%`,
      marketBenchmark: `60%–75%`,
      explanation: `Requiring ${shelfPct}% remaining shelf life increases dock gate rejections and forced markdowns on FMCG batches.`,
      estimatedAnnualImpactPaisa: impactPaisa,
      estimatedAnnualImpactInr: impactPaisa / 100,
      sourceQuote: clauses.find((c) => c.termKey === "minShelfLifePct")?.sourceQuote ?? "",
    });
    negotiationOpportunities.push({
      id: "neg-shelf-life",
      priority: "MEDIUM",
      lever: "Relax Minimum Shelf-Life Gate",
      currentTerm: `${shelfPct}%`,
      targetTerm: `${bench.minShelfLifePct}% (or 60% for fast-moving A-class SKUs)`,
      estimatedAnnualSavingsPaisa: impactPaisa,
      estimatedAnnualSavingsInr: impactPaisa / 100,
      talkingPoint: `Negotiate 65–70% residual shelf-life threshold for SKUs with <10-day dark-store DOH.`,
    });
  }

  const dmgCap = extractedTerms.damageExpiryCapPct as number | null;
  if (dmgCap !== null && dmgCap > 3.0) {
    const excess = Math.round((dmgCap - bench.damageExpiryCapPct) * 10) / 10;
    const impactPaisa = Math.round((annualGmvPaisa * excess) / 100);
    riskScore += 14;
    unfavorableClauses.push({
      id: "risk-damage-cap",
      termKey: "damageExpiryCapPct",
      severity: "MEDIUM",
      title: `High Uncontested Damage/Expiry Allowance (${dmgCap}%)`,
      extractedValue: `${dmgCap}%`,
      marketBenchmark: `≤ ${bench.damageExpiryCapPct}%`,
      explanation: `Cap allows up to ${dmgCap}% uncontested damage/expiry deductions without mandatory hub QC photos.`,
      estimatedAnnualImpactPaisa: impactPaisa,
      estimatedAnnualImpactInr: impactPaisa / 100,
      sourceQuote: clauses.find((c) => c.termKey === "damageExpiryCapPct")?.sourceQuote ?? "",
    });
    negotiationOpportunities.push({
      id: "neg-damage-cap",
      priority: "MEDIUM",
      lever: "Cap Damage & Expiry Allowance",
      currentTerm: `${dmgCap}%`,
      targetTerm: `${bench.damageExpiryCapPct}% with mandatory hub QC photo proof`,
      estimatedAnnualSavingsPaisa: impactPaisa,
      estimatedAnnualSavingsInr: impactPaisa / 100,
      talkingPoint: `Require timestamped hub inward QC photos for any damage/expiry debit above ${bench.damageExpiryCapPct}%.`,
    });
  }

  const uniNotice = extractedTerms.unilateralChangeNoticeDays as number | null;
  if (uniNotice !== null && uniNotice < 30) {
    const impactPaisa = Math.round(annualGmvPaisa * 0.01);
    riskScore += 18;
    unfavorableClauses.push({
      id: "risk-unilateral",
      termKey: "unilateralChangeNoticeDays",
      severity: "HIGH",
      title:
        uniNotice === 0
          ? "Unilateral Rate Modification Without Notice"
          : `Short Unilateral Rate-Change Notice (${uniNotice} Days)`,
      extractedValue: uniNotice === 0 ? "No prior notice" : `${uniNotice} days`,
      marketBenchmark: "≥ 30 days mutual written notice",
      explanation:
        "Allows marketplace to increase commissions or introduce ad/handling fees mid-quarter without brand sign-off.",
      estimatedAnnualImpactPaisa: impactPaisa,
      estimatedAnnualImpactInr: impactPaisa / 100,
      sourceQuote: clauses.find((c) => c.termKey === "unilateralChangeNoticeDays")?.sourceQuote ?? "",
    });
    negotiationOpportunities.push({
      id: "neg-unilateral",
      priority: "HIGH",
      lever: "Require 30-Day Written Notice for Rate Revisions",
      currentTerm: uniNotice === 0 ? "Unilateral / immediate" : `${uniNotice} days`,
      targetTerm: "30 days written notice + mutual email addendum",
      estimatedAnnualSavingsPaisa: impactPaisa,
      estimatedAnnualSavingsInr: impactPaisa / 100,
      talkingPoint: "Add a rate-lock addendum preventing retroactive commission or promo co-op deductions.",
    });
  }

  if (extractedTerms.rtvFreightLiability === "BRAND_100_PCT") {
    const impactPaisa = Math.round(annualGmvPaisa * 0.005);
    riskScore += 10;
    unfavorableClauses.push({
      id: "risk-rtv-freight",
      termKey: "rtvFreightLiability",
      severity: "MEDIUM",
      title: "100% Brand Liability on RTV Return Freight",
      extractedValue: "100% Brand",
      marketBenchmark: "Shared or waived on hub-caused damage/wrong RTV",
      explanation: "Brand absorbs reverse logistics freight even when return stems from hub handling damage.",
      estimatedAnnualImpactPaisa: impactPaisa,
      estimatedAnnualImpactInr: impactPaisa / 100,
      sourceQuote: clauses.find((c) => c.termKey === "rtvFreightLiability")?.sourceQuote ?? "",
    });
  }

  const overallRiskScore = Math.min(100, Math.max(5, riskScore));
  const riskGrade: AgreementAnalysisResult["riskGrade"] =
    overallRiskScore >= 65
      ? "HIGH_RISK"
      : overallRiskScore >= 45
        ? "CAUTION"
        : overallRiskScore >= 25
          ? "BALANCED"
          : "FAVORABLE";

  const estimatedTotalNegotiableSavingsPaisa = negotiationOpportunities.reduce(
    (s, n) => safe(s + n.estimatedAnnualSavingsPaisa),
    0,
  );

  return {
    platform: input.platform,
    title: input.title,
    extractedTerms,
    clauses,
    unfavorableClauses,
    negotiationOpportunities,
    overallRiskScore,
    riskGrade,
    annualGmvBaselinePaisa: annualGmvPaisa,
    estimatedTotalNegotiableSavingsPaisa,
    estimatedTotalNegotiableSavingsInr: estimatedTotalNegotiableSavingsPaisa / 100,
  };
}

export function compareCommercialAgreements(input: {
  platform: QCommPlatform;
  baseTitle: string;
  baseText: string;
  candidateTitle: string;
  candidateText: string;
  annualGmvInr?: number;
}): AgreementComparisonResult {
  const baseAnalysis = analyzeCommercialAgreement({
    platform: input.platform,
    title: input.baseTitle,
    text: input.baseText,
    annualGmvInr: input.annualGmvInr,
  });
  const candidateAnalysis = analyzeCommercialAgreement({
    platform: input.platform,
    title: input.candidateTitle,
    text: input.candidateText,
    annualGmvInr: input.annualGmvInr,
  });

  const annualGmvPaisa = baseAnalysis.annualGmvBaselinePaisa;
  const termMeta: Array<{
    key: string;
    label: string;
    lowerIsBetter?: boolean;
    higherIsBetter?: boolean;
    pctOfGmv?: boolean;
  }> = [
    { key: "commissionPct", label: "Commission / Trade Margin (%)", lowerIsBetter: true, pctOfGmv: true },
    { key: "promoCoopPct", label: "Promo Co-Op Contribution (%)", lowerIsBetter: true, pctOfGmv: true },
    { key: "damageExpiryCapPct", label: "Damage & Expiry Cap (%)", lowerIsBetter: true, pctOfGmv: true },
    { key: "handlingFeePerUnitInr", label: "Handling Fee (INR/unit)", lowerIsBetter: true },
    { key: "creditDays", label: "Payment Settlement Cycle (days)", lowerIsBetter: true },
    { key: "disputeWindowDays", label: "Dispute Window (days)", higherIsBetter: true },
    { key: "minShelfLifePct", label: "Min Shelf-Life Gate (%)", lowerIsBetter: true },
    { key: "fillRateSlaPct", label: "Fill-Rate SLA (%)", lowerIsBetter: true },
    { key: "dispatchSlaHours", label: "Dispatch Turnaround (hours)", higherIsBetter: true },
    { key: "unilateralChangeNoticeDays", label: "Rate-Change Notice (days)", higherIsBetter: true },
    { key: "effectiveTo", label: "Contract Expiry Date" },
  ];

  const diffs: AgreementTermDiff[] = [];
  let netAnnualizedImpactPaisa = 0;

  for (const t of termMeta) {
    const a = baseAnalysis.extractedTerms[t.key] ?? null;
    const b = candidateAnalysis.extractedTerms[t.key] ?? null;
    if (a === null && b === null) continue;

    let changeType: AgreementTermDiff["changeType"] = "UNCHANGED";
    let impactPaisa = 0;
    let explanation = "No change between versions.";

    if (a === null && b !== null) {
      changeType = "ADDED";
      explanation = `New commercial term introduced (${String(b)}).`;
    } else if (a !== null && b === null) {
      changeType = "REMOVED";
      explanation = `Term present in base (${String(a)}) is absent in candidate draft.`;
    } else if (a !== b) {
      if (typeof a === "number" && typeof b === "number") {
        const delta = Math.round((b - a) * 100) / 100;
        const isWorse =
          (t.lowerIsBetter && delta > 0) || (t.higherIsBetter && delta < 0);
        changeType = isWorse ? "INCREASED_COST" : "IMPROVED";
        if (t.pctOfGmv) {
          // negative impact when cost increases
          impactPaisa = Math.round((-delta / 100) * annualGmvPaisa);
        } else if (t.key === "creditDays") {
          impactPaisa = Math.round(((-delta / 365) * annualGmvPaisa) * 0.12);
        }
        explanation = `${t.label} changed from ${a} to ${b} (${delta > 0 ? `+${delta}` : delta}).`;
      } else {
        changeType = "MODIFIED";
        explanation = `${t.label} changed from ${String(a)} to ${String(b)}.`;
      }
    }

    netAnnualizedImpactPaisa = safe(netAnnualizedImpactPaisa + impactPaisa);
    diffs.push({
      termKey: t.key,
      label: t.label,
      baseValue: a,
      candidateValue: b,
      changeType,
      annualizedImpactPaisa: impactPaisa,
      annualizedImpactInr: impactPaisa / 100,
      explanation,
    });
  }

  const changedCount = diffs.filter((d) => d.changeType !== "UNCHANGED").length;
  const adverseCount = diffs.filter((d) => d.changeType === "INCREASED_COST").length;
  const summary =
    changedCount === 0
      ? "No commercial term differences detected between base and candidate agreements."
      : `${changedCount} commercial term change(s) detected (${adverseCount} cost-increasing). Net annualized impact: ${netAnnualizedImpactPaisa < 0 ? "-" : "+"}₹${Math.abs(Math.round(netAnnualizedImpactPaisa / 100)).toLocaleString("en-IN")}/yr.`;

  return {
    platform: input.platform,
    baseTitle: input.baseTitle,
    candidateTitle: input.candidateTitle,
    annualGmvBaselinePaisa: annualGmvPaisa,
    diffs,
    netAnnualizedImpactPaisa,
    netAnnualizedImpactInr: netAnnualizedImpactPaisa / 100,
    summary,
    baseAnalysis,
    candidateAnalysis,
  };
}

export function buildContractRenewalReminders(input: {
  asOfDate: string;
  rateCards: RateCard[];
  investigations: InvestigationEvent[];
}): ContractRenewalReminder[] {
  const asOfMs = Date.parse(`${input.asOfDate.slice(0, 10)}T00:00:00.000Z`);
  const reminders: ContractRenewalReminder[] = [];

  const classify = (endDate: string | null | undefined) => {
    if (!endDate) {
      return {
        daysRemaining: null,
        urgency: "OPEN_ENDED" as const,
        recommendedAction: "Review annual rate-card competitiveness quarterly.",
      };
    }
    const endMs = Date.parse(`${endDate.slice(0, 10)}T00:00:00.000Z`);
    const days = Math.round((endMs - asOfMs) / 86_400_000);
    if (days < 0) {
      return {
        daysRemaining: days,
        urgency: "EXPIRED" as const,
        recommendedAction: "Contract expired — upload signed renewal addendum immediately to prevent default slab billing.",
      };
    }
    if (days <= 15) {
      return {
        daysRemaining: days,
        urgency: "CRITICAL_15D" as const,
        recommendedAction: "Urgent renewal window (<15 days) — finalize commission & dispute-window negotiation before auto-renewal.",
      };
    }
    if (days <= 30) {
      return {
        daysRemaining: days,
        urgency: "UPCOMING_30D" as const,
        recommendedAction: "Send commercial renewal counter-proposal using PulseShelf leakage & fill-rate dossier.",
      };
    }
    if (days <= 60) {
      return {
        daysRemaining: days,
        urgency: "UPCOMING_60D" as const,
        recommendedAction: "Prepare historical take-rate drift audit ahead of renewal discussions.",
      };
    }
    return {
      daysRemaining: days,
      urgency: "HEALTHY" as const,
      recommendedAction: "Active contract; continue automated rate-card drift monitoring.",
    };
  };

  for (const rc of input.rateCards) {
    const info = classify(rc.effectiveTo);
    reminders.push({
      id: `rc-${rc.id}`,
      source: "RATE_CARD",
      platform: rc.platform,
      name: `${rc.platform} · ${rc.categoryOrSku} (${rc.commissionPct}%)`,
      effectiveFrom: rc.effectiveFrom,
      effectiveTo: rc.effectiveTo ?? null,
      ...info,
      sourceRefs: [
        {
          collection: "rateCards",
          id: rc.id,
          label: `${rc.platform} Rate Card (${rc.categoryOrSku})`,
          platform: rc.platform,
          route: "/settings?tab=ratecards",
        },
      ],
    });
  }

  for (const ag of policies(input.investigations).filter((p) => p.decision === "approve")) {
    const info = classify(ag.payload.policy.end);
    reminders.push({
      id: `ag-${ag.id}`,
      source: "AGREEMENT_DRAFT",
      platform: ag.payload.policy.platform,
      name: `${ag.payload.policy.name} (v${ag.payload.version})`,
      effectiveFrom: ag.payload.policy.start,
      effectiveTo: ag.payload.policy.end,
      ...info,
      sourceRefs: [
        {
          collection: "investigations",
          id: ag.id,
          label: `${ag.payload.policy.name} v${ag.payload.version}`,
          platform: ag.payload.policy.platform,
          route: "/reconciliation/investigate",
        },
      ],
    });
  }

  const rank: Record<ContractRenewalReminder["urgency"], number> = {
    EXPIRED: 0,
    CRITICAL_15D: 1,
    UPCOMING_30D: 2,
    UPCOMING_60D: 3,
    HEALTHY: 4,
    OPEN_ENDED: 5,
  };
  return reminders.sort(
    (a, b) =>
      rank[a.urgency] - rank[b.urgency] ||
      (a.daysRemaining ?? 9999) - (b.daysRemaining ?? 9999),
  );
}

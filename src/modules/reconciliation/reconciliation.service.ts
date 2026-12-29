import {
  taxBase,
  claimFilter,
  type ClaimFilter,
  balance,
  report,
  open as getOpenClaimInr,
  view,
  hours,
  paisa,
  sumInr,
  variance,
  saveCase,
  posting,
  openingEntries,
} from "../../common/finance";
import { mergeMatches } from "./match-history";
import { ServiceUnavailableException } from "@nestjs/common";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common";
import { randomToken } from "../../common/utils/crypto.util";
import { DatabaseService } from "../../database/database.service";
import type {
  AllocationLedgerEntry,
  DisputeStatus,
  GstSlab,
  Organization,
  QCommPlatform,
  ReconciliationItem,
  TallyLedgerConfig,
  User,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { EmailService } from "../email/email.service";
import { QueueService } from "../queue/queue.service";
import { RateCardsService } from "../rate-cards/rate-cards.service";
import { StorageService } from "../storage/storage.service";
import type {
  AppendAllocationDto,
  ApproveDisputeDto,
  BulkUpdateStatusDto,
  DispatchClaimDto,
  EscalateDisputeDto,
  ParseBankStatementDto,
  RunNudgesDto,
  UpdateCnLifecycleDto,
  UpdateReconciliationStatusDto,
} from "./dto/reconciliation.dto";
import { EvidenceService } from "./evidence.service";

function escapeXml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function paisaToRupeesStr(paisa: number): string {
  return (paisa / 100).toFixed(2);
}

/**
 * Tier 1 Strict Dispute State Machine:
 * Prevents backward jumps (e.g. DISPUTE_SUBMITTED -> OPEN) and guards terminal states
 * (RECOVERED, AUTO_WRITTEN_OFF) from ever being mutated or reopened.
 */
const ALLOWED_STATUS_TRANSITIONS: Record<DisputeStatus, readonly DisputeStatus[]> = {
  OPEN: [
    "DISPUTE_READY",
    "DISPUTE_SUBMITTED",
    "CLAIMS_SUSPENSE",
    "PARTIAL_RECOVERED",
    "RECOVERED",
    "AUTO_WRITTEN_OFF",
  ],
  DISPUTE_READY: [
    "DISPUTE_SUBMITTED",
    "CLAIMS_SUSPENSE",
    "PARTIAL_RECOVERED",
    "RECOVERED",
    "AUTO_WRITTEN_OFF",
  ],
  DISPUTE_SUBMITTED: ["CLAIMS_SUSPENSE", "PARTIAL_RECOVERED", "RECOVERED", "AUTO_WRITTEN_OFF"],
  CLAIMS_SUSPENSE: ["PARTIAL_RECOVERED", "RECOVERED", "AUTO_WRITTEN_OFF"],
  PARTIAL_RECOVERED: ["PARTIAL_RECOVERED", "RECOVERED", "AUTO_WRITTEN_OFF"],
  RECOVERED: [],
  AUTO_WRITTEN_OFF: [],
};

function assertLegalStatusTransition(from: DisputeStatus, to: DisputeStatus) {
  if (from === to && from !== "RECOVERED" && from !== "AUTO_WRITTEN_OFF") {
    return;
  }
  const allowed = ALLOWED_STATUS_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new BadRequestException(
      `Illegal state transition: cannot move claim from ${from} to ${to}.`,
    );
  }
}

function assertBalancedLedgerPaisa(entries: Array<{ ledger: string; amountPaisa: number }>) {
  let netPaisa = 0;
  for (const e of entries) {
    if (!Number.isSafeInteger(e.amountPaisa)) {
      throw new InternalServerErrorException(
        `Non-integer paise detected on ledger "${e.ledger}": ${e.amountPaisa}`,
      );
    }
    netPaisa += e.amountPaisa;
  }
  if (netPaisa !== 0) {
    throw new InternalServerErrorException(
      `Accounting invariant breach: Dr !== Cr (net variance ${netPaisa} paise). Refusing to emit unbalanced voucher.`,
    );
  }
}

interface TallyEntry {
  ledger: string;
  groupTag: string;
  isDeemedPositive: "Yes" | "No";
  amountPaisa: number; // Negative = Debit in Tally XML, Positive = Credit
  reference: string;
}

const CLOSED_STATUSES: DisputeStatus[] = ["RECOVERED", "AUTO_WRITTEN_OFF"];

const DEFAULT_KAM_DIRECTORY: Record<QCommPlatform, string> = {
  Blinkit: "vendor-claims@blinkit.com",
  Zepto: "partner-claims@zepto.co.in",
  Instamart: "instamart-reconcile@swiggy.in",
  Minutes: "seller-disputes@flipkart.com",
  BigBasket: "",
};

function inferIssueCategory(issueType: string, model: string): string {
  const s = issueType.toLowerCase();
  if (s.includes("rtv")) return "RTV";
  if (s.includes("short") || s.includes("pod") || s.includes("fill")) return "SHORT_RECEIPT";
  if (s.includes("expir") || s.includes("shelf")) return "EXPIRY";
  if (model === "SOR" || s.includes("shrink") || s.includes("closing")) return "SOR_SHRINKAGE";
  return "MARGIN_DIFF";
}

@Injectable()
export class ReconciliationService {
  constructor(
    private readonly db: DatabaseService,
    private readonly queue: QueueService,
    private readonly rateCards: RateCardsService,
    private readonly storage: StorageService,
    private readonly evidence: EvidenceService,
    private readonly email: EmailService,
    private readonly audit: AuditService,
    private readonly controls: PlatformControlsService,
  ) {}

  async list(user: User, filters: ClaimFilter) {
    const rawItems = await this.db.findMany(
      "reconciliations",
      { organizationId: user.activeOrganizationId },
      { sort: { createdAt: -1 } },
    );

    const items = rawItems.filter(claimFilter(filters)).map((r) => view(r));
    const allItems = items;
    const {
      outstanding: totalRecoverableInr,
      recovered: totalRecoveredInr,
      writtenOff: writeOffInr,
      rate: recoveryRatePct,
    } = report(items);
    const outrightLeakageInr = report(items.filter((r) => r.model === "OUTRIGHT")).outstanding;
    const sorLeakageInr = report(items.filter((r) => r.model === "SOR")).outstanding;
    const suspenseInr = report(items.filter((r) => r.status === "CLAIMS_SUSPENSE")).outstanding;

    // Aging Buckets (for active open claims)
    const nowMs = Date.now();
    const agingBuckets = {
      "0-7d": { count: 0, amountInr: 0 },
      "8-15d": { count: 0, amountInr: 0 },
      "16-30d": { count: 0, amountInr: 0 },
      "30d+": { count: 0, amountInr: 0 },
    };

    for (const r of allItems) {
      const openAmt = getOpenClaimInr(r);
      if (openAmt <= 0) continue;
      const baseMs = new Date(r.docDate || r.createdAt).getTime();
      const ageDays = Math.max(0, Math.floor((nowMs - baseMs) / 86400_000));
      const key =
        ageDays <= 7 ? "0-7d" : ageDays <= 15 ? "8-15d" : ageDays <= 30 ? "16-30d" : "30d+";
      agingBuckets[key].count++;
      agingBuckets[key].amountInr = (paisa(agingBuckets[key].amountInr) + paisa(openAmt)) / 100;
    }

    // Recovery Yield & Write-Off Stats
    const autoWrittenOffCount = items.filter((r) => r.status === "AUTO_WRITTEN_OFF").length;
    const platforms: QCommPlatform[] = ["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"];
    const byPlatform = platforms.map((platform) => {
      const platRows = allItems.filter((r) => r.platform === platform);
      const totals = report(platRows);
      return {
        platform,
        openInr: totals.outstanding,
        recoveredInr: totals.recovered,
        winRatePct: totals.rate,
      };
    });
    const sumByStatus = (st: DisputeStatus) => {
      const b = report(items.filter((r) => r.status === st));
      return st === "AUTO_WRITTEN_OFF"
        ? b.writtenOff
        : st === "RECOVERED" || st === "PARTIAL_RECOVERED"
          ? b.recovered
          : b.outstanding;
    };
    const funnel = {
      openInr: sumByStatus("OPEN"),
      disputeReadyInr: sumByStatus("DISPUTE_READY"),
      disputeSubmittedInr: sumByStatus("DISPUTE_SUBMITTED"),
      claimsSuspenseInr: sumByStatus("CLAIMS_SUSPENSE"),
      partialRecoveredInr: sumByStatus("PARTIAL_RECOVERED"),
      recoveredInr: sumByStatus("RECOVERED"),
      writtenOffInr: writeOffInr,
      partialOpenInr: report(items.filter((r) => r.status === "PARTIAL_RECOVERED")).outstanding,
    };

    const reasonKeys = ["RTV", "SHORT_RECEIPT", "EXPIRY", "MARGIN_DIFF", "SOR_SHRINKAGE"] as const;
    const byReason = reasonKeys.map((reason) => {
      const matched = allItems.filter((r) => inferIssueCategory(r.issueType, r.model) === reason);
      return {
        reason,
        count: matched.length,
        openInr: report(matched).outstanding,
        recoveredInr: report(matched).recovered,
      };
    });

    let critical24hCount = 0;
    let staleD3Count = 0;
    let staleD7Count = 0;
    for (const r of allItems) {
      if (CLOSED_STATUSES.includes(r.status)) continue;
      if (r.deadlineHours <= 24) critical24hCount++;
      const refDate = r.submittedAt ?? r.lastEscalatedAt ?? r.docDate ?? r.createdAt;
      const ageDays = Math.max(0, Math.floor((nowMs - new Date(refDate).getTime()) / 86400_000));
      if (ageDays >= 7) staleD7Count++;
      else if (ageDays >= 3) staleD3Count++;
    }

    return {
      ok: true,
      summary: {
        ...report(items),
        totalRecoverableInr,
        outrightLeakageInr,
        sorLeakageInr,
        suspenseInr,
        openCount: allItems.filter((r) => !CLOSED_STATUSES.includes(r.status)).length,
        urgentCount: allItems.filter(
          (r) => !CLOSED_STATUSES.includes(r.status) && r.deadlineHours <= 24,
        ).length,
      },
      agingBuckets,
      funnel,
      byReason,
      slaAlerts: { critical24hCount, staleD3Count, staleD7Count },
      kamDirectory: DEFAULT_KAM_DIRECTORY,
      recoveryStats: {
        totalRecoveredInr,
        writeOffInr,
        autoWrittenOffCount,
        recoveryRatePct,
        byPlatform,
      },
      items,
    };
  }

  private applyToleranceStatus(
    amountInr: number,
    expectedInr: number,
    defaultStatus: DisputeStatus,
    org: Organization | null,
  ): { status: DisputeStatus; toleranceNote?: string } {
    const rules = org?.toleranceRules ?? {
      minClaimInr: 150,
      roundingTolerancePct: 0.5,
      autoWriteOffWithinTolerance: true,
    };

    if (!rules.autoWriteOffWithinTolerance) {
      return { status: defaultStatus };
    }

    const pctDiff = expectedInr > 0 ? (amountInr / expectedInr) * 100 : 100;
    if (amountInr < rules.minClaimInr || pctDiff <= rules.roundingTolerancePct) {
      return {
        status: "AUTO_WRITTEN_OFF",
        toleranceNote: `Auto-written off within materiality tolerance (< ₹${rules.minClaimInr} or <= ${rules.roundingTolerancePct}% rounding).`,
      };
    }

    return { status: defaultStatus };
  }

  private computeDynamicSla(
    docDateIso: string,
    disputeWindowDays: number,
    fallbackHours: number,
  ): { docDate: string; slaExpiresAt: string; deadlineHours: number } {
    const cleanDate = docDateIso.slice(0, 10);
    const parsedMs = new Date(cleanDate).getTime();
    if (!Number.isFinite(parsedMs)) {
      return {
        docDate: new Date().toISOString().slice(0, 10),
        slaExpiresAt: new Date(Date.now() + fallbackHours * 3600_000).toISOString(),
        deadlineHours: fallbackHours,
      };
    }
    const expiresMs = parsedMs + disputeWindowDays * 86400_000;
    const hoursLeft = Math.max(0, Math.ceil((expiresMs - Date.now()) / 3600_000));
    return {
      docDate: cleanDate,
      slaExpiresAt: new Date(expiresMs).toISOString(),
      deadlineHours: hoursLeft,
    };
  }

  async runCrossBatchMatch(user: Pick<User,"activeOrganizationId"|"id"|"email">&{role:string}) {
    const orgId = user.activeOrganizationId;

    const { job, result } = await this.queue.runJob(
      orgId,
      "CROSS_BATCH_MATCH",
      { organizationId: orgId },
      async () =>
        this.db.runTransaction(async () => {
          await this.db.lockFinance(orgId);
          const [org, pos, grns, dns, cns, payouts, bankUtrs, sors, skus] = [
            await this.db.findOne("organizations", { id: orgId }),
            await this.db.findMany("poRecords", { organizationId: orgId }),
            await this.db.findMany("grnRecords", { organizationId: orgId }),
            await this.db.findMany("debitNotes", { organizationId: orgId }),
            await this.db.findMany("creditNotes", { organizationId: orgId }),
            await this.db.findMany("payoutRecords", { organizationId: orgId }),
            await this.db.findMany("bankSettlements", { organizationId: orgId }),
            await this.db.findMany("sorSnapshots", { organizationId: orgId }),
            await this.db.findMany("skus", { organizationId: orgId }),
          ] as const;

          const generated: ReconciliationItem[] = [];
          const missingGrns: { platform: string; poNumber: string; internalSku: string }[] = [];
          const now = new Date().toISOString();

          // N-to-M Outright Check: Aggregate ALL partial GRNs, ALL DNs minus ALL Credit Notes, ALL Payouts per (PO, SKU)
          for (const po of pos.filter((p) => p.supplyModel === "OUTRIGHT")) {
            const matchingGrns = grns.filter(
              (g) =>
                g.platform === po.platform &&
                g.poNumber === po.poNumber &&
                g.internalSku === po.internalSku,
            );
            const poDns = dns.filter(
              (d) =>
                d.platform === po.platform &&
                d.poNumber === po.poNumber &&
                d.internalSku === po.internalSku,
            );
            const poCns = cns.filter(
              (c) =>
                c.platform === po.platform &&
                c.poNumber === po.poNumber &&
                c.internalSku === po.internalSku,
            );
            const matchingPayouts = payouts.filter(
              (p) =>
                p.platform === po.platform &&
                p.poNumber === po.poNumber &&
                p.internalSku === po.internalSku,
            );

            const latestGrnDate =
              matchingGrns
                .map((g) => g.grnDate)
                .sort()
                .pop() ?? po.createdAt.slice(0, 10);

            const rateCard = await this.rateCards.resolveForPlatform(
              orgId,
              po.platform,
              po.internalSku,
              latestGrnDate,
            );
            const effectiveCreditDays = rateCard?.creditDays ?? po.creditDays;
            const windowDays = rateCard?.disputeWindowDays ?? 15;

            // Aggregate partial GRNs
            const totalInvoicedQty =
              matchingGrns.length > 0 ? matchingGrns.reduce((s, g) => s + g.invoicedQty, 0) : 0;
            const totalAcceptedQty =
              matchingGrns.length > 0 ? matchingGrns.reduce((s, g) => s + g.grnAcceptedQty, 0) : 0;
            if (!matchingGrns.length)
              missingGrns.push({
                platform: po.platform,
                poNumber: po.poNumber,
                internalSku: po.internalSku,
              });
            // Net Debit Notes against Credit Note reversals
            const grossDnInr = sumInr(
              poDns.filter((d) => d.reason === "RTV"),
              (d) => d.amountInr,
            );
            const creditNettedInr = sumInr(poCns, (c) => c.amountInr);
            const netDnInr = variance(grossDnInr, creditNettedInr);
            const creditNoteNumbers = poCns.map((c) => c.creditNoteNumber);

            // Aggregate Payout tranches
            const hasPayout = matchingPayouts.length > 0;
            const payoutGross = sumInr(matchingPayouts, (p) => p.grossSalesInr);
            const payoutComm = sumInr(matchingPayouts, (p) => p.commissionInr);
            const payoutAd = sumInr(matchingPayouts, (p) => p.adSpendInr);
            const payoutExpected = sumInr(matchingPayouts, (p) => p.expectedNetInr);
            const payoutPaid = sumInr(matchingPayouts, (p) => p.netPaidInr);

            const rtvDns = poDns.filter((d) => d.reason === "RTV");

            // 1. Double-Counted RTV Debit Notes (after netting any Credit Notes)
            if (rtvDns.length > 1 && netDnInr > 0) {
              const sla = this.computeDynamicSla(latestGrnDate, windowDays, 14);
              const tol = this.applyToleranceStatus(
                netDnInr,
                payoutExpected || po.poQty * po.unitLandingPriceInr,
                "DISPUTE_READY",
                org,
              );
              generated.push({
                id: `rec_xb_${randomToken(5)}`,
                organizationId: orgId,
                batchId: "bch_cross_match",
                sourceRowNumber: 1,
                platform: po.platform,
                poNumber: po.poNumber,
                debitNoteNumber: rtvDns.map((d) => d.debitNoteNumber).join(" + "),
                ...(creditNoteNumbers.length > 0 ? { creditNoteNumbers } : {}),
                sku: po.skuTitle,
                internalSku: po.internalSku,
                model: "OUTRIGHT",
                issueType:
                  creditNettedInr > 0
                    ? `Double-Counted RTV Debit Notes (${rtvDns.length}x, netted ₹${creditNettedInr} CN)`
                    : `Double-Counted RTV Debit Notes (${rtvDns.length}x deductions)`,
                poQty: po.poQty,
                invoicedQty: totalInvoicedQty,
                grnAcceptedQty: totalAcceptedQty,
                expectedPayoutInr: payoutExpected || po.poQty * po.unitLandingPriceInr,
                actualPayoutInr: payoutPaid,
                amountInr: netDnInr,
                deadlineHours: sla.deadlineHours,
                docDate: sla.docDate,
                slaExpiresAt: sla.slaExpiresAt,
                parserVersion: "cross_batch_n2m_v3.1",
                status: tol.status,
                ...(tol.toleranceNote
                  ? {
                      notes: [
                        { at: now, actorEmail: "system@pulseshelf.in", text: tol.toleranceNote },
                      ],
                    }
                  : {}),
                createdAt: now,
              });
              continue;
            }

            // If Credit Notes completely offset Debit Notes & GRN matches invoiced qty, continue cleanly
            if (matchingGrns.length > 0 && totalInvoicedQty > totalAcceptedQty) {
              const shortUnits = totalInvoicedQty - totalAcceptedQty;
              const shortInr = (shortUnits * paisa(po.unitLandingPriceInr)) / 100;
              const rawClaimInr = variance(
                Math.max(shortInr, variance(payoutExpected, payoutPaid)),
                creditNettedInr,
              );
              if (rawClaimInr > 0) {
                const sla = this.computeDynamicSla(latestGrnDate, windowDays, 22);
                const expVal = payoutExpected || totalInvoicedQty * po.unitLandingPriceInr;
                const tol = this.applyToleranceStatus(rawClaimInr, expVal, "DISPUTE_READY", org);
                generated.push({
                  id: `rec_xb_${randomToken(5)}`,
                  organizationId: orgId,
                  batchId: "bch_cross_match",
                  sourceRowNumber: 1,
                  platform: po.platform,
                  poNumber: po.poNumber,
                  debitNoteNumber: poDns[0]?.debitNoteNumber,
                  ...(creditNoteNumbers.length > 0 ? { creditNoteNumbers } : {}),
                  sku: po.skuTitle,
                  internalSku: po.internalSku,
                  model: "OUTRIGHT",
                  issueType:
                    poDns[0]?.reason === "EXPIRY"
                      ? `Invalid Expiry Gate-Rejection (${shortUnits} units across ${matchingGrns.length} GRNs)`
                      : `GRN Short-Receipt vs. POD (${shortUnits} units across ${matchingGrns.length} GRN${matchingGrns.length > 1 ? "s" : ""})`,
                  poQty: po.poQty,
                  invoicedQty: totalInvoicedQty,
                  grnAcceptedQty: totalAcceptedQty,
                  expectedPayoutInr: expVal,
                  actualPayoutInr: hasPayout
                    ? payoutPaid
                    : totalAcceptedQty * po.unitLandingPriceInr,
                  amountInr: rawClaimInr,
                  deadlineHours: sla.deadlineHours,
                  docDate: sla.docDate,
                  slaExpiresAt: sla.slaExpiresAt,
                  parserVersion: "cross_batch_n2m_v3.1",
                  status: tol.status,
                  ...(tol.toleranceNote
                    ? {
                        notes: [
                          { at: now, actorEmail: "system@pulseshelf.in", text: tol.toleranceNote },
                        ],
                      }
                    : {}),
                  createdAt: now,
                });
                continue;
              }
            }

            // 3. Rate Card Commission Overcharge
            if (hasPayout && rateCard && payoutGross > 0) {
              const contractedFee =
                Math.round((paisa(payoutGross) * rateCard.commissionPct) / 100) / 100;
              const tolBuffer = Math.round(paisa(payoutGross) * 0.0025) / 100;
              if (payoutComm > contractedFee + tolBuffer) {
                const overchargeInr = payoutComm - contractedFee;
                const actualPct = ((payoutComm / payoutGross) * 100).toFixed(1);
                const deltaPct = (Number(actualPct) - rateCard.commissionPct).toFixed(1);
                const sla = this.computeDynamicSla(latestGrnDate, windowDays, 48);
                const tol = this.applyToleranceStatus(
                  overchargeInr,
                  payoutExpected,
                  "DISPUTE_READY",
                  org,
                );
                generated.push({
                  id: `rec_xb_${randomToken(5)}`,
                  organizationId: orgId,
                  batchId: "bch_cross_match",
                  sourceRowNumber: 1,
                  platform: po.platform,
                  poNumber: po.poNumber,
                  sku: po.skuTitle,
                  internalSku: po.internalSku,
                  model: "OUTRIGHT",
                  issueType: `Overcharged Platform Commission (+${deltaPct}% vs ${rateCard.commissionPct}% Rate Card)`,
                  poQty: po.poQty,
                  invoicedQty: totalInvoicedQty,
                  grnAcceptedQty: totalAcceptedQty,
                  expectedPayoutInr: payoutExpected,
                  actualPayoutInr: payoutPaid,
                  amountInr: overchargeInr,
                  deadlineHours: sla.deadlineHours,
                  docDate: sla.docDate,
                  slaExpiresAt: sla.slaExpiresAt,
                  parserVersion: "cross_batch_n2m_v3.1",
                  status: tol.status,
                  ...(tol.toleranceNote
                    ? {
                        notes: [
                          { at: now, actorEmail: "system@pulseshelf.in", text: tol.toleranceNote },
                        ],
                      }
                    : {}),
                  createdAt: now,
                });
                continue;
              }
            }

            // 4. PO Rate / Ad-Spend Variance
            if (hasPayout && payoutExpected > payoutPaid) {
              const shortfall = variance(variance(payoutExpected, payoutPaid), creditNettedInr);
              if (shortfall > 0) {
                const sla = this.computeDynamicSla(latestGrnDate, windowDays, 36);
                const tol = this.applyToleranceStatus(
                  shortfall,
                  payoutExpected,
                  "DISPUTE_READY",
                  org,
                );
                generated.push({
                  id: `rec_xb_${randomToken(5)}`,
                  organizationId: orgId,
                  batchId: "bch_cross_match",
                  sourceRowNumber: 1,
                  platform: po.platform,
                  poNumber: po.poNumber,
                  debitNoteNumber: poDns[0]?.debitNoteNumber,
                  ...(creditNoteNumbers.length > 0 ? { creditNoteNumbers } : {}),
                  sku: po.skuTitle,
                  internalSku: po.internalSku,
                  model: "OUTRIGHT",
                  issueType:
                    payoutAd > Math.round(payoutGross * 0.12)
                      ? "Uncontracted Ad / Promo Recovery Deduction"
                      : "PO Rate / Settlement Realization Variance",
                  poQty: po.poQty,
                  invoicedQty: totalInvoicedQty,
                  grnAcceptedQty: totalAcceptedQty,
                  expectedPayoutInr: payoutExpected,
                  actualPayoutInr: payoutPaid,
                  amountInr: shortfall,
                  deadlineHours: sla.deadlineHours,
                  docDate: sla.docDate,
                  slaExpiresAt: sla.slaExpiresAt,
                  parserVersion: "cross_batch_n2m_v3.1",
                  status: tol.status,
                  ...(tol.toleranceNote
                    ? {
                        notes: [
                          { at: now, actorEmail: "system@pulseshelf.in", text: tol.toleranceNote },
                        ],
                      }
                    : {}),
                  createdAt: now,
                });
                continue;
              }
            }

            // 5. Overdue Payout Past Final GRN Date + RateCard Credit Days
            if (matchingGrns.length > 0 && !hasPayout) {
              const dueMs = new Date(latestGrnDate).getTime() + effectiveCreditDays * 86400_000;
              if (Date.now() > dueMs) {
                const dueInr = totalAcceptedQty * po.unitLandingPriceInr;
                const sla = this.computeDynamicSla(latestGrnDate, windowDays, 48);
                const tol = this.applyToleranceStatus(dueInr, dueInr, "OPEN", org);
                generated.push({
                  id: `rec_xb_${randomToken(5)}`,
                  organizationId: orgId,
                  batchId: "bch_cross_match",
                  sourceRowNumber: 1,
                  platform: po.platform,
                  poNumber: po.poNumber,
                  sku: po.skuTitle,
                  internalSku: po.internalSku,
                  model: "OUTRIGHT",
                  issueType: `Overdue Payout Past GRN + ${effectiveCreditDays}d Credit Window`,
                  poQty: po.poQty,
                  invoicedQty: totalInvoicedQty,
                  grnAcceptedQty: totalAcceptedQty,
                  expectedPayoutInr: dueInr,
                  actualPayoutInr: 0,
                  amountInr: dueInr,
                  deadlineHours: sla.deadlineHours,
                  docDate: sla.docDate,
                  slaExpiresAt: sla.slaExpiresAt,
                  parserVersion: "cross_batch_n2m_v3.1",
                  status: tol.status,
                  ...(tol.toleranceNote
                    ? {
                        notes: [
                          { at: now, actorEmail: "system@pulseshelf.in", text: tol.toleranceNote },
                        ],
                      }
                    : {}),
                  createdAt: now,
                });
              }
            }
          }

          // 6. Bank UTR Settlement Discrepancies
          for (const utr of bankUtrs) {
            if (utr.discrepancyInr > 0) {
              const expected = utr.expectedSettlementInr ?? utr.bankCreditInr + utr.discrepancyInr;
              const tol = this.applyToleranceStatus(
                utr.discrepancyInr,
                expected,
                "DISPUTE_READY",
                org,
              );
              generated.push({
                id: `rec_xb_${randomToken(5)}`,
                organizationId: orgId,
                batchId: "bch_cross_match",
                sourceRowNumber: 1,
                platform: utr.platform,
                poNumber: utr.matchedPoNumbers[0] ?? utr.utrNumber,
                debitNoteNumber: utr.utrNumber,
                sku: `Bank Batch Settlement (${utr.matchedPoNumbers.length} POs)`,
                internalSku: "BANK-UTR-BATCH",
                model: "OUTRIGHT",
                issueType: `Bank UTR Settlement Short-Credit (${utr.utrNumber})`,
                poQty: utr.matchedPoNumbers.length || 1,
                invoicedQty: utr.matchedPoNumbers.length || 1,
                grnAcceptedQty: utr.matchedPoNumbers.length || 1,
                expectedPayoutInr: expected,
                actualPayoutInr: utr.bankCreditInr,
                amountInr: utr.discrepancyInr,
                deadlineHours: 24,
                docDate: utr.settlementDate,
                parserVersion: "cross_batch_utr_v3.1",
                status: tol.status,
                ...(tol.toleranceNote
                  ? {
                      notes: [
                        { at: now, actorEmail: "system@pulseshelf.in", text: tol.toleranceNote },
                      ],
                    }
                  : {}),
                createdAt: now,
              });
            }
          }

          // 7. SOR Inventory Balance Check
          for (const sor of sors) {
            const expectedClosing = sor.openingStock + sor.grnIn - sor.soldUnits - sor.rtvUnits;
            const shrinkageUnits = expectedClosing - sor.reportedClosingStock;
            if (shrinkageUnits > 0) {
              const sku = skus.find((s) => s.internalSku === sor.internalSku);
              const expAmt = (sor.soldUnits + shrinkageUnits) * sor.unitValueInr;
              const claimAmt = shrinkageUnits * sor.unitValueInr;
              const tol = this.applyToleranceStatus(claimAmt, expAmt, "OPEN", org);
              generated.push({
                id: `rec_xb_${randomToken(5)}`,
                organizationId: orgId,
                batchId: "bch_cross_match",
                sourceRowNumber: 1,
                platform: sor.platform,
                poNumber: sor.poNumber,
                sku: sku?.title ?? sor.internalSku,
                internalSku: sor.internalSku,
                model: "SOR",
                issueType: `Unaccounted Closing Stock Shrinkage (${shrinkageUnits} units)`,
                poQty: sor.openingStock + sor.grnIn,
                invoicedQty: sor.soldUnits,
                grnAcceptedQty: sor.grnIn,
                soldUnits: sor.soldUnits,
                closingStock: sor.reportedClosingStock,
                expectedPayoutInr: expAmt,
                actualPayoutInr: sor.soldUnits * sor.unitValueInr,
                amountInr: claimAmt,
                deadlineHours: 72,
                docDate: sor.createdAt.slice(0, 10),
                parserVersion: "cross_batch_sor_v3.1",
                status: tol.status,
                ...(tol.toleranceNote
                  ? {
                      notes: [
                        { at: now, actorEmail: "system@pulseshelf.in", text: tol.toleranceNote },
                      ],
                    }
                  : {}),
                createdAt: now,
              });
            }
          }

          const changes = await mergeMatches(this.db, user, generated, {
            pos,
            grns,
            dns,
            cns,
            payouts,
            bankUtrs,
            sors,
          });
          return {
            ...changes,
            missingGrns,
            matchedExceptions: generated.length,
            outrightAnalyzed: pos.length,
            sorAnalyzed: sors.length,
            creditNotesNetted: cns.length,
            utrBatchesChecked: bankUtrs.length,
          };
        }),
    );

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "RECONCILIATION_RUN",
      resourceType: "reconciliation",
      resourceId: job.id,
      details: result,
    });

    return { ok: true, job, ...result };
  }

  private applyStatusPosting(
    rec: ReconciliationItem,
    patch: Partial<ReconciliationItem>,
    user: User,
  ) {
    if (rec.inactive) throw new BadRequestException("Superseded claim");
    if (!["RECOVERED", "PARTIAL_RECOVERED", "AUTO_WRITTEN_OFF"].includes(patch.status!)) return;
    const b = balance(rec),
      writeOff = patch.status === "AUTO_WRITTEN_OFF";
    const amountPaisa = writeOff
      ? b.outstandingPaisa
      : paisa(patch.recoveredAmountInr!) - b.recoveredPaisa;
    if (
      amountPaisa <= 0 ||
      amountPaisa > b.outstandingPaisa ||
      (!writeOff && patch.status === "PARTIAL_RECOVERED" && amountPaisa === b.outstandingPaisa)
    )
      throw new BadRequestException(
        "Use a reversal to decrease recovery. Check remaining balance.",
      );
    const entry: AllocationLedgerEntry = {
      id: "alloc_" + randomToken(8),
      amountPaisa,
      entryType: writeOff
        ? "WRITE_OFF"
        : patch.cnLifecycleStage
          ? "CREDIT_NOTE"
          : patch.recoveryUtrNumber
            ? "BANK_UTR"
            : "PARTIAL_SETTLEMENT",
      referenceNumber:
        patch.cnReferenceNumber ||
        rec.cnReferenceNumber ||
        patch.recoveryUtrNumber ||
        "Manual status change",
      recordedByEmail: user.email,
      recordedByUserId: user.id,
      recordedAt: new Date().toISOString(),
    };
    Object.assign(patch, posting([...openingEntries(rec), entry], rec.amountInr));
  }

  async correct(user: User, id: string, dto: import("./dto/reconciliation.dto").Correction) {
    const r = await this.db.findOne("reconciliations", {
      organizationId: user.activeOrganizationId,
      id,
      inactive: { $ne: true },
    });
    if (!r) throw new NotFoundException("Active case not found");
 if(r.workflow?.verified.some(v=>v.entryId===dto.reverses))throw new BadRequestException("Reverse verified credits in Claims");
    const entries = openingEntries(r);
    const target = entries.find((e) => e.id === dto.reverses);
    const previous = entries.find((e) => e.idempotencyKey === dto.idempotencyKey);
    if (previous) {
      if (
        previous.reverses !== dto.reverses ||
        previous.referenceNumber !== dto.referenceNumber ||
        previous.amountPaisa !== (target ? -target.amountPaisa : dto.amountPaisa)
      )
        throw new BadRequestException("Conflicting retry");
      return { ok: true, item: r, idempotentReplay: true };
    }
    if (
      dto.reverses &&
      (!target || target.reverses || entries.some((e) => e.reverses === target.id))
    )
      throw new BadRequestException("Invalid or previously reversed entry");
    const entry: AllocationLedgerEntry = {
      id: "alloc_" + randomToken(8),
      entryType: target ? "REVERSAL" : "ADJUSTMENT",
      reverses: target?.id,
      writeOff: target?.entryType === "WRITE_OFF",
      amountPaisa: target ? -target.amountPaisa : dto.amountPaisa!,
      recordedByEmail: user.email,
      recordedByUserId: user.id,
      recordedAt: new Date().toISOString(),
      idempotencyKey: dto.idempotencyKey,
      note: dto.note,
      referenceNumber: dto.referenceNumber,
    };
    const patch = posting([...entries, entry], r.amountInr);
    if (patch.status === "OPEN" && r.submittedAt) patch.status = "DISPUTE_SUBMITTED";
    const item = await saveCase(this.db, r, patch, user.email, entry.entryType + " " + dto.note);
    return { ok: true, item, idempotentReplay: false };
  }

  async updateStatus(user: User, id: string, dto: UpdateReconciliationStatusDto) {
    const existing = await this.db.findOne("reconciliations", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (!existing) throw new NotFoundException("Reconciliation item not found.");

    if(existing.workflow)throw new BadRequestException("Manage this case in Claims");
    assertLegalStatusTransition(existing.status, dto.status);

    if (
      dto.recoveredAmountInr !== undefined &&
      (dto.recoveredAmountInr < 0 || dto.recoveredAmountInr > existing.amountInr)
    ) {
      throw new BadRequestException(
        `recoveredAmountInr (₹${dto.recoveredAmountInr}) must be between ₹0 and claim amount (₹${existing.amountInr}).`,
      );
    }

    if (
      dto.status === "PARTIAL_RECOVERED" &&
      (dto.recoveredAmountInr === undefined ||
        dto.recoveredAmountInr <= 0 ||
        dto.recoveredAmountInr >= existing.amountInr)
    ) {
      throw new BadRequestException(
        `For PARTIAL_RECOVERED status, recoveredAmountInr must be > 0 and < claim amount (₹${existing.amountInr}).`,
      );
    }

    if (
      dto.status === "RECOVERED" &&
      dto.recoveredAmountInr !== undefined &&
      paisa(dto.recoveredAmountInr) !== paisa(existing.amountInr)
    )
      throw new BadRequestException("Full recovery requires full amount");
    if (
      dto.recoveredAmountInr !== undefined &&
      !["PARTIAL_RECOVERED", "RECOVERED"].includes(dto.status)
    )
      throw new BadRequestException("Unexpected recovery amount");
    const patch: Partial<ReconciliationItem> = { status: dto.status };
    if (dto.status === "DISPUTE_SUBMITTED") {
      patch.submittedAt = existing.submittedAt ?? new Date().toISOString();
      patch.submittedByUserId = existing.submittedByUserId ?? user.id;
      patch.makerCheckerStatus = existing.makerCheckerStatus ?? "PENDING_APPROVAL";
    }
    if (dto.status === "RECOVERED") {
      patch.recoveredAmountInr = dto.recoveredAmountInr ?? existing.amountInr;
    } else if (dto.status === "PARTIAL_RECOVERED") {
      patch.recoveredAmountInr = dto.recoveredAmountInr;
    }
    if (dto.recoveryUtrNumber !== undefined) {
      patch.recoveryUtrNumber = dto.recoveryUtrNumber;
    }
    if (dto.portalTicketId !== undefined) patch.portalTicketId = dto.portalTicketId;
    if (dto.kamEmail !== undefined) patch.kamEmail = dto.kamEmail || undefined;

    const noteText =
      dto.note ||
      (dto.status === "RECOVERED" || dto.status === "PARTIAL_RECOVERED"
        ? `Status updated to ${dto.status} (Recovered ₹${patch.recoveredAmountInr ?? 0}${dto.recoveryUtrNumber ? ` · UTR ${dto.recoveryUtrNumber}` : ""}).`
        : undefined);

    if (noteText) {
      patch.notes = [
        ...(existing.notes ?? []),
        {
          at: new Date().toISOString(),
          actorEmail: user.email,
          text: noteText,
        },
      ];
    }

    this.applyStatusPosting(existing, patch, user);
    const updated = await saveCase(this.db, existing, patch, user.email, "Status change");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "DISPUTE_STATUS_CHANGED",
      resourceType: "reconciliation",
      resourceId: id,
      details: {
        status: dto.status,
        poNumber: existing.poNumber,
        recoveredAmountInr: patch.recoveredAmountInr,
        recoveryUtrNumber: patch.recoveryUtrNumber,
      },
    });

    return { ok: true, item: updated };
  }

  private buildClaimTicketId(rec: ReconciliationItem): string {
    if (rec.claimTicketId) return rec.claimTicketId;
    const prefix = rec.platform.slice(0, 2).toUpperCase();
    return `CLM-${prefix}-${randomToken(3).toUpperCase()}`;
  }

  private buildDisputeEmailContent(params: {
    rec: ReconciliationItem;
    org: Organization | null;
    batchSha?: string;
    rateCard?: { commissionPct: number; creditDays: number; disputeWindowDays: number } | null;
    claimTicketId: string;
    portalTicketId?: string;
    customNote?: string;
    nudgeTag?: string;
  }) {
    const { rec, org, batchSha, rateCard, claimTicketId, portalTicketId, customNote, nudgeTag } =
      params;
    const prefix = nudgeTag ? `[${nudgeTag}] ` : "";
    const subject = `${prefix}[${claimTicketId}] ${rec.platform} · ${rec.poNumber} · ₹${getOpenClaimInr(rec).toLocaleString("en-IN")} (${rec.issueType})`;
    const bodyLines = [
      `Dear ${rec.platform} Key Account & Settlements Team,`,
      "",
      `On behalf of ${org?.name ?? "Claimant"}${org?.gstin ? ` (GSTIN: ${org.gstin})` : ""}, please process the following formal claim raised inside the contracted SLA dispute window:`,
      `- PulseShelf Claim ID: ${claimTicketId}`,
      `- PO Number: ${rec.poNumber}`,
      `- Debit Note Ref: ${rec.debitNoteNumber ?? "N/A"}`,
      ...(rec.creditNoteNumbers?.length
        ? [`- Credit Notes Netted: ${rec.creditNoteNumbers.join(", ")}`]
        : []),
      `- SKU: ${rec.internalSku} (${rec.sku})`,
      `- Issue Classification: ${rec.issueType}`,
      `- PO Qty / Invoiced Qty / GRN Accepted Qty: ${rec.poQty} / ${rec.invoicedQty} / ${rec.grnAcceptedQty}`,
      `- Expected Net Settlement: INR ${rec.expectedPayoutInr.toLocaleString("en-IN")}`,
      `- Actual Settlement: INR ${rec.actualPayoutInr.toLocaleString("en-IN")}`,
      `- Net Claim Amount Payable: INR ${getOpenClaimInr(rec).toLocaleString("en-IN")}`,
      `- Contracted Rate Card: ${
        rateCard
          ? `${rateCard.commissionPct}% commission, ${rateCard.creditDays}d credit, ${rateCard.disputeWindowDays}d dispute SLA`
          : "Standard partner agreement"
      }`,
      `- Vault Batch Chain of Custody: ${rec.batchId} (${batchSha ?? "ledger-verified"})`,
      ...(portalTicketId ? [`- Partner Support Ticket ID: ${portalTicketId}`] : []),
      ...((rec.evidenceAttachments ?? []).length > 0
        ? [
            "",
            `Warehouse Proof Attachments (${rec.evidenceAttachments!.length}):`,
            ...rec.evidenceAttachments!.map((att, idx) =>
              att.videoUrl
                ? `  ${idx + 1}. [${att.kind}] ${att.label}: ${att.videoUrl}`
                : `  ${idx + 1}. [${att.kind}] ${att.label} (${att.fileName ?? "file"}, sha256=${att.sha256?.slice(0, 12) ?? "verified"})`,
            ),
          ]
        : []),
      ...(customNote ? ["", `Finance Team Note: ${customNote}`] : []),
      "",
      "Attached: Verified Evidence Proof Pack ZIP (signed Cover PDF, Ledger CSV, POD/QC Proof Attachments & SHA-256 Chain-of-Custody manifest). Kindly confirm credit note issuance or NEFT UTR settlement.",
    ];
    return { subject, bodyText: bodyLines.join("\n") };
  }

  async escalateDispute(user: User, id: string, dto: EscalateDisputeDto) {
    if (await this.controls.isPaused("pauseOutboundAlerts")) {
      throw new ServiceUnavailableException(
        "Outbound alerts are temporarily paused by platform administration.",
      );
    }
    const { rec, org, batch, rateCard } = await this.loadEvidenceContext(user, id);
    if(rec.workflow||process.env.NODE_ENV!=="test")throw new BadRequestException("Submit through Claims after independent approval.");
    if (rec.inactive) throw new BadRequestException("Superseded case");
    assertLegalStatusTransition(rec.status, "DISPUTE_SUBMITTED");
    const claimTicketId = this.buildClaimTicketId(rec);
    const { subject, bodyText } = this.buildDisputeEmailContent({
      rec,
      org,
      batchSha: batch?.sha256,
      rateCard,
      claimTicketId,
      portalTicketId: dto.portalTicketId ?? rec.portalTicketId,
      customNote: dto.customNote,
    });

    const emailDelivery = await this.email.sendTransactional({
      to: dto.kamEmail,
      subject,
      text: bodyText,
    });

    if (
      !emailDelivery.delivered &&
      emailDelivery.driver !== "simulated_dev"
    )
      throw new ServiceUnavailableException("Claim delivery failed. Status unchanged.");
    const now = new Date().toISOString();
    const updated = await saveCase(
      this.db,
      rec,
      {
        status: "DISPUTE_SUBMITTED",
        claimTicketId,
        kamEmail: dto.kamEmail,
        submittedAt: rec.submittedAt ?? now,
        lastEscalatedAt: now,
        ...(dto.portalTicketId ? { portalTicketId: dto.portalTicketId } : {}),
        notes: [
          ...(rec.notes ?? []),
          {
            at: now,
            actorEmail: user.email,
            text: `Escalated [${claimTicketId}] to ${dto.kamEmail} (${emailDelivery.driver})${dto.portalTicketId ? ` · Ticket ${dto.portalTicketId}` : ""}`,
          },
        ],
      },
      user.email,
      "Escalated",
    );

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "DISPUTE_ESCALATED",
      resourceType: "reconciliation",
      resourceId: rec.id,
      details: {
        claimTicketId,
        kamEmail: dto.kamEmail,
        portalTicketId: dto.portalTicketId,
        emailDriver: emailDelivery.driver,
      },
    });

    return { ok: true, item: updated, claimTicketId, emailDelivery, draftText: bodyText };
  }

  async dispatchClaim(user: User, id: string, dto: DispatchClaimDto) {
    if (await this.controls.isPaused("pauseOutboundAlerts")) {
      throw new ServiceUnavailableException(
        "Outbound alerts are temporarily paused by platform administration.",
      );
    }
    const { rec, org, batch, rateCard } = await this.loadEvidenceContext(user, id);
    if(rec.workflow||process.env.NODE_ENV!=="test")throw new BadRequestException("Submit through Claims after independent approval.");
    if (rec.inactive) throw new BadRequestException("Superseded case");
    assertLegalStatusTransition(rec.status, "DISPUTE_SUBMITTED");
    const claimTicketId = this.buildClaimTicketId(rec);
    const kamEmail = dto.kamEmail?.trim() || rec.kamEmail || DEFAULT_KAM_DIRECTORY[rec.platform];
 if(!kamEmail)throw new BadRequestException("Provide a verified recipient address");

    let rawFileBuffer: Buffer | null = null;
    if (batch) {
      rawFileBuffer = await this.storage.readRawFile(batch).catch(() => null);
    }
    const { extraFiles, videoLinks } = await this.loadClaimExtraProof(rec);
    const zipBuffer = await this.evidence.buildEvidenceZipBuffer({
      item: rec,
      org,
      batch,
      rawFileBuffer,
      rateCard,
      extraFiles,
      videoLinks,
    });
    const attachmentName = `PulseShelf_ProofPack_${rec.poNumber}_${claimTicketId}.zip`;

    const { subject, bodyText } = this.buildDisputeEmailContent({
      rec,
      org,
      batchSha: batch?.sha256,
      rateCard,
      claimTicketId,
      portalTicketId: dto.portalTicketId ?? rec.portalTicketId,
      customNote: dto.customNote,
    });

    const emailDelivery = await this.email.sendTransactional({
      to: kamEmail,
      subject,
      text: bodyText,
      attachments: [
        {
          filename: attachmentName,
          content: zipBuffer,
          contentType: "application/zip",
        },
      ],
    });

    if (
      !emailDelivery.delivered &&
      emailDelivery.driver !== "simulated_dev"
    )
      throw new ServiceUnavailableException("Claim delivery failed. Status unchanged.");
    const now = new Date().toISOString();
    const updated = await saveCase(
      this.db,
      rec,
      {
        status: "DISPUTE_SUBMITTED",
        claimTicketId,
        kamEmail,
        submittedAt: rec.submittedAt ?? now,
        submittedByUserId: rec.submittedByUserId ?? user.id,
        makerCheckerStatus: rec.makerCheckerStatus ?? "PENDING_APPROVAL",
        lastEscalatedAt: now,
        ...(dto.portalTicketId ? { portalTicketId: dto.portalTicketId } : {}),
        notes: [
          ...(rec.notes ?? []),
          {
            at: now,
            actorEmail: user.email,
            text: `1-Click Claim [${claimTicketId}] + Proof ZIP dispatched to ${kamEmail} (${emailDelivery.driver})`,
          },
        ],
      },
      user.email,
      "Dispatched",
    );

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "DISPUTE_CLAIM_DISPATCHED",
      resourceType: "reconciliation",
      resourceId: rec.id,
      details: {
        claimTicketId,
        kamEmail,
        attachmentName,
        emailDriver: emailDelivery.driver,
      },
    });

    return {
      ok: true,
      item: updated,
      claimTicketId,
      kamEmail,
      attachmentName,
      emailDelivery,
      draftText: bodyText,
    };
  }

  async buildClaimEml(user: User, id: string) {
    const { rec, org, batch, rateCard } = await this.loadEvidenceContext(user, id);
    const claimTicketId = this.buildClaimTicketId(rec);
    const kamEmail = rec.kamEmail || DEFAULT_KAM_DIRECTORY[rec.platform];

    let rawFileBuffer: Buffer | null = null;
    if (batch) {
      rawFileBuffer = await this.storage.readRawFile(batch).catch(() => null);
    }
    const { extraFiles, videoLinks } = await this.loadClaimExtraProof(rec);
    const zipBuffer = await this.evidence.buildEvidenceZipBuffer({
      item: rec,
      org,
      batch,
      rawFileBuffer,
      rateCard,
      extraFiles,
      videoLinks,
    });

    const { subject, bodyText } = this.buildDisputeEmailContent({
      rec,
      org,
      batchSha: batch?.sha256,
      rateCard,
      claimTicketId,
      portalTicketId: rec.portalTicketId,
    });

    const boundary = `----=_PulseShelf_${randomToken(6)}`;
    const zipName = `PulseShelf_ProofPack_${rec.poNumber}_${claimTicketId}.zip`;
    const base64Zip = zipBuffer.toString("base64").replace(/(.{76})/g, "$1\r\n");

    const eml = [
      `From: ${user.email}`,
      `To: ${kamEmail}`,
      `Subject: ${subject}`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      `Content-Type: text/plain; charset="utf-8"`,
      `Content-Transfer-Encoding: 8bit`,
      "",
      bodyText,
      "",
      `--${boundary}`,
      `Content-Type: application/zip; name="${zipName}"`,
      `Content-Disposition: attachment; filename="${zipName}"`,
      `Content-Transfer-Encoding: base64`,
      "",
      base64Zip,
      `--${boundary}--`,
      "",
    ].join("\r\n");

    return {
      fileName: `PulseShelf_Claim_${rec.poNumber}_${claimTicketId}.eml`,
      eml,
    };
  }

  async runSlaNudges(user: User, dto: RunNudgesDto) {
    if (await this.controls.isPaused("pauseOutboundAlerts")) {
      throw new ServiceUnavailableException(
        "Outbound alerts are temporarily paused by platform administration.",
      );
    }
    if(process.env.NODE_ENV!=="test")throw new BadRequestException("Use scheduled follow-ups in the Claims desk");
    const orgId = user.activeOrganizationId;
    const [org, recs] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("reconciliations", { organizationId: orgId }),
    ]);

    const nowMs = Date.now();
    const minDays = dto.minDaysSinceSubmit ?? 3;
    const includeUrgent = dto.includeUrgent24h ?? true;

    const nudgedItems: Array<{
      id: string;
      poNumber: string;
      platform: QCommPlatform;
      claimTicketId: string;
      nudgeType: "CRITICAL_24H" | "D+7_ESCALATION" | "D+3_FOLLOWUP";
      kamEmail: string;
      amountInr: number;
    }> = [];

    let critical24hCount = 0;
    let d3Count = 0;
    let d7Count = 0;

    for (const rec of recs) {
      if(rec.workflow)continue;
      if (CLOSED_STATUSES.includes(rec.status)) continue;
      const openAmt = getOpenClaimInr(rec);
      if (openAmt <= 0) continue;

      const refDate = rec.submittedAt ?? rec.lastEscalatedAt ?? rec.docDate ?? rec.createdAt;
      const ageDays = Math.max(0, Math.floor((nowMs - new Date(refDate).getTime()) / 86400_000));
      const isUrgent = includeUrgent && hours(rec) <= 24;

      if (!isUrgent && ageDays < minDays) continue;

      const nudgeType: "CRITICAL_24H" | "D+7_ESCALATION" | "D+3_FOLLOWUP" = isUrgent
        ? "CRITICAL_24H"
        : ageDays >= 7
          ? "D+7_ESCALATION"
          : "D+3_FOLLOWUP";

      if (nudgeType === "CRITICAL_24H") critical24hCount++;
      else if (nudgeType === "D+7_ESCALATION") d7Count++;
      else d3Count++;

      const claimTicketId = this.buildClaimTicketId(rec);
      const kamEmail = rec.kamEmail || DEFAULT_KAM_DIRECTORY[rec.platform];
 if(!kamEmail)continue;
      const { subject, bodyText } = this.buildDisputeEmailContent({
        rec,
        org,
        claimTicketId,
        portalTicketId: rec.portalTicketId,
        nudgeTag: nudgeType.replace("_", " "),
        customNote:
          nudgeType === "CRITICAL_24H"
            ? `Urgent SLA reminder: dispute window closes in ${hours(rec)}h.`
            : `Automated ${nudgeType} follow-up (${ageDays} days elapsed since filing).`,
      });

      const delivery = await this.email.sendTransactional({
        to: kamEmail,
        subject,
        text: bodyText,
      });

      if (
        !delivery.delivered &&
        delivery.driver !== "simulated_dev"
      )
        throw new ServiceUnavailableException("Reminder delivery failed");
      const nowIso = new Date().toISOString();
      await saveCase(
        this.db,
        rec,
        {
          claimTicketId,
          kamEmail,
          lastEscalatedAt: nowIso,
          nudgeCount: (rec.nudgeCount ?? 0) + 1,
          notes: [
            ...(rec.notes ?? []),
            {
              at: nowIso,
              actorEmail: user.email,
              text: `${nudgeType} sent to ${kamEmail} [${claimTicketId}]`,
            },
          ],
        },
        user.email,
        "Reminder",
      );

      nudgedItems.push({
        id: rec.id,
        poNumber: rec.poNumber,
        platform: rec.platform,
        claimTicketId,
        nudgeType,
        kamEmail,
        amountInr: openAmt,
      });
    }

    if (nudgedItems.length > 0 && (org?.whatsappNumber || user.email)) {
      const totalAmt = nudgedItems.reduce((s, i) => s + i.amountInr, 0);
      await this.db.insertOne("briefLogs", {
        id: `brf_${randomToken(6)}`,
        organizationId: orgId,
        channel: org?.whatsappNumber ? "whatsapp" : "email",
        recipient: org?.whatsappNumber || user.email,
        messageText: `PulseShelf SLA Nudge Run: Dispatched ${nudgedItems.length} reminders covering ₹${totalAmt.toLocaleString("en-IN")} (${critical24hCount} <24h urgent, ${d7Count} D+7, ${d3Count} D+3).`,
        status: "SENT_SIMULATED",
        sentAt: new Date().toISOString(),
      });
    }

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "DISPUTE_SLA_NUDGES_RUN",
      resourceType: "reconciliation",
      details: {
        nudgedCount: nudgedItems.length,
        critical24hCount,
        d3Count,
        d7Count,
      },
    });

    return {
      ok: true,
      nudgedCount: nudgedItems.length,
      critical24hCount,
      d3Count,
      d7Count,
      items: nudgedItems,
    };
  }

  async bulkUpdateStatus(user: User, dto: BulkUpdateStatusDto) {
    const orgId = user.activeOrganizationId;
    let updatedCount = 0;
    await this.db.runTransaction(async () => {
      updatedCount = 0;
      for (const id of new Set(dto.ids)) {
        await this.updateStatus(user, id, { status: dto.status, note: dto.note });
        updatedCount++;
      }
    });
    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "DISPUTE_BULK_UPDATED",
      resourceType: "reconciliation",
      details: {
        status: dto.status,
        requestedIds: dto.ids.length,
        updatedCount,
      },
    });

    return { ok: true, updatedCount };
  }

  private async loadEvidenceContext(user: User, id: string) {
    const rec = await this.db.findOne("reconciliations", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (!rec) throw new NotFoundException("Reconciliation item not found.");

    const [org, batch, rateCard] = await Promise.all([
      this.db.findOne("organizations", { id: user.activeOrganizationId }),
      this.db.findOne("importBatches", {
        organizationId: user.activeOrganizationId,
        batchId: rec.sourceBatches?.[0] ?? rec.batchId,
      }),
      this.rateCards.resolveForPlatform(
        user.activeOrganizationId,
        rec.platform,
        rec.internalSku,
        rec.docDate?.slice(0, 10),
      ),
    ]);

    return { rec, org, batch, rateCard };
  }

  async buildEvidencePacketCsv(user: User, id: string) {
    const { rec } = await this.loadEvidenceContext(user, id);
    const csv = this.evidence.buildCsvBuffer(rec).toString("utf8");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "EVIDENCE_DOWNLOADED",
      resourceType: "reconciliation",
      resourceId: rec.id,
      details: { poNumber: rec.poNumber, format: "csv" },
    });

    return {
      fileName: `PulseShelf_Dispute_${rec.poNumber}.csv`,
      csv,
    };
  }

  async buildEvidencePdf(user: User, id: string) {
    const { rec, org, batch, rateCard } = await this.loadEvidenceContext(user, id);
    const buffer = await this.evidence.buildCoverPdfBuffer({
      item: rec,
      org,
      batch,
      rateCard,
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "EVIDENCE_DOWNLOADED",
      resourceType: "reconciliation",
      resourceId: rec.id,
      details: { poNumber: rec.poNumber, format: "pdf" },
    });

    return {
      fileName: `PulseShelf_Claim_${rec.poNumber}.pdf`,
      buffer,
    };
  }

  async buildEvidenceZip(user: User, id: string) {
    const { rec, org, batch, rateCard } = await this.loadEvidenceContext(user, id);
    let rawFileBuffer: Buffer | null = null;
    if (batch) {
      rawFileBuffer = await this.storage.readRawFile(batch).catch(() => null);
    }

    const { extraFiles, videoLinks } = await this.loadClaimExtraProof(rec);
    const buffer = await this.evidence.buildEvidenceZipBuffer({
      item: rec,
      org,
      batch,
      rawFileBuffer,
      rateCard,
      extraFiles,
      videoLinks,
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "EVIDENCE_DOWNLOADED",
      resourceType: "reconciliation",
      resourceId: rec.id,
      details: {
        poNumber: rec.poNumber,
        format: "zip",
        proofAttachmentCount: extraFiles.length + videoLinks.length,
      },
    });

    return {
      fileName: `PulseShelf_ProofPack_${rec.poNumber}.zip`,
      buffer,
    };
  }

  private async loadClaimExtraProof(rec: ReconciliationItem) {
    const attachments = rec.evidenceAttachments ?? [];
    const extraFiles: Array<{
      name: string;
      buffer: Buffer;
      kind: string;
      label: string;
    }> = [];
    const videoLinks: Array<{
      label: string;
      url: string;
      uploadedAt: string;
    }> = [];

    for (const att of attachments) {
      if (att.videoUrl) {
        videoLinks.push({
          label: att.label,
          url: att.videoUrl,
          uploadedAt: att.uploadedAt,
        });
      }
      if (att.storageKey && att.storageDriver) {
        const buf = await this.storage
          .readBinary(att.storageKey, att.storageDriver)
          .catch(() => null);
        if (buf) {
          extraFiles.push({
            name: att.fileName ?? `${att.id}.bin`,
            buffer: buf,
            kind: att.kind,
            label: att.label,
          });
        }
      }
    }

    return { extraFiles, videoLinks };
  }

  async attachEvidence(
    user: User,
    id: string,
    input: {
      kind: "POD_SCAN" | "QC_PHOTO" | "PACKING_VIDEO";
      label: string;
      videoUrl?: string;
      file?: { originalname: string; mimetype: string; buffer: Buffer };
    },
  ) {
    const orgId = user.activeOrganizationId;
    const rec = await this.db.findOne("reconciliations", {
      id,
      organizationId: orgId,
    });
    if (!rec) {
      throw new NotFoundException("Reconciliation claim not found.");
    }

    const trimmedLabel = (input.label || input.kind).trim().slice(0, 120);
    const trimmedUrl = input.videoUrl?.trim();

    if (!input.file && !trimmedUrl) {
      throw new BadRequestException(
        "Attach a POD/photo file (PDF/JPG/PNG) or provide a packing video URL.",
      );
    }

    if (trimmedUrl && !/^https?:\/\//i.test(trimmedUrl)) {
      throw new BadRequestException("Packing video URL must start with http:// or https://.");
    }

    const attId = `evd_${randomToken(6)}`;
    const now = new Date().toISOString();
    let storedMeta: {
      fileName?: string;
      mimeType?: string;
      sizeBytes?: number;
      sha256?: string;
      storageKey?: string;
      storageDriver?: "local" | "s3";
    } = {};

    if (input.file) {
      const safeName = input.file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80);
      const storageKey = `evidence/${orgId}/${rec.id}/${attId}_${safeName}`;
      const stored = await this.storage.storeBinary(
        storageKey,
        input.file.buffer,
        input.file.mimetype || "application/octet-stream",
      );
      storedMeta = {
        fileName: safeName,
        mimeType: input.file.mimetype || "application/octet-stream",
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        storageKey: stored.storageKey,
        storageDriver: stored.storageDriver,
      };
    }

    const attachment = {
      id: attId,
      kind: input.kind,
      label: trimmedLabel,
      ...storedMeta,
      ...(trimmedUrl ? { videoUrl: trimmedUrl } : {}),
      uploadedByEmail: user.email,
      uploadedAt: now,
    };

    const nextAttachments = [...(rec.evidenceAttachments ?? []), attachment];
    const updated = await saveCase(
      this.db,
      rec,
      { evidenceAttachments: nextAttachments },
      user.email,
      "Evidence added",
    );

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "EVIDENCE_ATTACHED",
      resourceType: "reconciliation",
      resourceId: rec.id,
      details: {
        attachmentId: attId,
        kind: attachment.kind,
        label: attachment.label,
        hasFile: Boolean(input.file),
        hasVideoUrl: Boolean(trimmedUrl),
      },
    });

    return { ok: true, attachment, item: updated };
  }

  async removeEvidence(user: User, id: string, attachmentId: string) {
    const orgId = user.activeOrganizationId;
    const rec = await this.db.findOne("reconciliations", {
      id,
      organizationId: orgId,
    });
    if (!rec) {
      throw new NotFoundException("Reconciliation claim not found.");
    }

    const current = rec.evidenceAttachments ?? [];
    const next = current.filter((a) => a.id !== attachmentId);
    if (next.length === current.length) {
      throw new NotFoundException("Evidence attachment not found.");
    }

    const updated = await saveCase(
      this.db,
      rec,
      { evidenceAttachments: next },
      user.email,
      "Evidence removed",
    );
    return { ok: true, item: updated };
  }

  private resolveLedgerNames(org: Organization | null): TallyLedgerConfig {
    return {
      salesPrefix:
        org?.tallyLedgers?.salesPrefix || `${org?.name ?? "Brand"} - Q-Comm Taxable Sales`,
      commissionLedger:
        org?.tallyLedgers?.commissionLedger || "Q-Comm Platform Commission & Dark-Store Fees",
      adSpendLedger:
        org?.tallyLedgers?.adSpendLedger || "Q-Comm Performance Marketing & Visibility",
      inputGstLedger:
        org?.tallyLedgers?.inputGstLedger || "Input GST on Marketplace Fees (18% GSTR-2B)",
      sec52TcsLedger: org?.tallyLedgers?.sec52TcsLedger || "Section 52 GST TCS Receivable (GSTR-8)",
      tds194OLedger:
        org?.tallyLedgers?.tds194OLedger || "Section 194-O Income Tax TDS Receivable (26AS)",
      claimsSuspenseLedger:
        org?.tallyLedgers?.claimsSuspenseLedger || "Q-Comm Claims Receivable (Suspense)",
      bankClearingLedger:
        org?.tallyLedgers?.bankClearingLedger || "Q-Comm Settlement Bank Clearing",
    };
  }

  async computeMultiSlabAccounting(organizationId: string, allowEmptySummary = false) {
    const [org, payouts, recs, skus, cards] = await Promise.all([
      this.db.findOne("organizations", { id: organizationId }),
      this.db.findMany("payoutRecords", { organizationId }),
      this.db.findMany("reconciliations", { organizationId }),
      this.db.findMany("skus", { organizationId }),
      this.db.findMany("rateCards", { organizationId }),
    ]);

    const claimsSuspensePaisa = recs.reduce((sum, r) => sum + paisa(getOpenClaimInr(r)), 0);

    const grossTotalPaisa = payouts.reduce((s, p) => s + paisa(p.grossSalesInr), 0);

    if (!allowEmptySummary && grossTotalPaisa === 0 && claimsSuspensePaisa === 0) {
      throw new BadRequestException(
        "No payout settlements or reconciliation claims found for Tally export. Upload portal files or load Sample Sandbox first.",
      );
    }

    const skuByCode = new Map(skus.map((s) => [s.internalSku, s]));
    const ledgers = this.resolveLedgerNames(org);

    const slabTaxablePaisa: Record<GstSlab, number> = { 0: 0, 5: 0, 12: 0, 18: 0, 28: 0 };
    let outputCgstPaisa = 0;
    let outputSgstPaisa = 0;
    let outputIgstPaisa = 0;
    let tcsCgstPaisa = 0;
    let tcsSgstPaisa = 0;
    let tcsIgstPaisa = 0;
    let totalTaxableSalesPaisa = 0,
      tds194OPaisa = 0;
    let totalCommissionPaisa = 0;
    let totalAdSpendPaisa = 0;

    for (const p of payouts) {
      const sku = skuByCode.get(p.internalSku);
      const slab: GstSlab = sku?.gstSlab ?? 18;
      const card =
        cards.find(
          (c) =>
            c.platform === p.platform &&
            c.categoryOrSku.toUpperCase() === p.internalSku.toUpperCase(),
        ) ?? cards.find((c) => c.platform === p.platform && c.categoryOrSku === "DEFAULT");

      const brandGstin = (card?.brandStateGstin || org?.gstin || "").trim();
      const platGstin = (card?.platformStateGstin || "").trim();
      const isInterState =
        brandGstin.length >= 2 &&
        platGstin.length >= 2 &&
        brandGstin.slice(0, 2) !== platGstin.slice(0, 2);

      const grossPaisa = paisa(p.grossSalesInr);
      const { taxable: taxablePaisa, tcs: rowTcs, tds } = taxBase(p.grossSalesInr, slab);
      tds194OPaisa += tds;
      const gstPaisa = grossPaisa - taxablePaisa;

      slabTaxablePaisa[slab] += taxablePaisa;
      totalTaxableSalesPaisa += taxablePaisa;
      totalCommissionPaisa += paisa(p.commissionInr);
      totalAdSpendPaisa += paisa(p.adSpendInr);

      if (isInterState) {
        outputIgstPaisa += gstPaisa;
        tcsIgstPaisa += rowTcs;
      } else {
        const cgst = Math.floor(gstPaisa / 2);
        const sgst = gstPaisa - cgst;
        outputCgstPaisa += cgst;
        outputSgstPaisa += sgst;

        const tcsCgst = Math.floor(rowTcs / 2);
        tcsCgstPaisa += tcsCgst;
        tcsSgstPaisa += rowTcs - tcsCgst;
      }
    }

    const commissionBasePaisa = Math.round((totalCommissionPaisa * 100) / 118);
    const inputGst18Paisa = totalCommissionPaisa - commissionBasePaisa;
    const totalSec52TcsPaisa = tcsCgstPaisa + tcsSgstPaisa + tcsIgstPaisa;

    const entries: TallyEntry[] = [];

    for (const slab of [0, 5, 12, 18, 28] as const) {
      const amt = slabTaxablePaisa[slab];
      if (amt > 0) {
        entries.push({
          ledger: `${ledgers.salesPrefix} @ ${slab}% GST`,
          groupTag: "OUTPUT_SALES",
          isDeemedPositive: "No",
          amountPaisa: amt,
          reference: `HSN Taxable Supply (${slab}% slab)`,
        });
      }
    }
    if (outputCgstPaisa > 0) {
      entries.push({
        ledger: "Output CGST Payable",
        groupTag: "OUTPUT_GST",
        isDeemedPositive: "No",
        amountPaisa: outputCgstPaisa,
        reference: "Intra-state CGST @ 50% of GST",
      });
    }
    if (outputSgstPaisa > 0) {
      entries.push({
        ledger: "Output SGST Payable",
        groupTag: "OUTPUT_GST",
        isDeemedPositive: "No",
        amountPaisa: outputSgstPaisa,
        reference: "Intra-state SGST @ 50% of GST",
      });
    }
    if (outputIgstPaisa > 0) {
      entries.push({
        ledger: "Output IGST Payable",
        groupTag: "OUTPUT_GST",
        isDeemedPositive: "No",
        amountPaisa: outputIgstPaisa,
        reference: "Inter-state IGST supply",
      });
    }

    if (commissionBasePaisa > 0) {
      entries.push({
        ledger: ledgers.commissionLedger,
        groupTag: "PLATFORM_FEE",
        isDeemedPositive: "Yes",
        amountPaisa: -commissionBasePaisa,
        reference: "Marketplace commission base ex-GST",
      });
    }
    if (inputGst18Paisa > 0) {
      entries.push({
        ledger: ledgers.inputGstLedger,
        groupTag: "INPUT_GST",
        isDeemedPositive: "Yes",
        amountPaisa: -inputGst18Paisa,
        reference: "18% ITC on Q-Comm fees (GSTR-2B)",
      });
    }
    if (totalAdSpendPaisa > 0) {
      entries.push({
        ledger: ledgers.adSpendLedger,
        groupTag: "AD_SPEND",
        isDeemedPositive: "Yes",
        amountPaisa: -totalAdSpendPaisa,
        reference: "Performance ad & visibility recovery",
      });
    }
    if (tcsCgstPaisa > 0) {
      entries.push({
        ledger: `${ledgers.sec52TcsLedger} - CGST 0.25%`,
        groupTag: "SEC_52_TCS",
        isDeemedPositive: "Yes",
        amountPaisa: -tcsCgstPaisa,
        reference: "GSTR-8 Intra-State CGST TCS",
      });
    }
    if (tcsSgstPaisa > 0) {
      entries.push({
        ledger: `${ledgers.sec52TcsLedger} - SGST 0.25%`,
        groupTag: "SEC_52_TCS",
        isDeemedPositive: "Yes",
        amountPaisa: -tcsSgstPaisa,
        reference: "GSTR-8 Intra-State SGST TCS",
      });
    }
    if (tcsIgstPaisa > 0) {
      entries.push({
        ledger: `${ledgers.sec52TcsLedger} - IGST 0.50%`,
        groupTag: "SEC_52_TCS",
        isDeemedPositive: "Yes",
        amountPaisa: -tcsIgstPaisa,
        reference: "GSTR-8 Inter-State IGST TCS",
      });
    }
    if (tds194OPaisa > 0) {
      entries.push({
        ledger: ledgers.tds194OLedger,
        groupTag: "SEC_194O_TDS",
        isDeemedPositive: "Yes",
        amountPaisa: -tds194OPaisa,
        reference: "Form 26AS E-Com Income Tax TDS",
      });
    }
    if (claimsSuspensePaisa > 0) {
      entries.push({
        ledger: ledgers.claimsSuspenseLedger,
        groupTag: "CLAIMS_SUSPENSE",
        isDeemedPositive: "Yes",
        amountPaisa: -claimsSuspensePaisa,
        reference: "Unresolved Q-Comm Shortage / RTV Claims",
      });
    }

    const preBalanceSumPaisa = entries.reduce((s, e) => s + e.amountPaisa, 0);
    if (preBalanceSumPaisa !== 0) {
      entries.push({
        ledger:
          preBalanceSumPaisa > 0
            ? ledgers.bankClearingLedger
            : `${ledgers.bankClearingLedger} (Net Recovery Payable)`,
        groupTag: "BANK_CLEARING",
        isDeemedPositive: preBalanceSumPaisa > 0 ? "Yes" : "No",
        amountPaisa: -preBalanceSumPaisa,
        reference: "Net Bank Settlement Clearing",
      });
    }

    const verifyZeroPaisa = entries.reduce((s, e) => s + e.amountPaisa, 0);
    if (verifyZeroPaisa !== 0) {
      throw new BadRequestException(
        `Tally accounting invariant failed (Dr - Cr variance: ${verifyZeroPaisa} paisa).`,
      );
    }

    const totalDebitsPaisa = entries
      .filter((e) => e.amountPaisa < 0)
      .reduce((s, e) => s + Math.abs(e.amountPaisa), 0);
    const totalCreditsPaisa = entries
      .filter((e) => e.amountPaisa > 0)
      .reduce((s, e) => s + e.amountPaisa, 0);

    return {
      org,
      entries,
      balanced: totalDebitsPaisa === totalCreditsPaisa,
      totals: {
        grossSalesInr: Number((grossTotalPaisa / 100).toFixed(2)),
        taxableSalesInr: Number((totalTaxableSalesPaisa / 100).toFixed(2)),
        outputCgstInr: Number((outputCgstPaisa / 100).toFixed(2)),
        outputSgstInr: Number((outputSgstPaisa / 100).toFixed(2)),
        outputIgstInr: Number((outputIgstPaisa / 100).toFixed(2)),
        commissionBaseInr: Number((commissionBasePaisa / 100).toFixed(2)),
        inputGst18Inr: Number((inputGst18Paisa / 100).toFixed(2)),
        adSpendInr: Number((totalAdSpendPaisa / 100).toFixed(2)),
        sec52TcsInr: Number((totalSec52TcsPaisa / 100).toFixed(2)),
        tds194OInr: Number((tds194OPaisa / 100).toFixed(2)),
        claimsSuspenseInr: Number((claimsSuspensePaisa / 100).toFixed(2)),
        totalDebitsInr: Number((totalDebitsPaisa / 100).toFixed(2)),
        totalCreditsInr: Number((totalCreditsPaisa / 100).toFixed(2)),
      },
      slabBreakdown: Object.entries(slabTaxablePaisa)
        .filter(([, amt]) => amt > 0)
        .map(([slab, amt]) => ({
          gstSlab: Number(slab),
          taxableInr: Number((amt / 100).toFixed(2)),
        })),
    };
  }

  async getExportSummary(user: User) {
    const acc = await this.computeMultiSlabAccounting(user.activeOrganizationId, true);
    return {
      ok: true,
      balanced: acc.balanced,
      totals: acc.totals,
      slabBreakdown: acc.slabBreakdown,
      voucherLines: acc.entries.map((e) => ({
        ledger: e.ledger,
        side: e.amountPaisa < 0 ? ("Dr" as const) : ("Cr" as const),
        amountInr: Number((Math.abs(e.amountPaisa) / 100).toFixed(2)),
        reference: e.reference,
      })),
    };
  }

  async buildRecoveryVoucherXml(user: User) {
    const orgId = user.activeOrganizationId;
    const [org, recs] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("reconciliations", { organizationId: orgId }),
    ]);

    const settled = recs
      .filter((r) => !r.inactive)
      .filter(
        (r) =>
          r.status === "RECOVERED" ||
          r.status === "PARTIAL_RECOVERED" ||
          r.status === "AUTO_WRITTEN_OFF",
      );

    if (settled.length === 0) {
      throw new BadRequestException(
        "No recovered, partial-recovered, or auto-written-off claims exist yet to generate a Claims Suspense Reversal voucher.",
      );
    }

    const ledgers = this.resolveLedgerNames(org);
    let totalSuspenseClearedPaisa = 0;
    let totalBankRecoveredPaisa = 0;
    let nonBankPaisa = 0;
    let totalWriteOffPaisa = 0;

    for (const r of settled) {
      if (r.inactive) continue;
      const b = balance(r);
      const entries = openingEntries(r);
      const reversed = new Set(entries.map((e) => e.reverses).filter(Boolean));
      const bankPaisa = entries.reduce(
        (sum, e) => sum + (e.entryType === "BANK_UTR" && !reversed.has(e.id) ? e.amountPaisa : 0),
        0,
      );
      totalBankRecoveredPaisa += bankPaisa;
      nonBankPaisa += b.recoveredPaisa - bankPaisa;
      totalWriteOffPaisa += b.writtenOffPaisa;
      totalSuspenseClearedPaisa += b.recoveredPaisa + b.writtenOffPaisa;
    }

    const entries: TallyEntry[] = [];
    if (totalBankRecoveredPaisa > 0) {
      entries.push({
        ledger: ledgers.bankClearingLedger,
        groupTag: "BANK_RECOVERY",
        isDeemedPositive: "Yes",
        amountPaisa: -totalBankRecoveredPaisa,
        reference: `UTR Cash Recovery (${settled.length} claims)`,
      });
    }
    if (nonBankPaisa > 0) {
      entries.push({
        ledger: "Q-Comm Recovery Clearing",
        groupTag: "NON_BANK_RECOVERY",
        isDeemedPositive: "Yes",
        amountPaisa: -nonBankPaisa,
        reference: "Credit notes, manual adjustments and unverified receipts",
      });
    }
    if (totalWriteOffPaisa > 0) {
      entries.push({
        ledger: "Q-Comm Claims Write-Off & Rounding Allowance",
        groupTag: "WRITE_OFF",
        isDeemedPositive: "Yes",
        amountPaisa: -totalWriteOffPaisa,
        reference: "Tolerance & short-settlement write-offs",
      });
    }
    if (totalSuspenseClearedPaisa > 0) {
      entries.push({
        ledger: ledgers.claimsSuspenseLedger,
        groupTag: "SUSPENSE_REVERSAL",
        isDeemedPositive: "No",
        amountPaisa: totalSuspenseClearedPaisa,
        reference: "Reversal of settled/cleared Q-Comm claims",
      });
    }

    const verifyZero = entries.reduce((s, e) => s + e.amountPaisa, 0);
    if (verifyZero !== 0) {
      throw new BadRequestException(
        `Recovery reversal voucher invariant failed (variance: ${verifyZero} paisa).`,
      );
    }

    const tallyDate = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const orgName = escapeXml(org?.name ?? "PulseShelf Brand");

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${orgName}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER VCHTYPE="Journal" ACTION="Create">
            <DATE>${tallyDate}</DATE>
            <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
            <NARRATION>PulseShelf Claims Suspense Reversal &amp; Recovery Settlement Voucher (${settled.length} items)</NARRATION>
            ${entries
              .map(
                (e) => `<ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${escapeXml(e.ledger)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>${e.isDeemedPositive}</ISDEEMEDPOSITIVE>
              <AMOUNT>${paisaToRupeesStr(e.amountPaisa)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>`,
              )
              .join("\n            ")}
          </VOUCHER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "RECOVERY_VOUCHER_EXPORTED",
      resourceType: "tally_recovery_export",
      details: {
        settledCount: settled.length,
        nonBankInr: nonBankPaisa / 100,
        bankRecoveredInr: Number((totalBankRecoveredPaisa / 100).toFixed(2)),
        writeOffInr: Number((totalWriteOffPaisa / 100).toFixed(2)),
      },
    });

    return {
      fileName: `PulseShelf_Recovery_Reversal_${org?.slug ?? "brand"}.xml`,
      xml,
      totals: {
        settledCount: settled.length,
        nonBankInr: nonBankPaisa / 100,
        bankRecoveredInr: Number((totalBankRecoveredPaisa / 100).toFixed(2)),
        writeOffInr: Number((totalWriteOffPaisa / 100).toFixed(2)),
        suspenseClearedInr: Number((totalSuspenseClearedPaisa / 100).toFixed(2)),
      },
    };
  }

  async buildTallyExportCsv(user: User) {
    const acc = await this.computeMultiSlabAccounting(user.activeOrganizationId);
    const date = new Date().toISOString().slice(0, 10);

    const ledgerRows = [
      [
        "Voucher Date",
        "Voucher Type",
        "Ledger Head",
        "Dr / Cr",
        "Amount (INR)",
        "Tax / Audit Reference",
      ],
      ...acc.entries.map((e) => [
        date,
        "Journal",
        e.ledger,
        e.amountPaisa < 0 ? "Dr" : "Cr",
        paisaToRupeesStr(Math.abs(e.amountPaisa)),
        e.reference,
      ]),
    ];

    const csv = ledgerRows
      .map((r) => r.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","))
      .join("\n");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "TALLY_CSV_EXPORTED",
      resourceType: "tally_export",
      details: acc.totals,
    });

    return {
      fileName: `PulseShelf_Tally_Zoho_Sec52TCS_${acc.org?.slug ?? "brand"}.csv`,
      csv,
    };
  }

  async buildTallyExportXml(user: User) {
    const acc = await this.computeMultiSlabAccounting(user.activeOrganizationId);
    assertBalancedLedgerPaisa(acc.entries);
    const tallyDate = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const orgName = escapeXml(acc.org?.name ?? "PulseShelf Brand");

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${orgName}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER VCHTYPE="Journal" ACTION="Create">
            <DATE>${tallyDate}</DATE>
            <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
            <NARRATION>PulseShelf Multi-Slab Q-Comm Settlement Voucher (CGST/SGST/IGST + Sec 52 TCS + 194-O TDS)</NARRATION>
            ${acc.entries
              .map(
                (e) => `<ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${escapeXml(e.ledger)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>${e.isDeemedPositive}</ISDEEMEDPOSITIVE>
              <AMOUNT>${paisaToRupeesStr(e.amountPaisa)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>`,
              )
              .join("\n            ")}
          </VOUCHER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "TALLY_XML_EXPORTED",
      resourceType: "tally_export",
      details: acc.totals,
    });

    return {
      fileName: `PulseShelf_TallyPrime_Voucher_${acc.org?.slug ?? "brand"}.xml`,
      xml,
    };
  }

  async getBankUtrReconciliation(user: User) {
    const orgId = user.activeOrganizationId;
    const [settlementsRaw, payouts, pos, recs] = await Promise.all([
      this.db.findMany("bankSettlements", { organizationId: orgId }),
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("poRecords", { organizationId: orgId }),
      this.db.findMany("reconciliations", { organizationId: orgId }),
    ]);

    const settlements = [...settlementsRaw]
      .sort((a, b) =>
        `${b.settlementDate}_${b.createdAt}`.localeCompare(`${a.settlementDate}_${a.createdAt}`),
      )
      .map((s) => {
        const expected =
          s.expectedSettlementInr && s.expectedSettlementInr > 0
            ? s.expectedSettlementInr
            : s.bankCreditInr + s.discrepancyInr;
        const linkedPayouts = payouts.filter(
          (p) => p.platform === s.platform && s.matchedPoNumbers.includes(p.poNumber),
        );
        const linkedPos = pos.filter(
          (p) => p.platform === s.platform && s.matchedPoNumbers.includes(p.poNumber),
        );
        const linkedClaim = recs.find(
          (r) =>
            !r.inactive &&
            r.platform === s.platform &&
            (r.id===s.recoveryClaimId||r.debitNoteNumber === s.utrNumber ||
              (r.internalSku === "BANK-UTR-BATCH" && s.matchedPoNumbers.includes(r.poNumber))),
        );
        return {
          ...s,
          status:s.recoveryClaimId?"MATCHED":s.status,
          expectedSettlementInr: expected,
          payoutCount: linkedPayouts.length,
          poCount: linkedPos.length,
          linkedClaimId: linkedClaim?.id ?? null,
          linkedClaimStatus: linkedClaim?.status ?? null,
        };
      });

    const totalBankCreditInr = settlements.reduce((sum, s) => sum + s.bankCreditInr, 0);
    const totalExpectedInr = settlements.reduce((sum, s) => sum + s.expectedSettlementInr, 0);
    const totalShortfallInr = settlements.reduce((sum, s) => sum + s.discrepancyInr, 0);

    return {
      ok: true,
      summary: {
        totalStatements: settlements.length,
        totalBankCreditInr,
        totalExpectedInr,
        totalShortfallInr,
        matchedCount: settlements.filter((s) => s.status === "MATCHED").length,
        shortSettledCount: settlements.filter((s) => s.status === "SHORT_SETTLED").length,
        unmatchedCount: settlements.filter((s) => s.status === "UNMATCHED").length,
      },
      settlements,
    };
  }

  async matchBankUtrs(user: User) {
    const orgId = user.activeOrganizationId;
    const [utrs, payouts, pos] = await Promise.all([
      this.db.findMany("bankSettlements", { organizationId: orgId }),
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("poRecords", { organizationId: orgId }),
    ]);

    let updatedCount = 0;
    const assigned = new Set(
      utrs.flatMap((u) => u.matchedPoNumbers.map((po) => JSON.stringify([u.platform, po]))),
    );

    for (const utr of utrs) {
      if(utr.recoveryClaimId)continue;
      let matchedPoNumbers = [...utr.matchedPoNumbers];

      if (matchedPoNumbers.length === 0) {
        const totals = new Map<string, number>();
        for (const p of payouts) {
          if (p.platform !== utr.platform || assigned.has(JSON.stringify([p.platform, p.poNumber])))
            continue;
          totals.set(p.poNumber, (totals.get(p.poNumber) ?? 0) + paisa(p.netPaidInr));
        }
        const match = this.findMultiPoBatchMatch(
          utr.bankCreditInr,
          [...totals].map(([poNumber, n]) => ({ poNumber, amountInr: n / 100 })),
        );
        matchedPoNumbers = match.poNumbers;
        for (const po of matchedPoNumbers) assigned.add(JSON.stringify([utr.platform, po]));
      }

      const linkedPayouts = payouts.filter(
        (p) => p.platform === utr.platform && matchedPoNumbers.includes(p.poNumber),
      );
      const linkedPos = pos.filter(
        (p) => p.platform === utr.platform && matchedPoNumbers.includes(p.poNumber),
      );

      const payoutNetSum = linkedPayouts.reduce(
        (sum, p) => sum + (p.netPaidInr > 0 ? p.netPaidInr : p.expectedNetInr),
        0,
      );
      const poGrossSum = linkedPos.reduce(
        (sum, p) => sum + (p.poQty * paisa(p.unitLandingPriceInr)) / 100,
        0,
      );

      const expected =
        utr.expectedSettlementInr && utr.expectedSettlementInr > 0
          ? utr.expectedSettlementInr
          : payoutNetSum > 0
            ? payoutNetSum
            : poGrossSum;

      const discrepancy = expected > 0 ? variance(expected, utr.bankCreditInr) : utr.discrepancyInr;

      const nextStatus: "MATCHED" | "SHORT_SETTLED" | "UNMATCHED" =
        expected <= 0 || paisa(expected) < paisa(utr.bankCreditInr)
          ? "UNMATCHED"
          : discrepancy > 0
            ? "SHORT_SETTLED"
            : "MATCHED";

      await this.db.updateOne(
        "bankSettlements",
        { id: utr.id, organizationId: orgId,$or:[{recoveryClaimId:{$exists:false}},{recoveryClaimId:""}] },
        {
          matchedPoNumbers,
          ...(expected > 0 ? { expectedSettlementInr: expected } : {}),
          discrepancyInr: discrepancy,
          status: nextStatus,
        },
      );
      updatedCount++;
    }

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "BANK_UTR_MATCHED",
      resourceType: "bank_settlement",
      details: { processedCount: updatedCount },
    });

    const refreshed = await this.getBankUtrReconciliation(user);
    return {
      ...refreshed,
      processedCount: updatedCount,
    };
  }

  private inferPlatformFromNarration(narration: string): QCommPlatform | null {
    const s = narration.toLowerCase();
    if (s.includes("blinkit") || s.includes("grofers") || s.includes("hands on trades")) {
      return "Blinkit";
    }
    if (s.includes("zepto") || s.includes("kiranakart")) {
      return "Zepto";
    }
    if (s.includes("swiggy") || s.includes("bundl") || s.includes("instamart")) {
      return "Instamart";
    }
    if (s.includes("bigbasket"))return "BigBasket";
    if (s.includes("flipkart") || s.includes("minutes")) {
      return "Minutes";
    }
    return null;
  }

  private findMultiPoBatchMatch(
    targetInr: number,
    candidates: Array<{ poNumber: string; amountInr: number }>,
  ): { poNumbers: string[]; expectedInr: number } {
    if (candidates.length === 0 || targetInr <= 0) {
      return { poNumbers: [], expectedInr: 0 };
    }

    // Only unique exact combinations can auto-match. Larger sets need explicit references.
    const target = paisa(targetInr);
    const pool = candidates.filter((c) => c.amountInr > 0 && paisa(c.amountInr) <= target);
    const none = { poNumbers: [] as string[], expectedInr: 0 };
    if (pool.length > 16) return none;
    const solutions: string[][] = [];
    function visit(i: number, left: number, picked: string[]) {
      if (solutions.length > 1 || left < 0) return;
      if (left === 0) {
        solutions.push(picked);
        return;
      }
      if (i === pool.length) return;
      visit(i + 1, left - paisa(pool[i].amountInr), [...picked, pool[i].poNumber]);
      visit(i + 1, left, picked);
    }
    visit(0, target, []);
    return solutions.length === 1 ? { poNumbers: solutions[0], expectedInr: target / 100 } : none;
  }

  async parseBankStatement(user: User, dto: ParseBankStatementDto) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      return this.importStatement(user, dto);
    });
  }
  private async importStatement(user: User, dto: ParseBankStatementDto) {
    const orgId = user.activeOrganizationId;
    const [payouts, pos] = await Promise.all([
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("poRecords", { organizationId: orgId }),
    ]);

    // Build per-platform PO expected net ledger
    const platformPoCandidates = new Map<
      QCommPlatform,
      Array<{ poNumber: string; amountInr: number }>
    >();
    const previous = await this.db.findMany("bankSettlements", { organizationId: orgId });
    const usedPosByPlatform = new Map<QCommPlatform, Set<string>>();

    for (const plat of ["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"] as const) {
      const poTotals = new Map<string, number>();
      for (const p of payouts.filter((x) => x.platform === plat)) {
        const amt = p.netPaidInr > 0 ? p.netPaidInr : p.expectedNetInr;
        poTotals.set(p.poNumber, (poTotals.get(p.poNumber) ?? 0) + amt);
      }
      if (poTotals.size === 0) {
        for (const po of pos.filter((x) => x.platform === plat)) {
          const amt = (po.poQty * paisa(po.unitLandingPriceInr)) / 100;
          poTotals.set(po.poNumber, (poTotals.get(po.poNumber) ?? 0) + amt);
        }
      }
      platformPoCandidates.set(
        plat,
        [...poTotals.entries()].map(([poNumber, amountInr]) => ({
          poNumber,
          amountInr,
        })),
      );
      usedPosByPlatform.set(
        plat,
        new Set(previous.filter((u) => u.platform === plat).flatMap((u) => u.matchedPoNumbers)),
      );
    }

    const lines = dto.csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const dataLines =
      lines[0] && /date|narration|description|utr|credit/i.test(lines[0]) ? lines.slice(1) : lines;

    const now = new Date().toISOString();
    let parsedCount = 0;
    let multiPoMatchedCount = 0;

    for (const line of dataLines) {
      const cols = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
      if (cols.length < 3) continue;

      const rawDate = cols[0] || now.slice(0, 10);
      const narration = cols[1] || "";
      const utrNumber = cols[2] || `UTR-${dto.bankFormat}-${randomToken(4)}`;
      const creditRaw = Number((cols[3] ?? cols[2] ?? "0").replace(/[₹,\s]/g, ""));
      if (!Number.isFinite(creditRaw) || creditRaw <= 0) continue;

      const platform = this.inferPlatformFromNarration(narration);
      if (!platform || !cols[2])
        throw new BadRequestException("Bank row requires a known marketplace and UTR");
      const prior = previous.find((p) => p.utrNumber === utrNumber);
      if (prior) {
        if (prior.platform !== platform || paisa(prior.bankCreditInr) !== paisa(creditRaw))
          throw new BadRequestException("Conflicting bank reference");
        continue;
      }
      const usedSet = usedPosByPlatform.get(platform)!;
      const available = (platformPoCandidates.get(platform) ?? []).filter(
        (c) => !usedSet.has(c.poNumber),
      );

      const match = this.findMultiPoBatchMatch(creditRaw, available);
      for (const po of match.poNumbers) usedSet.add(po);
      if (match.poNumbers.length >= 2) multiPoMatchedCount++;

      const discrepancyInr = match.expectedInr > 0 ? variance(match.expectedInr, creditRaw) : 0;
      const status: "MATCHED" | "SHORT_SETTLED" | "UNMATCHED" =
        match.poNumbers.length === 0
          ? "UNMATCHED"
          : discrepancyInr > 0
            ? "SHORT_SETTLED"
            : "MATCHED";

      const savedUtr = await this.db.upsertOne(
        "bankSettlements",
        { organizationId: orgId, utrNumber },
        {
          id: `utr_${randomToken(6)}`,
          organizationId: orgId,
          batchId: `bch_stmt_${dto.bankFormat.toLowerCase()}`,
          platform,
          utrNumber,
          settlementDate: rawDate.slice(0, 10),
          bankCreditInr: paisa(creditRaw) / 100,
          ...(match.expectedInr > 0 ? { expectedSettlementInr: match.expectedInr } : {}),
          matchedPoNumbers: match.poNumbers,
          discrepancyInr,
          status,
          createdAt: now,
        },
      );
      previous.push(savedUtr);
      parsedCount++;
    }

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "BANK_STATEMENT_IMPORTED",
      resourceType: "bank_settlement",
      details: {
        bankFormat: dto.bankFormat,
        parsedCount,
        multiPoMatchedCount,
      },
    });

    const refreshed = await this.getBankUtrReconciliation(user);
    return {
      ...refreshed,
      bankFormat: dto.bankFormat,
      parsedCount,
      multiPoMatchedCount,
    };
  }

  async getCnLifecycle(user: User) {
    const orgId = user.activeOrganizationId;
    const recs = await this.db.findMany("reconciliations", {
      organizationId: orgId,
    });

    const stages = ["DN_RAISED", "DISPUTE_WON", "CN_PROMISED", "CN_ISSUED", "TIED_GSTR2B"] as const;

    const items = recs
      .filter((r) => !r.inactive && r.internalSku !== "BANK-UTR-BATCH")
      .map((r) => {
        const stage = r.cnLifecycleStage ?? "DN_RAISED";
        return {
          id: r.id,
          poNumber: r.poNumber,
          debitNoteNumber: r.debitNoteNumber,
          platform: r.platform,
          sku: r.sku,
          amountInr: stage === "TIED_GSTR2B" ? balance(r).recoveredPaisa / 100 : getOpenClaimInr(r),
          status: r.status,
          cnLifecycleStage: stage,
          cnReferenceNumber: r.cnReferenceNumber ?? null,
          cnExpectedDate: r.cnExpectedDate ?? null,
          createdAt: r.createdAt,
        };
      });

    const stageSummary = stages.map((stage) => {
      const matched = items.filter((i) => i.cnLifecycleStage === stage);
      return {
        stage,
        count: matched.length,
        totalInr: sumInr(matched, (i) => i.amountInr),
      };
    });

    return {
      ok: true,
      stageSummary,
      items,
    };
  }

  async updateCnLifecycle(user: User, id: string, dto: UpdateCnLifecycleDto) {
    const orgId = user.activeOrganizationId;
    const rec = await this.db.findOne("reconciliations", {
      id,
      organizationId: orgId,
      inactive: { $ne: true },
    });
    if (!rec) throw new NotFoundException("Active claim not found");
    if (CLOSED_STATUSES.includes(rec.status))
      throw new BadRequestException("Closed claim requires a reversal");
    const now = new Date().toISOString();
    if (dto.cnLifecycleStage === "TIED_GSTR2B")
      assertLegalStatusTransition(rec.status, "RECOVERED");
    const patch: Partial<ReconciliationItem> = {
      cnLifecycleStage: dto.cnLifecycleStage,
      ...(dto.cnReferenceNumber !== undefined ? { cnReferenceNumber: dto.cnReferenceNumber } : {}),
      ...(dto.cnExpectedDate !== undefined ? { cnExpectedDate: dto.cnExpectedDate } : {}),
      ...(dto.cnLifecycleStage === "TIED_GSTR2B"
        ? { status: "RECOVERED", recoveredAmountInr: rec.amountInr }
        : {}),
      notes: [
        ...(rec.notes ?? []),
        {
          at: now,
          actorEmail: user.email,
          text: `CN Lifecycle updated → ${dto.cnLifecycleStage}${dto.cnReferenceNumber ? ` (Ref: ${dto.cnReferenceNumber})` : ""}`,
        },
      ],
    };

    this.applyStatusPosting(rec, patch, user);
    const updated = await saveCase(this.db, rec, patch, user.email, "Credit note");

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "CN_LIFECYCLE_UPDATED",
      resourceType: "reconciliation",
      resourceId: id,
      details: {
        cnLifecycleStage: dto.cnLifecycleStage,
        cnReferenceNumber: dto.cnReferenceNumber,
      },
    });

    return { ok: true, item: updated };
  }

  async getAllocationLedger(user: User, id: string) {
    const rec = await this.db.findOne("reconciliations", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (!rec) throw new NotFoundException("Reconciliation item not found.");

    const claimAmountPaisa = paisa(rec.amountInr);
    const entries = openingEntries(rec);
    const allocatedPaisa = entries.reduce((sum, e) => sum + e.amountPaisa, 0);
    const remainingPaisa = Math.max(0, claimAmountPaisa - allocatedPaisa);

    return {
      ok: true,
      history: rec.history,
      financials: view(rec).financials,
      reconciliationId: rec.id,
      poNumber: rec.poNumber,
      status: rec.status,
      claimAmountPaisa,
      allocatedPaisa,
      remainingPaisa,
      entries,
    };
  }

  async appendAllocation(user: User, id: string, dto: AppendAllocationDto) {
    const orgId = user.activeOrganizationId;
    const rec = await this.db.findOne("reconciliations", {
      id,
      organizationId: orgId,
    });
    if (!rec) throw new NotFoundException("Reconciliation item not found.");

    if (rec.inactive) throw new BadRequestException("Superseded claim");
    if(rec.workflow&&dto.entryType==="BANK_UTR")throw new BadRequestException("Verify the statement credit in Claims");
    const existingEntries = openingEntries(rec);
    const claimAmountPaisa = paisa(rec.amountInr);

    // Idempotency under retries: return existing state if key already committed
    if (dto.idempotencyKey) {
      const replay = existingEntries.find((e) => e.idempotencyKey === dto.idempotencyKey);
      if (replay) {
        if (
          replay.referenceNumber !== dto.referenceNumber ||
          replay.entryType !== dto.entryType ||
          replay.amountPaisa !== dto.amountPaisa
        )
          throw new BadRequestException("Idempotency key already used for another posting");
        const allocatedPaisa = existingEntries.reduce((sum, e) => sum + e.amountPaisa, 0);
        return {
          ok: true,
          idempotentReplay: true,
          entry: replay,
          claimAmountPaisa,
          allocatedPaisa,
          remainingPaisa: Math.max(0, claimAmountPaisa - allocatedPaisa),
          item: rec,
        };
      }
    }

    if (rec.status === "RECOVERED" || rec.status === "AUTO_WRITTEN_OFF") {
      throw new BadRequestException(
        `Cannot append allocation to terminal claim in status ${rec.status}.`,
      );
    }

    if (!Number.isSafeInteger(dto.amountPaisa) || dto.amountPaisa <= 0) {
      throw new BadRequestException("amountPaisa must be a positive safe integer.");
    }

    const currentAllocatedPaisa = existingEntries.reduce((sum, e) => sum + e.amountPaisa, 0);
    const newAllocatedPaisa = currentAllocatedPaisa + dto.amountPaisa;

    if (newAllocatedPaisa > claimAmountPaisa) {
      throw new BadRequestException(
        `Over-allocation blocked: attempting to allocate ${dto.amountPaisa} paise when only ${claimAmountPaisa - currentAllocatedPaisa} paise remains open.`,
      );
    }

    const now = new Date().toISOString();
    const entry: AllocationLedgerEntry = {
      id: `alloc_${randomToken(6)}`,
      entryType: dto.entryType,
      referenceNumber: dto.referenceNumber,
      amountPaisa: dto.amountPaisa,
      ...(dto.idempotencyKey ? { idempotencyKey: dto.idempotencyKey } : {}),
      recordedByUserId: user.id,
      recordedByEmail: user.email,
      recordedAt: now,
      ...(dto.note ? { note: dto.note } : {}),
    };

    const nextEntries = [...existingEntries, entry];
    const remainingPaisa = claimAmountPaisa - newAllocatedPaisa;
    const financialPatch = posting(nextEntries, rec.amountInr);
    assertLegalStatusTransition(rec.status, financialPatch.status!);
    const updated = await saveCase(
      this.db,
      rec,
      {
        ...financialPatch,
        ...(dto.entryType === "BANK_UTR" ? { recoveryUtrNumber: dto.referenceNumber } : {}),
        ...(dto.entryType === "CREDIT_NOTE"
          ? {
              creditNoteNumbers: Array.from(
                new Set([...(rec.creditNoteNumbers ?? []), dto.referenceNumber]),
              ),
            }
          : {}),
        notes: [
          ...(rec.notes ?? []),
          {
            at: now,
            actorEmail: user.email,
            text: `Immutable Allocation [${dto.entryType} · ${dto.referenceNumber}]: +₹${paisaToRupeesStr(dto.amountPaisa)} (Remaining: ₹${paisaToRupeesStr(remainingPaisa)})`,
          },
        ],
      },
      user.email,
      "Allocation",
    );

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "ALLOCATION_LEDGER_APPENDED",
      resourceType: "reconciliation",
      resourceId: id,
      details: {
        allocationId: entry.id,
        entryType: entry.entryType,
        referenceNumber: entry.referenceNumber,
        amountPaisa: entry.amountPaisa,
        remainingPaisa,
        nextStatus: financialPatch.status,
      },
    });

    return {
      ok: true,
      idempotentReplay: false,
      entry,
      claimAmountPaisa,
      allocatedPaisa: newAllocatedPaisa,
      remainingPaisa,
      item: updated,
    };
  }

  async approveClaim(user: User, id: string, dto: ApproveDisputeDto) {
    if(await this.db.findOne("reconciliations",{organizationId:user.activeOrganizationId,id,workflow:{$exists:true}}))throw new BadRequestException("Approve the evidence version in Claims");
    const orgId = user.activeOrganizationId;
    const rec = await this.db.findOne("reconciliations", {
      id,
      organizationId: orgId,
    });
    if (!rec) throw new NotFoundException("Reconciliation item not found.");

    if (rec.status === "OPEN") {
      throw new BadRequestException(
        "Claim must be submitted or disputed before Maker-Checker approval.",
      );
    }

    if (rec.submittedByUserId && rec.submittedByUserId === user.id) {
      throw new ForbiddenException(
        "Maker-Checker violation: the user who submitted/dispatched this claim cannot self-approve it.",
      );
    }

    const now = new Date().toISOString();
    const updated = await saveCase(
      this.db,
      rec,
      {
        approvedByUserId: user.id,
        approvedByEmail: user.email,
        approvedAt: now,
        makerCheckerStatus: "APPROVED",
        notes: [
          ...(rec.notes ?? []),
          {
            at: now,
            actorEmail: user.email,
            text: dto.note
              ? `Maker-Checker Approved by ${user.email}: ${dto.note}`
              : `Maker-Checker Approved by ${user.email}.`,
          },
        ],
      },
      user.email,
      "Approved",
    );

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "DISPUTE_APPROVED",
      resourceType: "reconciliation",
      resourceId: id,
      details: {
        submittedByUserId: rec.submittedByUserId,
        approvedByUserId: user.id,
        poNumber: rec.poNumber,
      },
    });

    return { ok: true, item: updated };
  }
}

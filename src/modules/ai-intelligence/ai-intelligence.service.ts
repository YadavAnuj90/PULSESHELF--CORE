import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { scheduledInvoices, today } from "../tax/finance";
import { detectPlatform, isOverdueQuestion } from "./copilot.engine";
import { balance, safe, saveCase } from "../../common/finance";
import { randomToken } from "../../common/utils/crypto.util";
import { canRoleViewCogs, resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type {
  AiDecisionRecord,
  AiEvidenceRef,
  Organization,
  User,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { ClaimsService } from "../reconciliation/claims.service";
import { recoveryScorer } from "./predictive.engine";
import { log } from "../reconciliation/claims";
import {
  analyzeCommercialAgreement,
  buildContractRenewalReminders,
  compareCommercialAgreements,
} from "./agreement.engine";
import { answerFinancialQuestion, generatePersonalizedExecutiveReport } from "./copilot.engine";
import type {
  AnalyzeAgreementDto,
  CompareAgreementsDto,
  CopilotAskDto,
  DecideActionDto,
  EvaluateAccuracyDto,
  ExecuteActionDto,
  ProposeActionDto,
} from "./dto/ai-intelligence.dto";
import { computePredictiveIntelligence } from "./predictive.engine";

export interface SuggestedAutomationAction {
  suggestionKey: string;
  actionType: AiDecisionRecord["actionType"];
  targetId: string;
  platform?: AiDecisionRecord["platform"];
  title: string;
  rationale: string;
  formula: string;
  confidencePct: number;
  predictedProbabilityPct: number;
  expectedImpactPaisa: number;
  expectedImpactInr: number;
  priorityScore: number;
  requiresHumanApproval: true;
  sourceRefs: AiEvidenceRef[];
}

@Injectable()
export class AiIntelligenceService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly claims: ClaimsService,
    private readonly controls: PlatformControlsService,
  ) {}

  private loadTenantSnapshot(
    user: User,
    platform?: string,
    includeDecisions = false,
    invoicesOnly = false,
  ) {
    return this.db.readSnapshot(async () => {
      const organizationId = user.activeOrganizationId;
      const org = await this.db.findOne("organizations", { id: organizationId });
      if (!org) throw new NotFoundException("Workspace unavailable");
      const role = resolveEffectiveRole(user, org),
        canViewCogs = canRoleViewCogs(role, org);
      const asOfDate = today(),
        scope = { organizationId, ...(platform ? { platform } : {}) };
      // A Mongo snapshot session must be read sequentially.
      const reconciliations = invoicesOnly
        ? []
        : await this.db.findMany(
            "reconciliations",
            { ...scope, inactive: { $ne: true } },
            { omit: ["history", "workflow.timeline", "workflow.packages", "workflow.sends"] },
          );
      const payoutRecords = invoicesOnly ? [] : await this.db.findMany("payoutRecords", scope);
      const rateCards = invoicesOnly ? [] : await this.db.findMany("rateCards", scope);
      const skus = invoicesOnly ? [] : await this.db.findMany("skus", { organizationId });
      const invoices = scheduledInvoices(
        await this.db.findMany("financeEvents", { organizationId }, { omit: ["journal"] }),
        asOfDate,
        platform,
      );
      const predictive = computePredictiveIntelligence({
        asOfDate,
        now: Date.now(),
        invoices,
        canViewCogs,
        reconciliations,
        payoutRecords,
        rateCards,
        skus,
        poRecords: invoicesOnly ? [] : await this.db.findMany("poRecords", scope),
        inventoryBatches:
          platform || invoicesOnly
            ? []
            : await this.db.findMany("inventoryBatches", { organizationId }),
        darkStoreStocks: invoicesOnly ? [] : await this.db.findMany("darkStoreStocks", scope),
      });
      const renewals = invoicesOnly
        ? []
        : buildContractRenewalReminders({
            asOfDate,
            rateCards,
            investigations: await this.db.findMany(
              "investigations",
              { organizationId },
              { sort: { sequence: 1 } },
            ),
          }).filter((x) => !platform || x.platform === platform);
      const aiDecisions = includeDecisions
        ? await this.db.findMany("aiDecisions", { organizationId }, { sort: { createdAt: -1 } })
        : [];
      return {
        org,
        role,
        canViewCogs,
        asOfDate,
        reconciliations,
        payoutRecords,
        skus,
        predictive,
        renewals,
        aiDecisions,
      };
    });
  }

  // 13.1 — AI Finance Copilot
  getCopilotPrompts() {
    return {
      ok: true,
      prompts: [
        "Why did my Blinkit profitability decrease?",
        "Which deductions should I dispute today?",
        "How much money is overdue?",
        "Which SKUs are losing money?",
        "Which marketplace has the highest deductions?",
        "What caused last month's margin decline?",
        "What is our 30-day cash-flow forecast?",
        "Which SKUs face stockout or expiry loss?",
      ],
    };
  }

  async askCopilot(user: User, dto: CopilotAskDto) {
    const snap = await this.loadTenantSnapshot(
      user,
      detectPlatform(dto.question, dto.platform) ?? undefined,
      false,
      isOverdueQuestion(dto.question),
    );
    const result = answerFinancialQuestion(
      {
        organizationName: snap.org.name,
        asOfDate: snap.asOfDate,
        role: snap.role,
        canViewCogs: snap.canViewCogs,
        reconciliations: snap.reconciliations,
        payoutRecords: snap.payoutRecords,
        skus: snap.skus,
        predictive: snap.predictive,
        renewals: snap.renewals,
      },
      dto.question,
      { platform: dto.platform, month: dto.month },
    );

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "AI_COPILOT_QUERIED",
      resourceType: "ai_copilot",
      details: {
        intent: result.intent,
        question: dto.question.slice(0, 140),
        evidenceCount: result.evidenceRefs.length,
        cogsRestricted: result.cogsRestricted,
      },
    });

    return { ok: true, ...result };
  }

  // 13.2 — Predictive Intelligence Overview
  async getPredictiveOverview(user: User) {
    const snap = await this.loadTenantSnapshot(user);
    return {
      ok: true,
      workspaceMode: snap.org.workspaceMode ?? "LIVE",
      cogsIncluded: snap.canViewCogs,
      ...snap.predictive,
    };
  }

  // 13.3 — Agreement Intelligence
  async analyzeAgreement(user: User, dto: AnalyzeAgreementDto) {
    const annualizedDefaultInr = dto.annualGmvInr;
    const analysis = analyzeCommercialAgreement({
      platform: dto.platform,
      title: dto.title,
      text: dto.text,
      annualGmvInr: annualizedDefaultInr,
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "AI_AGREEMENT_ANALYZED",
      resourceType: "agreement_intelligence",
      details: {
        platform: dto.platform,
        title: dto.title,
        clausesExtracted: analysis.clauses.length,
        unfavorableCount: analysis.unfavorableClauses.length,
        riskGrade: analysis.riskGrade,
      },
    });

    return { ok: true, analysis };
  }

  async compareAgreements(user: User, dto: CompareAgreementsDto) {
    const annualizedDefaultInr = dto.annualGmvInr;
    const comparison = compareCommercialAgreements({
      platform: dto.platform,
      baseTitle: dto.baseTitle,
      baseText: dto.baseText,
      candidateTitle: dto.candidateTitle,
      candidateText: dto.candidateText,
      annualGmvInr: annualizedDefaultInr,
    });

    return { ok: true, comparison };
  }

  async getContractRenewals(user: User) {
    const organizationId = user.activeOrganizationId,
      asOfDate = today();
    const rateCards = await this.db.findMany("rateCards", { organizationId });
    const investigations = await this.db.findMany(
      "investigations",
      { organizationId },
      { sort: { sequence: 1 } },
    );
    return {
      ok: true,
      asOfDate,
      renewals: buildContractRenewalReminders({ asOfDate, rateCards, investigations }),
    };
  }

  async dashboard(user: User) {
    const snap = await this.loadTenantSnapshot(user, undefined, true);
    return {
      ok: true,
      workspaceMode: snap.org.workspaceMode ?? "LIVE",
      cogsIncluded: snap.canViewCogs,
      ...snap.predictive,
      claimRecoveryPredictions: snap.predictive.claimRecoveryPredictions.slice(0, 100),
      renewals: snap.renewals,
      ...this.recommendations(snap),
      report: this.executive(snap),
    };
  }
  // 13.4 — Intelligent Automation, Evidence Prep, Human Approval & Accuracy Evaluation
  async getAutomationRecommendations(user: User) {
    const snap = await this.loadTenantSnapshot(user, undefined, true);
    return { ok: true, ...this.recommendations(snap) };
  }
  private recommendations(snap: Awaited<ReturnType<AiIntelligenceService["loadTenantSnapshot"]>>) {
    const suggestions: SuggestedAutomationAction[] = [];

    const stages = new Map(snap.reconciliations.map((c) => [c.id, c.workflow?.stage]));
    for (const c of snap.predictive.claimRecoveryPredictions.slice(0, 8)) {
      const actionType: AiDecisionRecord["actionType"] =
        stages.get(c.claimId) === "Approved" && c.hoursRemaining > 0
          ? "DISPATCH_CLAIM"
          : ["Submitted", "Acknowledged"].includes(stages.get(c.claimId) ?? "")
            ? "ESCALATE_DISPUTE"
            : "PREPARE_EVIDENCE";
      suggestions.push({
        suggestionKey: `${actionType}:${c.claimId}`,
        actionType,
        targetId: c.claimId,
        platform: c.platform,
        title:
          actionType === "PREPARE_EVIDENCE"
            ? `Review evidence checklist · ${c.platform} ${c.poNumber}`
            : actionType === "ESCALATE_DISPUTE"
              ? `Assign Claims follow-up · ${c.platform} ${c.poNumber}`
              : `Queue approved packet · ${c.platform} ${c.poNumber}`,
        rationale: c.explanation,
        formula: c.formula,
        confidencePct: Math.min(95, Math.max(55, c.evidenceReadinessPct + 10)),
        predictedProbabilityPct: c.recoveryProbabilityPct,
        expectedImpactPaisa: c.expectedRecoveryPaisa,
        expectedImpactInr: c.expectedRecoveryInr,
        priorityScore: c.priorityScore,
        requiresHumanApproval: true,
        sourceRefs: c.sourceRefs,
      });
    }

    for (const st of snap.predictive.stockoutPredictions
      .filter((x) => x.riskTier === "CRITICAL_48H" && x.projectedAdWaste14dPaisa > 0)
      .slice(0, 3)) {
      suggestions.push({
        suggestionKey: `PAUSE_OOS_ADS:${st.id}`,
        actionType: "PAUSE_OOS_ADS",
        targetId: st.id,
        platform: st.platform,
        title: `Pause OOS Ads · ${st.platform} ${st.darkStoreCode} (${st.internalSku})`,
        rationale: `${st.onHandUnits} units left (${st.daysUntilStockout}d cover) while burning sponsored ad budget.`,
        formula: st.formula,
        confidencePct: 91,
        predictedProbabilityPct: 90,
        expectedImpactPaisa: st.projectedAdWaste14dPaisa,
        expectedImpactInr: st.projectedAdWaste14dPaisa / 100,
        priorityScore: 86,
        requiresHumanApproval: true,
        sourceRefs: st.sourceRefs,
      });
    }

    for (const ren of snap.renewals
      .filter((r) => r.urgency === "EXPIRED" || r.urgency === "CRITICAL_15D")
      .slice(0, 2)) {
      suggestions.push({
        suggestionKey: `RENEGOTIATE_CLAUSE:${ren.id}`,
        actionType: "RENEGOTIATE_CLAUSE",
        targetId: ren.id,
        platform: ren.platform,
        title: `Contract Renewal Review · ${ren.name}`,
        rationale: ren.recommendedAction,
        formula: "ContractExpiry − AsOfDate <= 15 days",
        confidencePct: 94,
        predictedProbabilityPct: 75,
        expectedImpactPaisa: 0,
        expectedImpactInr: 0,
        priorityScore: 80,
        requiresHumanApproval: true,
        sourceRefs: ren.sourceRefs,
      });
    }

    suggestions.sort(
      (a, b) => b.priorityScore - a.priorityScore || b.expectedImpactPaisa - a.expectedImpactPaisa,
    );

    return {
      suggestions,
      decisions: snap.aiDecisions,
    };
  }

  async prepareEvidencePack(user: User, claimId: string) {
    const orgId = user.activeOrganizationId;
    const claim = await this.db.findOne("reconciliations", {
      id: claimId,
      organizationId: orgId,
    });
    if (!claim) throw new NotFoundException("Claim record not found.");

    const [po, grn, dn, rc] = [
      await this.db.findOne("poRecords", {
        organizationId: orgId,
        platform: claim.platform,
        poNumber: claim.poNumber,
      }),
      await this.db.findOne("grnRecords", {
        organizationId: orgId,
        platform: claim.platform,
        poNumber: claim.poNumber,
      }),
      claim.debitNoteNumber
        ? await this.db.findOne("debitNotes", {
            organizationId: orgId,
            platform: claim.platform,
            debitNoteNumber: claim.debitNoteNumber,
          })
        : null,
      await this.db.findOne("rateCards", { organizationId: orgId, platform: claim.platform }),
    ];

    const attachments = claim.evidenceAttachments ?? [];
    const checklist = [
      {
        item: "Purchase Order (PO)",
        present: Boolean(po || claim.poNumber),
        ref: po?.id ?? claim.poNumber,
      },
      { item: "Hub GRN Receipt", present: Boolean(grn), ref: grn?.id ?? null },
      {
        item: "Debit Note / Deduction Advice",
        present: Boolean(dn || claim.debitNoteNumber),
        ref: dn?.id ?? claim.debitNoteNumber ?? null,
      },
      {
        item: "Signed POD / QC Photo Attachment",
        present: attachments.length > 0,
        ref: attachments[0]?.id ?? null,
      },
      { item: "Effective Commercial Rate Card", present: Boolean(rc), ref: rc?.id ?? null },
    ];
    const presentCount = checklist.filter((c) => c.present).length;
    const readinessPct = Math.round((presentCount / checklist.length) * 100);
    const bal = balance(claim);

    const draftEmailSubject = `[Claim Dispute] ${claim.platform} · ${claim.poNumber} · ${claim.issueType} (₹${(bal.outstandingPaisa / 100).toLocaleString("en-IN")})`;
    const draftEmailBody = [
      `Dear ${claim.platform} Claims & Category Team,`,
      "",
      `We are raising a formal reconciliation dispute for PO ${claim.poNumber} (SKU: ${claim.internalSku}).`,
      `- Issue Category: ${claim.issueType}`,
      `- Disputed Outstanding Amount: ₹${(bal.outstandingPaisa / 100).toLocaleString("en-IN")}`,
      ...(claim.debitNoteNumber ? [`- Reference Debit Note: ${claim.debitNoteNumber}`] : []),
      ...(rc
        ? [
            `- Applicable Commercial Contract: ${rc.commissionPct}% commission / ${rc.disputeWindowDays}-day dispute window`,
          ]
        : []),
      "",
      `Evidence Readiness: ${readinessPct}% (${presentCount}/${checklist.length} checklist items present).`,
      "Download the full SHA-256 Proof Pack ZIP via /api/reconciliation/:id/evidence-zip after human approval.",
    ].join("\n");

    return {
      ok: true,
      claimId: claim.id,
      poNumber: claim.poNumber,
      platform: claim.platform,
      outstandingPaisa: bal.outstandingPaisa,
      readinessPct,
      missingItems: checklist.filter((c) => !c.present).map((c) => c.item),
      checklist,
      draftEmailSubject,
      draftEmailBody,
      proofZipEndpoint: `/api/reconciliation/${claim.id}/evidence-zip`,
      emlEndpoint: `/api/reconciliation/${claim.id}/claim-eml`,
      requiresHumanApprovalToSend: true,
    };
  }

  private async locked<T>(user: User, fn: () => Promise<T>) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      return fn();
    });
  }

  async proposeAction(user: User, dto: ProposeActionDto) {
    return this.locked(user, async () => {
      const orgId = user.activeOrganizationId;
      const now = new Date().toISOString();
      const filter = { organizationId: orgId, targetId: dto.targetId, actionType: dto.actionType };
      const isClaim = ["DISPATCH_CLAIM", "ESCALATE_DISPUTE", "PREPARE_EVIDENCE"].includes(
        dto.actionType,
      );
      const claim = isClaim
        ? await this.db.findOne("reconciliations", {
            organizationId: orgId,
            id: dto.targetId,
            inactive: { $ne: true },
          })
        : null;
      if (isClaim && !claim) throw new NotFoundException("Active claim not found");
      if (
        claim &&
        ((dto.platform && dto.platform !== claim.platform) || !balance(claim).outstandingPaisa)
      )
        throw new ConflictException("Claim platform or balance changed");
      if (dto.actionType === "DISPATCH_CLAIM" && claim?.workflow?.stage !== "Approved")
        throw new ConflictException(
          "Prepare and independently approve the packet in Claims first.",
        );
      if (
        dto.actionType === "ESCALATE_DISPUTE" &&
        (!claim?.workflow ||
          !["Submitted", "Acknowledged"].includes(claim.workflow.stage) ||
          claim.workflow.taskOwner)
      )
        throw new ConflictException("Requires a submitted claim without a pending follow-up.");
      const previous = await this.db.findMany("aiDecisions", {
        ...filter,
        status: { $in: ["PROPOSED", "APPROVED"] },
      });
      for (const old of previous) {
        if (!claim || old.claimRevision === (claim.revision ?? 0))
          throw new ConflictException("An active recommendation already exists.");
        await this.db.updateOne(
          "aiDecisions",
          { organizationId: orgId, id: old.id },
          {
            status: "REJECTED",
            decisionNote: "Superseded by a new claim revision",
            decidedAt: now,
          },
        );
        await this.audit.record({
          organizationId: orgId,
          actor: user,
          action: "AI_RECOMMENDATION_SUPERSEDED",
          resourceType: "ai_decision",
          resourceId: old.id,
        });
      }
      const forecast = claim
        ? recoveryScorer(
            await this.db.findMany(
              "reconciliations",
              { organizationId: orgId, platform: claim.platform, inactive: { $ne: true } },
              { omit: ["workflow", "history", "evidenceAttachments"] },
            ),
            Date.parse(now),
          )(claim)
        : null;
      const record: AiDecisionRecord = {
        id: `aid_${randomToken(8)}`,
        organizationId: orgId,
        actionType: dto.actionType,
        targetId: dto.targetId,
        ...(claim ? { claimRevision: claim.revision ?? 0, modelVersion: "recovery-1" } : {}),
        platform: claim?.platform ?? dto.platform,
        title: claim ? dto.actionType + " · " + claim.platform + " " + claim.poNumber : dto.title,
        rationale: forecast?.explanation ?? dto.rationale,
        formula: forecast?.formula ?? dto.formula,
        confidencePct: forecast
          ? Math.min(95, Math.max(55, forecast.evidenceReadinessPct + 10))
          : dto.confidencePct,
        predictedProbabilityPct: forecast?.recoveryProbabilityPct ?? dto.predictedProbabilityPct,
        expectedImpactPaisa: forecast?.expectedRecoveryPaisa ?? dto.expectedImpactPaisa,
        priorityScore: forecast?.priorityScore ?? dto.priorityScore,
        sourceRefs: forecast?.sourceRefs ?? dto.sourceRefs,
        requiresHumanApproval: true,
        status: "PROPOSED",
        proposedByUserId: user.id,
        proposedByEmail: user.email,
        createdAt: now,
      };

      await this.db.insertOne("aiDecisions", record);
      await this.audit.record({
        organizationId: orgId,
        actor: user,
        action: "AI_RECOMMENDATION_PROPOSED",
        resourceType: "ai_decision",
        resourceId: record.id,
        details: {
          actionType: record.actionType,
          targetId: record.targetId,
          expectedImpactPaisa: record.expectedImpactPaisa,
        },
      });

      return { ok: true, decision: record };
    });
  }

  async decideAction(user: User, decisionId: string, dto: DecideActionDto) {
    return this.locked(user, async () => {
      const orgId = user.activeOrganizationId;
      const existing = await this.db.findOne("aiDecisions", {
        id: decisionId,
        organizationId: orgId,
      });
      if (!existing) throw new NotFoundException("AI recommendation not found.");
      if (existing.status !== "PROPOSED") {
        throw new ConflictException(`Recommendation is already ${existing.status}.`);
      }
      if (dto.decision === "APPROVE" && existing.proposedByUserId === user.id) {
        throw new ForbiddenException("A different Founder or CA must approve this recommendation.");
      }

      if (dto.decision === "APPROVE" && existing.claimRevision !== undefined) {
        const current = await this.db.findOne("reconciliations", {
          organizationId: orgId,
          id: existing.targetId,
          inactive: { $ne: true },
        });
        if (!current || (current.revision ?? 0) !== existing.claimRevision)
          throw new ConflictException("Claim changed. Propose a new review.");
      }
      const nextStatus = dto.decision === "APPROVE" ? "APPROVED" : "REJECTED";
      const now = new Date().toISOString();
      await this.db.updateOne(
        "aiDecisions",
        { id: decisionId, organizationId: orgId },
        {
          status: nextStatus,
          approvedByUserId: user.id,
          approvedByEmail: user.email,
          decisionNote: dto.note,
          decidedAt: now,
        },
      );

      const updated = (await this.db.findOne("aiDecisions", {
        id: decisionId,
        organizationId: orgId,
      }))!;

      await this.audit.record({
        organizationId: orgId,
        actor: user,
        action:
          nextStatus === "APPROVED" ? "AI_RECOMMENDATION_APPROVED" : "AI_RECOMMENDATION_REJECTED",
        resourceType: "ai_decision",
        resourceId: updated.id,
        details: {
          actionType: updated.actionType,
          targetId: updated.targetId,
          note: dto.note,
        },
      });

      return { ok: true, decision: updated };
    });
  }

  async executeApprovedAction(user: User, decisionId: string, dto: ExecuteActionDto) {
    return this.locked(user, async () => {
      const orgId = user.activeOrganizationId;
      const existing = await this.db.findOne("aiDecisions", {
        id: decisionId,
        organizationId: orgId,
      });
      if (!existing) throw new NotFoundException("AI recommendation not found.");

      // Strict financial control: human approval is mandatory before consequential execution
      if (existing.status !== "APPROVED") {
        throw new ConflictException(
          `Human approval required before execution (current status: ${existing.status}).`,
        );
      }

      if (!existing.approvedByUserId || existing.approvedByUserId === existing.proposedByUserId)
        throw new ForbiddenException("Independent approval required");
      if (dto.kamEmail || dto.customNote)
        throw new BadRequestException("Use the approved Claims packet and destination.");
      let executionResult: Record<string, unknown>;
      if (
        ["DISPATCH_CLAIM", "ESCALATE_DISPUTE", "PREPARE_EVIDENCE"].includes(existing.actionType)
      ) {
        const claim = await this.db.findOne("reconciliations", {
          id: existing.targetId,
          organizationId: orgId,
          inactive: { $ne: true },
        });
        if (
          !claim ||
          (claim.revision ?? 0) !== existing.claimRevision ||
          !balance(claim).outstandingPaisa
        )
          throw new ConflictException("Claim changed. Request a fresh recommendation.");
        if (existing.actionType === "DISPATCH_CLAIM") {
          if (await this.controls.isPaused("pauseOutboundAlerts"))
            throw new ServiceUnavailableException(
              "Outbound alerts are temporarily paused by platform administration.",
            );
          if (process.env.CLAIM_SCHEDULER === "off")
            throw new ConflictException("Enable Claims delivery before queueing.");
          await this.claims.change(
            user,
            claim.id,
            claim.revision ?? 0,
            { kind: "submit", confirm: true },
            true,
          );
          executionResult = {
            queued: true,
            message: "Queued in Claims. Check delivery status there.",
          };
        } else if (existing.actionType === "ESCALATE_DISPUTE") {
          const w = claim.workflow;
          const org = await this.db.findOne("organizations", { id: orgId });
          if (
            !org ||
            org.workspaceMode === "SANDBOX" ||
            !w ||
            !["Submitted", "Acknowledged"].includes(w.stage) ||
            w.taskOwner
          )
            throw new ConflictException("Claim cannot be escalated.");
          w.taskOwner = w.escalateTo;
          log(w, user.email, "Escalation assigned by " + decisionId);
          await saveCase(this.db, claim, { workflow: w }, user.email, "Escalation assigned");
          executionResult = {
            assignedTo: w.taskOwner,
            message: "Follow-up assigned to the escalation owner in Claims.",
          };
        } else {
          const prep = await this.prepareEvidencePack(user, claim.id);
          executionResult = {
            readinessPct: prep.readinessPct,
            missingItems: prep.missingItems,
            message: "Checklist reviewed. Prepare the packet in Claims.",
          };
        }
      } else
        executionResult = {
          acknowledged: true,
          message: "Acknowledgement recorded. Complete this action manually.",
        };

      const now = new Date().toISOString();
      await this.db.updateOne(
        "aiDecisions",
        { id: decisionId, organizationId: orgId },
        {
          status: "EXECUTED",
          executionResult,
          executedAt: now,
        },
      );

      const updated = (await this.db.findOne("aiDecisions", {
        id: decisionId,
        organizationId: orgId,
      }))!;

      await this.audit.record({
        organizationId: orgId,
        actor: user,
        action: "AI_RECOMMENDATION_EXECUTED",
        resourceType: "ai_decision",
        resourceId: updated.id,
        details: {
          actionType: updated.actionType,
          targetId: updated.targetId,
          approvedBy: updated.approvedByEmail,
        },
      });

      return { ok: true, decision: updated, executionResult };
    });
  }

  async getExecutiveReport(user: User) {
    const snap = await this.loadTenantSnapshot(user);
    return { ok: true, report: this.executive(snap) };
  }
  private executive(snap: Awaited<ReturnType<AiIntelligenceService["loadTenantSnapshot"]>>) {
    const report = generatePersonalizedExecutiveReport({
      organizationName: snap.org.name,
      asOfDate: snap.asOfDate,
      role: snap.role,
      canViewCogs: snap.canViewCogs,
      reconciliations: snap.reconciliations,
      payoutRecords: snap.payoutRecords,
      skus: snap.skus,
      predictive: snap.predictive,
      renewals: snap.renewals,
    });
    return report;
  }

  async evaluateAccuracyOutcome(user: User, dto: EvaluateAccuracyDto) {
    await this.locked(user, async () => {
      const orgId = user.activeOrganizationId;
      const existing = await this.db.findOne("aiDecisions", {
        id: dto.decisionId,
        organizationId: orgId,
      });
      if (!existing) throw new NotFoundException("AI recommendation not found.");

      const now = new Date().toISOString();
      await this.db.updateOne(
        "aiDecisions",
        { id: dto.decisionId, organizationId: orgId },
        {
          actualOutcomePaisa: dto.actualOutcomePaisa,
          evaluatedAt: now,
        },
      );

      await this.audit.record({
        organizationId: orgId,
        actor: user,
        action: "AI_ACCURACY_EVALUATED",
        resourceType: "ai_decision",
        resourceId: existing.id,
        details: {
          expectedImpactPaisa: existing.expectedImpactPaisa,
          actualOutcomePaisa: dto.actualOutcomePaisa,
          note: dto.note,
        },
      });
    });
    const summary = await this.getAccuracyMetrics(user);
    return { ...summary, ok: true };
  }

  async getAccuracyMetrics(user: User) {
    const orgId = user.activeOrganizationId;
    const { decisions, reconciliations } = await this.db.readSnapshot(async () => {
      const decisions = await this.db.findMany(
        "aiDecisions",
        { organizationId: orgId },
        { sort: { createdAt: 1, id: 1 } },
      );
      const ids = [
        ...new Set(decisions.filter((d) => d.modelVersion === "recovery-1").map((d) => d.targetId)),
      ];
      const reconciliations = [];
      for (let i = 0; i < ids.length; i += 500) {
        reconciliations.push(
          ...(await this.db.findMany(
            "reconciliations",
            { organizationId: orgId, id: { $in: ids.slice(i, i + 500) }, inactive: { $ne: true } },
            { omit: ["history", "workflow.timeline", "workflow.packages", "workflow.sends"] },
          )),
        );
      }
      return { decisions, reconciliations };
    });

    const decided = decisions.filter((d) =>
      ["APPROVED", "REJECTED", "EXECUTED"].includes(d.status),
    );
    const approvedOrExecuted = decisions.filter(
      (d) => d.status === "APPROVED" || d.status === "EXECUTED",
    );
    const acceptanceRatePct =
      decided.length > 0
        ? Math.round((approvedOrExecuted.length / decided.length) * 1000) / 10
        : null;

    // Combine explicitly evaluated AI decisions + auto-reconciled settled target claims
    const claimById = new Map(reconciliations.map((c) => [c.id, c]));
    const evaluatedSamples: Array<{
      decisionId: string;
      title: string;
      predictedProb: number;
      actualWon: number;
      expectedPaisa: number;
      actualPaisa: number;
      amountAccuracyPct: number;
    }> = [];

    // Replay the earliest frozen server prediction per case, never a user-entered amount.
    const seenClaims = new Set<string>(),
      seenCredits = new Set<string>();
    let verifiedValueRealizedPaisa = 0,
      manualOutcomePaisa = 0,
      manualCount = 0;
    for (const d of decisions) {
      if (d.actualOutcomePaisa !== undefined) {
        manualOutcomePaisa = safe(manualOutcomePaisa + d.actualOutcomePaisa);
        manualCount++;
      }
      const claim = claimById.get(d.targetId);
      if (!claim || d.modelVersion !== "recovery-1" || seenClaims.has(claim.id)) continue;
      seenClaims.add(claim.id);
      const entries = claim.allocationLedger ?? [];
      const reversed = new Set(entries.map((e) => e.reverses));
      const booked = new Map(entries.map((e) => [e.id, e]));
      let actualPaisa = 0;
      for (const credit of claim.workflow?.verified ?? []) {
        const entry = booked.get(credit.entryId);
        const ref = credit.utr.trim().toUpperCase();
        if (
          !entry ||
          !ref ||
          reversed.has(entry.id) ||
          entry.amountPaisa !== credit.amount ||
          !["BANK_UTR", "PARTIAL_SETTLEMENT"].includes(entry.entryType) ||
          entry.referenceNumber.trim().toUpperCase() !== ref ||
          entry.recordedAt <= d.createdAt ||
          credit.at <= d.createdAt ||
          seenCredits.has(ref) ||
          seenCredits.has("bank:" + credit.bankId)
        )
          continue;
        seenCredits.add(ref);
        seenCredits.add("bank:" + credit.bankId);
        actualPaisa = safe(actualPaisa + entry.amountPaisa);
      }
      verifiedValueRealizedPaisa = safe(verifiedValueRealizedPaisa + actualPaisa);
      const b = balance(claim);
      // Unresolved cases and recoveries without bank verification are not losses.
      const before = entries
        .filter((e) => e.recordedAt <= d.createdAt && !e.writeOff && e.entryType !== "WRITE_OFF")
        .reduce((sum, e) => safe(sum + e.amountPaisa), 0);
      if (
        b.outstandingPaisa !== 0 ||
        b.recoveredPaisa - before !== actualPaisa ||
        !entries.some((e) => e.recordedAt > d.createdAt)
      )
        continue;
      const predictedProb = Math.min(1, Math.max(0, d.predictedProbabilityPct / 100));
      const actualWon = actualPaisa > 0 ? 1 : 0;
      const denom = Math.max(1, Math.max(d.expectedImpactPaisa, actualPaisa));
      const absErr = Math.abs(d.expectedImpactPaisa - actualPaisa);
      const amountAccuracyPct = Math.max(0, Math.round((1 - absErr / denom) * 1000) / 10);

      evaluatedSamples.push({
        decisionId: d.id,
        title: d.title,
        predictedProb,
        actualWon,
        expectedPaisa: d.expectedImpactPaisa,
        actualPaisa,
        amountAccuracyPct,
      });
    }

    const brierScore =
      evaluatedSamples.length > 0
        ? Math.round(
            (evaluatedSamples.reduce((s, x) => s + Math.pow(x.predictedProb - x.actualWon, 2), 0) /
              evaluatedSamples.length) *
              1000,
          ) / 1000
        : null;

    const calibrationAccuracyPct =
      brierScore !== null ? Math.round((1 - brierScore) * 1000) / 10 : null;
    const avgAmountAccuracyPct =
      evaluatedSamples.length > 0
        ? Math.round(
            (evaluatedSamples.reduce((s, x) => s + x.amountAccuracyPct, 0) /
              evaluatedSamples.length) *
              10,
          ) / 10
        : null;
    return {
      ok: true,
      metrics: {
        manualCount,
        manualOutcomePaisa,
        manualOutcomeInr: manualOutcomePaisa / 100,
        trackedClaimCount: seenClaims.size,
        modelVersion: "recovery-1",
        totalProposals: decisions.length,
        pendingApprovalCount: decisions.filter((d) => d.status === "PROPOSED").length,
        approvedCount: decisions.filter((d) => d.status === "APPROVED").length,
        executedCount: decisions.filter((d) => d.status === "EXECUTED").length,
        rejectedCount: decisions.filter((d) => d.status === "REJECTED").length,
        acceptanceRatePct,
        evaluatedSampleCount: evaluatedSamples.length,
        brierScore,
        calibrationAccuracyPct,
        avgAmountAccuracyPct,
        verifiedValueRealizedPaisa,
        verifiedValueRealizedInr: verifiedValueRealizedPaisa / 100,
      },
      evaluatedSamples,
      formula:
        "First saved prediction per resolved claim vs subsequent verified bank credits. Lower Brier score is better.",
    };
  }
}

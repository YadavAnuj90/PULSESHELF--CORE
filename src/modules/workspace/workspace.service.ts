import {access,limits,trialEnd} from "../billing/policy";
import {commissionReview} from "../rate-cards/commission";
import {confirmed} from "../profitability/market";
import { TaxService } from "../tax/tax.service";
import {
  claimFilter,
  type ClaimFilter,
  report,
  open,
  hours,
  view,
  sumInr,
  contribution,
  paisa,
} from "../../common/finance";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import PDFDocument from "pdfkit";
import { randomToken, sha256Hex, signJwt } from "../../common/utils/crypto.util";
import { canRoleViewCogs, resolveEffectiveRole } from "../../common/utils/rbac.util";
import { slugify } from "../../common/utils/slug.util";
import { DatabaseService } from "../../database/database.service";
import type { Organization, User } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { StorageService } from "../storage/storage.service";
import type {
  CreateOrganizationDto,
  PurgeWorkspaceDto,
  SandboxActionDto,
  SwitchWorkspaceDto,
  UpdateWorkspaceSettingsDto,
} from "./dto/workspace.dto";

@Injectable()
export class WorkspaceService {
  constructor(
    private readonly tax: TaxService,
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  async getOverview(user: User, filters: ClaimFilter = {}) {
    const organizations = await this.db.findMany("organizations", {
      memberIds: user.id,
    });
    const activeOrganization =
      organizations.find((o) => o.id === user.activeOrganizationId) ?? organizations[0] ?? null;

    if (!activeOrganization) {
      throw new NotFoundException("No workspace found for this user.");
    }

    const orgId = activeOrganization.id;
    const [
      orgScans,
      orgSkus,
      pendingUnmapped,
      orgBatches,
      allExceptions,
      payoutRecords,
      grnRecords,
      sorSnapshots,
      darkStoreStocks,
    ] = await Promise.all([
      this.db.findMany("scans", { organizationId: orgId }, { sort: { createdAt: -1 }, limit: 5 }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("unmappedItems", { organizationId: orgId, status: "PENDING" }),
      this.db.findMany("importBatches", { organizationId: orgId }),
      this.db.findMany("reconciliations", { organizationId: orgId }, { sort: { createdAt: -1 } }),
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("grnRecords", { organizationId: orgId }),
      this.db.findMany("sorSnapshots", { organizationId: orgId }),
      this.db.findMany("darkStoreStocks", { organizationId: orgId }),
    ]);

    let adWasteBleedDailyInr = 0;
    let oosClustersCount = 0;
    for (const ds of darkStoreStocks) {
      if(!(Date.now()-Date.parse(ds.lastSyncedAt)<=86400000))continue;
      const doh = ds.dailyRunRate > 0 ? ds.onHandUnits / ds.dailyRunRate : 99;
      if (ds.onHandUnits <= 0) {
        oosClustersCount++;
        adWasteBleedDailyInr += Math.round(ds.dailyAdSpendInr);
      } else if (doh < ds.safetyStockDays) {
        oosClustersCount++;
        adWasteBleedDailyInr += Math.round(ds.dailyAdSpendInr * 0.5);
      }
    }

    const effectiveRole = resolveEffectiveRole(user, activeOrganization);
    const canViewCogs = canRoleViewCogs(effectiveRole, activeOrganization);
    const canExportTally = effectiveRole === "founder" || effectiveRole === "ca";

    const exceptions = allExceptions.filter(claimFilter(filters));
    const active = exceptions.filter((r) => open(r) > 0).map((r) => view(r));
    const {
      outstanding: recoverableInr,
      writtenOff: writtenOffInr,
      recovered: recoveredInr,
    } = report(exceptions);
    const urgentDeadlines = active.filter((r) => r.deadlineHours <= 24).length;
    const channelBreakdown = (["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"] as const).map(
      (platform) => {
        const b = contribution(
          orgSkus,
          payoutRecords.filter((p) => p.platform === platform),
          grnRecords.filter((p) => p.platform === platform),
          sorSnapshots.filter((p) => p.platform === platform),
          allExceptions.filter((p) => p.platform === platform),
        );
        return {
          platform,
          grossSalesInr: b.gross,
          commissionInr: b.fees,
          adSpendInr: b.ads,
          leakageInr: report(exceptions.filter((p) => p.platform === platform)).outstanding,
          writtenOffInr: b.writtenOff,
          netMarginInr: canViewCogs ? b.net : null,
        };
      },
    );
    const {
      gross: totalGrossSalesInr,
      net: rawNetContributionInr,
      missingCosts,
    } = contribution(orgSkus, payoutRecords, grnRecords, sorSnapshots, allExceptions);
    const rawNetContributionPct =
      totalGrossSalesInr > 0
        ? Number(((rawNetContributionInr / totalGrossSalesInr) * 100).toFixed(1))
        : 0;

    const { summary: tax } = await this.tax.computeStatutorySummaryForOrg(orgId);
    const section52TcsInr = tax.totalExpectedTcsInr,
      section194OTdsInr = tax.totalExpectedTdsInr;
    const [orgRateCards, orgSyncLogs, bankUtrs, pinMonitors] = await Promise.all([
      this.db.findMany("rateCards", { organizationId: orgId }),
      this.db.findMany("erpSyncLogs", { organizationId: orgId }),
      this.db.findMany("bankSettlements", { organizationId: orgId }),
      this.db.findMany("pinCodeMonitors", { organizationId: orgId }),
    ]);

    const verifiedAds=confirmed(await this.db.findMany("marketEvents",{organizationId:orgId},{sort:{sequence:1}}))
    const adSavingsDailyInr=verifiedAds.daily
    const bankUtrShortfallInr = sumInr(bankUtrs, (u) => u.discrepancyInr);
    const bankUtrMatchedCount = bankUtrs.filter((u) => u.status === "MATCHED").length;
    const cnPendingInr = active
      .filter((r) => r.cnLifecycleStage && r.cnLifecycleStage !== "TIED_GSTR2B")
      .reduce((s, r) => s + open(r), 0);
    const cnTiedGstr2bInr = exceptions
      .filter((r) => !r.inactive)
      .filter((r) => r.cnLifecycleStage === "TIED_GSTR2B")
      .reduce((s, r) => s + r.amountInr, 0);
    const pinCodeOosCount = pinMonitors.filter((m) => m.observationSource&&m.lastCheckedAt&&Date.now()-Date.parse(m.lastCheckedAt)<=86400000&&m.lastStatus === "OOS").length;

    const onboardingSteps = [
      {
        key: "gstin" as const,
        title: "Verify Brand GSTIN & Legal Entity",
        description: "Set 15-character GSTIN and Tally ledgers for tax-ready exports.",
        completed: Boolean(
          activeOrganization.gstin && activeOrganization.gstin.trim().length >= 15,
        ),
        href: "/settings",
      },
      {
        key: "rate_cards" as const,
        title: "Configure Channel Rate Cards",
        description: "Lock Blinkit, Zepto, Instamart & Minutes commission & credit windows.",
        completed: orgRateCards.length > 0,
        href: "/settings",
      },
      {
        key: "skus" as const,
        title: "Upload SKU & COGS Master",
        description: "Import EAN/FSN mappings and COGS to unlock true unit contribution.",
        completed: orgSkus.length > 0,
        href: "/skus",
      },
      {
        key: "imports" as const,
        title: "Ingest Portal PO, GRN or Payout Files",
        description: "Drop CSV/XLSX/PDF exports or forward portal statements to your vault.",
        completed: orgBatches.length > 0 || payoutRecords.length > 0,
        href: "/imports",
      },
      {
        key: "recovery_or_erp" as const,
        title: "Dispatch Claim or Run ERP Ledger Sync",
        description: "Submit your first KAM recovery dispute or push a Tally/Zoho voucher.",
        completed:
          exceptions.some(
            (r) =>
              r.status === "DISPUTE_SUBMITTED" ||
              r.status === "PARTIAL_RECOVERED" ||
              r.status === "RECOVERED",
          ) || orgSyncLogs.length > 0,
        href: "/reconciliation",
      },
    ];
    const completedChecklistCount = onboardingSteps.filter((s) => s.completed).length;

    const workspaceMode =
      activeOrganization.workspaceMode ??
      (orgSkus.some((s) => s.id.startsWith("sku_seed_")) ? "SANDBOX" : "LIVE");

    return {
      ok: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
      activeOrganization: {
        ...activeOrganization,
        workspaceMode,
      },
      organizations,
      rbac: {
        effectiveRole,
        canViewCogs,
        canExportTally,
        canSwitchBrands:
          effectiveRole === "ca" || effectiveRole === "agency" || organizations.length > 1,
      },
      kpis: {
        recoverableInr,
        openDisputes: active.length,
        writtenOffInr,
        recoveredInr,
        missingCosts,
        urgentDeadlines,
        section52TcsInr,
        section194OTdsInr,
        claimsSuspenseInr: report(active.filter((r) => r.status === "CLAIMS_SUSPENSE")).outstanding,
        netContributionPct: canViewCogs ? rawNetContributionPct : null,
        netContributionInr: canViewCogs ? rawNetContributionInr : null,
        skuCount: orgSkus.length,
        outrightCount: orgSkus.filter((s) => s.supplyModel === "OUTRIGHT").length,
        sorCount: orgSkus.filter((s) => s.supplyModel === "SOR").length,
        unmappedCount: pendingUnmapped.length,
        archivedBatchesCount: orgBatches.length,
        adWasteBleedDailyInr,
        oosClustersCount,
        adSavingsDailyInr,
        pausedCampaignsCount: verifiedAds.paused,
        bankUtrShortfallInr,
        bankUtrMatchedCount,
        cnPendingInr,
        cnTiedGstr2bInr,
        pinCodeOosCount,
      },
      onboardingChecklist: {
        completedCount: completedChecklistCount,
        totalSteps: 5,
        progressPct: Math.round((completedChecklistCount / 5) * 100),
        steps: onboardingSteps,
      },
      channelBreakdown,
      infra: this.db.driverInfo,
      exceptions: active,
      recentScans: orgScans.map((s) => ({
        batchId: s.batchId,
        fileName: s.fileName,
        sha256: s.sha256,
        totalRecoverableInr: s.totalRecoverableInr,
        createdAt: s.createdAt,
      })),
    };
  }

  async createOrganization(user: User, dto: CreateOrganizationDto) {
    const dbUser = await this.db.findOne("users", { id: user.id });
    if (!dbUser) throw new NotFoundException("User not found.");

    const ownedOrgs = await this.db.findMany("organizations", {
      ownerUserId: dbUser.id,
    });
    const parent =
      ownedOrgs.find((o) => !o.billingParent && o.workspaceMode !== "SANDBOX") ??
      ownedOrgs.find((o) => !o.billingParent);
    if(!parent)throw new ForbiddenException("Owner billing account required");
    const baseSlug = slugify(dto.name);
    const existingSlug = await this.db.findOne("organizations", { slug: baseSlug });
    const uniqueSlug = existingSlug ? `${baseSlug}-${randomToken(2)}` : baseSlug;
    const now = new Date().toISOString();

    const org: Organization = {
      id: `org_${randomToken(8)}`,
      name: dto.name,
      slug: uniqueSlug,
      ingestEmail: `${uniqueSlug}@ingest.pulseshelf.in`,
      ownerUserId: dbUser.id,
      memberIds: [dbUser.id],
      members: [
        {
          userId: dbUser.id,
          name: dbUser.name,
          email: dbUser.email,
          role: "founder",
          joinedAt: now,
        },
      ],
      channels: ["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"],
      plan: access(parent).plan,
      billingParent:parent.id,
      trialEndsAt:trialEnd(parent),
      workspaceMode: "LIVE",
      cogsHiddenForAgency: true,
      mondayBriefEnabled: true,
      createdAt: now,
    };

    await this.db.runTransaction(async () => {
      await this.db.lockFinance(parent.id);
      const current=await this.db.findOne("organizations",{id:parent.id});
      if(!current||!access(current).writable||await this.db.count("organizations",{ownerUserId:dbUser.id})>=limits(current).brands)
        throw new ForbiddenException("Brand limit reached. Review your subscription in Billing.");
      await this.db.insertOne("organizations", org);
      await this.db.updateOne("users", { id: dbUser.id }, { activeOrganizationId: org.id });
    });

    await this.audit.record({
      organizationId: org.id,
      actor: dbUser,
      action: "WORKSPACE_CREATED",
      resourceType: "organization",
      resourceId: org.id,
      details: { name: org.name, workspaceMode: "LIVE" },
    });

    const token = signJwt({
      sub: dbUser.id,
      email: dbUser.email,
      role: dbUser.role,
      orgId: org.id,
      tokenVersion: dbUser.tokenVersion ?? 1,
    });

    return { organization: org, token };
  }

  async switchWorkspace(user: User, dto: SwitchWorkspaceDto) {
    const org = await this.db.findOne("organizations", {
      id: dto.organizationId,
    });
    if (!org || !org.memberIds.includes(user.id)) {
      throw new ForbiddenException("You do not have access to this workspace.");
    }

    await this.db.updateOne("users", { id: user.id }, { activeOrganizationId: org.id });

    await this.audit.record({
      organizationId: org.id,
      actor: user,
      action: "WORKSPACE_SWITCHED",
      resourceType: "organization",
      resourceId: org.id,
    });

    const token = signJwt({
      sub: user.id,
      email: user.email,
      role: user.role,
      orgId: org.id,
      tokenVersion: user.tokenVersion ?? 1,
    });

    return { activeOrganization: org, token };
  }

  async updateSettings(user: User, dto: UpdateWorkspaceSettingsDto) {
    const currentOrg = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    if (!currentOrg) throw new NotFoundException("Organization not found.");

    const effectiveRole = resolveEffectiveRole(user, currentOrg);
    const founderOnlyFieldsRequested =
      dto.cogsHiddenForAgency !== undefined ||
      dto.whatsappNumber !== undefined ||
      dto.mondayBriefEnabled !== undefined ||
      dto.toleranceRules !== undefined;

    if (founderOnlyFieldsRequested && effectiveRole !== "founder") {
      throw new ForbiddenException(
        "Only a workspace founder can update COGS visibility, WhatsApp alert settings, or auto write-off tolerance rules.",
      );
    }

    const patch: Partial<Organization> = {};
    if (dto.cogsHiddenForAgency !== undefined) {
      patch.cogsHiddenForAgency = dto.cogsHiddenForAgency;
    }
    if (dto.whatsappNumber !== undefined) {
      patch.whatsappNumber = dto.whatsappNumber;
    }
    if (dto.mondayBriefEnabled !== undefined) {
      patch.mondayBriefEnabled = dto.mondayBriefEnabled;
    }
    if (dto.gstin !== undefined) {
      patch.gstin = dto.gstin || undefined;
    }
    if (dto.tallyLedgers !== undefined) {
      patch.tallyLedgers = {
        salesPrefix:
          dto.tallyLedgers.salesPrefix ??
          currentOrg.tallyLedgers?.salesPrefix ??
          `${currentOrg.name} - Q-Comm Taxable Sales`,
        commissionLedger:
          dto.tallyLedgers.commissionLedger ??
          currentOrg.tallyLedgers?.commissionLedger ??
          "Q-Comm Platform Commission & Dark-Store Fees",
        adSpendLedger:
          dto.tallyLedgers.adSpendLedger ??
          currentOrg.tallyLedgers?.adSpendLedger ??
          "Q-Comm Performance Marketing & Visibility",
        inputGstLedger:
          dto.tallyLedgers.inputGstLedger ??
          currentOrg.tallyLedgers?.inputGstLedger ??
          "Input GST on Marketplace Services (18% GSTR-2B)",
        sec52TcsLedger:
          dto.tallyLedgers.sec52TcsLedger ??
          currentOrg.tallyLedgers?.sec52TcsLedger ??
          "Section 52 GST TCS Receivable (GSTR-8)",
        tds194OLedger:
          dto.tallyLedgers.tds194OLedger ??
          currentOrg.tallyLedgers?.tds194OLedger ??
          "Section 194-O Income Tax TDS Receivable (26AS)",
        claimsSuspenseLedger:
          dto.tallyLedgers.claimsSuspenseLedger ??
          currentOrg.tallyLedgers?.claimsSuspenseLedger ??
          "Q-Comm Claims Receivable (Suspense)",
        bankClearingLedger:
          dto.tallyLedgers.bankClearingLedger ??
          currentOrg.tallyLedgers?.bankClearingLedger ??
          "Q-Comm Settlement Bank Clearing",
      };
    }
    if (dto.toleranceRules !== undefined) {
      patch.toleranceRules = {
        minClaimInr:
          dto.toleranceRules.minClaimInr ?? currentOrg.toleranceRules?.minClaimInr ?? 150,
        roundingTolerancePct:
          dto.toleranceRules.roundingTolerancePct ??
          currentOrg.toleranceRules?.roundingTolerancePct ??
          0.5,
        autoWriteOffWithinTolerance:
          dto.toleranceRules.autoWriteOffWithinTolerance ??
          currentOrg.toleranceRules?.autoWriteOffWithinTolerance ??
          true,
      };
    }

    const updated = await this.db.updateOne(
      "organizations",
      { id: user.activeOrganizationId },
      patch,
    );
    if (!updated) throw new NotFoundException("Organization not found.");

    await this.audit.record({
      organizationId: updated.id,
      actor: user,
      action: "WORKSPACE_SETTINGS_UPDATED",
      resourceType: "organization",
      resourceId: updated.id,
      details: patch as Record<string, unknown>,
    });

    return { ok: true, activeOrganization: updated };
  }

  async toggleSandbox(user: User, dto: SandboxActionDto) {
    if (process.env.NODE_ENV === "production")
      throw new BadRequestException("Sandbox actions require a separate development environment");
    if (dto.action === "load") {
      await this.db.loadSandboxForOrg(user.activeOrganizationId);
      await this.audit.record({
        organizationId: user.activeOrganizationId,
        actor: user,
        action: "SANDBOX_LOADED",
        resourceType: "organization",
        resourceId: user.activeOrganizationId,
      });
    } else {
      await this.db.clearSandboxForOrg(user.activeOrganizationId);
      await this.audit.record({
        organizationId: user.activeOrganizationId,
        actor: user,
        action: "SANDBOX_CLEARED",
        resourceType: "organization",
        resourceId: user.activeOrganizationId,
      });
    }

    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    return {
      ok: true,
      workspaceMode: org?.workspaceMode ?? "LIVE",
      activeOrganization: org,
    };
  }

  async getPortfolio(user: User, filters: ClaimFilter = {}) {
    const organizations = await this.db.findMany("organizations", {
      memberIds: user.id,
    });

    const urgentQueue: Array<{
      kind: "CLAIM_SLA" | "DARK_STORE_OOS";
      brandId: string;
      brandName: string;
      platform: string;
      reference: string;
      issue: string;
      impactInr: number;
      deadlineHours: number;
    }> = [];

    const brands = await Promise.all(
      organizations
        .filter((org) => !org.accessRules?.some(rule=>rule.userId===user.id))
        .filter((org) => process.env.NODE_ENV !== "production" || org.workspaceMode !== "SANDBOX")
        .map(async (org) => {
          const [skus, allRecs, payouts, grns, sors, darkStores, cards] = await Promise.all([
            this.db.findMany("skus", { organizationId: org.id }),
            this.db.findMany("reconciliations", { organizationId: org.id }),
            this.db.findMany("payoutRecords", { organizationId: org.id }),
            this.db.findMany("grnRecords", { organizationId: org.id }),
            this.db.findMany("sorSnapshots", { organizationId: org.id }),
            this.db.findMany("darkStoreStocks", { organizationId: org.id }),
            this.db.findMany("rateCards", { organizationId: org.id }),
          ]);

          const effectiveRole = resolveEffectiveRole(user, org);
          const canViewCogs = canRoleViewCogs(effectiveRole, org);
          const canViewFinanceMetrics = effectiveRole === "founder" || effectiveRole === "ca";

          const recs = allRecs.filter(claimFilter(filters));
          const openRecs = recs.filter((r) => open(r) > 0).map((r) => view(r));
          const {
            outstanding: recoverableInr,
            recovered: recoveredInr,
            writtenOff: writtenOffInr,
            rate: winRatePct,
          } = report(recs);
          const urgentDeadlines = openRecs.filter((r) => r.deadlineHours <= 24).length;
          const grossSalesInr = sumInr(payouts, (p) => p.grossSalesInr);

          for (const r of openRecs.filter((x) => x.deadlineHours <= 48).slice(0, 5)) {
            urgentQueue.push({
              kind: "CLAIM_SLA",
              brandId: org.id,
              brandName: org.name,
              platform: r.platform,
              reference: r.poNumber,
              issue: r.issueType,
              impactInr: open(r),
              deadlineHours: r.deadlineHours,
            });
          }

          let dailyAdWasteInr = 0;
          for (const ds of darkStores) {
            if(!(Date.now()-Date.parse(ds.lastSyncedAt)<=86400000))continue;
            const doh = ds.dailyRunRate > 0 ? ds.onHandUnits / ds.dailyRunRate : 99;
            if (ds.onHandUnits <= 0) {
              dailyAdWasteInr += Math.round(ds.dailyAdSpendInr);
              urgentQueue.push({
                kind: "DARK_STORE_OOS",
                brandId: org.id,
                brandName: org.name,
                platform: ds.platform,
                reference: ds.darkStoreCode,
                issue: `OOS Stockout burning ₹${Math.round(ds.dailyAdSpendInr)}/day ads (${ds.internalSku})`,
                impactInr: Math.round(ds.dailyAdSpendInr * 30),
                deadlineHours: 12,
              });
            } else if (doh < ds.safetyStockDays) {
              dailyAdWasteInr += Math.round(ds.dailyAdSpendInr * 0.5);
            }
          }

          let commissionOverchargeInr: number | null = null;
          let unclaimedTaxCashInr: number | null = null;
          let taxCompliancePct: number | null = null;

          if (canViewFinanceMetrics) {
            // Commission drift overcharge vs signed Rate Cards
            commissionOverchargeInr = sumInr(payouts, p => {
              if (p.grossSalesInr <= 0) return 0;
              const review = commissionReview(p, cards);
              return review.driftStatus === "COMMISSION_CREEP" ? review.overchargeInr : 0;
            });

            const { summary } = await this.tax.computeStatutorySummaryForOrg(org.id);
            unclaimedTaxCashInr = summary.totalUnclaimedStatutoryCashInr;
            taxCompliancePct = summary.complianceScorePct;
          }

          const netContributionInr = canViewCogs
            ? contribution(skus, payouts, grns, sors, allRecs).net
            : null;

          // Health score 0..100
          let healthScorePct = 100;
          healthScorePct -= Math.min(35, urgentDeadlines * 10);
          if (dailyAdWasteInr > 0) healthScorePct -= 15;
          if (taxCompliancePct !== null && taxCompliancePct < 100) {
            healthScorePct -= Math.round((100 - taxCompliancePct) * 0.25);
          }
          if ((commissionOverchargeInr ?? 0) > 1000) healthScorePct -= 10;
          healthScorePct = Math.max(15, healthScorePct);

          return {
            id: org.id,
            name: org.name,
            slug: org.slug,
            plan: org.plan,
            workspaceMode:
              org.workspaceMode ??
              (skus.some((s) => s.id.startsWith("sku_seed_")) ? "SANDBOX" : "LIVE"),
            isActive: org.id === user.activeOrganizationId,
            effectiveRole,
            canViewCogs,
            skuCount: skus.length,
            openDisputes: openRecs.length,
            urgentDeadlines,
            recoverableInr,
            recoveredInr,
            winRatePct,
            writtenOffInr,
            dailyAdWasteInr,
            commissionOverchargeInr,
            unclaimedTaxCashInr,
            taxCompliancePct,
            healthScorePct,
            grossSalesInr,
            netContributionInr,
          };
        }),
    );

    const financeBrands = brands.filter((b) => b.unclaimedTaxCashInr !== null);
    const totalRecoveredInr = sumInr(brands, (b) => b.recoveredInr);
    const totalRecoverableInr = sumInr(brands, (b) => b.recoverableInr);
    const avgDenom =
      totalRecoveredInr + totalRecoverableInr + sumInr(brands, (b) => b.writtenOffInr);

    return {
      ok: true,
      totalBrands: brands.length,
      totalSkus: brands.reduce((s, b) => s + b.skuCount, 0),
      totalRecoverableInr,
      totalRecoveredInr,
      avgWinRatePct: avgDenom > 0 ? Number(((totalRecoveredInr / avgDenom) * 100).toFixed(1)) : 0,
      totalUrgentDeadlines: brands.reduce((s, b) => s + b.urgentDeadlines, 0),
      totalDailyAdWasteInr: brands.reduce((s, b) => s + b.dailyAdWasteInr, 0),
      totalTaxGapInr:
        financeBrands.length > 0
          ? financeBrands.reduce((s, b) => s + (b.unclaimedTaxCashInr ?? 0), 0)
          : null,
      totalCommissionCreepInr:
        financeBrands.length > 0
          ? financeBrands.reduce((s, b) => s + (b.commissionOverchargeInr ?? 0), 0)
          : null,
      crossBrandUrgentQueue: urgentQueue
        .sort((a, b) => a.deadlineHours - b.deadlineHours || b.impactInr - a.impactInr)
        .slice(0, 15),
      brands,
    };
  }

  async buildClientExecutivePdf(user: User, targetOrgId: string, agencyName?: string) {
    const org = await this.db.findOne("organizations", { id: targetOrgId });
    if (!org || !org.memberIds.includes(user.id)) {
      throw new ForbiddenException("You do not have access to this client workspace.");
    }

    const portfolio = await this.getPortfolio(user);
    const brand = portfolio.brands.find((b) => b.id === targetOrgId);
    if (!brand) {
      throw new NotFoundException("Portfolio brand summary not found.");
    }

    const [recs, darkStores] = await Promise.all([
      this.db.findMany("reconciliations", { organizationId: targetOrgId }),
      this.db.findMany("darkStoreStocks", { organizationId: targetOrgId }),
    ]);

    const topOpenClaims = recs
      .filter((r) => open(r) > 0)
      .sort((a, b) => open(b) - open(a))
      .slice(0, 8);

    const oosHubs = darkStores.filter((d) => Date.now()-Date.parse(d.lastSyncedAt)<=86400000&&d.onHandUnits <= 0).slice(0, 6);
    const preparedBy = (agencyName?.trim() || "PulseShelf Agency Intelligence").slice(0, 60);
    const inrStr = (n: number) =>
      `Rs. ${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(Math.round(n))}`;

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: "A4", margin: 42 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      // Executive Navy Header
      doc.rect(0, 0, doc.page.width, 94).fill("#0B1F4B");
      doc
        .fillColor("#FFFFFF")
        .font("Helvetica-Bold")
        .fontSize(18)
        .text(`${brand.name} — Client Executive Q-Comm Report`, 42, 24);
      doc
        .fillColor("#93C5FD")
        .font("Helvetica")
        .fontSize(10)
        .text(
          `Prepared by ${preparedBy} · ${brand.workspaceMode} Mode${org.gstin ? ` · GSTIN ${org.gstin}` : ""} · Health Score ${brand.healthScorePct}/100`,
          42,
          52,
        );
      doc
        .fillColor("#34D399")
        .fontSize(9)
        .text(
          `Generated ${new Date().toISOString().slice(0, 10)} · Effective Role: ${brand.effectiveRole.toUpperCase()}`,
          42,
          70,
        );

      let y = 114;
      doc
        .fillColor("#0B1F4B")
        .font("Helvetica-Bold")
        .fontSize(12)
        .text("Executive Retainer Summary", 42, y);
      y += 20;

      const summaryRows: Array<[string, string]> = [
        ["Gross Q-Commerce Sales", inrStr(brand.grossSalesInr)],
        [
          "Open Recoverable Leakage",
          `${inrStr(brand.recoverableInr)} (${brand.openDisputes} claims · ${brand.urgentDeadlines} <24h)`,
        ],
        ["Recovered Cash & Win Rate", `${inrStr(brand.recoveredInr)} (${brand.winRatePct}%)`],
        [
          "Net Contribution Margin (COGS Protected)",
          brand.canViewCogs && brand.netContributionInr !== null
            ? inrStr(brand.netContributionInr)
            : "Masked by Brand RBAC Policy",
        ],
        ["Dark-Store Daily Ad-Waste Bleed", `${inrStr(brand.dailyAdWasteInr)}/day`],
        [
          "Statutory GST & 26AS Unclaimed Cash",
          brand.unclaimedTaxCashInr !== null
            ? `${inrStr(brand.unclaimedTaxCashInr)} (${brand.taxCompliancePct}% matched)`
            : "Restricted to Founder / CA Seats",
        ],
        [
          "Rate-Card Commission Drift Overcharge",
          brand.commissionOverchargeInr !== null
            ? inrStr(brand.commissionOverchargeInr)
            : "Restricted to Founder / CA Seats",
        ],
      ];

      for (const [label, val] of summaryRows) {
        doc.rect(42, y, 510, 22).fill("#F5F7FB");
        doc
          .fillColor("#475569")
          .font("Helvetica")
          .fontSize(9.5)
          .text(label, 52, y + 6);
        doc
          .fillColor("#0B1F4B")
          .font("Helvetica-Bold")
          .fontSize(9.5)
          .text(val, 290, y + 6, {
            width: 250,
            align: "right",
          });
        y += 24;
      }

      y += 14;
      doc
        .fillColor("#0B1F4B")
        .font("Helvetica-Bold")
        .fontSize(12)
        .text(`Top Active Dispute Claims (${topOpenClaims.length})`, 42, y);
      y += 18;

      if (topOpenClaims.length === 0) {
        doc
          .fillColor("#64748B")
          .font("Helvetica")
          .fontSize(9.5)
          .text("Zero open deduction disputes at report cutoff.", 42, y);
        y += 18;
      } else {
        for (const c of topOpenClaims) {
          if (y > 720) {
            doc.addPage();
            y = 48;
          }
          doc
            .fillColor("#1E40AF")
            .font("Helvetica-Bold")
            .fontSize(9)
            .text(`${c.platform} · ${c.poNumber} (${c.claimTicketId ?? c.status})`, 42, y);
          doc
            .fillColor("#E11D48")
            .font("Helvetica-Bold")
            .fontSize(9)
            .text(`${inrStr(open(c))} (${hours(c)}h SLA)`, 360, y, { width: 190, align: "right" });
          doc
            .fillColor("#475569")
            .font("Helvetica")
            .fontSize(8.5)
            .text(c.issueType, 42, y + 12);
          y += 28;
        }
      }

      if (oosHubs.length > 0 && y < 710) {
        y += 10;
        doc
          .fillColor("#0B1F4B")
          .font("Helvetica-Bold")
          .fontSize(12)
          .text(`Critical OOS Dark Stores (${oosHubs.length})`, 42, y);
        y += 16;
        for (const h of oosHubs) {
          doc
            .fillColor("#475569")
            .font("Helvetica")
            .fontSize(9)
            .text(
              `- ${h.platform} ${h.city} (${h.darkStoreCode}) · ${h.internalSku} · Ads wasting ${inrStr(h.dailyAdSpendInr)}/day`,
              42,
              y,
            );
          y += 14;
        }
      }

      doc.end();
    });

    await this.audit.record({
      organizationId: targetOrgId,
      actor: user,
      action: "PORTFOLIO_CLIENT_PDF_EXPORTED",
      resourceType: "organization_portfolio",
      resourceId: targetOrgId,
      details: { preparedBy, healthScorePct: brand.healthScorePct },
    });

    return {
      fileName: `PulseShelf_Client_Executive_${org.slug}.pdf`,
      buffer,
    };
  }

  async exportWorkspaceData(user: User) {
    const orgId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: orgId });
    if (!org) throw new NotFoundException("Workspace not found.");

    const [
      skus,
      rateCards,
      unmappedItems,
      importBatches,
      columnMappings,
      poRecords,
      grnRecords,
      debitNotes,
      creditNotes,
      payoutRecords,
      bankSettlements,
      sorSnapshots,
      inventoryBatches,
      darkStoreStocks,
      statutoryFilings,
      erpConnections,
      investigations,financeEvents,marginEvents,supplyEvents,operationsEvents,marketEvents,actionEvents,financialChecks,tickets,commerceEvents,benchmarkEvents,platformEvents,revenueEvents,successEvents,erpSyncLogs,
      promoEvents,
      reconciliations,
      teamInvites,
      weeklyReports,
      growthDesk,
      briefLogs,
      subscriptionInvoices,
      auditLogs,
    ] = await Promise.all([
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
      this.db.findMany("unmappedItems", { organizationId: orgId }),
      this.db.findMany("importBatches", { organizationId: orgId }),
      this.db.findMany("columnMappings", { organizationId: orgId }),
      this.db.findMany("poRecords", { organizationId: orgId }),
      this.db.findMany("grnRecords", { organizationId: orgId }),
      this.db.findMany("debitNotes", { organizationId: orgId }),
      this.db.findMany("creditNotes", { organizationId: orgId }),
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("bankSettlements", { organizationId: orgId }),
      this.db.findMany("sorSnapshots", { organizationId: orgId }),
      this.db.findMany("inventoryBatches", { organizationId: orgId }),
      this.db.findMany("darkStoreStocks", { organizationId: orgId }),
      this.db.findMany("statutoryFilings", { organizationId: orgId }),
      this.db.findMany("erpConnections", { organizationId: orgId }),
      this.db.findMany("investigations",{organizationId:orgId}),this.db.findMany("financeEvents",{organizationId:orgId}),this.db.findMany("marginEvents",{organizationId:orgId}),this.db.findMany("supplyEvents",{organizationId:orgId}),this.db.findMany("operationsEvents",{organizationId:orgId}),this.db.findMany("marketEvents",{organizationId:orgId}),this.db.findMany("actionEvents",{organizationId:orgId}),this.db.findMany("financialChecks",{organizationId:orgId}),this.db.findMany("tickets",{organizationId:orgId}),this.db.findMany("commerceEvents",{organizationId:orgId}),this.db.findMany("benchmarkEvents",{organizationId:orgId}),this.db.findMany("platformEvents",{organizationId:orgId},{omit:["vault"]}),this.db.findMany("revenueEvents",{organizationId:orgId}),this.db.findMany("successEvents",{organizationId:orgId}),this.db.findMany("erpSyncLogs", { organizationId: orgId }),
      this.db.findMany("promoEvents", { organizationId: orgId }),
      this.db.findMany("reconciliations", { organizationId: orgId }),
      this.db.findMany("teamInvites", { organizationId: orgId }),
      this.db.findMany("weeklyReports",{organizationId:orgId}),
      this.db.findMany("growthDesk",{organizationId:orgId}),
      this.db.findMany("briefLogs", { organizationId: orgId }),
      this.db.findMany("subscriptionInvoices", { organizationId: orgId }),
      this.db.findMany("auditLogs", { organizationId: orgId }),
    ]);

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "WORKSPACE_DATA_EXPORTED",
      resourceType: "organization",
      resourceId: orgId,
    });

    return {
      fileName: `PulseShelf_DPDP_Export_${org.slug}.json`,
      payload: {
        exportedAt: new Date().toISOString(),
        complianceStandard: "DPDP_ACT_INDIA_PORTABILITY_V1",
        organization: org,
        counts: {
          skus: skus.length,
          rateCards: rateCards.length,
          reconciliations: reconciliations.length,
          importBatches: importBatches.length,
          subscriptionInvoices: subscriptionInvoices.length,
          auditLogs: auditLogs.length,
        },
        data: {
          skus,
          rateCards,
          unmappedItems,
          importBatches,
          columnMappings,
          poRecords,
          grnRecords,
          debitNotes,
          creditNotes,
          payoutRecords,
          bankSettlements,
          sorSnapshots,
          inventoryBatches,
          darkStoreStocks,
          statutoryFilings,
          erpConnections: erpConnections.map(({ encryptedConfig: _omit, ...c }) => c),
          investigations,financeEvents,marginEvents,supplyEvents,operationsEvents,marketEvents,actionEvents,financialChecks,tickets,commerceEvents,benchmarkEvents,platformEvents:platformEvents.map(({vault,...e})=>e),revenueEvents,successEvents,erpSyncLogs,
          promoEvents,
          reconciliations,
          teamInvites,
          weeklyReports,
          growthDesk,
          briefLogs,
          subscriptionInvoices,
          auditLogs,
        },
      },
    };
  }

  async purgeWorkspace(user: User, dto: PurgeWorkspaceDto) {
    const orgId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: orgId });
    if (!org) throw new NotFoundException("Workspace not found.");

    if (dto.confirmSlug !== org.slug) {
      throw new BadRequestException(
        `Slug mismatch. Enter "${org.slug}" to confirm permanent DPDP deletion.`,
      );
    }

    const otherOrgs = (await this.db.findMany("organizations", { memberIds: user.id })).filter(
      (o) => o.id !== orgId,
    );

    const now = new Date().toISOString();
    let nextOrg: Organization;

    // Collect vaulted raw files before deleting metadata so zero orphaned files remain
    const batchesToPurge = await this.db.findMany("importBatches", {
      organizationId: orgId,
    });
    let deletedFilesCount = 0;
    const caseFiles=await this.db.findMany("reconciliations",{organizationId:orgId});
    for(const c of caseFiles)for(const file of [...(c.workflow?.packages||[]),...(c.evidenceAttachments||[])]){
 if(file.storageKey&&file.storageDriver&&await this.storage.deleteBinary(file.storageKey,file.storageDriver))deletedFilesCount++;
 }
    for (const b of batchesToPurge) {
      const removed = await this.storage.deleteBinary(b.storageKey, b.storageDriver);
      if (removed) deletedFilesCount++;
    }

    const deletedCounts: Record<string, number> = {};
    const nextTokenVersion = (user.tokenVersion ?? 1) + 1;

    await this.db.runTransaction(async () => {
      const collections = [
        "skus",
        "rateCards",
        "unmappedItems",
        "importBatches",
        "columnMappings",
        "poRecords",
        "grnRecords",
        "debitNotes",
        "creditNotes",
        "payoutRecords",
        "bankSettlements",
        "sorSnapshots",
        "inventoryBatches",
        "darkStoreStocks",
        "statutoryFilings",
        "erpConnections",
        "investigations","financeEvents","marginEvents","supplyEvents","operationsEvents","marketEvents","actionEvents","financialChecks","tickets","commerceEvents","benchmarkEvents","platformEvents","revenueEvents","successEvents","aiDecisions","erpSyncLogs",
        "promoEvents",
        "reconciliations",
        "teamInvites",
        "weeklyReports",
        "growthDesk",
        "briefLogs",
        "subscriptionInvoices",
        "jobs",
        "scans",
        "auditLogs",
      ] as const;

      await this.db.deleteMany("weeklyReports",{organizationId:orgId+":growth-sandbox"});
      await this.db.deleteMany("growthDesk",{organizationId:orgId+":growth-sandbox"});
      const results = await Promise.all(
        collections.map((c) => this.db.deleteMany(c, { organizationId: orgId })),
      );
      collections.forEach((c, idx) => {
        deletedCounts[c] = results[idx];
      });
      deletedCounts.organizations = await this.db.deleteMany("organizations", {
        id: orgId,
      });

      if (otherOrgs.length > 0) {
        nextOrg = otherOrgs[0];
      } else {
        const replacementSlug = `workspace-${randomToken(3)}`;
        nextOrg = {
          id: `org_${randomToken(8)}`,
          name: `${user.name.split(" ")[0]} Live Workspace`,
          slug: replacementSlug,
          ingestEmail: `${replacementSlug}@ingest.pulseshelf.in`,
          ownerUserId: user.id,
          memberIds: [user.id],
          members: [
            {
              userId: user.id,
              name: user.name,
              email: user.email,
              role: "founder",
              joinedAt: now,
            },
          ],
          channels: ["Blinkit", "Zepto"],
          plan: "pilot",
          workspaceMode: "LIVE",
          cogsHiddenForAgency: true,
          mondayBriefEnabled: true,
          createdAt: now,
        };
        await this.db.insertOne("organizations", nextOrg);
      }

      await this.db.updateOne(
        "users",
        { id: user.id },
        { activeOrganizationId: nextOrg.id, tokenVersion: nextTokenVersion },
      );
    });

    const receiptHash = sha256Hex(
      JSON.stringify({
        organizationId: orgId,
        purgedAt: now,
        deletedCounts,
        deletedFilesCount,
      }),
    );
    const purgeReceipt = {
      organizationId: orgId,
      purgedAt: now,
      deletedCounts,
      deletedFilesCount,
      receiptHash,
    };

    await this.audit.record({
      organizationId: nextOrg!.id,
      actor: user,
      action: "DPDP_WORKSPACE_PURGED",
      resourceType: "organization",
      resourceId: orgId,
      details: { purgedSlug: org.slug, deletedFilesCount, receiptHash },
    });

    const token = signJwt({
      sub: user.id,
      email: user.email,
      role: user.role,
      orgId: nextOrg!.id,
      tokenVersion: nextTokenVersion,
    });

    return {
      ok: true,
      purgedOrganizationId: orgId,
      activeOrganization: nextOrg!,
      token,
      purgeReceipt,
    };
  }
}

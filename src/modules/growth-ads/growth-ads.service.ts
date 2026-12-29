import {
  actionMatches,
  analyze,
  metrics,
  ist,
  sorted,
  performanceCsv,
  type AdContext,
  type AdFilters,
} from "./ad-insights";
import { budgetView, changeBudget, type BudgetCommand } from "./ad-budget";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { randomUUID } from "node:crypto";
import { paisa, safe } from "../../common/finance";
import { canRoleViewCogs, resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type {
  GrowthAdActionRecord,
  GrowthAdPerformanceRecord,
  GrowthAdPlatform,
  GrowthAdUploadBatchRecord,
  GrowthManagedAdsConfigRecord,
  Organization,
  User,
} from "../../database/database.types";
import { GrowthIntelligenceService } from "../growth-intelligence/growth-intelligence.service";
import { ProfitabilityService } from "../profitability/profitability.service";
import { RateCardsService } from "../rate-cards/rate-cards.service";
import {
  availabilityForGrowth,
  growthScope,
  requireGrowthSandbox,
} from "../growth-intelligence/growth-scope";
import { ConflictException } from "@nestjs/common";
import { SkusService } from "../skus/skus.service";
import { ManualConsoleExportExecutionAdapter } from "./adapters/ad-platform-execution.adapter";
import type {
  AdActionDecisionDto,
  AdDemoSeedDto,
  InboundAdEmailFeedDto,
  ManagedAdsConfigUpsertDto,
} from "./dto/growth-ads.dto";
import {
  type ShelfCompetitiveSignal,
  type SkuMarginSignal,
  type StockAvailabilitySignal,
  buildAdConsoleActionSheetCsv,
  buildManagedAdsClientCsv,
  buildManagedAdsClientPdf,
  computeManagedAdsMonthlySummary,
  generateAdRoasRecommendations,
  presentActionForRole,
} from "./growth-ads.engine";
import {
  type ParsedAdBatch,
  buildDeterministicAdDemoBatch,
  normalizeAdCity,
  parseQuickCommerceAdReport,
} from "./parsers/growth-ad-report.parser";

const AD_PLATFORMS_SET = new Set<string>(["Blinkit", "Zepto", "Instamart", "BigBasket"]);

@Injectable()
export class GrowthAdsService {
  private readonly executionAdapter = new ManualConsoleExportExecutionAdapter();

  constructor(
    private readonly db: DatabaseService,
    private readonly moduleRef: ModuleRef,
    private readonly skusService: SkusService,
    private readonly rateCardsService: RateCardsService,
    private readonly growthIntelligence: GrowthIntelligenceService,
  ) {}

  private async resolveContext(user: User): Promise<{
    organizationId: string;
    org: Organization;
    ownBrandName: string;
    effectiveRole: string;
    canViewCogs: boolean;
  }> {
    const organizationId = user.activeOrganizationId;
    if (!organizationId) {
      throw new BadRequestException("Active workspace organization is required.");
    }
    const org = await this.db.findOne("organizations", { id: organizationId });
    if (!org || org.suspended) {
      throw new NotFoundException("Active workspace not found.");
    }
    const effectiveRole = resolveEffectiveRole(user, org);
    const canViewCogs = canRoleViewCogs(effectiveRole, org);
    return {
      organizationId: growthScope(org),
      org,
      ownBrandName: org.name,
      effectiveRole,
      canViewCogs,
    };
  }

  /**
   * Strictly read-only SKU breakeven ACOS & pre-ad margin lookup via
   * ProfitabilityService, SkusService, and RateCardsService.
   */
  private async fetchReadOnlyMarginSignals(
    user: User,
    org: Organization,
  ): Promise<Map<string, SkuMarginSignal>> {
    if (org.workspaceMode === "SANDBOX") return new Map();
    const internalOwnerUser: User = {
      ...user,
      id: org.ownerUserId || user.id,
      role: "brand",
    };

    const profitability = this.moduleRef.get(ProfitabilityService, { strict: false });
    const [pnlRes, skusRes, rateCardsRes] = await Promise.all([
      profitability ? profitability.getSkuPnl(internalOwnerUser) : Promise.resolve(null),
      this.skusService.list(internalOwnerUser, {}),
      this.rateCardsService.list(internalOwnerUser),
    ]);

    const map = new Map<string, SkuMarginSignal>();

    if (pnlRes?.rows) {
      for (const row of pnlRes.rows) {
        if (row.grossSalesInr > 0 && row.breakevenAcosPct !== null) {
          map.set(row.internalSku.toUpperCase(), {
            skuCode: row.internalSku.toUpperCase(),
            breakevenAcosPct: row.breakevenAcosPct,
            preAdMarginRatio: Math.max(0, Math.min(0.95, row.breakevenAcosPct / 100)),
          });
        }
      }
    }

    // Fallback to catalog SKU Master + Rate Cards for SKUs without payout history yet
    const cards = rateCardsRes?.rateCards ?? [];
    for (const sku of skusRes?.skus ?? []) {
      const code = sku.internalSku.toUpperCase();
      if (map.has(code)) continue;
      if (typeof sku.baseCogs !== "number" || sku.mrp <= 0) continue;
      const matchedCard =
        cards.find((c) => c.categoryOrSku.toUpperCase() === code) ??
        cards.find((c) => c.categoryOrSku === "DEFAULT");
      if (!matchedCard) continue;
      const commPct = matchedCard.commissionPct;
      const handlingInr = matchedCard.handlingFeePerUnitInr ?? 0;
      const preAdUnitInr = sku.mrp * (1 - commPct / 100) - handlingInr - sku.baseCogs;
      const breakevenAcosPct = Math.max(0, Math.round((preAdUnitInr / sku.mrp) * 1000) / 10);
      map.set(code, {
        skuCode: code,
        breakevenAcosPct,
        preAdMarginRatio: Math.max(0, Math.min(0.95, breakevenAcosPct / 100)),
      });
    }

    return map;
  }

  /**
   * Strictly read-only PIN & Dark-Store OOS telemetry lookup via SimulatorService.
   */
  private async fetchReadOnlyStockSignals(user: User): Promise<StockAvailabilitySignal[]> {
    const { org } = await this.resolveContext(user);
    const { pins, stores } =
      org.workspaceMode === "SANDBOX"
        ? { pins: [], stores: { stores: [] } }
        : await availabilityForGrowth(this.db, org);
    // Group distinct monitored locations per (platform, city, skuCode)
    const locationStatus = new Map<string, Map<string, { isOos: boolean; limited: boolean }>>();

    const recordLoc = (
      platform: string,
      rawCity: string,
      skuCode: string,
      locId: string,
      isOos: boolean,
      limited = false,
    ) => {
      if (!AD_PLATFORMS_SET.has(platform)) return;
      const city = normalizeAdCity(rawCity);
      const groupKey = JSON.stringify([platform, city, skuCode.trim().toUpperCase()]);
      let locs = locationStatus.get(groupKey);
      if (!locs) {
        locs = new Map();
        locationStatus.set(groupKey, locs);
      }
      const prev = locs.get(locId);
      locs.set(locId, {
        isOos: prev ? prev.isOos || isOos : isOos,
        limited: limited || !!prev?.limited,
      });
    };

    for (const p of pins) {
      if (!["OOS", "IN_STOCK", "LOW_STOCK", "AT_RISK"].includes(p.status) || p.postalArea) continue;
      recordLoc(
        p.platform,
        p.city,
        p.sku,
        p.store || p.pin,
        p.status === "OOS",
        ["LOW_STOCK", "AT_RISK"].includes(p.status),
      );
    }
    for (const store of stores.stores) {
      if (store.profile?.active === false) continue;
      for (const l of store.lines)
        if (l.reportCurrent && l.available !== null)
          recordLoc(
            store.platform,
            store.city,
            l.sku,
            store.store,
            l.available === 0,
            ["Low stock", "Reorder", "Shelf risk", "Delisted", "Non-serviceable"].includes(
              l.status,
            ),
          );
    }
    if (
      org.workspaceMode === "SANDBOX" &&
      (await this.db.findOne("growthAdUploads", {
        organizationId: growthScope(org),
        sourceKind: "DEMO_SANDBOX_SEED",
      }))
    ) {
      // These two examples are scoped to the same deterministic demo reports.
      recordLoc("Blinkit", "Mumbai", "PS-SNK-PBAR60", "sandbox-01", true);
      recordLoc("Blinkit", "Mumbai", "PS-SNK-PBAR60", "sandbox-02", false);
    }
    const signals: StockAvailabilitySignal[] = [];
    for (const [groupKey, locs] of locationStatus.entries()) {
      const [platform, city, skuCode] = JSON.parse(groupKey) as string[];
      const totalLocations = locs.size;
      const oosLocations = [...locs.values()].filter((v) => v.isOos).length;
      const oosSharePct =
        totalLocations > 0 ? Math.round((oosLocations * 1000) / totalLocations) / 10 : 0;
      signals.push({
        platform: platform as GrowthAdPlatform,
        city,
        skuCode,
        totalLocations,
        limited: [...locs.values()].some((v) => v.limited),
        oosLocations,
        oosSharePct,
        inStockSharePct: Math.max(0, Math.round((100 - oosSharePct) * 10) / 10),
      });
    }
    return signals;
  }

  private async fetchReadOnlyShelfSignals(user: User): Promise<ShelfCompetitiveSignal[]> {
    const res = await this.growthIntelligence.getKeywordCompetitiveSignals(user);
    return res.signals ?? [];
  }

  private async getOrInitManagedConfig(
    organizationId: string,
    actorUserId: string,
  ): Promise<GrowthManagedAdsConfigRecord> {
    const existing = await this.db.findOne("growthManagedAdsConfigs", { organizationId });
    return existing ?? this.defaultManagedConfig(organizationId, actorUserId);
  }
  private defaultManagedConfig(
    organizationId: string,
    actorUserId: string,
  ): GrowthManagedAdsConfigRecord {
    const nowIso = new Date().toISOString();
    return {
      id: `gmac_${organizationId}`,
      organizationId,
      enabled: false,
      feePercentage: 7.5,
      monthlyAdBudgetPaise: 20_000_000, // ₹2,00,000 default
      targetRoas: 4.0,
      accountManager: "PulseShelf Growth Desk",
      updatedByUserId: actorUserId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  private recordsAreIdentical(a: GrowthAdPerformanceRecord, b: GrowthAdPerformanceRecord): boolean {
    return (
      a.attributionKnown === b.attributionKnown &&
      a.clicksKnown === b.clicksKnown &&
      a.impressionsKnown === b.impressionsKnown &&
      a.impressions === b.impressions &&
      a.clicks === b.clicks &&
      a.spendPaise === b.spendPaise &&
      a.directSalesPaise === b.directSalesPaise &&
      a.indirectSalesPaise === b.indirectSalesPaise &&
      a.totalSalesPaise === b.totalSalesPaise &&
      a.orders === b.orders &&
      a.dailyBudgetPaise === b.dailyBudgetPaise
    );
  }

  private async persistAdBatch(params: {
    user: User;
    organizationId: string;
    fileName: string;
    sourceKind: GrowthAdUploadBatchRecord["sourceKind"];
    parsed: ParsedAdBatch;
  }) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(params.user.activeOrganizationId);
      const existingUpload = await this.db.findOne("growthAdUploads", {
        organizationId: params.organizationId,
        fileHash: params.parsed.fileHash,
      });

      if (existingUpload) {
        return {
          ok: true,
          duplicateFile: true,
          fileHash: params.parsed.fileHash,
          detectedPlatform: existingUpload.detectedPlatform,
          parsedRowsCount: params.parsed.parsedRowsCount,
          insertedCount: 0,
          updatedCount: 0,
          skippedUnchangedCount: params.parsed.records.length,
        };
      }

      const existingRecords = await this.db.findMany("growthAdRecords", {
        organizationId: params.organizationId,
      });
      const byLineHash = new Map(existingRecords.map((r) => [r.lineHash, r]));

      const toInsert: GrowthAdPerformanceRecord[] = [];
      let updatedCount = 0;
      let skippedUnchangedCount = 0;
      const nowIso = new Date().toISOString();

      for (const incoming of params.parsed.records) {
        const prev = byLineHash.get(incoming.lineHash);
        if (!prev) {
          toInsert.push(incoming);
          byLineHash.set(incoming.lineHash, incoming);
        } else if (this.recordsAreIdentical(prev, incoming)) {
          skippedUnchangedCount += 1;
        } else {
          await this.db.updateOne(
            "growthAdRecords",
            { id: prev.id, organizationId: params.organizationId },
            {
              ...incoming,
              id: prev.id,
              createdAt: prev.createdAt,
              updatedAt: nowIso,
            },
          );
          updatedCount += 1;
        }
      }

      if (toInsert.length > 0) {
        await this.db.insertMany("growthAdRecords", toInsert);
      }

      const uploadBatch: GrowthAdUploadBatchRecord = {
        id: `gadu_${randomUUID().slice(0, 12)}`,
        organizationId: params.organizationId,
        fileHash: params.parsed.fileHash,
        fileName: params.fileName,
        sourceKind: params.sourceKind,
        detectedPlatform: params.parsed.detectedPlatform,
        parsedRowsCount: params.parsed.parsedRowsCount,
        insertedCount: toInsert.length,
        updatedCount,
        skippedUnchangedCount,
        uploadedByUserId: params.user.id,
        createdAt: nowIso,
      };
      await this.db.insertOne("growthAdUploads", uploadBatch);

      await this.recomputeActionQueue(params.user);

      return {
        ok: true,
        duplicateFile: false,
        fileHash: params.parsed.fileHash,
        detectedPlatform: params.parsed.detectedPlatform,
        parsedRowsCount: params.parsed.parsedRowsCount,
        insertedCount: toInsert.length,
        updatedCount,
        skippedUnchangedCount,
      };
    });
  }

  async ingestAdReportUpload(
    user: User,
    fileName: string,
    buffer: Buffer,
    defaultPlatform?: GrowthAdPlatform,
    sourceKind: "AUTHORIZED_FEED" | "PORTAL_CSV_XLSX" = "PORTAL_CSV_XLSX",
  ) {
    const { organizationId } = await this.resolveContext(user);
    const parsed = await parseQuickCommerceAdReport({
      organizationId,
      fileName,
      buffer,
      sourceKind,
      defaultPlatform,
    });
    return this.persistAdBatch({
      user,
      organizationId,
      fileName,
      sourceKind,
      parsed,
    });
  }

  async ingestAdEmailFeed(user: User, dto: InboundAdEmailFeedDto) {
    const { organizationId } = await this.resolveContext(user);
    let buffer: Buffer;
    try {
      buffer = Buffer.from(dto.contentBase64, "base64");
    } catch {
      throw new BadRequestException("Invalid base64 payload in inbound ad report email.");
    }
    const parsed = await parseQuickCommerceAdReport({
      organizationId,
      fileName: dto.fileName,
      buffer,
      sourceKind: "INBOUND_EMAIL_SYNC",
      defaultPlatform: dto.defaultPlatform,
    });
    return this.persistAdBatch({
      user,
      organizationId,
      fileName: dto.fileName,
      sourceKind: "INBOUND_EMAIL_SYNC",
      parsed,
    });
  }

  async seedAdDemo(user: User, dto: AdDemoSeedDto) {
    const { organizationId, ownBrandName, org } = await this.resolveContext(user);
    requireGrowthSandbox(org);
    // Ensure shelf intelligence demo signals exist so DEFEND_SHELF_RANK & TRIM_CANNIBALIZATION correlate out of the box
    const shelfCheck = await this.growthIntelligence.getKeywordCompetitiveSignals(user);
    if (shelfCheck.signals.length === 0) {
      await this.growthIntelligence.seedNicheDemo(user, { niche: "all", ownBrandName });
    }
    const parsed = buildDeterministicAdDemoBatch({ organizationId, ownBrandName });
    if (dto.scenario === "oos_bleed_focus") {
      parsed.records = parsed.records.filter((r) => r.platform === "Blinkit");
      parsed.parsedRowsCount = parsed.records.length;
      parsed.detectedPlatform = "Blinkit";
      parsed.fileHash = parsed.fileHash + "-oos";
    }
    return this.persistAdBatch({
      user,
      organizationId,
      fileName: "PulseShelf_4Platform_Ad_Demo.csv",
      sourceKind: "DEMO_SANDBOX_SEED",
      parsed,
    });
  }

  private async adContext(user: User) {
    const context = await this.resolveContext(user);
    const { organizationId, org, canViewCogs, ownBrandName } = context;
    const records = (
      await this.db.findMany("growthAdRecords", { organizationId }, { sort: { date: -1 } })
    ).filter((r) => r.date <= ist(Date.now()));
    const saved = await this.db.findOne("growthManagedAdsConfigs", { organizationId });
    const config = saved ?? this.defaultManagedConfig(organizationId, user.id);
    const stock = await this.fetchReadOnlyStockSignals(user);
    const shelf = await this.fetchReadOnlyShelfSignals(user);
    const margins = await this.fetchReadOnlyMarginSignals(user, org);
    const states = await this.db.findMany("collectionStates", { organizationId });
    const freshness = Object.fromEntries(states.map((s) => [s.platform, s.payload.rules.ads]));
    const ctx: AdContext = {
      records,
      config,
      usingDefaults: !saved,
      stock,
      shelf,
      margins,
      canViewCogs,
      brand: ownBrandName,
      now: Date.now(),
      freshness,
    };
    return { ...context, ctx };
  }

  async budgetDecision(user: User, cmd: BudgetCommand) {
    if (this.db.driverInfo.activeDriver === "mongodb" && !this.db.driverInfo.transactionsEnabled)
      throw new BadRequestException("Budget plans require MongoDB transactions.");
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      const { organizationId, ctx } = await this.adContext(user);
      const plans = await this.db.findMany("growthAdPlans", { organizationId });
      return changeBudget(this.db, organizationId, user.id, cmd, ctx, plans);
    });
  }

  async performanceCsv(user: User, filters: AdFilters) {
    const { ctx } = await this.adContext(user);
    return performanceCsv(analyze(ctx, filters).analysis);
  }

  private recommend(
    organizationId: string,
    ctx: AdContext,
    existingActions: GrowthAdActionRecord[],
  ) {
    const ownBrandName = ctx.brand;
    const { records, config, margins: marginBySku, stock: stockSignals, shelf: shelfSignals } = ctx;
    const today = ist(ctx.now);
    const spend = records
      .filter((r) => r.date.startsWith(today.slice(0, 7)) && r.date <= today)
      .reduce((n, r) => safe(n + r.spendPaise), 0);
    const daysLeft =
      new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 0)).getUTCDate() -
      Number(today.slice(8)) +
      1;
    return generateAdRoasRecommendations({
      dailyHeadroomPaise: Math.floor((config.monthlyAdBudgetPaise - spend) / daysLeft),
      organizationId,
      ownBrandName,
      targetRoas: config.targetRoas,
      records,
      marginBySku,
      stockSignals,
      shelfSignals,
      existingActions,
      freshness: ctx.freshness,
      allowGrowth: spend < config.monthlyAdBudgetPaise,
    });
  }

  async recomputeActionQueue(user: User) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      const { organizationId, canViewCogs, ctx } = await this.adContext(user);
      const existingActions = await this.db.findMany("growthAdActions", { organizationId });
      const nextActions = this.recommend(organizationId, ctx, existingActions);

      const existingById = new Map(existingActions.map((a) => [a.id, a]));
      const nextKeys = new Set(nextActions.map((a) => a.actionKey));

      for (const action of nextActions) {
        if (existingById.has(action.id)) {
          if (action.status !== "OPEN") continue;
          await this.db.updateOne(
            "growthAdActions",
            { id: action.id, organizationId, status: "OPEN" },
            action,
          );
        } else {
          await this.db.insertOne("growthAdActions", action);
        }
      }

      // Prune stale OPEN actions whose condition resolved (preserve APPROVED/APPLIED/DISMISSED audit history)
      for (const old of existingActions) {
        if (old.status === "OPEN" && !nextKeys.has(old.actionKey)) {
          if (old.history?.length) {
            await this.db.updateOne(
              "growthAdActions",
              { id: old.id, organizationId, status: "OPEN" },
              {
                status: "DISMISSED",
                updatedAt: new Date().toISOString(),
                history: [
                  ...old.history,
                  {
                    by: "system",
                    status: "DISMISSED",
                    at: new Date().toISOString(),
                    note: "Condition resolved",
                  },
                ],
              },
            );
            continue;
          }
          await this.db.deleteMany("growthAdActions", {
            id: old.id,
            organizationId,
            status: "OPEN",
          });
        }
      }

      return {
        ok: true,
        generatedCount: nextActions.length,
        actions: nextActions.map((a) => presentActionForRole(a, canViewCogs)),
      };
    });
  }

  async decideAction(user: User, actionId: string, dto: AdActionDecisionDto) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      const { organizationId, canViewCogs, ctx } = await this.adContext(user);
      const existing = await this.db.findOne("growthAdActions", {
        id: actionId,
        organizationId,
      });
      if (!existing) {
        throw new NotFoundException("Ad optimization recommendation not found.");
      }

      if (dto.updatedAt && dto.updatedAt !== existing.updatedAt)
        throw new ConflictException("The recommendation changed. Refresh before continuing.");
      const transitions: Record<string, string[]> = {
        OPEN: ["APPROVED", "DISMISSED"],
        APPROVED: ["APPLIED", "OPEN", "DISMISSED"],
        DISMISSED: ["OPEN"],
        APPLIED: [],
      };
      if (!transitions[existing.status]?.includes(dto.status))
        throw new ConflictException("Refresh the action queue and choose a valid next step.");
      const nowIso = new Date().toISOString();
      if (dto.status === "APPROVED" || dto.status === "APPLIED") {
        const current = this.recommend(organizationId, ctx, []).find(
          (a) => a.actionKey === existing.actionKey,
        );
        const basis = (a: GrowthAdActionRecord) => [
          a.currentDailySpendPaise,
          a.currentRoas,
          a.reportFrom,
          a.reportTo,
          a.oosSharePct,
          a.stockKnown,
          a.recommendedDailyBudgetPaise,
          a.recommendedBidDeltaPct,
          a.estimatedMonthlyImpactPaise,
        ];
        if (!current || JSON.stringify(basis(current)) !== JSON.stringify(basis(existing)))
          throw new ConflictException(
            "Evidence changed. Reopen the recommendation and refresh optimization.",
          );
      }
      let executionResult = null;
      if (dto.status === "APPLIED") {
        executionResult = await this.executionAdapter.recordExecutionConfirmation(
          existing,
          user.email,
        );
      }

      const updated = await this.db.updateOne(
        "growthAdActions",
        { id: actionId, organizationId, status: existing.status, updatedAt: existing.updatedAt },
        {
          status: dto.status,
          decisionNote: dto.note ?? existing.decisionNote,
          history: [
            ...(existing.history ?? []),
            { by: user.id, at: nowIso, status: dto.status, note: dto.note },
          ],
          decidedByUserId: user.id,
          decidedByEmail: user.email,
          decidedAt: nowIso,
          ...(dto.status === "APPLIED" ? { appliedAt: nowIso } : {}),
          updatedAt: nowIso,
        },
      );

      if (!updated)
        throw new ConflictException("This recommendation changed. Refresh before continuing.");
      const finalRecord = updated;
      return {
        ok: true,
        action: presentActionForRole(finalRecord, canViewCogs),
        consoleInstruction: this.executionAdapter.buildConsoleInstruction(finalRecord),
        executionResult,
      };
    });
  }

  async getCommandCenterDashboard(user: User, filters: AdFilters = {}) {
    const { organizationId, ownBrandName, effectiveRole, canViewCogs, ctx } =
      await this.adContext(user);
    const { records: allRecords, config } = ctx;
    const [actions, uploads, plans] = await Promise.all([
      this.db.findMany("growthAdActions", { organizationId }),
      this.db.findMany(
        "growthAdUploads",
        { organizationId },
        { sort: { createdAt: -1 }, limit: 10 },
      ),
      this.db.findMany("growthAdPlans", { organizationId }),
    ]);
    const { rows: filtered, analysis } = analyze(ctx, filters);
    const planner = budgetView(ctx, plans);
    const {
      spend: totalSpendPaise,
      sales: totalSalesPaise,
      orders: totalOrders,
      roas: blendedRoas,
      clicks: totalClicks,
      impressions: totalImpressions,
    } = analysis.total;
    const filteredActions = actions
      .filter((a) => actionMatches(a, filters))
      .sort((a, b) => b.estimatedMonthlyImpactPaise - a.estimatedMonthlyImpactPaise);
    const estimatedOosExposurePaise = analysis.exposure;
    const summary = (m: ReturnType<typeof metrics>) => ({
      impressions: m.impressions,
      clicks: m.clicks,
      ctr: m.ctr,
      cpcPaise: m.cpc,
      spendPaise: m.spend,
      directSalesPaise: m.direct,
      indirectSalesPaise: m.indirect,
      unsplitSalesPaise: m.unsplit,
      totalSalesPaise: m.sales,
      roas: m.roas,
      acos: m.acos,
      orders: m.orders,
    });
    const platformOrder: GrowthAdPlatform[] = ["Blinkit", "Zepto", "Instamart", "BigBasket"];
    const channelMix = platformOrder.map((platform) => {
      const rows = filtered.filter((r) => r.platform === platform);
      const m = metrics(rows);
      return {
        platform,
        campaignsCount: new Set(rows.map((r) => r.campaignName.toLowerCase())).size,
        ...summary(m),
        spendSharePct: totalSpendPaise ? Math.round((m.spend / totalSpendPaise) * 1000) / 10 : 0,
      };
    });
    const dates = new Map<string, GrowthAdPerformanceRecord[]>();
    for (const r of filtered) {
      const bucket = dates.get(r.date) ?? [];
      bucket.push(r);
      dates.set(r.date, bucket);
    }
    const dailyTrend = [...dates]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, rows]) => ({ date, ...summary(metrics(rows)) }));
    const keywordSkuTable = analysis.targets.map((t) => ({
      platform: t.platform,
      city: t.city,
      campaignName: t.campaign,
      adGroupName: t.group,
      keyword: t.keyword || "(Product Targeting)",
      skuCode: t.sku,
      productTitle: t.productTitle,
      daysObserved: t.metrics.days,
      ...summary(t.metrics),
      breakevenAcosPct: t.breakeven,
      oosSharePct: t.stockPct,
    }));

    const latestMonth =
      allRecords.length > 0 ? allRecords[0].date.slice(0, 7) : ist(Date.now()).slice(0, 7);
    const managedSummary = computeManagedAdsMonthlySummary({
      month: latestMonth,
      config,
      records: allRecords,
      actions,
    });

    return {
      ok: true,
      ownBrandName,
      effectiveRole,
      canViewCogs,
      analysis,
      planner,
      kpis: {
        totalSpendPaise,
        blendedRoas,
        blendedAcosPct: analysis.total.acos,
        targetRoas: config.targetRoas,
        directSalesPaise: analysis.total.direct,
        indirectSalesPaise: analysis.total.indirect,
        unsplitSalesPaise: analysis.total.unsplit,
        totalSalesPaise,
        totalImpressions,
        totalClicks,
        totalOrders,
        estimatedOosExposurePaise,
        estimatedMarginAfterAdsPaise: analysis.contribution,
        marginCalibratedFromCatalog: analysis.contribution !== null,
        openActionsCount: filteredActions.filter((a) => a.status === "OPEN").length,
        potentialMonthlyImpactPaise: filteredActions
          .filter((a) => a.status === "OPEN" || a.status === "APPROVED")
          .reduce((s, a) => safe(s + a.estimatedMonthlyImpactPaise), 0),
      },
      channelMix,
      dailyTrend,
      actions: filteredActions.map((a) => presentActionForRole(a, canViewCogs)),
      keywordSkuTable,
      managedConfig: effectiveRole === "ops" ? null : config,
      managedSummary: effectiveRole === "ops" ? null : managedSummary,
      recentUploads: uploads,
      availableFilters: {
        platforms: ["Blinkit", "Zepto", "Instamart", "BigBasket"],
        cities: [...new Set(allRecords.map((r) => r.city))].sort(),
        skus: [...new Set(allRecords.map((r) => r.skuCode))].sort(),
        campaigns: sorted(allRecords.map((r) => r.campaignName)),
        groups: sorted(allRecords.map((r) => r.adGroupName)),
        keywords: sorted(allRecords.map((r) => r.keyword).filter(Boolean)),
        months: [...new Set(allRecords.map((r) => r.date.slice(0, 7)))].sort().reverse(),
      },
    };
  }

  async exportActionSheetCsv(
    user: User,
    filters: AdFilters & { status?: string } = {},
  ): Promise<{ fileName: string; csv: string }> {
    const { organizationId, canViewCogs } = await this.resolveContext(user);
    const actions = await this.db.findMany("growthAdActions", { organizationId });
    const filtered = actions
      .filter((a) => actionMatches(a, filters) && (!filters?.status || a.status === filters.status))
      .sort((a, b) => b.estimatedMonthlyImpactPaise - a.estimatedMonthlyImpactPaise)
      .map((a) => presentActionForRole(a, canViewCogs));

    return {
      fileName: "PulseShelf_Ad_ROAS_Console_Action_Sheet.csv",
      csv: buildAdConsoleActionSheetCsv(filtered),
    };
  }

  async getManagedConfig(user: User) {
    const { organizationId } = await this.resolveContext(user);
    const config = await this.getOrInitManagedConfig(organizationId, user.id);
    return { ok: true, config };
  }

  async updateManagedConfig(user: User, dto: ManagedAdsConfigUpsertDto) {
    const { organizationId } = await this.resolveContext(user);
    const prev = await this.getOrInitManagedConfig(organizationId, user.id);
    const nowIso = new Date().toISOString();
    const next: GrowthManagedAdsConfigRecord = {
      id: prev.id,
      organizationId,
      enabled: dto.enabled,
      feePercentage: Math.round(dto.feePercentage * 100) / 100,
      monthlyAdBudgetPaise: paisa(dto.monthlyAdBudgetInr),
      targetRoas: Math.round(dto.targetRoas * 100) / 100,
      accountManager: dto.accountManager.trim(),
      updatedByUserId: user.id,
      createdAt: prev.createdAt,
      updatedAt: nowIso,
    };
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      await this.db.upsertOne("growthManagedAdsConfigs", { organizationId }, next);
      await this.recomputeActionQueue(user);
      return { ok: true, config: next };
    });
  }

  async getManagedMonthlySummary(user: User, month?: string) {
    const { organizationId, ownBrandName } = await this.resolveContext(user);
    const [rawRecords, actions, config] = await Promise.all([
      this.db.findMany("growthAdRecords", { organizationId }, { sort: { date: -1 } }),
      this.db.findMany("growthAdActions", { organizationId }),
      this.getOrInitManagedConfig(organizationId, user.id),
    ]);
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      throw new BadRequestException("Select a valid report month.");
    const records = rawRecords.filter((r) => r.date <= ist(Date.now()));
    const targetMonth =
      month && /^\d{4}-\d{2}$/.test(month.trim())
        ? month.trim()
        : records.length > 0
          ? records[0].date.slice(0, 7)
          : ist(Date.now()).slice(0, 7);

    const summary = computeManagedAdsMonthlySummary({
      month: targetMonth,
      config,
      records,
      actions,
    });
    return { ok: true, ownBrandName, summary };
  }

  async exportManagedClientCsv(user: User, month?: string) {
    const { ownBrandName, summary } = await this.getManagedMonthlySummary(user, month);
    return {
      fileName: `PulseShelf_Managed_Ads_Report_${summary.month}.csv`,
      csv: buildManagedAdsClientCsv(ownBrandName, summary),
    };
  }

  async exportManagedClientPdf(user: User, month?: string) {
    const { ownBrandName, summary } = await this.getManagedMonthlySummary(user, month);
    const buffer = await buildManagedAdsClientPdf(ownBrandName, summary);
    return {
      fileName: `PulseShelf_Managed_Ads_Statement_${summary.month}.pdf`,
      buffer,
    };
  }
}

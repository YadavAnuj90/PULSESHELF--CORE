import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { randomUUID } from "node:crypto";
import { paisa, safe } from "../../common/finance";
import { canRoleViewCogs, resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type {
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
    const { pins, stores } = await availabilityForGrowth(this.db, org);
    // Group distinct monitored locations per (platform, city, skuCode)
    const locationStatus = new Map<string, Map<string, { isOos: boolean }>>();

    const recordLoc = (
      platform: string,
      rawCity: string,
      skuCode: string,
      locId: string,
      isOos: boolean,
    ) => {
      if (!AD_PLATFORMS_SET.has(platform)) return;
      const city = normalizeAdCity(rawCity);
      const groupKey = `${platform}|${city}|${skuCode.trim().toUpperCase()}`;
      let locs = locationStatus.get(groupKey);
      if (!locs) {
        locs = new Map();
        locationStatus.set(groupKey, locs);
      }
      const prev = locs.get(locId);
      locs.set(locId, { isOos: prev ? prev.isOos || isOos : isOos });
    };

    for (const p of pins) {
      if (!["OOS", "IN_STOCK", "LOW_STOCK", "AT_RISK"].includes(p.status) || p.postalArea) continue;
      recordLoc(p.platform, p.city, p.sku, p.store || p.pin, p.status === "OOS");
    }
    for (const store of stores.stores) {
      if (store.profile?.active === false) continue;
      for (const l of store.lines)
        if (l.reportCurrent && l.available !== null)
          recordLoc(store.platform, store.city, l.sku, store.store, l.available === 0);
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
      const [platform, city, skuCode] = groupKey.split("|");
      const totalLocations = locs.size;
      const oosLocations = [...locs.values()].filter((v) => v.isOos).length;
      const oosSharePct =
        totalLocations > 0 ? Math.round((oosLocations * 1000) / totalLocations) / 10 : 0;
      signals.push({
        platform: platform as GrowthAdPlatform,
        city,
        skuCode,
        totalLocations,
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
    if (existing) return existing;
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

  async recomputeActionQueue(user: User) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      const { organizationId, org, ownBrandName, canViewCogs } = await this.resolveContext(user);
      const [records, existingActions, config, marginBySku, stockSignals, shelfSignals] =
        await Promise.all([
          this.db.findMany("growthAdRecords", { organizationId }),
          this.db.findMany("growthAdActions", { organizationId }),
          this.getOrInitManagedConfig(organizationId, user.id),
          this.fetchReadOnlyMarginSignals(user, org),
          this.fetchReadOnlyStockSignals(user),
          this.fetchReadOnlyShelfSignals(user),
        ]);

      const nextActions = generateAdRoasRecommendations({
        organizationId,
        ownBrandName,
        targetRoas: config.targetRoas,
        records,
        marginBySku,
        stockSignals,
        shelfSignals,
        existingActions,
      });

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
    const { organizationId, canViewCogs } = await this.resolveContext(user);
    const existing = await this.db.findOne("growthAdActions", {
      id: actionId,
      organizationId,
    });
    if (!existing) {
      throw new NotFoundException("Ad optimization recommendation not found.");
    }

    const transitions: Record<string, string[]> = {
      OPEN: ["APPROVED", "DISMISSED"],
      APPROVED: ["APPLIED", "OPEN", "DISMISSED"],
      DISMISSED: ["OPEN"],
      APPLIED: [],
    };
    if (!transitions[existing.status]?.includes(dto.status))
      throw new ConflictException("Refresh the action queue and choose a valid next step.");
    const nowIso = new Date().toISOString();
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
  }

  async getCommandCenterDashboard(
    user: User,
    filters?: {
      platform?: string;
      city?: string;
      sku?: string;
      dateFrom?: string;
      dateTo?: string;
    },
  ) {
    const { organizationId, org, ownBrandName, effectiveRole, canViewCogs } =
      await this.resolveContext(user);

    const [allRecords, existingActions, config, marginBySku, stockSignals, uploads] =
      await Promise.all([
        this.db.findMany("growthAdRecords", { organizationId }, { sort: { date: -1 } }),
        this.db.findMany("growthAdActions", { organizationId }),
        this.getOrInitManagedConfig(organizationId, user.id),
        this.fetchReadOnlyMarginSignals(user, org),
        this.fetchReadOnlyStockSignals(user),
        this.db.findMany(
          "growthAdUploads",
          { organizationId },
          { sort: { createdAt: -1 }, limit: 10 },
        ),
      ]);

    const actions = existingActions;
    const fPlatform = filters?.platform?.trim() || "";
    const fCity = filters?.city?.trim().toLowerCase() || "";
    const fSku = filters?.sku?.trim().toUpperCase() || "";
    const fFrom = filters?.dateFrom?.trim() || "";
    const fTo = filters?.dateTo?.trim() || "";

    if (
      (fFrom && !/^\d{4}-\d{2}-\d{2}$/.test(fFrom)) ||
      (fTo && !/^\d{4}-\d{2}-\d{2}$/.test(fTo)) ||
      (fFrom && fTo && fFrom > fTo)
    )
      throw new BadRequestException("Check the report date range.");
    const filtered = allRecords.filter(
      (r) =>
        (!fPlatform || r.platform === fPlatform) &&
        (!fCity || r.city.toLowerCase() === fCity) &&
        (!fSku || r.skuCode.toUpperCase() === fSku) &&
        (!fFrom || r.date >= fFrom) &&
        (!fTo || r.date <= fTo),
    );

    let totalSpendPaise = 0;
    let directSalesPaise = 0;
    let indirectSalesPaise = 0;
    let totalSalesPaise = 0;
    let totalImpressions = 0;
    let totalClicks = 0;
    let totalOrders = 0;
    let preAdContributionPaise = 0;
    let hasAllMarginSignals = filtered.length > 0;

    const stockIndex = new Map<string, StockAvailabilitySignal>();
    for (const st of stockSignals) {
      stockIndex.set(`${st.platform}|${st.city.toLowerCase()}|${st.skuCode}`, st);
    }

    // Channel mix aggregation
    const channelAcc = new Map<
      GrowthAdPlatform,
      {
        impressions: number;
        clicks: number;
        spendPaise: number;
        directSalesPaise: number;
        indirectSalesPaise: number;
        totalSalesPaise: number;
        orders: number;
        campaigns: Set<string>;
      }
    >();

    // Daily trendline aggregation
    const dailyAcc = new Map<
      string,
      { spendPaise: number; totalSalesPaise: number; orders: number }
    >();

    // Keyword & SKU table aggregation
    const kwSkuAcc = new Map<
      string,
      {
        platform: GrowthAdPlatform;
        city: string;
        campaignName: string;
        adGroupName: string;
        keyword: string;
        skuCode: string;
        productTitle: string;
        impressions: number;
        clicks: number;
        spendPaise: number;
        directSalesPaise: number;
        indirectSalesPaise: number;
        totalSalesPaise: number;
        orders: number;
        days: Set<string>;
      }
    >();

    for (const r of filtered) {
      totalSpendPaise = safe(totalSpendPaise + r.spendPaise);
      directSalesPaise = safe(directSalesPaise + r.directSalesPaise);
      indirectSalesPaise = safe(indirectSalesPaise + r.indirectSalesPaise);
      totalSalesPaise = safe(totalSalesPaise + r.totalSalesPaise);
      totalImpressions += r.impressions;
      totalClicks += r.clicks;
      totalOrders += r.orders;

      const mSig = marginBySku.get(r.skuCode.toUpperCase());
      const ratio = mSig?.preAdMarginRatio ?? 0;
      if (!mSig) hasAllMarginSignals = false;
      preAdContributionPaise = safe(preAdContributionPaise + Math.round(r.totalSalesPaise * ratio));

      const ch = channelAcc.get(r.platform) ?? {
        impressions: 0,
        clicks: 0,
        spendPaise: 0,
        directSalesPaise: 0,
        indirectSalesPaise: 0,
        totalSalesPaise: 0,
        orders: 0,
        campaigns: new Set<string>(),
      };
      ch.impressions += r.impressions;
      ch.clicks += r.clicks;
      ch.spendPaise = safe(ch.spendPaise + r.spendPaise);
      ch.directSalesPaise = safe(ch.directSalesPaise + r.directSalesPaise);
      ch.indirectSalesPaise = safe(ch.indirectSalesPaise + r.indirectSalesPaise);
      ch.totalSalesPaise = safe(ch.totalSalesPaise + r.totalSalesPaise);
      ch.orders += r.orders;
      ch.campaigns.add(r.campaignName);
      channelAcc.set(r.platform, ch);

      const d = dailyAcc.get(r.date) ?? { spendPaise: 0, totalSalesPaise: 0, orders: 0 };
      d.spendPaise = safe(d.spendPaise + r.spendPaise);
      d.totalSalesPaise = safe(d.totalSalesPaise + r.totalSalesPaise);
      d.orders += r.orders;
      dailyAcc.set(r.date, d);

      const kwKey = `${r.platform}|${r.city.toLowerCase()}|${r.campaignName.toLowerCase()}|${r.adGroupName.toLowerCase()}|${r.normalizedKeyword}|${r.skuCode}`;
      const kw = kwSkuAcc.get(kwKey) ?? {
        platform: r.platform,
        city: r.city,
        campaignName: r.campaignName,
        adGroupName: r.adGroupName,
        keyword: r.keyword || "(Product Targeting)",
        skuCode: r.skuCode,
        productTitle: r.productTitle,
        impressions: 0,
        clicks: 0,
        spendPaise: 0,
        directSalesPaise: 0,
        indirectSalesPaise: 0,
        totalSalesPaise: 0,
        orders: 0,
        days: new Set<string>(),
      };
      kw.impressions += r.impressions;
      kw.clicks += r.clicks;
      kw.spendPaise = safe(kw.spendPaise + r.spendPaise);
      kw.directSalesPaise = safe(kw.directSalesPaise + r.directSalesPaise);
      kw.indirectSalesPaise = safe(kw.indirectSalesPaise + r.indirectSalesPaise);
      kw.totalSalesPaise = safe(kw.totalSalesPaise + r.totalSalesPaise);
      kw.orders += r.orders;
      kw.days.add(r.date);
      kwSkuAcc.set(kwKey, kw);
    }

    const blendedRoas =
      totalSpendPaise > 0 ? Math.round((totalSalesPaise / totalSpendPaise) * 100) / 100 : 0;
    const blendedAcosPct =
      totalSalesPaise > 0 ? Math.round((totalSpendPaise / totalSalesPaise) * 10000) / 100 : 0;

    const filteredActions = actions
      .filter(
        (a) =>
          (!fPlatform || a.platform === fPlatform) &&
          (!fCity || a.city.toLowerCase() === fCity) &&
          (!fSku || a.skuCode.toUpperCase() === fSku),
      )
      .sort((a, b) => b.estimatedMonthlyImpactPaise - a.estimatedMonthlyImpactPaise);

    const estimatedOosExposurePaise = filtered.reduce((total, r) => {
      const signal = stockIndex.get(
        [r.platform, r.city.toLowerCase(), r.skuCode.toUpperCase()].join("|"),
      );
      return safe(total + (signal ? Math.round((r.spendPaise * signal.oosSharePct) / 100) : 0));
    }, 0);
    const rawNetIncrementalMarginPaise = safe(preAdContributionPaise - totalSpendPaise);

    const platformOrder: GrowthAdPlatform[] = ["Blinkit", "Zepto", "Instamart", "BigBasket"];
    const channelMix = platformOrder.map((platform) => {
      const c = channelAcc.get(platform);
      if (!c) {
        return {
          platform,
          campaignsCount: 0,
          impressions: 0,
          clicks: 0,
          ctr: 0,
          spendPaise: 0,
          directSalesPaise: 0,
          indirectSalesPaise: 0,
          totalSalesPaise: 0,
          roas: 0,
          acos: 0,
          orders: 0,
          spendSharePct: 0,
        };
      }
      return {
        platform,
        campaignsCount: c.campaigns.size,
        impressions: c.impressions,
        clicks: c.clicks,
        ctr: c.impressions > 0 ? Math.round((c.clicks / c.impressions) * 10000) / 100 : 0,
        spendPaise: c.spendPaise,
        directSalesPaise: c.directSalesPaise,
        indirectSalesPaise: c.indirectSalesPaise,
        totalSalesPaise: c.totalSalesPaise,
        roas: c.spendPaise > 0 ? Math.round((c.totalSalesPaise / c.spendPaise) * 100) / 100 : 0,
        acos:
          c.totalSalesPaise > 0 ? Math.round((c.spendPaise / c.totalSalesPaise) * 10000) / 100 : 0,
        orders: c.orders,
        spendSharePct:
          totalSpendPaise > 0 ? Math.round((c.spendPaise * 1000) / totalSpendPaise) / 10 : 0,
      };
    });

    const dailyTrend = [...dailyAcc.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, d]) => ({
        date,
        spendPaise: d.spendPaise,
        totalSalesPaise: d.totalSalesPaise,
        roas: d.spendPaise > 0 ? Math.round((d.totalSalesPaise / d.spendPaise) * 100) / 100 : 0,
        orders: d.orders,
      }));

    const keywordSkuTable = [...kwSkuAcc.values()]
      .map((row) => {
        const roas =
          row.spendPaise > 0 ? Math.round((row.totalSalesPaise / row.spendPaise) * 100) / 100 : 0;
        const acos =
          row.totalSalesPaise > 0
            ? Math.round((row.spendPaise / row.totalSalesPaise) * 10000) / 100
            : row.spendPaise > 0
              ? 999.9
              : 0;
        const mSig = marginBySku.get(row.skuCode.toUpperCase());
        const stExact = stockIndex.get(`${row.platform}|${row.city.toLowerCase()}|${row.skuCode}`);
        return {
          platform: row.platform,
          city: row.city,
          campaignName: row.campaignName,
          adGroupName: row.adGroupName,
          keyword: row.keyword,
          skuCode: row.skuCode,
          productTitle: row.productTitle,
          daysObserved: row.days.size,
          impressions: row.impressions,
          clicks: row.clicks,
          ctr: row.impressions > 0 ? Math.round((row.clicks / row.impressions) * 10000) / 100 : 0,
          cpcPaise: row.clicks > 0 ? safe(Math.round(row.spendPaise / row.clicks)) : 0,
          spendPaise: row.spendPaise,
          directSalesPaise: row.directSalesPaise,
          indirectSalesPaise: row.indirectSalesPaise,
          totalSalesPaise: row.totalSalesPaise,
          orders: row.orders,
          roas,
          acos,
          breakevenAcosPct: canViewCogs ? (mSig?.breakevenAcosPct ?? null) : null,
          oosSharePct: stExact?.oosSharePct ?? null,
        };
      })
      .sort((a, b) => b.spendPaise - a.spendPaise);

    const latestMonth =
      allRecords.length > 0 ? allRecords[0].date.slice(0, 7) : new Date().toISOString().slice(0, 7);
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
      kpis: {
        totalSpendPaise,
        blendedRoas,
        blendedAcosPct,
        targetRoas: config.targetRoas,
        directSalesPaise,
        indirectSalesPaise,
        totalSalesPaise,
        totalImpressions,
        totalClicks,
        totalOrders,
        estimatedOosExposurePaise,
        estimatedMarginAfterAdsPaise:
          canViewCogs && hasAllMarginSignals ? rawNetIncrementalMarginPaise : null,
        marginCalibratedFromCatalog: canViewCogs && hasAllMarginSignals,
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
        months: [...new Set(allRecords.map((r) => r.date.slice(0, 7)))].sort().reverse(),
      },
    };
  }

  async exportActionSheetCsv(
    user: User,
    filters?: { platform?: string; status?: string },
  ): Promise<{ fileName: string; csv: string }> {
    const { organizationId, canViewCogs } = await this.resolveContext(user);
    const actions = await this.db.findMany("growthAdActions", { organizationId });
    const filtered = actions
      .filter(
        (a) =>
          (!filters?.platform || a.platform === filters.platform) &&
          (!filters?.status || a.status === filters.status),
      )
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
    const [records, actions, config] = await Promise.all([
      this.db.findMany("growthAdRecords", { organizationId }, { sort: { date: -1 } }),
      this.db.findMany("growthAdActions", { organizationId }),
      this.getOrInitManagedConfig(organizationId, user.id),
    ]);
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      throw new BadRequestException("Select a valid report month.");
    const targetMonth =
      month && /^\d{4}-\d{2}$/.test(month.trim())
        ? month.trim()
        : records.length > 0
          ? records[0].date.slice(0, 7)
          : new Date().toISOString().slice(0, 7);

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

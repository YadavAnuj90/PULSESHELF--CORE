import { ModuleRef } from "@nestjs/core";
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { SimulatorService } from "../simulator/simulator.service";
import { directory } from "../simulator/pin-intelligence";
import { UpsertPinCodeMonitorSchema } from "../simulator/dto/simulator.dto";
import { KeywordWatchlistUpsertSchema } from "./dto/growth-intelligence.dto";
import {
  bounds,
  commandData,
  hash,
  permissions,
  type Command,
  type DeskRecord,
  type Query,
} from "./command";
import { savePriceCommand, type PriceCommand } from "./price-decisions";
import type { PriceFilters } from "./price-intelligence";
import { saveShelfAction, type ShelfCommand } from "./shelf-actions";
import type { ShelfFilters } from "./digital-shelf";
import { growthOverview } from "./growth-overview";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { growthScope, requireGrowthSandbox } from "./growth-scope";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { paisa } from "../../common/finance";
import { DatabaseService } from "../../database/database.service";
import type { GrowthKeywordWatchlistRecord, User } from "../../database/database.types";
import type {
  DemoSeedDto,
  InboundEmailFeedDto,
  KeywordWatchlistUpsertDto,
  PartnerFeedSyncDto,
} from "./dto/growth-intelligence.dto";
import {
  buildPricingCsv,
  buildSearchRankCsv,
  computePricingDashboard,
  computeSearchRankDashboard,
} from "./growth-intelligence.engine";
import {
  InboundEmailFeedProvider,
  LicensedPartnerWebhookProvider,
  NicheSandboxDemoProvider,
  NormalizedGrowthBatch,
  SellerPortalUploadProvider,
  normalizeCityName,
  normalizeKeywordKey,
} from "./providers/growth-observation.provider";

@Injectable()
export class GrowthIntelligenceService {
  private readonly sellerUploadProvider = new SellerPortalUploadProvider();
  private readonly emailFeedProvider = new InboundEmailFeedProvider();
  private readonly partnerWebhookProvider = new LicensedPartnerWebhookProvider();
  private readonly nicheDemoProvider = new NicheSandboxDemoProvider();

  constructor(
    private readonly db: DatabaseService,
    private readonly modules: ModuleRef,
  ) {}

  private async resolveOrgBrand(user: User) {
    const organizationId = user.activeOrganizationId;
    if (!organizationId) {
      throw new BadRequestException("Active workspace organization is required.");
    }
    const org = await this.db.findOne("organizations", { id: organizationId });
    if (!org || org.suspended) {
      throw new NotFoundException("Active workspace not found.");
    }
    return { organizationId: growthScope(org), ownBrandName: org.name, org };
  }

  async desk(user: User, query: Query) {
    return this.db.readSnapshot(async () =>
      commandData(this.db, (await this.resolveOrgBrand(user)).org, user, query),
    );
  }

  async search(user: User, q: string) {
    const { org, organizationId } = await this.resolveOrgBrand(user);
    const access = permissions(org, user);
    if (typeof q !== "string" || q.trim().length < 2 || q.length > 100)
      throw new BadRequestException("Enter 2 to 100 characters.");
    const term = q.trim().toLowerCase();
    const f = { organizationId };
    const [skus, orders, pins, stores] = await Promise.all([
      access.catalog ? this.db.findMany("skus", f) : [],
      access.stock ? this.db.findMany("poRecords", f) : [],
      access.stock ? this.db.findMany("pinCodeMonitors", f) : [],
      access.stock ? this.db.findMany("darkStoreStocks", f) : [],
    ]);
    const results: { label: string; hint: string; href: string }[] = [];
    const add = (path: string, label: string, hint: string, value: string, extra = "") => {
      if (![label, hint, extra].join(" ").toLowerCase().includes(term)) return;
      const href = path + "?q=" + encodeURIComponent(value);
      if (
        results.some((r) => r.href === href) ||
        results.filter((r) => r.href.startsWith(path + "?")).length >= 5
      )
        return;
      results.push({ label, hint, href });
    };
    for (const s of skus)
      add("/skus", s.internalSku, "SKU · " + s.title, s.internalSku, s.ean13Barcode);
    for (const o of orders)
      add("/oms", o.poNumber, "Order · " + o.platform + " · " + o.internalSku, o.poNumber);
    for (const m of pins)
      add(
        "/availability",
        m.city + " · " + m.pinCode,
        m.platform + " · " + m.darkStoreCode,
        m.pinCode,
        m.internalSku,
      );
    for (const s of stores)
      add(
        "/dark-stores",
        s.darkStoreCode,
        s.platform + " · " + s.city,
        s.darkStoreCode,
        s.internalSku,
      );
    return { results };
  }

  private async configureBrand(
    user: User,
    organizationId: string,
    cmd: Extract<Command, { kind: "profile" }>,
  ) {
    const internalSku = cmd.sku.toUpperCase();
    if (!directory()[cmd.pin] || !(await this.db.findOne("skus", { organizationId, internalSku })))
      throw new BadRequestException("Select a registered SKU and valid Indian PIN.");
    const simulator = this.modules.get(SimulatorService, { strict: false });
    const merge = (a: string[] = [], ...values: string[]) => [...new Set([...a, ...values])];
    for (const platform of new Set(cmd.platforms)) {
      const pinCode = cmd.pin;
      const current = await this.db.findOne("pinCodeMonitors", {
        organizationId,
        internalSku,
        platform,
        pinCode,
      });
      if (current?.enabled) continue;
      if (current)
        throw new ConflictException("Enable the existing PIN monitor in Availability first.");
      const monitor = UpsertPinCodeMonitorSchema.safeParse({
        internalSku,
        platform,
        pinCode,
        city: cmd.city,
      });
      if (!monitor.success) throw new BadRequestException("Check the monitor details.");
      await simulator.upsertPinCodeMonitor(user, monitor.data);
    }
    for (const keyword of new Set(cmd.keywords)) {
      const previous = await this.db.findOne("growthKeywords", {
        organizationId,
        normalizedKeyword: normalizeKeywordKey(keyword),
      });
      const dto = KeywordWatchlistUpsertSchema.safeParse({
        keyword,
        niche: cmd.category,
        targetPlatforms: merge(previous?.targetPlatforms, ...cmd.platforms),
        targetCities: merge(previous?.targetCities, normalizeCityName(cmd.city)),
        targetPinCodes: merge(previous?.targetPinCodes, cmd.pin),
        heroSkus: merge(previous?.heroSkus, internalSku),
        competitorBrands: merge(previous?.competitorBrands, ...cmd.competitors),
        fold1Cutoff: previous?.fold1Cutoff,
        rankDropThreshold: previous?.rankDropThreshold,
        estimatedDailyOrdersAtRank1: previous?.estimatedDailyOrdersAtRank1,
        heroUnitPriceInr: (previous?.heroUnitPricePaisa ?? 0) / 100,
      });
      if (!dto.success)
        throw new BadRequestException("Check keyword and watchlist limits for " + keyword);
      await this.upsertKeyword(user, dto.data);
    }
  }

  async saveDesk(user: User, cmd: Command) {
    return this.db.runTransaction(async () => {
      if (this.db.driverInfo.activeDriver === "mongodb" && !this.db.driverInfo.transactionsEnabled)
        throw new ConflictException("Workspace edits require a transactional database.");
      await this.db.lockAudit(user.activeOrganizationId);
      const { org, organizationId } = await this.resolveOrgBrand(user);
      const access = permissions(org, user);
      const id =
        cmd.kind === "task"
          ? cmd.key
          : cmd.kind === "view"
            ? hash(organizationId, user.id, "view", cmd.label.toLowerCase())
            : cmd.kind === "forget"
              ? cmd.id
              : hash(organizationId, "profile");
      const f = { organizationId, id };
      const previous = await this.db.findOne("growthDesk", f);
      if (cmd.kind === "forget") {
        if (previous?.payload.kind !== "view" || previous.payload.user !== user.id)
          throw new NotFoundException("View not found.");
        await this.db.deleteMany("growthDesk", f);
        return { ok: true };
      }
      const revision = previous?.revision ?? 0;
      let payload: DeskRecord["payload"];
      if (cmd.kind === "view") {
        bounds(cmd);
        if (
          !previous &&
          (await this.db.findMany("growthDesk", { organizationId })).filter(
            (r) => r.payload.kind === "view" && r.payload.user === user.id,
          ).length >= 10
        )
          throw new BadRequestException("Remove a saved view first (maximum 10).");
        payload = { kind: "view", user: user.id, config: cmd };
      } else {
        if (!access.manage || (cmd.kind === "profile" && !access.setup))
          throw new ForbiddenException("Workspace editing is unavailable.");
        if (cmd.revision !== revision)
          throw new ConflictException("Updated elsewhere. Refresh and try again.");
        if (cmd.kind === "profile") {
          await this.configureBrand(user, organizationId, cmd);
          payload = { kind: "profile", config: cmd };
        } else {
          const { tasks, members, today } = await commandData(this.db, org, user);
          const item = tasks.find((t) => t.key === id);
          if (!item) throw new NotFoundException("Action no longer available.");
          const closed = ["Dismissed", "Resolved"].includes(item.status);
          if (closed !== (cmd.action === "Reopen"))
            throw new ConflictException("Check the current action status.");
          if (cmd.action === "Assign") {
            const member = members.find((m) => m.id === cmd.owner);
            if (
              !member ||
              !cmd.due ||
              cmd.due < today ||
              (item.area === "Finance" && member.role === "ops")
            )
              throw new BadRequestException("Choose an eligible owner and a deadline from today.");
          } else {
            cmd.owner = item.owner;
            cmd.due = item.due;
          }
          if (cmd.action === "Snooze" && (!cmd.until || cmd.until <= today || item.overdue))
            throw new BadRequestException("Choose a future date. Reassign overdue work first.");
          if (["Dismiss", "Resolve"].includes(cmd.action) && !cmd.note)
            throw new BadRequestException("Add a reason.");
          if (cmd.action === "Resolve" && !cmd.evidence)
            throw new BadRequestException("Add an evidence reference.");
          const { key, area, platform, title, detail, href, impact, basis, urgent, asOf } = item;
          // Append to the stored history. The actor may see a redacted projection.
          const history = previous?.payload.kind === "task" ? previous.payload.changes : [];
          const baseline = history.length ? history[0].baseline : impact;
          if (
            cmd.after !== undefined &&
            (cmd.action !== "Resolve" || impact === null || baseline === null)
          )
            throw new BadRequestException("A measured outcome requires a visible baseline.");
          const after = cmd.action === "Resolve" ? cmd.after : undefined;
          const change = {
            ...cmd,
            until: cmd.action === "Snooze" ? cmd.until : undefined,
            after,
            actor: user.id,
            at: new Date().toISOString(),
            baseline,
            delta: after !== undefined && baseline !== null ? baseline - after : null,
          };
          payload = {
            kind: "task",
            issue: { key, area, platform, title, detail, href, impact, basis, urgent, asOf },
            changes: [...history, change],
          };
        }
      }
      const record = { ...f, payload, revision: revision + 1 };
      if (!previous) await this.db.insertOne("growthDesk", record);
      else if (!(await this.db.updateOne("growthDesk", { ...f, revision }, record)))
        throw new ConflictException("Refresh before editing.");
      return { ok: true, id, revision: record.revision };
    });
  }

  async overview(user: User) {
    return this.db.readSnapshot(async () => {
      const { org } = await this.resolveOrgBrand(user);
      const policy = org.accessRules?.find((r) => r.userId === user.id);
      return growthOverview(
        this.db,
        org,
        resolveEffectiveRole(user, org),
        !policy ||
          ["connectors/marketplace", "connectors", "operations", "skus", "growth/ads"].every((k) =>
            policy.read.includes(k),
          ),
      );
    });
  }

  async listKeywords(user: User) {
    const { organizationId } = await this.resolveOrgBrand(user);
    const items = await this.db.findMany(
      "growthKeywords",
      { organizationId },
      { sort: { updatedAt: -1 } },
    );
    return { ok: true, keywords: items };
  }

  async upsertKeyword(user: User, dto: KeywordWatchlistUpsertDto) {
    const { organizationId } = await this.resolveOrgBrand(user);
    const normalizedKeyword = normalizeKeywordKey(dto.keyword);
    const nowIso = new Date().toISOString();
    const existing = await this.db.findOne("growthKeywords", {
      organizationId,
      normalizedKeyword,
    });

    const record: GrowthKeywordWatchlistRecord = {
      id: existing?.id ?? `gkw_${randomUUID().slice(0, 12)}`,
      organizationId,
      keyword: dto.keyword.trim(),
      normalizedKeyword,
      niche: dto.niche,
      targetPlatforms: [...new Set(dto.targetPlatforms)],
      targetCities: [...new Set(dto.targetCities.map(normalizeCityName))],
      targetPinCodes: [...new Set(dto.targetPinCodes)],
      heroSkus: [...new Set(dto.heroSkus.map((s) => s.trim().toUpperCase()))],
      competitorBrands: [...new Set(dto.competitorBrands.map((b) => b.trim()))],
      fold1Cutoff: dto.fold1Cutoff,
      rankDropThreshold: dto.rankDropThreshold,
      estimatedDailyOrdersAtRank1: dto.estimatedDailyOrdersAtRank1,
      heroUnitPricePaisa: paisa(dto.heroUnitPriceInr),
      active: true,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    if (existing) {
      await this.db.updateOne("growthKeywords", { id: existing.id, organizationId }, record);
    } else {
      await this.db.insertOne("growthKeywords", record);
    }
    return { ok: true, keyword: record };
  }

  async deleteKeyword(user: User, id: string) {
    const { organizationId } = await this.resolveOrgBrand(user);
    const deletedCount = await this.db.deleteMany("growthKeywords", { id, organizationId });
    if (deletedCount === 0) throw new NotFoundException("Tracked keyword not found.");
    return { ok: true, deletedId: id };
  }

  private async persistBatch(organizationId: string, batch: NormalizedGrowthBatch) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(organizationId.split(":growth-sandbox")[0]);
      const [existingRank, existingPrice] = await Promise.all([
        this.db.findMany("growthRankObservations", { organizationId }),
        this.db.findMany("growthPriceObservations", { organizationId }),
      ]);
      const rankHashes = new Set(existingRank.map((r) => r.dedupHash));
      const priceHashes = new Map(existingPrice.map((p) => [p.dedupHash, p]));

      const newRanks = [];
      let skippedDuplicateRankCount = 0;
      for (const r of batch.rankObservations) {
        if (rankHashes.has(r.dedupHash)) {
          skippedDuplicateRankCount += 1;
          continue;
        }
        rankHashes.add(r.dedupHash);
        newRanks.push(r);
      }
      if (newRanks.length > 0) {
        await this.db.insertMany("growthRankObservations", newRanks);
      }
      const insertedRankCount = newRanks.length;

      const newPrices = [];
      let skippedDuplicatePriceCount = 0;
      for (const p of batch.priceObservations) {
        const previous = priceHashes.get(p.dedupHash);
        if (previous) {
          if (
            previous.packSizeValue !== p.packSizeValue ||
            previous.packSizeUnit !== p.packSizeUnit ||
            previous.isOwnBrand !== p.isOwnBrand ||
            previous.matchedOwnSku !== p.matchedOwnSku ||
            previous.promoTag !== p.promoTag ||
            previous.inStock !== p.inStock
          )
            throw new BadRequestException(
              "Conflicting price details for " +
                p.skuCode +
                " at " +
                p.observedAt +
                ". Check the source capture.",
            );
          skippedDuplicatePriceCount += 1;
          continue;
        }
        priceHashes.set(p.dedupHash, p);
        newPrices.push(p);
      }
      if (newPrices.length > 0) {
        await this.db.insertMany("growthPriceObservations", newPrices);
      }
      const insertedPriceCount = newPrices.length;

      if (batch.suggestedKeywords?.length) {
        const nowIso = new Date().toISOString();
        for (const kw of batch.suggestedKeywords) {
          const normalizedKeyword = normalizeKeywordKey(kw.keyword);
          const found = await this.db.findOne("growthKeywords", {
            organizationId,
            normalizedKeyword,
          });
          if (!found) {
            await this.db.insertOne("growthKeywords", {
              id: `gkw_${randomUUID().slice(0, 12)}`,
              organizationId,
              keyword: kw.keyword,
              normalizedKeyword,
              niche: kw.niche,
              targetPlatforms: ["Blinkit", "Zepto", "Instamart", "BigBasket", "Minutes"],
              targetCities: kw.targetCities,
              targetPinCodes: kw.targetPinCodes,
              heroSkus: kw.heroSkus,
              competitorBrands: kw.competitorBrands,
              fold1Cutoff: 6,
              rankDropThreshold: 3,
              estimatedDailyOrdersAtRank1: 28,
              heroUnitPricePaisa: kw.heroUnitPricePaisa,
              active: true,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        }
      }

      return {
        ok: true,
        provider: batch.provider,
        batchRef: batch.batchRef,
        insertedRankCount,
        skippedDuplicateRankCount,
        insertedPriceCount,
        skippedDuplicatePriceCount,
      };
    });
  }

  async ingestPortalUpload(
    user: User,
    fileName: string,
    buffer: Buffer,
    ownBrandOverride?: string,
  ) {
    const { organizationId, ownBrandName } = await this.resolveOrgBrand(user);
    const batch = await this.sellerUploadProvider.normalize(
      organizationId,
      ownBrandOverride?.trim() || ownBrandName,
      { fileName, buffer },
    );
    return this.persistBatch(organizationId, batch);
  }

  async ingestEmailFeed(user: User, dto: InboundEmailFeedDto) {
    const { organizationId, ownBrandName } = await this.resolveOrgBrand(user);
    const batch = await this.emailFeedProvider.normalize(organizationId, ownBrandName, dto);
    return this.persistBatch(organizationId, batch);
  }

  async ingestPartnerFeed(user: User, dto: PartnerFeedSyncDto) {
    const { organizationId, ownBrandName } = await this.resolveOrgBrand(user);
    const batch = await this.partnerWebhookProvider.normalize(organizationId, ownBrandName, dto);
    return this.persistBatch(organizationId, batch);
  }

  async seedNicheDemo(user: User, dto: DemoSeedDto) {
    const { organizationId, ownBrandName, org } = await this.resolveOrgBrand(user);
    requireGrowthSandbox(org);
    const batch = await this.nicheDemoProvider.normalize(organizationId, ownBrandName, dto);
    return this.persistBatch(organizationId, batch);
  }

  private async shelfData(user: User, filters?: ShelfFilters) {
    const { organizationId, ownBrandName } = await this.resolveOrgBrand(user);
    const watchlist = await this.db.findMany("growthKeywords", { organizationId });
    const observations = await this.db.findMany("growthRankObservations", { organizationId });
    const states = await this.db.findMany("collectionStates", { organizationId });
    const freshness = Object.fromEntries(states.map((s) => [s.platform, s.payload.rules?.rank]));
    return {
      organizationId,
      ownBrandName,
      watchlist,
      dashboard: computeSearchRankDashboard({
        ownBrandName,
        watchlist,
        observations,
        filters,
        freshness,
      }),
    };
  }

  async getSearchRankDashboard(user: User, filters?: ShelfFilters) {
    return this.db.readSnapshot(async () => {
      const { organizationId, ownBrandName, watchlist, dashboard } = await this.shelfData(
        user,
        filters,
      );
      const scopes = new Set(dashboard.rankCells.map((c) => c.scope));
      const actions = (await this.db.findMany("growthShelfActions", { organizationId }))
        .filter((a) => scopes.has(a.scope))
        .sort((a, b) => b.payload.created.at.localeCompare(a.payload.created.at))
        .map(({ id, scope, revision, payload }) => ({ id, scope, revision, ...payload }));
      return { ok: true, ownBrandName, watchlist, actions, ...dashboard };
    });
  }

  async changeShelfAction(user: User, cmd: ShelfCommand) {
    const driver = this.db.driverInfo;
    if (driver.activeDriver === "mongodb" && !driver.transactionsEnabled)
      throw new BadRequestException("Shelf actions require MongoDB transactions.");
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId!);
      const { organizationId, dashboard } = await this.shelfData(user);
      const { id, revision, payload } = await saveShelfAction(
        this.db,
        organizationId,
        user.id,
        cmd,
        dashboard.rankCells,
      );
      return { ok: true, id, revision, status: payload.status };
    });
  }

  private async pricingData(user: User, filters?: PriceFilters) {
    const { organizationId, ownBrandName } = await this.resolveOrgBrand(user);
    const observations = await this.db.findMany("growthPriceObservations", { organizationId });
    const states = await this.db.findMany("collectionStates", { organizationId });
    const events = await this.db.findMany("growthPriceEvents", { organizationId });
    const freshness = Object.fromEntries(states.map((s) => [s.platform, s.payload.rules.price]));
    const dashboard = computePricingDashboard({ observations, events, freshness, filters });
    return { organizationId, ownBrandName, dashboard };
  }

  async getPricingDashboard(user: User, filters?: PriceFilters) {
    return this.db.readSnapshot(async () => {
      const { ownBrandName, dashboard } = await this.pricingData(user, filters);
      return { ok: true, ownBrandName, ...dashboard };
    });
  }

  async priceCommand(user: User, cmd: PriceCommand) {
    const driver = this.db.driverInfo;
    if (
      cmd.action !== "preview" &&
      driver.activeDriver === "mongodb" &&
      !driver.transactionsEnabled
    )
      throw new BadRequestException("Saving pricing changes requires MongoDB transactions.");
    const execute = async () => {
      if (cmd.action !== "preview") await this.db.lockFinance(user.activeOrganizationId!);
      const filters =
        cmd.action === "plan" || cmd.action === "preview"
          ? { maxAuthorizedDiscountPct: cmd.cap }
          : undefined;
      const { organizationId, dashboard } = await this.pricingData(user, filters);
      return savePriceCommand(this.db, organizationId, user.id, cmd, dashboard);
    };
    return cmd.action === "preview"
      ? this.db.readSnapshot(execute)
      : this.db.runTransaction(execute);
  }

  /**
   * Read-only competitive shelf snapshot consumed by GrowthAdsService to correlate
   * ad performance with organic rank slips and competitor sponsored bidding pressure.
   */
  async getKeywordCompetitiveSignals(user: User) {
    const { ownBrandName, watchlist, dashboard: rankDash } = await this.shelfData(user);
    // Campaigns are city-wide. A single PIN cannot establish an uncontested
    // city ranking when other observed PINs disagree.
    const signals = rankDash.rankCells
      .filter((cell) => cell.score !== null)
      .map((cell) => {
        return {
          platform: cell.platform,
          city: cell.city,
          keyword: cell.keyword,
          normalizedKeyword: cell.normalizedKeyword,
          skuCode: cell.skuCode,
          organicRank: cell.organicRank,
          sponsoredRank: cell.sponsoredRank,
          inFold1: cell.inFold1,
          delta7d: cell.delta7d,
          rankDropTriggered: cell.rankDropTriggered,
          competitorSponsoredCount: cell.sponsoredRivals,
        };
      });

    return {
      ok: true,
      ownBrandName,
      heroKeywords: new Set(watchlist.map((w) => w.normalizedKeyword)),
      signals,
    };
  }

  async exportCsv(
    user: User,
    type: "search-rank" | "pricing",
    filters?: ShelfFilters & PriceFilters,
  ): Promise<{ fileName: string; csv: string }> {
    if (type === "pricing") {
      const dash = await this.getPricingDashboard(user, filters);
      return {
        fileName: "PulseShelf_Competitor_Price_Parity.csv",
        csv: buildPricingCsv(dash.parityMatrix),
      };
    }
    const dash = await this.getSearchRankDashboard(user, filters);
    return {
      fileName: "PulseShelf_Share_Of_Shelf_Ranks.csv",
      csv: buildSearchRankCsv(dash.rankCells),
    };
  }
}

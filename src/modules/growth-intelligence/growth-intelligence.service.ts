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

  constructor(private readonly db: DatabaseService) {}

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

  async overview(user: User) {
    return this.db.readSnapshot(async () => {
      const { org } = await this.resolveOrgBrand(user);
      return growthOverview(this.db, org, resolveEffectiveRole(user, org));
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
      const priceHashes = new Set(existingPrice.map((p) => p.dedupHash));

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
        if (priceHashes.has(p.dedupHash)) {
          skippedDuplicatePriceCount += 1;
          continue;
        }
        priceHashes.add(p.dedupHash);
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

  async getSearchRankDashboard(
    user: User,
    filters?: { platform?: string; city?: string; keyword?: string },
  ) {
    const { organizationId, ownBrandName } = await this.resolveOrgBrand(user);
    const [watchlist, observations] = await Promise.all([
      this.db.findMany("growthKeywords", { organizationId }),
      this.db.findMany("growthRankObservations", { organizationId }),
    ]);
    return {
      ok: true,
      ownBrandName,
      watchlist,
      ...computeSearchRankDashboard({ ownBrandName, watchlist, observations, filters }),
    };
  }

  async getPricingDashboard(
    user: User,
    filters?: {
      platform?: string;
      city?: string;
      sku?: string;
      undercutThresholdPct?: number;
      maxAuthorizedDiscountPct?: number;
      dispersionThresholdPct?: number;
    },
  ) {
    const { organizationId, ownBrandName } = await this.resolveOrgBrand(user);
    const observations = await this.db.findMany("growthPriceObservations", { organizationId });
    return {
      ok: true,
      ownBrandName,
      ...computePricingDashboard({ observations, filters }),
    };
  }

  /**
   * Read-only competitive shelf snapshot consumed by GrowthAdsService to correlate
   * ad performance with organic rank slips and competitor sponsored bidding pressure.
   */
  async getKeywordCompetitiveSignals(user: User) {
    const { organizationId, ownBrandName } = await this.resolveOrgBrand(user);
    const [watchlist, observations] = await Promise.all([
      this.db.findMany("growthKeywords", { organizationId }),
      this.db.findMany("growthRankObservations", { organizationId }),
    ]);
    const rankDash = computeSearchRankDashboard({ ownBrandName, watchlist, observations });

    const groups = new Map<string, typeof observations>();
    for (const o of observations) {
      const k = `${o.platform}|${o.city.toLowerCase()}|${o.normalizedKeyword}`;
      const list = groups.get(k);
      if (list) list.push(o);
      else groups.set(k, [o]);
    }

    const signals = rankDash.rankCells.map((cell) => {
      const key = `${cell.platform}|${cell.city.toLowerCase()}|${cell.normalizedKeyword}`;
      const rows = groups.get(key) ?? [];
      const latestDay = cell.observedAt.slice(0, 10);
      const dayRows = rows.filter((r) => r.observedAt.slice(0, 10) === latestDay);
      const competitorSponsoredBrands = new Set(
        dayRows
          .filter(
            (r) =>
              !r.isOwnBrand &&
              (r.slotType === "SPONSORED" || (r.sponsoredRank !== null && r.sponsoredRank <= 5)) &&
              r.slotPosition <= 6,
          )
          .map((r) => r.brandName.toLowerCase()),
      );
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
        competitorSponsoredCount: competitorSponsoredBrands.size,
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
    filters?: { platform?: string; city?: string; keyword?: string; sku?: string },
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

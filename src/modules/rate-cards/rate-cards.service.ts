import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomToken } from "../../common/utils/crypto.util";
import {
  buildStarterRateCards,
  DatabaseService,
} from "../../database/database.service";
import type { QCommPlatform, RateCard, User } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import type { CreateRateCardDto, UpdateRateCardDto } from "./dto/rate-cards.dto";

@Injectable()
export class RateCardsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService
  ) {}

  describeSupplyTaxType(card: Pick<RateCard, "brandStateGstin" | "platformStateGstin">) {
    const b = card.brandStateGstin?.trim().slice(0, 2);
    const p = card.platformStateGstin?.trim().slice(0, 2);
    if (!b || !p) return { supplyType: "UNSPECIFIED" as const, isInterState: null };
    const isInterState = b !== p;
    return {
      supplyType: isInterState ? ("INTER_STATE_IGST" as const) : ("INTRA_STATE_CGST_SGST" as const),
      isInterState,
      brandStateCode: b,
      platformStateCode: p,
    };
  }

  async list(user: User) {
    const cards = await this.db.findMany(
      "rateCards",
      { organizationId: user.activeOrganizationId },
      { sort: { platform: 1, categoryOrSku: 1 } }
    );
    return {
      ok: true,
      rateCards: cards.map((c) => ({
        ...c,
        taxRule: this.describeSupplyTaxType(c),
      })),
    };
  }

  private normalizeDateBound(raw?: string | null): string | null {
    if (!raw) return null;
    const trimmed = raw.trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      throw new BadRequestException(
        `Invalid ISO date "${raw}". Expected YYYY-MM-DD.`
      );
    }
    return trimmed;
  }

  private assertNoOverlap(
    existingCards: RateCard[],
    candidate: {
      id?: string;
      platform: QCommPlatform;
      categoryOrSku: string;
      effectiveFrom: string;
      effectiveTo: string | null;
    }
  ) {
    if (candidate.effectiveTo && candidate.effectiveTo < candidate.effectiveFrom) {
      throw new BadRequestException(
        `effectiveTo (${candidate.effectiveTo}) must be on or after effectiveFrom (${candidate.effectiveFrom}).`
      );
    }
    const candEnd = candidate.effectiveTo ?? "9999-12-31";
    for (const c of existingCards) {
      if (candidate.id && c.id === candidate.id) continue;
      if (
        c.platform !== candidate.platform ||
        c.categoryOrSku.toUpperCase() !== candidate.categoryOrSku.toUpperCase()
      ) {
        continue;
      }
      const existingStart = (c.effectiveFrom || "1970-01-01").slice(0, 10);
      const existingEnd = (c.effectiveTo ?? "9999-12-31").slice(0, 10);
      if (candidate.effectiveFrom <= existingEnd && existingStart <= candEnd) {
        throw new BadRequestException(
          `Overlapping effective date range for ${candidate.platform} · ${candidate.categoryOrSku}: [${candidate.effectiveFrom}..${candidate.effectiveTo ?? "open"}] overlaps existing slab [${existingStart}..${c.effectiveTo ?? "open"}].`
        );
      }
    }
  }

  async create(user: User, dto: CreateRateCardDto) {
    const orgId = user.activeOrganizationId;
    const categoryOrSku = dto.categoryOrSku.trim().toUpperCase() || "DEFAULT";
    const now = new Date().toISOString();
    const effectiveFrom =
      this.normalizeDateBound(dto.effectiveFrom) ?? now.slice(0, 10);
    const effectiveTo = this.normalizeDateBound(dto.effectiveTo ?? null);

    const existingCards = await this.db.findMany("rateCards", {
      organizationId: orgId,
      platform: dto.platform,
    });
    this.assertNoOverlap(existingCards, {
      platform: dto.platform,
      categoryOrSku,
      effectiveFrom,
      effectiveTo,
    });

    const card: RateCard = {
      id: `rc_${randomToken(6)}`,
      organizationId: orgId,
      platform: dto.platform,
      categoryOrSku,
      commissionPct: dto.commissionPct,
      handlingFeePerUnitInr: dto.handlingFeePerUnitInr ?? 0,
      creditDays: dto.creditDays ?? 15,
      fillRateSlaPct: dto.fillRateSlaPct ?? 90,
      dispatchSlaHours: dto.dispatchSlaHours ?? 48,
      disputeWindowDays: dto.disputeWindowDays ?? 15,
      damageExpiryCapPct: dto.damageExpiryCapPct ?? 2,
      minShelfLifePct: dto.minShelfLifePct ?? 65,
      ...(dto.brandStateGstin ? { brandStateGstin: dto.brandStateGstin } : {}),
      ...(dto.platformStateGstin ? { platformStateGstin: dto.platformStateGstin } : {}),
      effectiveFrom,
      effectiveTo,
      createdAt: now,
      updatedAt: now,
    };

    await this.db.insertOne("rateCards", card);
    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "RATE_CARD_CREATED",
      resourceType: "rate_card",
      resourceId: card.id,
      details: {
        platform: card.platform,
        categoryOrSku: card.categoryOrSku,
        commissionPct: card.commissionPct,
      },
    });

    return { ok: true, rateCard: { ...card, taxRule: this.describeSupplyTaxType(card) } };
  }

  async update(user: User, id: string, dto: UpdateRateCardDto) {
    const current = await this.db.findOne("rateCards", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (!current) throw new NotFoundException("Rate card not found.");

    const patch: Partial<RateCard> = {
      updatedAt: new Date().toISOString(),
    };
    if (dto.platform !== undefined) patch.platform = dto.platform;
    if (dto.categoryOrSku !== undefined) {
      patch.categoryOrSku = dto.categoryOrSku.trim().toUpperCase() || "DEFAULT";
    }
    if (dto.commissionPct !== undefined) patch.commissionPct = dto.commissionPct;
    if (dto.handlingFeePerUnitInr !== undefined) {
      patch.handlingFeePerUnitInr = dto.handlingFeePerUnitInr;
    }
    if (dto.creditDays !== undefined) patch.creditDays = dto.creditDays;
    if (dto.fillRateSlaPct !== undefined) patch.fillRateSlaPct = dto.fillRateSlaPct;
    if (dto.dispatchSlaHours !== undefined) patch.dispatchSlaHours = dto.dispatchSlaHours;
    if (dto.disputeWindowDays !== undefined) patch.disputeWindowDays = dto.disputeWindowDays;
    if (dto.damageExpiryCapPct !== undefined) patch.damageExpiryCapPct = dto.damageExpiryCapPct;
    if (dto.minShelfLifePct !== undefined) patch.minShelfLifePct = dto.minShelfLifePct;
    if (dto.brandStateGstin !== undefined) {
      patch.brandStateGstin = dto.brandStateGstin || undefined;
    }
    if (dto.platformStateGstin !== undefined) {
      patch.platformStateGstin = dto.platformStateGstin || undefined;
    }
    if (dto.effectiveFrom !== undefined) {
      patch.effectiveFrom =
        this.normalizeDateBound(dto.effectiveFrom) ?? current.effectiveFrom;
    }
    if (dto.effectiveTo !== undefined) {
      patch.effectiveTo = this.normalizeDateBound(dto.effectiveTo);
    }

    const nextPlatform = patch.platform ?? current.platform;
    const nextCat = patch.categoryOrSku ?? current.categoryOrSku;
    const nextFrom = patch.effectiveFrom ?? current.effectiveFrom;
    const nextTo =
      patch.effectiveTo !== undefined ? patch.effectiveTo : current.effectiveTo ?? null;

    const siblingCards = await this.db.findMany("rateCards", {
      organizationId: user.activeOrganizationId,
      platform: nextPlatform,
    });
    this.assertNoOverlap(siblingCards, {
      id,
      platform: nextPlatform,
      categoryOrSku: nextCat,
      effectiveFrom: nextFrom,
      effectiveTo: nextTo,
    });

    const updated = await this.db.updateOne(
      "rateCards",
      { id, organizationId: user.activeOrganizationId },
      patch
    );
    if (!updated) throw new NotFoundException("Rate card not found.");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "RATE_CARD_UPDATED",
      resourceType: "rate_card",
      resourceId: id,
      details: {
        platform: updated.platform,
        commissionPct: updated.commissionPct,
      },
    });

    return {
      ok: true,
      rateCard: { ...updated, taxRule: this.describeSupplyTaxType(updated) },
    };
  }

  async remove(user: User, id: string) {
    const deleted = await this.db.deleteMany("rateCards", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (deleted === 0) throw new NotFoundException("Rate card not found.");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "RATE_CARD_DELETED",
      resourceType: "rate_card",
      resourceId: id,
    });

    return { ok: true };
  }

  async seedDefaults(user: User) {
    const orgId = user.activeOrganizationId;
    const existing = await this.db.findMany("rateCards", { organizationId: orgId });
    const existingKeys = new Set(
      existing.map((c) => `${c.platform}:${c.categoryOrSku}`)
    );

    const defaults = buildStarterRateCards(orgId).map((c) => ({
      ...c,
      id: `rc_${randomToken(6)}`,
    }));

    const toInsert = defaults.filter(
      (c) => !existingKeys.has(`${c.platform}:${c.categoryOrSku}`)
    );

    if (toInsert.length > 0) {
      await this.db.insertMany("rateCards", toInsert);
      await this.audit.record({
        organizationId: orgId,
        actor: user,
        action: "RATE_CARD_CREATED",
        resourceType: "rate_card",
        details: { seededCount: toInsert.length },
      });
    }

    return this.list(user);
  }

  private pickEffectiveSlab(
    cards: RateCard[],
    platform: QCommPlatform,
    skuOrCategory?: string,
    transactionDate?: string
  ): RateCard | null {
    const platCards = cards.filter((c) => c.platform === platform);
    if (platCards.length === 0) return null;

    const txDate = transactionDate ? transactionDate.slice(0, 10) : null;
    const filterByDate = (list: RateCard[]) => {
      if (!txDate) return list;
      const inRange = list.filter((c) => {
        const start = (c.effectiveFrom || "1970-01-01").slice(0, 10);
        const end = (c.effectiveTo ?? "9999-12-31").slice(0, 10);
        return txDate >= start && txDate <= end;
      });
      return inRange.length > 0 ? inRange : list;
    };

    const sortLatest = (list: RateCard[]) =>
      list
        .slice()
        .sort((a, b) => (b.effectiveFrom || "").localeCompare(a.effectiveFrom || ""));

    if (skuOrCategory) {
      const skuCards = platCards.filter(
        (c) => c.categoryOrSku.toUpperCase() === skuOrCategory.toUpperCase()
      );
      if (skuCards.length > 0) {
        return sortLatest(filterByDate(skuCards))[0] ?? null;
      }
    }

    const defaultCards = platCards.filter((c) => c.categoryOrSku === "DEFAULT");
    if (defaultCards.length > 0) {
      return sortLatest(filterByDate(defaultCards))[0] ?? null;
    }

    return sortLatest(filterByDate(platCards))[0] ?? null;
  }

  async resolveEffectiveRateCard(params: {
    organizationId: string;
    platform: QCommPlatform;
    skuOrCategory?: string;
    transactionDate?: string;
  }): Promise<RateCard | null> {
    const cards = await this.db.findMany("rateCards", {
      organizationId: params.organizationId,
      platform: params.platform,
    });
    return this.pickEffectiveSlab(
      cards,
      params.platform,
      params.skuOrCategory,
      params.transactionDate
    );
  }

  async resolveForPlatform(
    organizationId: string,
    platform: QCommPlatform,
    internalSku?: string,
    transactionDate?: string
  ): Promise<RateCard | null> {
    return this.resolveEffectiveRateCard({
      organizationId,
      platform,
      skuOrCategory: internalSku,
      transactionDate,
    });
  }

  async auditDrift(user: User) {
    const orgId = user.activeOrganizationId;
    const [payouts, cards, skus] = await Promise.all([
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
    ]);

    const skuByCode = new Map(skus.map((s) => [s.internalSku.toUpperCase(), s]));

    const driftRows = payouts
      .filter((p) => p.grossSalesInr > 0)
      .map((p) => {
        const card = this.pickEffectiveSlab(
          cards,
          p.platform,
          p.internalSku,
          p.payoutDate
        );
        const sku = skuByCode.get(p.internalSku.toUpperCase());
        const actualCommissionPct = Number(
          ((p.commissionInr / p.grossSalesInr) * 100).toFixed(2)
        );
        const contractedCommissionPct = card?.commissionPct ?? null;
        const expectedCommissionInr =
          contractedCommissionPct !== null
            ? Math.round(p.grossSalesInr * (contractedCommissionPct / 100))
            : null;
        const overchargeInr =
          expectedCommissionInr !== null
            ? Math.max(0, p.commissionInr - expectedCommissionInr)
            : 0;
        const driftPct =
          contractedCommissionPct !== null
            ? Number((actualCommissionPct - contractedCommissionPct).toFixed(2))
            : 0;

        let driftStatus:
          | "COMMISSION_CREEP"
          | "WITHIN_CONTRACT"
          | "FAVORABLE_RATE"
          | "NO_RATE_CARD" = "WITHIN_CONTRACT";

        if (!card) {
          driftStatus = "NO_RATE_CARD";
        } else if (driftPct > 0.5 && overchargeInr > 50) {
          driftStatus = "COMMISSION_CREEP";
        } else if (driftPct < -0.5) {
          driftStatus = "FAVORABLE_RATE";
        }

        return {
          payoutId: p.id,
          poNumber: p.poNumber,
          platform: p.platform,
          internalSku: p.internalSku,
          skuTitle: sku?.title ?? p.internalSku,
          payoutDate: p.payoutDate,
          grossSalesInr: p.grossSalesInr,
          actualCommissionInr: p.commissionInr,
          actualCommissionPct,
          contractedCommissionPct,
          expectedCommissionInr,
          overchargeInr,
          driftPct,
          driftStatus,
          taxRule: card ? this.describeSupplyTaxType(card) : null,
        };
      })
      .sort((a, b) => b.overchargeInr - a.overchargeInr);

    const creepingRows = driftRows.filter((r) => r.driftStatus === "COMMISSION_CREEP");
    const noRateCardRows = driftRows.filter((r) => r.driftStatus === "NO_RATE_CARD");
    const totalOverchargeRecoverableInr = creepingRows.reduce(
      (s, r) => s + r.overchargeInr,
      0
    );
    const totalActualCommissionInr = driftRows.reduce(
      (s, r) => s + r.actualCommissionInr,
      0
    );

    const byPlatform = (["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"] as const).map(
      (platform) => {
        const subset = driftRows.filter((r) => r.platform === platform);
        const gross = subset.reduce((s, r) => s + r.grossSalesInr, 0);
        const actualComm = subset.reduce((s, r) => s + r.actualCommissionInr, 0);
        const overcharge = subset.reduce((s, r) => s + r.overchargeInr, 0);
        return {
          platform,
          payoutCount: subset.length,
          grossSalesInr: gross,
          avgActualCommissionPct:
            gross > 0 ? Number(((actualComm / gross) * 100).toFixed(2)) : 0,
          overchargeRecoverableInr: overcharge,
          creepingCount: subset.filter((r) => r.driftStatus === "COMMISSION_CREEP").length,
        };
      }
    );

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "RATE_CARD_DRIFT_AUDITED",
      resourceType: "rate_card_audit",
      details: {
        auditedPayoutsCount: driftRows.length,
        creepingRowsCount: creepingRows.length,
        totalOverchargeRecoverableInr,
      },
    });

    return {
      ok: true,
      summary: {
        auditedPayoutsCount: driftRows.length,
        creepingRowsCount: creepingRows.length,
        noRateCardCount: noRateCardRows.length,
        totalActualCommissionInr,
        totalOverchargeRecoverableInr,
        avgDriftPct:
          creepingRows.length > 0
            ? Number(
                (
                  creepingRows.reduce((s, r) => s + r.driftPct, 0) /
                  creepingRows.length
                ).toFixed(2)
              )
            : 0,
      },
      byPlatform,
      driftRows,
    };
  }
}

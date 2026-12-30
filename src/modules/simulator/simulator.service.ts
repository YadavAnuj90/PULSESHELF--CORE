import { drawPulseShelfLogo } from "../../common/brand/logo";
import { storeKey, storeReport } from "./store-intelligence";
import { safeFetch } from "../../common/utils/ssrf-guard.util";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import {capacity} from "../billing/policy";
import {event,observation as observeStock} from "./operations";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import PDFDocument from "pdfkit";
import { randomToken } from "../../common/utils/crypto.util";
import { canRoleViewCogs, resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type {
  DarkStoreStockRecord,
  InventoryBatchRecord,
  PinCodeMonitorRecord,
  QCommPlatform,
  RateCard,
  SkuMaster,
  User,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import type {
  PollPinCodeMonitorsDto,
  SimulateAllocationDto,
  SyncDarkStoresDto,
  UpsertInventoryBatchDto,
  UpsertPinCodeMonitorDto,
  VerifyDockQcDto,
} from "./dto/simulator.dto";

const DEFAULT_MIN_SHELF_LIFE_PCT: Partial<Record<QCommPlatform, number>> = {
  Blinkit: 70,
  Zepto: 65,
  Instamart: 65,
  Minutes: 60,

};

export interface BatchHealthMetrics {
  daysRemaining: number;
  totalShelfLifeDays: number;
  remainingShelfLifePct: number;
}

@Injectable()
export class SimulatorService {
  private readonly batchLocks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly controls: PlatformControlsService,
  ) {}

  private async withBatchLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.batchLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev.then(() => next);
    this.batchLocks.set(lockKey, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.batchLocks.get(lockKey) === chained) {
        this.batchLocks.delete(lockKey);
      }
    }
  }

  private resolveMinShelfLifePct(
    platform: QCommPlatform,
    internalSku: string,
    cards: RateCard[],
  ): number {
    const skuCard = cards.find(
      (c) => c.platform === platform && c.categoryOrSku.toUpperCase() === internalSku.toUpperCase(),
    );
    const defaultCard = cards.find((c) => c.platform === platform && c.categoryOrSku === "DEFAULT");
    const value=skuCard?.minShelfLifePct??defaultCard?.minShelfLifePct??DEFAULT_MIN_SHELF_LIFE_PCT[platform];
 if(value===undefined)throw new BadRequestException("Configure a shelf-life threshold for "+platform+" before simulation.");
 return value;
 }
  private computeBatchHealth(
    batch: Pick<InventoryBatchRecord, "manufacturedDate" | "expiryDate">,
    sku: SkuMaster | undefined,
    dispatchDateMs: number,
  ): BatchHealthMetrics {
    const mfgMs = new Date(`${batch.manufacturedDate}T00:00:00Z`).getTime();
    const expMs = new Date(`${batch.expiryDate}T00:00:00Z`).getTime();
    const derivedTotalDays = Math.max(1, Math.round((expMs - mfgMs) / 86400_000));
    const totalShelfLifeDays = Math.max(1, sku?.shelfLifeDays ?? derivedTotalDays);
    const daysRemaining = Math.max(0, Math.floor((expMs - dispatchDateMs) / 86400_000));
    const remainingShelfLifePct = Math.max(
      0,
      Math.min(100, Number(((daysRemaining / totalShelfLifeDays) * 100).toFixed(1))),
    );

    return {
      daysRemaining,
      totalShelfLifeDays,
      remainingShelfLifePct,
    };
  }

  private enrichBatch(
    batch: InventoryBatchRecord,
    skus: SkuMaster[],
    cards: RateCard[],
    dispatchDateMs = Date.now(),
  ) {
    const sku = skus.find((s) => s.internalSku.toUpperCase() === batch.internalSku.toUpperCase());
    const metrics = this.computeBatchHealth(batch, sku, dispatchDateMs);
    const platforms: QCommPlatform[] = ["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"];
    const platformVerdicts = Object.fromEntries(
      platforms.map((p) => {
        if(p==="BigBasket"&&!cards.some(c=>c.platform===p&&c.minShelfLifePct!=null&&["DEFAULT",batch.internalSku.toUpperCase()].includes(c.categoryOrSku.toUpperCase())))return [p,{minRequiredPct:null,verdict:"UNCONFIGURED"}];
 const reqPct = this.resolveMinShelfLifePct(p, batch.internalSku, cards);
        return [
          p,
          {
            minRequiredPct: reqPct,
            verdict:
              metrics.remainingShelfLifePct >= reqPct
                ? ("PASS" as const)
                : ("BLOCKED_GATE_RISK" as const),
          },
        ];
      }),
    );

    return {
      ...batch,
      skuTitle: sku?.title ?? batch.internalSku,
      ...metrics,
      platformVerdicts,
    };
  }

  async getBatches(user: User) {
    const orgId = user.activeOrganizationId;
    const [batches, skus, cards, movements] = await Promise.all([
      this.db.findMany("inventoryBatches", { organizationId: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
      this.db.findMany("supplyEvents", { organizationId: orgId },{sort:{sequence:1}}),
    ]);

    const locations = new Map<string,Set<string>>();
    for(const {payload} of movements)for(const {after:b} of payload.changes){
      const group=locations.get(b.lot)??new Set<string>()
      if(b.free||b.held||b.quarantine||b.damaged)group.add(b.warehouse)
      else group.delete(b.warehouse)
      locations.set(b.lot,group)
    }
    const enriched = batches
      .map((b) => ({...this.enrichBatch(b, skus, cards),managedLocations:Array.from(locations.get(b.id)??[])}))
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));

    return {
      ok: true,
      batches: enriched,
      summary: {
        totalBatches: enriched.length,
        totalUnits: enriched.reduce((s, b) => s + b.qtyAvailable, 0),
        gateRiskCount: enriched.filter(
          (b) => b.platformVerdicts.Blinkit.verdict === "BLOCKED_GATE_RISK",
        ).length,
      },
    };
  }

  private async checkManaged(organizationId:string,id:string){
    const events=await this.db.findMany("supplyEvents",{organizationId})
    if(events.some(({payload:e})=>e.changes.some(c=>c.after.lot===id)||("lot" in e.input&&e.input.lot===id)))
      throw new ConflictException("Managed batch. Use Supply desk for movements and reservations.")
  }
  async upsertBatch(user: User, dto: UpsertInventoryBatchDto) {
    const orgId = user.activeOrganizationId;
    const mfgMs = new Date(`${dto.manufacturedDate}T00:00:00Z`).getTime();
    const expMs = new Date(`${dto.expiryDate}T00:00:00Z`).getTime();
    if (!Number.isFinite(mfgMs) || !Number.isFinite(expMs) || expMs <= mfgMs) {
      throw new BadRequestException("Expiry date must be later than manufacturing date.");
    }

    const now = new Date().toISOString();
    const code = dto.internalSku.trim().toUpperCase();
    const batchNum = dto.batchNumber.trim().toUpperCase();

    const existing = await this.db.findOne("inventoryBatches", {
      organizationId: orgId,
      internalSku: code,
      batchNumber: batchNum,
    });

    const record: InventoryBatchRecord = {
      id: existing?.id ?? `lot_${randomToken(6)}`,
      organizationId: orgId,
      internalSku: code,
      batchNumber: batchNum,
      warehouseLocation: dto.warehouseLocation,
      manufacturedDate: dto.manufacturedDate,
      expiryDate: dto.expiryDate,
      qtyAvailable: dto.qtyAvailable,
      cartonCount: dto.cartonCount ?? 1,
      ...(dto.mrpInr !== undefined
        ? { mrpInr: dto.mrpInr }
        : existing?.mrpInr !== undefined
          ? { mrpInr: existing.mrpInr }
          : {}),
      ...(dto.ean13Verified !== undefined
        ? { ean13Verified: dto.ean13Verified }
        : existing?.ean13Verified
          ? { ean13Verified: existing.ean13Verified }
          : {}),
      ...(dto.fssaiPrinted !== undefined
        ? { fssaiPrinted: dto.fssaiPrinted }
        : existing?.fssaiPrinted
          ? { fssaiPrinted: existing.fssaiPrinted }
          : {}),
      ...(dto.mrpStickerVerified !== undefined
        ? { mrpStickerVerified: dto.mrpStickerVerified }
        : existing?.mrpStickerVerified
          ? { mrpStickerVerified: existing.mrpStickerVerified }
          : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const saved = await this.db.runTransaction(async()=>{
      await this.db.lockFinance(orgId)
      const latest=await this.db.findOne("inventoryBatches",{organizationId:orgId,internalSku:code,batchNumber:batchNum})
      if(latest?.id!==existing?.id||latest?.updatedAt!==existing?.updatedAt)throw new ConflictException("Batch changed")
      if(latest)await this.checkManaged(orgId,latest.id)
      return this.db.upsertOne(
      "inventoryBatches",
      { organizationId: orgId, internalSku: code, batchNumber: batchNum },
      record,
    );})

    const [skus, cards] = await Promise.all([
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
    ]);

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "INVENTORY_BATCH_SAVED",
      resourceType: "inventory_batch",
      resourceId: saved.id,
      details: {
        internalSku: code,
        batchNumber: batchNum,
        qtyAvailable: saved.qtyAvailable,
        expiryDate: saved.expiryDate,
      },
    });

    return {
      ok: true,
      batch: this.enrichBatch(saved, skus, cards),
    };
  }

  async deleteBatch(user: User, id: string) {
    const deleted = await this.db.runTransaction(async()=>{
      await this.db.lockFinance(user.activeOrganizationId)
      await this.checkManaged(user.activeOrganizationId,id)
      return this.db.deleteMany("inventoryBatches", {
      id,
      organizationId: user.activeOrganizationId,
    });})
    if (deleted === 0) throw new NotFoundException("Inventory batch not found.");
    return { ok: true };
  }

  async getOpenPos(user: User) {
    const orgId = user.activeOrganizationId;
    const [org, pos, skus, cards, batches] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("poRecords", { organizationId: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
      this.db.findMany("inventoryBatches", { organizationId: orgId }),
    ]);

    const effectiveRole = resolveEffectiveRole(user, org);
    const canViewCogs = canRoleViewCogs(effectiveRole, org);
    const nowMs = Date.now();

    const enriched = pos.map((po) => {
      const sku = skus.find((s) => s.internalSku === po.internalSku);
      const card =
        cards.find(
          (c) =>
            c.platform === po.platform &&
            c.categoryOrSku.toUpperCase() === po.internalSku.toUpperCase(),
        ) ?? cards.find((c) => c.platform === po.platform && c.categoryOrSku === "DEFAULT");
      const cogs = sku?.baseCogs ?? Math.round(po.unitLandingPriceInr * 0.45);
      const commissionRate = card
        ? card.commissionPct / 100
        : po.platform === "Blinkit"
          ? 0.19
          : po.platform === "Zepto"
            ? 0.18
            : 0.2;
      const handlingFee = card?.handlingFeePerUnitInr ?? 0;
      const computedNetUnitMargin = Math.round(
        po.unitLandingPriceInr * (1 - commissionRate) - handlingFee - cogs,
      );
      const penaltyCostPerShortUnitInr = Math.round(
        po.unitLandingPriceInr * (po.fillRatePenaltyPct / 100),
      );
      const priorityScore = Number(
        (
          (computedNetUnitMargin + penaltyCostPerShortUnitInr * 2) /
          Math.max(1, po.expiryDaysLeft)
        ).toFixed(1),
      );

      const minShelfLifeRequiredPct = this.resolveMinShelfLifePct(
        po.platform,
        po.internalSku,
        cards,
      );
      const skuBatches = batches.filter(
        (b) => b.internalSku.toUpperCase() === po.internalSku.toUpperCase() && b.qtyAvailable > 0,
      );
      let eligibleBatchQty = 0;
      let riskyBatchQty = 0;
      for (const b of skuBatches) {
        const health = this.computeBatchHealth(b, sku, nowMs);
        if (health.remainingShelfLifePct >= minShelfLifeRequiredPct) {
          eligibleBatchQty += b.qtyAvailable;
        } else {
          riskyBatchQty += b.qtyAvailable;
        }
      }

      return {
        ...po,
        _internalNetUnitMarginInr: computedNetUnitMargin,
        netUnitMarginInr: canViewCogs ? computedNetUnitMargin : null,
        penaltyCostPerShortUnitInr,
        priorityScore,
        minShelfLifeRequiredPct,
        hasLoggedBatches: skuBatches.length > 0,
        eligibleBatchQty,
        riskyBatchQty,
      };
    });

    const skuDemandMap: Record<
      string,
      {
        internalSku: string;
        skuTitle: string;
        totalPoQty: number;
        defaultAvailableQty: number;
        batchPassingQty: number;
        batchRiskQty: number;
      }
    > = {};
    for (const po of enriched) {
      if (!skuDemandMap[po.internalSku]) {
        const skuBatches = batches.filter(
          (b) => b.internalSku.toUpperCase() === po.internalSku.toUpperCase() && b.qtyAvailable > 0,
        );
        const sku = skus.find((s) => s.internalSku === po.internalSku);
        let passQty = 0;
        let riskQty = 0;
        for (const b of skuBatches) {
          const health = this.computeBatchHealth(b, sku, nowMs);
          if (health.remainingShelfLifePct >= 70) passQty += b.qtyAvailable;
          else riskQty += b.qtyAvailable;
        }
        skuDemandMap[po.internalSku] = {
          internalSku: po.internalSku,
          skuTitle: po.skuTitle,
          totalPoQty: 0,
          defaultAvailableQty: 0,
          batchPassingQty: passQty,
          batchRiskQty: riskQty,
        };
      }
      skuDemandMap[po.internalSku].totalPoQty += po.poQty;
      const totalLoggedForSku =
        skuDemandMap[po.internalSku].batchPassingQty + skuDemandMap[po.internalSku].batchRiskQty;
      skuDemandMap[po.internalSku].defaultAvailableQty =
        totalLoggedForSku > 0
          ? totalLoggedForSku
          : Math.round(skuDemandMap[po.internalSku].totalPoQty * 0.72);
    }

    const sorted = enriched
      .sort((a, b) => b.priorityScore - a.priorityScore)
      .map(({ _internalNetUnitMarginInr: _omit, ...rest }) => rest);

    return {
      ok: true,
      canViewCogs,
      openPos: sorted,
      skuDemand: Object.values(skuDemandMap),
      _rawMargins: new Map(enriched.map((e) => [e.id, e._internalNetUnitMarginInr])),
    };
  }

  async getPublicOpenPos(user: User) {
    const { _rawMargins: _omit, ...rest } = await this.getOpenPos(user);
    return rest;
  }

  async allocate(user: User, dto: SimulateAllocationDto) {
    const orgId = user.activeOrganizationId;
    const [{ openPos, skuDemand, canViewCogs, _rawMargins }, batches, skus, cards] =
      await Promise.all([
        this.getOpenPos(user),
        this.db.findMany("inventoryBatches", { organizationId: orgId }),
        this.db.findMany("skus", { organizationId: orgId }),
        this.db.findMany("rateCards", { organizationId: orgId }),
      ]);

    const enforceGate = dto.enforceShelfLifeGate ?? true;
    const dispatchDateMs = dto.dispatchDate
      ? new Date(`${dto.dispatchDate}T00:00:00Z`).getTime()
      : Date.now();

    const remainingBySku: Record<string, number> = {};
    for (const s of skuDemand) {
      remainingBySku[s.internalSku] =
        dto.stockBySku[s.internalSku] !== undefined
          ? dto.stockBySku[s.internalSku]
          : s.defaultAvailableQty;
    }

    // Track remaining batch quantities per lot ID across FEFO priority allocation
    const lotRemaining = new Map<string, number>();
    for (const b of batches) {
      lotRemaining.set(b.id, b.qtyAvailable);
    }

    let projectedNetMarginInr = 0;
    let penaltyAvoidedInr = 0;
    let gateBlockedUnits = 0;
    let gateBlockedPos = 0;
    let estimatedRtvSavedInr = 0;

    const allocations = openPos.map((po) => {
      const avail = remainingBySku[po.internalSku] ?? 0;
      const sku = skus.find((s) => s.internalSku === po.internalSku);
      const minRequiredPct = this.resolveMinShelfLifePct(po.platform, po.internalSku, cards);

      const skuLots = batches
        .filter(
          (b) =>
            b.internalSku.toUpperCase() === po.internalSku.toUpperCase() &&
            (lotRemaining.get(b.id) ?? 0) > 0,
        )
        .map((b) => ({
          batch: b,
          health: this.computeBatchHealth(b, sku, dispatchDateMs),
        }))
        .sort((a, b) => a.batch.expiryDate.localeCompare(b.batch.expiryDate));

      let allocatedQty = 0;
      let blockedUnitsForPo = 0;
      let gateStatus: "PASS" | "PARTIAL_RISK" | "BLOCKED_EXPIRY_GATE" | "NO_BATCH_LOGGED" =
        "NO_BATCH_LOGGED";
      let gateWarning = "";
      const matchedBatches: Array<{
        batchNumber: string;
        expiryDate: string;
        qtyFromBatch: number;
        remainingShelfLifePct: number;
        gateStatus: "PASS" | "BLOCKED_GATE_RISK";
      }> = [];

      if (skuLots.length === 0) {
        allocatedQty = Math.min(po.poQty, Math.max(0, avail));
        remainingBySku[po.internalSku] = Math.max(0, avail - allocatedQty);
        gateStatus = "NO_BATCH_LOGGED";
      } else {
        const passingLots = skuLots.filter((l) => l.health.remainingShelfLifePct >= minRequiredPct);
        const failingLots = skuLots.filter((l) => l.health.remainingShelfLifePct < minRequiredPct);

        const passingRemainingTotal = passingLots.reduce(
          (s, l) => s + (lotRemaining.get(l.batch.id) ?? 0),
          0,
        );
        const maxSafeAlloc = Math.min(po.poQty, Math.max(0, avail));

        if (enforceGate) {
          let needed = Math.min(maxSafeAlloc, passingRemainingTotal);
          for (const l of passingLots) {
            if (needed <= 0) break;
            const rem = lotRemaining.get(l.batch.id) ?? 0;
            const take = Math.min(rem, needed);
            if (take > 0) {
              lotRemaining.set(l.batch.id, rem - take);
              allocatedQty += take;
              needed -= take;
              matchedBatches.push({
                batchNumber: l.batch.batchNumber,
                expiryDate: l.batch.expiryDate,
                qtyFromBatch: take,
                remainingShelfLifePct: l.health.remainingShelfLifePct,
                gateStatus: "PASS",
              });
            }
          }
          remainingBySku[po.internalSku] = Math.max(0, avail - allocatedQty);

          const unfulfilledNeed = Math.max(0, maxSafeAlloc - allocatedQty);
          const failingPoolAvail = failingLots.reduce(
            (s, l) => s + (lotRemaining.get(l.batch.id) ?? 0),
            0,
          );
          blockedUnitsForPo = Math.min(unfulfilledNeed, failingPoolAvail);

          if (blockedUnitsForPo > 0) {
            gateBlockedUnits += blockedUnitsForPo;
            gateBlockedPos += 1;
            estimatedRtvSavedInr += Math.round(blockedUnitsForPo * po.unitLandingPriceInr);
            const worstFail = failingLots[0];
            gateStatus = allocatedQty > 0 ? "PARTIAL_RISK" : "BLOCKED_EXPIRY_GATE";
            gateWarning = `Lot ${worstFail.batch.batchNumber} (${worstFail.health.remainingShelfLifePct}% life) < ${minRequiredPct}% ${po.platform} gate; ${blockedUnitsForPo} units held to avoid gate-rejection RTV.`;
          } else {
            gateStatus = "PASS";
          }
        } else {
          // Gate disabled: allocate across both passing & failing FEFO lots (flagged)
          let needed = maxSafeAlloc;
          for (const l of skuLots) {
            if (needed <= 0) break;
            const rem = lotRemaining.get(l.batch.id) ?? 0;
            const take = Math.min(rem, needed);
            if (take > 0) {
              lotRemaining.set(l.batch.id, rem - take);
              allocatedQty += take;
              needed -= take;
              const isPass = l.health.remainingShelfLifePct >= minRequiredPct;
              if (!isPass) blockedUnitsForPo += take;
              matchedBatches.push({
                batchNumber: l.batch.batchNumber,
                expiryDate: l.batch.expiryDate,
                qtyFromBatch: take,
                remainingShelfLifePct: l.health.remainingShelfLifePct,
                gateStatus: isPass ? "PASS" : "BLOCKED_GATE_RISK",
              });
            }
          }
          remainingBySku[po.internalSku] = Math.max(0, avail - allocatedQty);
          gateStatus = blockedUnitsForPo > 0 ? "PARTIAL_RISK" : "PASS";
          if (blockedUnitsForPo > 0) {
            gateWarning = `Shelf-Life Gate OFF: ${blockedUnitsForPo} allocated units fail ${minRequiredPct}% ${po.platform} landing rule!`;
          }
        }
      }

      const fillRatePct = po.poQty > 0 ? Number(((allocatedQty / po.poQty) * 100).toFixed(1)) : 100;
      const marginInr = allocatedQty * (_rawMargins.get(po.id) ?? 0);
      const shortUnits = Math.max(0, po.poQty - allocatedQty);
      const penaltyIncurredInr = shortUnits * po.penaltyCostPerShortUnitInr;

      projectedNetMarginInr += marginInr;
      penaltyAvoidedInr += allocatedQty * po.penaltyCostPerShortUnitInr;

      return {
        poId: po.id,
        poNumber: po.poNumber,
        platform: po.platform,
        internalSku: po.internalSku,
        skuTitle: po.skuTitle,
        poQty: po.poQty,
        allocatedQty,
        shortUnits,
        fillRatePct,
        expiryDaysLeft: po.expiryDaysLeft,
        priorityScore: po.priorityScore,
        projectedMarginInr: canViewCogs ? marginInr : null,
        penaltyIncurredInr,
        minShelfLifeRequiredPct: minRequiredPct,
        gateStatus,
        gateBlockedUnits: blockedUnitsForPo,
        gateWarning: gateWarning || undefined,
        matchedBatches,
      };
    });

    return {
      ok: true,
      canViewCogs,
      summary: {
        projectedNetMarginInr: canViewCogs ? projectedNetMarginInr : null,
        penaltyAvoidedInr,
        totalOpenPos: openPos.length,
        fullyFulfilledPos: allocations.filter((a) => a.shortUnits === 0).length,
        gateBlockedPos,
        gateBlockedUnits,
        estimatedRtvSavedInr,
        enforceShelfLifeGate: enforceGate,
      },
      allocations,
    };
  }

  async buildAsnManifestPdf(user: User, poId: string) {
    const orgId = user.activeOrganizationId;
    const [org, pos, skus, cards, batches] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("poRecords", { organizationId: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
      this.db.findMany("inventoryBatches", { organizationId: orgId }),
    ]);

    const po = pos.find((p) => p.id === poId || p.poNumber === poId);
    if (!po) {
      throw new NotFoundException("Purchase Order not found for ASN generation.");
    }

    const sku = skus.find((s) => s.internalSku === po.internalSku);
    const card =
      cards.find(
        (c) =>
          c.platform === po.platform &&
          c.categoryOrSku.toUpperCase() === po.internalSku.toUpperCase(),
      ) ?? cards.find((c) => c.platform === po.platform && c.categoryOrSku === "DEFAULT");
    const minReqPct = this.resolveMinShelfLifePct(po.platform, po.internalSku, cards);
    const nowMs = Date.now();

    const matchedLots = batches
      .filter(
        (b) => b.internalSku.toUpperCase() === po.internalSku.toUpperCase() && b.qtyAvailable > 0,
      )
      .map((b) => ({
        ...b,
        health: this.computeBatchHealth(b, sku, nowMs),
      }))
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));

    const platformSkuMapping = sku?.platformMappings.find((m) => m.platform === po.platform);
    const qcReport = this.evaluatePoDockQc(po, sku, matchedLots, minReqPct);

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: "A4", margin: 44 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      doc.rect(0, 0, doc.page.width, 86).fill("#07121e");
      drawPulseShelfLogo(doc, 44, 16, 88);
      doc
        .fillColor("#4ef0b0")
        .fontSize(10)
        .font("Helvetica-Bold")
        .text("PRE-DISPATCH ADVICE & ASN MANIFEST", 142, 24);
      doc
        .fillColor("#ffffff")
        .fontSize(17)
        .text(`PO ${po.poNumber} — ${po.platform} Dark-Store ASN`, 44, 42);
      doc
        .fillColor("#94a3b8")
        .fontSize(9)
        .font("Helvetica")
        .text(`Generated ${new Date().toISOString().slice(0, 16)} UTC`, 44, 65);

      let y = 104;
      doc.fillColor("#0f172a").fontSize(10).font("Helvetica-Bold").text("CONSIGNOR (BRAND)", 44, y);
      doc.text("CONSIGNEE (Q-COMM HUB)", 310, y);

      y += 15;
      doc.font("Helvetica").fontSize(9).fillColor("#334155");
      doc.text(`${org?.name ?? "PulseShelf Brand"}`, 44, y);
      doc.text(`${po.platform} Fulfilment / Dark-Store Receiving`, 310, y);
      y += 13;
      doc.text(`Brand GSTIN: ${org?.gstin ?? card?.brandStateGstin ?? "Unregistered"}`, 44, y);
      doc.text(`Platform GSTIN: ${card?.platformStateGstin ?? "Hub GSTIN Pending"}`, 310, y);

      y += 26;
      doc
        .rect(44, y, doc.page.width - 88, 86)
        .fill("#f8fafc")
        .stroke("#cbd5e1");
      doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(9.5);
      doc.text("LINE ITEM & STATUTORY DETAILS", 54, y + 10);
      doc.font("Helvetica").fontSize(9).fillColor("#334155");
      doc.text(
        `SKU: ${po.internalSku} (${po.skuTitle}) · Platform Code: ${platformSkuMapping?.platformSkuId ?? "N/A"}`,
        54,
        y + 26,
      );
      doc.text(
        `HSN Code: ${sku?.hsnCode ?? "21069099"} · GST Slab: ${sku?.gstSlab ?? 18}% · Supply Model: ${po.supplyModel}`,
        54,
        y + 40,
      );
      doc.text(
        `PO Qty: ${po.poQty} units · Unit Price: Rs. ${po.unitLandingPriceInr} · Shelf-Life Gate Threshold: >= ${minReqPct}%`,
        54,
        y + 54,
      );
      doc.text(
        `Dock QC (${qcReport.verdict} ${qcReport.readinessScore}%): EAN-13 ${sku?.ean13Barcode ?? (qcReport.ean13Pass ? "Verified" : "Pending")} · FSSAI ${sku?.fssaiLicense ?? (qcReport.fssaiPass ? "Printed" : "Pending")} · MRP Rs.${sku?.mrp ?? "—"}`,
        54,
        y + 68,
      );

      y += 102;
      doc
        .fillColor("#0f172a")
        .font("Helvetica-Bold")
        .fontSize(10)
        .text("BATCH / LOT SHELF-LIFE COMPLIANCE SCHEDULE", 44, y);
      y += 16;

      doc.rect(44, y, doc.page.width - 88, 22).fill("#0f172a");
      doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8.5);
      doc.text("Batch / Lot #", 50, y + 7);
      doc.text("Warehouse", 150, y + 7);
      doc.text("Mfg Date", 240, y + 7);
      doc.text("Expiry Date", 308, y + 7);
      doc.text("Qty", 376, y + 7);
      doc.text("Life %", 422, y + 7);
      doc.text("Gate Verdict", 472, y + 7);
      y += 22;

      if (matchedLots.length === 0) {
        doc.rect(44, y, doc.page.width - 88, 28).stroke("#cbd5e1");
        doc.fillColor("#64748b").font("Helvetica").fontSize(9);
        doc.text(
          "No warehouse lots registered yet for this SKU. Dispatch verification required before gate entry.",
          52,
          y + 9,
        );
        y += 32;
      } else {
        for (const lot of matchedLots) {
          const isPass = lot.health.remainingShelfLifePct >= minReqPct;
          doc.rect(44, y, doc.page.width - 88, 22).stroke("#e2e8f0");
          doc.fillColor("#0f172a").font("Helvetica").fontSize(8.5);
          doc.text(lot.batchNumber, 50, y + 7, { width: 95 });
          doc.text(lot.warehouseLocation, 150, y + 7, { width: 85 });
          doc.text(lot.manufacturedDate, 240, y + 7);
          doc.text(lot.expiryDate, 308, y + 7);
          doc.text(String(lot.qtyAvailable), 376, y + 7);
          doc.text(`${lot.health.remainingShelfLifePct}%`, 422, y + 7);
          doc
            .fillColor(isPass ? "#059669" : "#dc2626")
            .font("Helvetica-Bold")
            .text(isPass ? "PASS" : "BLOCKED RISK", 472, y + 7);
          y += 22;
        }
      }

      y += 24;
      doc
        .fillColor("#475569")
        .font("Helvetica")
        .fontSize(8.5)
        .text(
          "Certification: Consignor confirms lot shelf-life, MRP sticker legibility, and GST invoice HSN match verified prior to vehicle gate-in.",
          44,
          y,
          { width: doc.page.width - 88 },
        );

      doc.end();
    });

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "ASN_MANIFEST_EXPORTED",
      resourceType: "po_record",
      resourceId: po.poNumber,
      details: {
        platform: po.platform,
        internalSku: po.internalSku,
        lotsIncluded: matchedLots.length,
      },
    });

    return {
      fileName: `PulseShelf_ASN_${po.poNumber}_${po.platform}.pdf`,
      buffer,
    };
  }

  async getDarkStores(user: User, targetCoverDays = 14) {
    const orgId = user.activeOrganizationId;
    const [org, rows, skus, batches, cards] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("darkStoreStocks", { organizationId: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("inventoryBatches", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
    ]);

    const effectiveRole = resolveEffectiveRole(user, org);
    const canViewCogs = canRoleViewCogs(effectiveRole, org);
    const nowMs = Date.now();

    const urgencyRank: Record<
      "STOCKOUT_RISK_48H" | "REORDER_NOW" | "OVERSTOCK_EXPIRY_RISK" | "HEALTHY",
      number
    > = {
      STOCKOUT_RISK_48H: 0,
      REORDER_NOW: 1,
      OVERSTOCK_EXPIRY_RISK: 2,
      HEALTHY: 3,
    };

    // Registered locations share one capacity and transfer allocation with the store dashboard.
    const scope = { organizationId: orgId };
    const history = await this.db.findMany("operationsEvents", scope, { sort: { sequence: 1 } });
    const plan = history.some(e => e.payload.kind === "storeProfile")
      ? storeReport(history, await this.db.findMany("marketplaceRuns", scope),
          await this.db.findMany("pinCodeMonitors", { ...scope, enabled: true }),
          rows, nowMs, org?.pinSchedule?.minutes)
      : undefined;
    const registered = new Map(plan?.stores.filter(s => s.profile).map(s => [s.id, s]));
    const priorities = new Map(plan?.priorities.map(p => [p.id + "/" + p.sku, p]));
    const enriched = rows
      .filter(r => {
        const at = Date.parse(r.lastSyncedAt);
        if (!(at <= nowMs && nowMs - at <= 86400000)) return false;
        const site = registered.get(storeKey(r.platform, r.darkStoreCode));
        if (!site) return true;
        const line = site.lines.find(l => l.sku === r.internalSku.toUpperCase());
        return site.profile?.active && line?.observed === at && line.available === r.onHandUnits;
      })
      .map((row) => {
        const id = storeKey(row.platform, row.darkStoreCode);
        const profile = registered.get(id)?.profile;
        const proposal = priorities.get(id + "/" + row.internalSku.toUpperCase());
        const r = profile ? { ...row, city: profile.city, safetyStockDays: profile.safetyDays } : row;
        const dohDays =
          r.dailyRunRate > 0 ? Number((r.onHandUnits / r.dailyRunRate).toFixed(1)) : 99;
        const stockStatus: "OOS" | "CRITICAL_LOW" | "HEALTHY" =
          r.onHandUnits <= 0 ? "OOS" : dohDays < r.safetyStockDays ? "CRITICAL_LOW" : "HEALTHY";
        const replenishmentStatus:
          | "STOCKOUT_RISK_48H"
          | "REORDER_NOW"
          | "OVERSTOCK_EXPIRY_RISK"
          | "HEALTHY" =
          r.onHandUnits <= 0 || dohDays <= 2
            ? "STOCKOUT_RISK_48H"
            : dohDays < r.safetyStockDays
              ? "REORDER_NOW"
              : dohDays >= 35 && r.onHandUnits > 0
                ? "OVERSTOCK_EXPIRY_RISK"
                : "HEALTHY";
        const circuitBreakerState: "TRIPPED_OOS" | "WARNING_LOW_DOH" | "ARMED_OK" =
          stockStatus === "OOS"
            ? "TRIPPED_OOS"
            : stockStatus === "CRITICAL_LOW"
              ? "WARNING_LOW_DOH"
              : "ARMED_OK";
        const adWasteBleedDailyInr =
          stockStatus === "OOS"
            ? Math.round(r.dailyAdSpendInr)
            : stockStatus === "CRITICAL_LOW"
              ? Math.round(r.dailyAdSpendInr * 0.5)
              : 0;

        const sku = skus.find((s) => s.internalSku.toUpperCase() === r.internalSku.toUpperCase());
        const minRequiredPct = this.resolveMinShelfLifePct(r.platform, r.internalSku, cards);
        const passingBatches = batches
          .filter(
            (b) =>
              b.internalSku.toUpperCase() === r.internalSku.toUpperCase() &&
              b.qtyAvailable > 0 &&
              this.computeBatchHealth(b, sku, nowMs).remainingShelfLifePct >= minRequiredPct,
          )
          .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));

        const passingWarehouseQty = passingBatches.reduce((s, b) => s + b.qtyAvailable, 0);
        const recommendedBatch = passingBatches[0] ?? null;

        const recommendedDispatchUnits = profile ? (proposal?.buy ?? 0) :
          replenishmentStatus === "OVERSTOCK_EXPIRY_RISK"
            ? 0
            : Math.max(0, Math.round(r.dailyRunRate * targetCoverDays - r.onHandUnits));
        const warehouseShortfallUnits = Math.max(0, recommendedDispatchUnits - passingWarehouseQty);
        const estimatedReplenishmentCostInr =
          canViewCogs && sku ? Math.round(recommendedDispatchUnits * sku.baseCogs) : null;

        const actionRecommendation = profile
          ? proposal
            ? `Review Dark stores · ${proposal.allowed - proposal.buy} transfer, ${proposal.buy} warehouse, ${proposal.held} held`
            : "No warehouse dispatch proposed · Review coverage and evidence in Dark stores"
          : stockStatus === "OOS"
            ? `PAUSE ADS IMMEDIATELY · Dispatch ${recommendedDispatchUnits}u to ${r.darkStoreCode} (wasting ₹${adWasteBleedDailyInr}/day)`
            : replenishmentStatus === "STOCKOUT_RISK_48H"
              ? `URGENT 48H DISPATCH · Send ${recommendedDispatchUnits}u (${dohDays}d cover left)`
              : stockStatus === "CRITICAL_LOW"
                ? `Throttle bids 50% & dispatch ${recommendedDispatchUnits}u (${dohDays}d DOH < ${r.safetyStockDays}d safety)`
                : replenishmentStatus === "OVERSTOCK_EXPIRY_RISK"
                  ? `Overstocked (${dohDays}d DOH) — hold PO dispatch & run bundle promo`
                  : "Stock cover meets the current target";

        return {
          ...r,
          dohDays,
          stockStatus,
          replenishmentStatus,
          circuitBreakerState,
          adWasteBleedDailyInr,
          recommendedDispatchUnits,
          passingWarehouseQty,
          recommendedBatchNumber: recommendedBatch?.batchNumber ?? null,
          recommendedBatchExpiry: recommendedBatch?.expiryDate ?? null,
          warehouseShortfallUnits,
          estimatedReplenishmentCostInr,
          actionRecommendation,
        };
      })
      .sort(
        (a, b) =>
          urgencyRank[a.replenishmentStatus] - urgencyRank[b.replenishmentStatus] ||
          b.adWasteBleedDailyInr - a.adWasteBleedDailyInr,
      );

    const oosCount = enriched.filter((r) => r.stockStatus === "OOS").length;
    const lowDohCount = enriched.filter((r) => r.stockStatus === "CRITICAL_LOW").length;
    const healthyCount = enriched.filter((r) => r.stockStatus === "HEALTHY").length;
    const stockoutRisk48hCount = enriched.filter(
      (r) => r.replenishmentStatus === "STOCKOUT_RISK_48H",
    ).length;
    const reorderNowCount = enriched.filter((r) => r.replenishmentStatus === "REORDER_NOW").length;
    const overstockRiskCount = enriched.filter(
      (r) => r.replenishmentStatus === "OVERSTOCK_EXPIRY_RISK",
    ).length;
    const totalDailyAdWasteInr = enriched.reduce((s, r) => s + r.adWasteBleedDailyInr, 0);
    const totalRecommendedDispatchUnits = enriched.reduce(
      (s, r) => s + r.recommendedDispatchUnits,
      0,
    );
    const totalWarehouseShortfallUnits = enriched.reduce(
      (s, r) => s + r.warehouseShortfallUnits,
      0,
    );

    // Aggregate rollups by Platform x City
    const cityPlatMap = new Map<
      string,
      {
        platform: QCommPlatform;
        city: string;
        clustersCount: number;
        totalOnHand: number;
        totalDrr: number;
        stockoutRiskCount: number;
        totalRecommendedDispatchUnits: number;
      }
    >();
    for (const r of enriched) {
      const key = `${r.platform}::${r.city}`;
      const cur = cityPlatMap.get(key) ?? {
        platform: r.platform,
        city: r.city,
        clustersCount: 0,
        totalOnHand: 0,
        totalDrr: 0,
        stockoutRiskCount: 0,
        totalRecommendedDispatchUnits: 0,
      };
      cur.clustersCount++;
      cur.totalOnHand += r.onHandUnits;
      cur.totalDrr += r.dailyRunRate;
      if (
        r.replenishmentStatus === "STOCKOUT_RISK_48H" ||
        r.replenishmentStatus === "REORDER_NOW"
      ) {
        cur.stockoutRiskCount++;
      }
      cur.totalRecommendedDispatchUnits += r.recommendedDispatchUnits;
      cityPlatMap.set(key, cur);
    }

    const byCityPlatform = Array.from(cityPlatMap.values())
      .map((c) => ({
        ...c,
        avgDohDays: c.totalDrr > 0 ? Number((c.totalOnHand / c.totalDrr).toFixed(1)) : 99,
      }))
      .sort((a, b) => b.totalRecommendedDispatchUnits - a.totalRecommendedDispatchUnits);

    return {
      ok: true,
      canViewCogs,
      targetCoverDays,
      summary: {
        totalClusters: enriched.length,
        oosCount,
        lowDohCount,
        healthyCount,
        stockoutRisk48hCount,
        reorderNowCount,
        overstockRiskCount,
        circuitBreakerTrippedCount: oosCount + lowDohCount,
        totalDailyAdWasteInr,
        monthlyAdWasteRunRateInr: totalDailyAdWasteInr * 30,
        totalRecommendedDispatchUnits,
        totalWarehouseShortfallUnits,
      },
      byCityPlatform,
      darkStores: enriched,
    };
  }

  async buildPicklistCsv(user: User, targetCoverDays = 14) {
    const plan = await this.getDarkStores(user, targetCoverDays);
    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });

    const rowsToDispatch = plan.darkStores.filter((r) => r.recommendedDispatchUnits > 0);

    const header = [
      "Priority",
      "Replenishment Status",
      "Platform",
      "City",
      "Dark-Store Code",
      "SKU",
      "Product Title",
      "On Hand Units",
      "Daily Run Rate",
      "DOH Days",
      "Safety Stock Days",
      "Recommended Dispatch Units",
      "Passing FEFO Qty",
      "Warehouse Shortfall Units",
      "Recommended Batch",
      "Batch Expiry",
    ];

    const body = rowsToDispatch.map((r, idx) => [
      String(idx + 1),
      r.replenishmentStatus,
      r.platform,
      r.city,
      r.darkStoreCode,
      r.internalSku,
      r.skuTitle ?? r.internalSku,
      String(r.onHandUnits),
      String(r.dailyRunRate),
      String(r.dohDays),
      String(r.safetyStockDays),
      String(r.recommendedDispatchUnits),
      String(r.passingWarehouseQty),
      String(r.warehouseShortfallUnits),
      r.recommendedBatchNumber ?? "NO_PASSING_BATCH",
      r.recommendedBatchExpiry ?? "N/A",
    ]);

    const csv = [header, ...body]
      .map(toSafeCsvRow)
      .join("\n");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "REPLENISHMENT_PICKLIST_EXPORTED",
      resourceType: "dark_store_replenishment",
      details: {
        targetCoverDays,
        dispatchLinesCount: rowsToDispatch.length,
        totalDispatchUnits: plan.summary.totalRecommendedDispatchUnits,
      },
    });

    return {
      fileName: `PulseShelf_Replenishment_PickList_${org?.slug ?? "brand"}.csv`,
      csv,
    };
  }

  async syncDarkStores(user: User, dto: SyncDarkStoresDto, telemetry?:Map<string,string>) {
    const orgId = user.activeOrganizationId;
    const skus = await this.db.findMany("skus", { organizationId: orgId });
    const now = new Date().toISOString();

    const upserted: DarkStoreStockRecord[] = [];
    for (const row of dto.rows) {
      const skuCode = row.internalSku.trim().toUpperCase();
      const storeCode = row.darkStoreCode.trim().toUpperCase();
      const matchedSku = skus.find((s) => s.internalSku.toUpperCase() === skuCode);
      const existing = await this.db.findOne("darkStoreStocks", {
        organizationId: orgId,
        platform: row.platform,
        darkStoreCode: storeCode,
        internalSku: skuCode,
      });

      const doc: DarkStoreStockRecord = {
        id: existing?.id ?? `ds_${randomToken(6)}`,
        organizationId: orgId,
        platform: row.platform,
        city: row.city.trim(),
        darkStoreCode: storeCode,
        internalSku: skuCode,
        skuTitle: row.skuTitle?.trim() || matchedSku?.title || skuCode,
        onHandUnits: row.onHandUnits,
        dailyRunRate: row.dailyRunRate,
        safetyStockDays: row.safetyStockDays ?? 4,
        dailyAdSpendInr: row.dailyAdSpendInr ?? 0,
        observationSource:telemetry?"PIN provider":"Workspace upload",
        lastSyncedAt:telemetry?.get(JSON.stringify([row.platform,storeCode,skuCode]))??now,
        createdAt: existing?.createdAt ?? now,
      };

      const saved = await this.db.upsertOne(
        "darkStoreStocks",
        {
          organizationId: orgId,
          platform: row.platform,
          darkStoreCode: storeCode,
          internalSku: skuCode,
        },
        doc,
      );
      upserted.push(saved);
    }

    const result = await this.getDarkStores(user);

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: result.summary.totalDailyAdWasteInr > 0 ? "AD_WASTE_ALERTED" : "DARK_STORE_SYNCED",
      resourceType: "dark_store_stock",
      details: {
        syncedCount: upserted.length,
        oosCount: result.summary.oosCount,
        totalDailyAdWasteInr: result.summary.totalDailyAdWasteInr,
      },
    });

    return {
      ...result,
      syncedCount: upserted.length,
    };
  }

  private evaluatePoDockQc(
    po: {
      id: string;
      poNumber: string;
      platform: QCommPlatform;
      internalSku: string;
      skuTitle: string;
      poQty: number;
    },
    sku: SkuMaster | undefined,
    lots: Array<InventoryBatchRecord & { health: BatchHealthMetrics }>,
    minReqPct: number,
  ) {
    const primaryLot = lots[0];
    const hasValidEanFormat = Boolean(
      sku?.ean13Barcode && /^\d{8,14}$/.test(sku.ean13Barcode.trim()),
    );
    const ean13Pass = hasValidEanFormat || Boolean(primaryLot?.ean13Verified);

    const hasValidFssaiFormat = Boolean(
      sku?.fssaiLicense && /^\d{14}$/.test(sku.fssaiLicense.trim()),
    );
    const fssaiPass = hasValidFssaiFormat || Boolean(primaryLot?.fssaiPrinted);

    const mrpMismatch =
      primaryLot?.mrpInr !== undefined &&
      sku?.mrp !== undefined &&
      Math.round(primaryLot.mrpInr) !== Math.round(sku.mrp);
    const mrpPass =
      !mrpMismatch &&
      (primaryLot?.mrpStickerVerified === true ||
        primaryLot?.mrpInr !== undefined ||
        sku?.mrp !== undefined);

    const shelfLifePass =
      lots.length > 0 && lots.some((l) => l.health.remainingShelfLifePct >= minReqPct);

    const checksPassed = [ean13Pass, fssaiPass, mrpPass, shelfLifePass].filter(Boolean).length;
    const readinessScore = Math.round((checksPassed / 4) * 100);

    const blockers: string[] = [];
    if (!ean13Pass) blockers.push("EAN-13 barcode missing or non-numeric (8-14 digits)");
    if (!fssaiPass) blockers.push("14-digit FSSAI license sticker unverified");
    if (mrpMismatch) {
      blockers.push(`Batch MRP Rs.${primaryLot?.mrpInr} mismatches SKU Master MRP Rs.${sku?.mrp}`);
    } else if (!mrpPass) {
      blockers.push("MRP sticker verification pending");
    }
    if (!shelfLifePass) {
      blockers.push(`No warehouse lot passes ${minReqPct}% ${po.platform} shelf-life gate`);
    }

    const verdict: "DOCK_READY" | "QC_HOLD_RISK" =
      blockers.length === 0 ? "DOCK_READY" : "QC_HOLD_RISK";

    return {
      poId: po.id,
      poNumber: po.poNumber,
      platform: po.platform,
      internalSku: po.internalSku,
      skuTitle: po.skuTitle,
      skuId: sku?.id ?? null,
      batchId: primaryLot?.id ?? null,
      batchNumber: primaryLot?.batchNumber ?? null,
      ean13Barcode: sku?.ean13Barcode ?? null,
      fssaiLicense: sku?.fssaiLicense ?? null,
      skuMrpInr: sku?.mrp ?? null,
      batchMrpInr: primaryLot?.mrpInr ?? null,
      ean13Pass,
      fssaiPass,
      mrpPass,
      mrpMismatch,
      shelfLifePass,
      readinessScore,
      verdict,
      blockers,
    };
  }

  async getDockQcAudit(user: User) {
    const orgId = user.activeOrganizationId;
    const [pos, skus, batches, cards] = await Promise.all([
      this.db.findMany("poRecords", { organizationId: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("inventoryBatches", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
    ]);

    const openPos = pos.filter((p) => p.status !== "FULFILLED");
    const nowMs = Date.now();

    const poAudits = openPos.map((po) => {
      const sku = skus.find((s) => s.internalSku.toUpperCase() === po.internalSku.toUpperCase());
      const minReqPct = this.resolveMinShelfLifePct(po.platform, po.internalSku, cards);
      const matchedLots = batches
        .filter(
          (b) => b.internalSku.toUpperCase() === po.internalSku.toUpperCase() && b.qtyAvailable > 0,
        )
        .map((b) => ({
          ...b,
          health: this.computeBatchHealth(b, sku, nowMs),
        }))
        .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));

      return this.evaluatePoDockQc(po, sku, matchedLots, minReqPct);
    });

    return {
      ok: true,
      summary: {
        totalPosAudited: poAudits.length,
        dockReadyCount: poAudits.filter((p) => p.verdict === "DOCK_READY").length,
        qcHoldRiskCount: poAudits.filter((p) => p.verdict === "QC_HOLD_RISK").length,
        mrpMismatchCount: poAudits.filter((p) => p.mrpMismatch).length,
        missingBarcodeCount: poAudits.filter((p) => !p.ean13Pass).length,
        missingFssaiCount: poAudits.filter((p) => !p.fssaiPass).length,
      },
      poAudits,
    };
  }

  async verifyDockQc(user: User, dto: VerifyDockQcDto) {
    const orgId = user.activeOrganizationId;
    const now = new Date().toISOString();

    if (dto.skuId) {
      const sku = await this.db.findOne("skus", {
        id: dto.skuId,
        organizationId: orgId,
      });
      if (!sku) throw new NotFoundException("SKU not found.");
      const skuPatch: Partial<SkuMaster> = { updatedAt: now };
      if (dto.ean13Barcode !== undefined) skuPatch.ean13Barcode = dto.ean13Barcode;
      if (dto.fssaiLicense !== undefined) skuPatch.fssaiLicense = dto.fssaiLicense;
      await this.db.updateOne("skus", { id: sku.id, organizationId: orgId }, skuPatch);
    }

    if (dto.batchId) {
      const batch = await this.db.findOne("inventoryBatches", {
        id: dto.batchId,
        organizationId: orgId,
      });
      if (!batch) throw new NotFoundException("Warehouse batch not found.");
      const batchPatch: Partial<InventoryBatchRecord> = { updatedAt: now };
      if (dto.mrpInr !== undefined) batchPatch.mrpInr = dto.mrpInr;
      if (dto.ean13Verified !== undefined) batchPatch.ean13Verified = dto.ean13Verified;
      if (dto.fssaiPrinted !== undefined) batchPatch.fssaiPrinted = dto.fssaiPrinted;
      if (dto.mrpStickerVerified !== undefined) {
        batchPatch.mrpStickerVerified = dto.mrpStickerVerified;
      }
      await this.db.updateOne(
        "inventoryBatches",
        { id: batch.id, organizationId: orgId },
        batchPatch,
      );
    }

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "DOCK_QC_VERIFIED",
      resourceType: "dock_qc",
      resourceId: dto.batchId ?? dto.skuId,
      details: {
        ean13Barcode: dto.ean13Barcode,
        fssaiLicense: dto.fssaiLicense,
        mrpInr: dto.mrpInr,
      },
    });

    return this.getDockQcAudit(user);
  }

  async getPinCodeMonitors(user: User) {
    const orgId = user.activeOrganizationId;
    const monitors = await this.db.findMany(
      "pinCodeMonitors",
      { organizationId: orgId },
      { sort: { createdAt: -1 } },
    );

    const org=await this.db.findOne("organizations",{id:orgId});
    const ageLimit=(org?.pinSchedule?.minutes||1440)*60000;
    const recent=monitors.filter(m=>m.enabled&&m.observationSource&&m.lastCheckedAt&&Date.now()>=Date.parse(m.lastCheckedAt)&&Date.now()-Date.parse(m.lastCheckedAt)<=ageLimit)
    const oosCount = recent.filter((m) => m.lastStatus === "OOS").length;
    const lowStockCount = recent.filter((m) => m.lastStatus === "LOW_STOCK").length;
    const inStockCount = recent.filter((m) => m.lastStatus === "IN_STOCK").length;
    const totalBleedDailyInr = recent
      .filter((m) => m.lastStatus === "OOS" || m.lastStatus === "LOW_STOCK")
      .reduce((sum, m) => sum + (m.dailyAdSpendInr ?? 0), 0);

    return {
      ok: true,
      summary: {
        totalMonitors: monitors.length,
        oosCount,
        lowStockCount,
        inStockCount,
        totalBleedDailyInr,
      },
      monitors:monitors.map(m=>recent.includes(m)?m:{...m,lastStatus:undefined,lastOnHandEstimate:undefined,lastEtaMinutes:undefined}),
    };
  }

  async upsertPinCodeMonitor(user: User, dto: UpsertPinCodeMonitorDto) {
    const orgId = user.activeOrganizationId;
    const now = new Date().toISOString();
    const code = dto.internalSku.trim().toUpperCase();
    const sku = await this.db.findOne("skus", {
      organizationId: orgId,
      internalSku: code,
    });
    const prefix =
      dto.platform === "Blinkit"
        ? "BL"
        : dto.platform === "Zepto"
          ? "ZP"
          : dto.platform === "Instamart"
            ? "SW"
            : dto.platform==="BigBasket"?"BB":"MN";
    const darkStoreCode = dto.darkStoreCode?.trim() || `${prefix}-${dto.pinCode}`;

    const existing = await this.db.findOne("pinCodeMonitors", {
      organizationId: orgId,
      platform: dto.platform,
      pinCode: dto.pinCode,
      internalSku: code,
    });

    if(existing&&existing.darkStoreCode!==darkStoreCode)throw new BadRequestException("Remove the previous monitor before changing stores.");
    const record: PinCodeMonitorRecord = {
      id: existing?.id ?? `pin_${randomToken(6)}`,
      organizationId: orgId,
      platform: dto.platform,
      city: dto.city.trim(),
      pinCode: dto.pinCode.trim(),
      darkStoreCode,
      internalSku: code,
      skuTitle: dto.skuTitle?.trim() || sku?.title || code,
      dailyRunRate: dto.dailyRunRate,
      safetyStockDays: dto.safetyStockDays,
      dailyAdSpendInr: dto.dailyAdSpendInr,
      enabled: true,
      ...(existing?.lastStatus ? { lastStatus: existing.lastStatus } : {}),
      ...(existing?.lastOnHandEstimate !== undefined
        ? { lastOnHandEstimate: existing.lastOnHandEstimate }
        : {}),
      ...(existing?.lastEtaMinutes !== undefined
        ? { lastEtaMinutes: existing.lastEtaMinutes }
        : {}),
      ...(existing?.lastCheckedAt ? { lastCheckedAt: existing.lastCheckedAt,observationSource:existing.observationSource } : {}),
      createdAt: existing?.createdAt ?? now,
    };

    await this.db.runTransaction(async()=>{
    await this.db.lockFinance(orgId);
    if(!existing)await capacity(this.db,orgId,{pins:1});
    await this.db.upsertOne(
      "pinCodeMonitors",
      {
        organizationId: orgId,
        platform: dto.platform,
        pinCode: dto.pinCode,
        internalSku: code,
      },
      record,
    );
    });

    const list = await this.getPinCodeMonitors(user);
    return { ...list, monitor: record };
  }

  async deletePinCodeMonitor(user: User, id: string) {
    const deleted = await this.db.deleteMany("pinCodeMonitors", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (deleted === 0) {
      throw new NotFoundException("Pin-code monitor not found.");
    }
    return { ok: true, deletedId: id };
  }

  async pollPinCodeMonitors(user: User, dto: PollPinCodeMonitorsDto, scheduled?: {id:string;freshMinutes:number}) {
    const orgId = user.activeOrganizationId;
    const monitors=await this.db.findMany("pinCodeMonitors",{organizationId:orgId})
    const activeMonitors = monitors.filter((m) => m.enabled && (!scheduled || m.id===scheduled.id) && (!dto.monitorId || dto.monitorId===m.id));
    if(!activeMonitors.length&&(scheduled||dto.monitorId))throw new BadRequestException("Monitor unavailable");
    if (activeMonitors.length === 0) {
      return {
        ok: true,
        driver: "none" as const,
        polledCount: 0,
        oosDetected: 0,
        lowStockDetected: 0,
        monitors: [],
      };
    }

    const now = new Date().toISOString();
    const overrideMap = new Map((dto.overrides ?? []).map((o) => [o.monitorId, o]));

    const driver = dto.liveProbe ? "external_webhook" : "manual_entry";
    if(overrideMap.size!==(dto.overrides?.length??0))throw new BadRequestException("Duplicate PIN observation");
    if(dto.liveProbe && overrideMap.size)throw new BadRequestException("Do not mix manual and provider observations")
    type Observation={monitorId:string;status:string;onHandEstimate?:number;etaMinutes?:number;observedAt?:string}
    const data=new Map<string,Observation>(overrideMap)
    if(dto.liveProbe){
      if (await this.controls.isPaused("pauseConnectorSyncs")) {
        throw new ServiceUnavailableException(
          "Connector syncs are temporarily paused by platform administration.",
        );
      }
      const url=process.env.PINCODE_TELEMETRY_API_URL
      if(!url)throw new BadRequestException("No PIN telemetry provider configured. Availability unknown.")
      try{
        const resp=await safeFetch(url,{method:"POST",signal:AbortSignal.timeout(12000),headers:{"Content-Type":"application/json",...(process.env.PINCODE_TELEMETRY_API_KEY?{Authorization:"Bearer "+process.env.PINCODE_TELEMETRY_API_KEY}:{})},body:JSON.stringify({organizationId:orgId,monitors:activeMonitors.map(({id,platform,pinCode,internalSku})=>({monitorId:id,platform,pinCode,internalSku}))})})
        if(!resp.ok)throw new Error()
        const payload=await resp.json() as {results:Observation[]}
        for(const r of payload.results){
          if(data.has(r.monitorId)||!r.observedAt||!(Date.now()-Date.parse(r.observedAt)>=0&&Date.now()-Date.parse(r.observedAt)<=(scheduled?.freshMinutes??1440)*60000))throw new Error()
          data.set(r.monitorId,r)
        }
      }catch{throw new BadRequestException("Missing, stale or invalid PIN feed. Stock unchanged.")}
    }
    if(data.size!==activeMonitors.length||activeMonitors.some(m=>{
      const v=data.get(m.id)
      return !v || !["OOS","LOW_STOCK","IN_STOCK"].includes(v.status)||!Number.isSafeInteger(v.onHandEstimate)||v.onHandEstimate!<0||((v.status==="OOS")!==(v.onHandEstimate===0))||!Number.isSafeInteger(v.etaMinutes)||v.etaMinutes!<0
    }))throw new BadRequestException("Complete measured stock and ETA required for every monitor. Stock unchanged.")
    return this.db.runTransaction(async()=>{
    await this.db.lockFinance(orgId);
    const history=await this.db.findMany("operationsEvents",{organizationId:orgId},{sort:{sequence:1}});
    const transitions:string[]=[];
    const syncRows: SyncDarkStoresDto["rows"] = [];
    let oosDetected = 0;
    let lowStockDetected = 0;
    for(const mon of activeMonitors){
      const observation=data.get(mon.id)!
      const status=observation.status as "OOS"|"LOW_STOCK"|"IN_STOCK",onHandEstimate=observation.onHandEstimate!,etaMinutes=observation.etaMinutes!
      if (status === "OOS") oosDetected++;
      else if (status === "LOW_STOCK") lowStockDetected++;

      const current=await this.db.findOne("pinCodeMonitors",{id:mon.id,organizationId:orgId});
      if(!current?.enabled||current.darkStoreCode!==mon.darkStoreCode) throw new BadRequestException("Monitor changed. Retry.");
      const patch={lastStatus:status,lastOnHandEstimate:onHandEstimate,lastEtaMinutes:etaMinutes,
        lastCheckedAt:observation.observedAt??now,observationSource:dto.liveProbe?"PIN provider":"Declared by "+user.email};
      if(current.lastCheckedAt && Date.parse(current.lastCheckedAt)>Date.parse(patch.lastCheckedAt))throw new BadRequestException("Older stock observation ignored");
      if(current.lastCheckedAt===patch.lastCheckedAt && (current.lastStatus!==status||current.lastOnHandEstimate!==onHandEstimate)) throw new BadRequestException("Conflicting stock observation");
      const entry=observeStock({...current,...patch},history);
      if(entry?.kind==="stock"){
        const record=event(user,history.length+1,entry);
        await this.db.insertOne("operationsEvents",record);
        history.push(record);
        if(entry.status!==entry.previous&&(entry.previous||entry.status!=="IN_STOCK"))
          transitions.push([entry.platform,entry.pin,entry.sku,entry.status].join(" · "));
      }
      await this.db.updateOne("pinCodeMonitors",{id:mon.id,organizationId:orgId},patch);
      syncRows.push({
        platform: mon.platform,
        city: mon.city,
        darkStoreCode: mon.darkStoreCode,
        internalSku: mon.internalSku,
        skuTitle: mon.skuTitle,
        onHandUnits: onHandEstimate,
        dailyRunRate: mon.dailyRunRate,
        safetyStockDays: mon.safetyStockDays,
        dailyAdSpendInr: mon.dailyAdSpendInr,
      });
    }

    // Auto-feed directly into Dark-Store Stockout Radar & Ad-Waste Circuit Breaker
    const timestamps=dto.liveProbe?new Map(activeMonitors.map(m=>[JSON.stringify([m.platform,m.darkStoreCode.trim().toUpperCase(),m.internalSku.trim().toUpperCase()]),data.get(m.id)!.observedAt!])):undefined
    const radarSync = await this.syncDarkStores(user, { rows: syncRows },timestamps);

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "PINCODE_POLLED",
      resourceType: "pincode_monitor",
      details: {
        driver,
        polledCount: activeMonitors.length,
        oosDetected,
        lowStockDetected,
      },
    });

    const refreshed = await this.getPinCodeMonitors(user);
    return {
      ok: true,
      driver,
      polledCount: activeMonitors.length,
      oosDetected,
      lowStockDetected,
      transitions,
      darkStoreSummary: radarSync.summary,
      monitors: refreshed.monitors,
      summary: refreshed.summary,
    };
    });
  }

  /**
   * Concurrency-safe FEFO warehouse batch allocation with hard expiry & shelf-life gate.
   * Serializes concurrent allocations on the same (organizationId, batchId) so
   * availableUnits can never go negative.
   */
  async allocateBatchUnits(
    user: User,
    batchId: string,
    dto: { qty: number; poNumber?: string; minShelfLifePct?: number },
  ) {
    const orgId = user.activeOrganizationId;
    if (typeof dto?.qty !== "number" || !Number.isInteger(dto.qty) || dto.qty <= 0) {
      throw new BadRequestException("Allocation qty must be a positive integer (> 0).");
    }

    return this.withBatchLock(orgId+":"+batchId, () => this.db.runTransaction(async () => {
      await this.db.lockFinance(orgId)
      await this.checkManaged(orgId,batchId)
      const batch = await this.db.findOne("inventoryBatches", {
        id: batchId,
        organizationId: orgId,
      });
      if (!batch) {
        throw new NotFoundException("Warehouse inventory batch not found.");
      }

      const todayIso = new Date().toISOString().slice(0, 10);
      if (batch.expiryDate.slice(0, 10) <= todayIso) {
        throw new BadRequestException(
          `Batch ${batch.batchNumber} is expired (${batch.expiryDate}) and blocked from dispatch allocation.`,
        );
      }

      const minShelfPct = dto.minShelfLifePct ?? 60;
      const mfgMs = new Date(batch.manufacturedDate).getTime();
      const expMs = new Date(batch.expiryDate).getTime();
      const nowMs = Date.now();
      const totalMs = Math.max(86_400_000, expMs - mfgMs);
      const remainingPct = Math.round(((expMs - nowMs) / totalMs) * 100);
      if (remainingPct < minShelfPct) {
        throw new BadRequestException(
          `Batch ${batch.batchNumber} has ${remainingPct}% remaining shelf-life, below the ${minShelfPct}% pre-dispatch gate.`,
        );
      }

      if (dto.qty > batch.qtyAvailable) {
        throw new ConflictException(
          `Insufficient batch stock on ${batch.batchNumber}: requested ${dto.qty} units, only ${batch.qtyAvailable} available.`,
        );
      }

      const remainingUnits = batch.qtyAvailable - dto.qty;
      const updated = await this.db.updateOne(
        "inventoryBatches",
        { id: batchId, organizationId: orgId },
        { qtyAvailable: remainingUnits },
      );

      return {
        ok: true,
        batchId: batch.id,
        batchNumber: batch.batchNumber,
        allocatedUnits: dto.qty,
        remainingUnits,
        remainingShelfLifePct: remainingPct,
        batch: updated ?? { ...batch, qtyAvailable: remainingUnits },
      };
    }));
  }
}

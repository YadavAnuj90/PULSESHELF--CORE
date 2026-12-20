import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { randomUUID } from "node:crypto";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ApiAuthSecurity, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type { User } from "../../database/database.types";
import { check, norm } from "../tax/finance";
import { event, type OperationsEvent } from "./operations";
import {
  AdjustmentDecisionSchema,
  AdjustmentRequestSchema,
  BinLocationSchema,
  CycleCountSchema,
  DEFAULT_BUCKETS_FOR_MOVEMENT,
  OfflineSyncSchema,
  RecallSchema,
  STOCK_BUCKETS,
  TransferCreateSchema,
  WarehousePermissionSchema,
  WarehouseSchema,
  WmsExecuteSchema,
  applyMovementToBalances,
  assertBinCapacity,
  balanceKey,
  buildOptimalPicklist,
  buildWmsExportCsv,
  buildWorkerProductivity,
  emptyBuckets,
  makeBinBarcode,
  makeLocationCode,
  makeQrPayload,
  reconstructWmsState,
  resolveScanCode,
  verifyLedgerIntegrity,
  type AdjustmentRequestRecord,
  type BinLocationRecord,
  type WarehousePermissionRecord,
  type WarehouseRecord,
  type WarehouseTransferRecord,
  type WmsAdvancedEvent,
} from "./wms-advanced";

@ApiTags("Advanced WMS")
@ApiAuthSecurity()
@Controller("operations/wms")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class WmsAdvancedController {
  constructor(private readonly db: DatabaseService) {}

  private async scope(user: User, writeAdmin = false) {
    const organizationId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(org && !org.suspended && org.workspaceMode !== "SANDBOX", "Choose an active live workspace");
    const role = resolveEffectiveRole(user, org);
    const finance = role === "founder" || role === "ca";
    const policy = org.accessRules?.find((r) => r.userId === user.id);
    if (policy) throw new ForbiddenException("Advanced WMS requires full operations access");
    if (writeAdmin && !finance) {
      throw new ForbiddenException("Founder or CA role required for warehouse setup & approvals");
    }
    return { org, role, finance, organizationId };
  }

  private async appendEvents(
    user: User,
    history: OperationsEvent[],
    payloads: WmsAdvancedEvent[],
  ) {
    let seq = history.length;
    for (const p of payloads) {
      seq += 1;
      const e = event(user, seq, p);
      await this.db.insertOne("operationsEvents", e);
      history.push(e);
    }
  }

  private buildSnapshot(
    history: OperationsEvent[],
    skus: { internalSku: string; title: string; ean13Barcode?: string; hsnCode: string }[],
    batches: { id: string; internalSku: string; batchNumber: string; warehouseLocation: string; expiryDate: string; manufacturedDate: string; qtyAvailable: number }[],
    finance: boolean,
  ) {
    const state = reconstructWmsState(history);
    const balanceRows = [...state.balances.entries()].map(([k, bal]) => {
      const [warehouseCode, locationCode, sku, batchNumber] = k.split("|");
      return { warehouseCode, locationCode, sku, batchNumber, ...bal };
    });

    const totals = emptyBuckets();
    const binOccupancy = new Map<string, number>();
    const whOccupancy = new Map<string, number>();
    for (const r of balanceRows) {
      for (const b of STOCK_BUCKETS) totals[b] += r[b];
      const physicalInBin = r.available + r.reserved + r.damaged + r.quarantined + r.expired + r.returned;
      binOccupancy.set(r.locationCode, (binOccupancy.get(r.locationCode) ?? 0) + physicalInBin);
      whOccupancy.set(r.warehouseCode, (whOccupancy.get(r.warehouseCode) ?? 0) + physicalInBin);
    }

    const warehouses = state.warehouses.map((w) => {
      const usedUnits = whOccupancy.get(w.code) ?? 0;
      return {
        ...w,
        usedUnits,
        utilizationPct: w.maxCapacityUnits > 0 ? Math.round((usedUnits / w.maxCapacityUnits) * 1000) / 10 : 0,
        binCount: state.bins.filter((b) => b.warehouseCode === w.code).length,
      };
    });

    const bins = state.bins
      .map((b) => {
        const usedUnits = binOccupancy.get(b.locationCode) ?? 0;
        return {
          ...b,
          usedUnits,
          utilizationPct: b.capacityUnits > 0 ? Math.round((usedUnits / b.capacityUnits) * 1000) / 10 : 0,
        };
      })
      .sort((a, b) => a.warehouseCode.localeCompare(b.warehouseCode) || a.pickSequence - b.pickSequence);

    return {
      ok: true,
      version: state.version,
      canConfigure: finance,
      summary: {
        warehouses: warehouses.length,
        bins: bins.length,
        ...totals,
        movementsCount: state.movements.length,
        pendingAdjustments: state.adjustments.filter((a) => a.status === "PENDING_APPROVAL").length,
        inTransitTransfers: state.transfers.filter((t) => t.status === "IN_TRANSIT").length,
        activeRecalls: state.recalls.filter((r) => r.active).length,
      },
      warehouses,
      bins,
      permissions: state.permissions,
      balanceRows,
      movements: state.movements.slice(0, 150),
      adjustments: state.adjustments,
      transfers: state.transfers,
      recalls: state.recalls,
      ledgerIntegrity: verifyLedgerIntegrity(state.movementsChrono, state.balances),
      productivity: buildWorkerProductivity(state.movementsChrono),
      skus: skus.map((s) => ({ internalSku: s.internalSku, title: s.title, ean13Barcode: s.ean13Barcode ?? "" })),
      batches: batches.map((b) => ({
        id: b.id,
        sku: b.internalSku,
        batchNumber: b.batchNumber,
        warehouseLocation: b.warehouseLocation,
        expiryDate: b.expiryDate,
        qtyAvailable: b.qtyAvailable,
        recalled: Boolean(state.recallMap.get(`${norm(b.internalSku)}|${norm(b.batchNumber)}`)?.active),
      })),
    };
  }

  @Get()
  @ApiOperation({ summary: "Load Advanced WMS warehouses, bins, 7-bucket balances, immutable ledger, adjustments, transfers, recalls & productivity" })
  @ApiOkResponse({ description: "Advanced WMS snapshot." })
  async read(@CurrentUser() user: User) {
    return this.db.readSnapshot(async () => {
      const { finance, organizationId } = await this.scope(user);
      const [history, skus, batches] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("skus", { organizationId }),
        this.db.findMany("inventoryBatches", { organizationId }),
      ]);
      return this.buildSnapshot(history, skus, batches, finance);
    });
  }

  @Get("balances")
  @ApiOperation({ summary: "Compute opening and closing inventory balances over a date range from the immutable ledger" })
  @ApiQuery({ name: "from", required: false, description: "ISO date start (YYYY-MM-DD)" })
  @ApiQuery({ name: "to", required: false, description: "ISO date end (YYYY-MM-DD)" })
  @ApiOkResponse({ description: "Opening and closing bucket balances." })
  async openingClosing(
    @CurrentUser() user: User,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.db.readSnapshot(async () => {
      const { organizationId } = await this.scope(user);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const fromMs = from ? Date.parse(from + "T00:00:00.000Z") : 0;
      const toMs = to ? Date.parse(to + "T23:59:59.999Z") : Number.MAX_SAFE_INTEGER;
      const opening = emptyBuckets();
      const closing = emptyBuckets();
      for (const m of state.movementsChrono) {
        const ms = Date.parse(m.at);
        if (ms < fromMs) {
          if (m.bucketFrom !== "EXTERNAL" && m.bucketFrom !== m.bucketTo) opening[m.bucketFrom] -= m.qty;
          if (m.bucketTo !== "EXTERNAL" && m.bucketFrom !== m.bucketTo) opening[m.bucketTo] += m.qty;
        }
        if (ms <= toMs) {
          if (m.bucketFrom !== "EXTERNAL" && m.bucketFrom !== m.bucketTo) closing[m.bucketFrom] -= m.qty;
          if (m.bucketTo !== "EXTERNAL" && m.bucketFrom !== m.bucketTo) closing[m.bucketTo] += m.qty;
        }
      }
      return { ok: true, from: from || null, to: to || null, opening, closing };
    });
  }

  @Get("scan")
  @ApiOperation({ summary: "Resolve a barcode or QR code (SKU EAN-13, bin barcode, PSLOC QR payload, or batch number)" })
  @ApiQuery({ name: "code", required: true })
  @ApiOkResponse({ description: "Resolved warehouse entity." })
  async scan(@CurrentUser() user: User, @Query("code") code: string) {
    check(Boolean(code?.trim()), "Scan code is required.");
    return this.db.readSnapshot(async () => {
      const { organizationId } = await this.scope(user);
      const [history, skus, batches] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("skus", { organizationId }),
        this.db.findMany("inventoryBatches", { organizationId }),
      ]);
      const state = reconstructWmsState(history);
      return { ok: true, ...resolveScanCode(code, state.bins, skus, batches, state.balances) };
    });
  }

  @Get("picklist")
  @ApiOperation({ summary: "Generate an optimal picking-route picklist using FEFO or FIFO strategy (excludes expired & recalled batches)" })
  @ApiQuery({ name: "warehouseCode", required: true })
  @ApiQuery({ name: "sku", required: true })
  @ApiQuery({ name: "qty", required: true })
  @ApiOkResponse({ description: "Ordered picklist." })
  async picklist(
    @CurrentUser() user: User,
    @Query("warehouseCode") warehouseCode: string,
    @Query("sku") sku: string,
    @Query("qty") qtyRaw: string,
  ) {
    const qty = Number(qtyRaw);
    check(Number.isSafeInteger(qty) && qty > 0, "Quantity must be a positive integer.");
    return this.db.readSnapshot(async () => {
      const { organizationId } = await this.scope(user);
      const [history, batches] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("inventoryBatches", { organizationId }),
      ]);
      const state = reconstructWmsState(history);
      const wh = state.warehouseMap.get(norm(warehouseCode));
      if (!wh) throw new NotFoundException(`Warehouse ${warehouseCode} not found.`);
      const batchMeta = new Map<string, { expiryDate?: string; receivedAt?: string }>();
      for (const b of batches) {
        batchMeta.set(`${norm(b.internalSku)}|${norm(b.batchNumber)}`, {
          expiryDate: b.expiryDate,
          receivedAt: b.createdAt,
        });
      }
      for (const m of state.movementsChrono) {
        const k = `${m.sku}|${m.batchNumber}`;
        const prev = batchMeta.get(k) ?? {};
        batchMeta.set(k, {
          expiryDate: m.expiryDate || prev.expiryDate,
          receivedAt: prev.receivedAt || m.at,
        });
      }
      return {
        ok: true,
        ...buildOptimalPicklist({
          warehouseCode: wh.code,
          strategy: wh.pickStrategy,
          sku,
          requestedQty: qty,
          balances: state.balances,
          binMap: state.binMap,
          batchMeta,
          recallMap: state.recallMap,
        }),
      };
    });
  }

  @Post("warehouses")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Create or update a brand-owned warehouse" })
  @ApiZodBody(WarehouseSchema)
  @ApiOkResponse({ description: "Saved warehouse." })
  async saveWarehouse(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = WarehouseSchema.safeParse(raw);
    check(parsed.success, "Check warehouse code, name, city, PIN, capacity and strategy.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const code = norm(parsed.data.code);
      const existing = state.warehouseMap.get(code);
      const nowIso = new Date().toISOString();
      const warehouse: WarehouseRecord = {
        ...parsed.data,
        code,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      await this.appendEvents(user, history, [{ kind: "wmsWarehouse", warehouse }]);
      return { ok: true, warehouse };
    });
  }

  @Post("bins")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Create or update a Zone/Rack/Shelf/Bin location with barcode and QR payload" })
  @ApiZodBody(BinLocationSchema)
  @ApiOkResponse({ description: "Saved bin location." })
  async saveBin(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = BinLocationSchema.safeParse(raw);
    check(parsed.success, "Check warehouse, zone, rack, shelf, bin, pick sequence and capacity.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const whCode = norm(parsed.data.warehouseCode);
      check(state.warehouseMap.has(whCode), `Create warehouse ${whCode} first.`);
      const locationCode = makeLocationCode(whCode, parsed.data.zone, parsed.data.rack, parsed.data.shelf, parsed.data.bin);
      const existing = state.binMap.get(locationCode);
      const bin: BinLocationRecord = {
        locationCode,
        warehouseCode: whCode,
        zone: norm(parsed.data.zone),
        zoneType: parsed.data.zoneType,
        rack: norm(parsed.data.rack),
        shelf: norm(parsed.data.shelf),
        bin: norm(parsed.data.bin),
        pickSequence: parsed.data.pickSequence,
        capacityUnits: parsed.data.capacityUnits,
        barcode: makeBinBarcode(locationCode),
        qrPayload: makeQrPayload(locationCode),
        active: parsed.data.active,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "wmsBin", bin }]);
      return { ok: true, bin };
    });
  }

  @Post("permissions")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Assign warehouse-level operational permissions to a team member" })
  @ApiZodBody(WarehousePermissionSchema)
  @ApiOkResponse({ description: "Saved warehouse permission." })
  async savePermission(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = WarehousePermissionSchema.safeParse(raw);
    check(parsed.success, "Check warehouse code and user email.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const whCode = norm(parsed.data.warehouseCode);
      check(state.warehouseMap.has(whCode), `Unknown warehouse ${whCode}.`);
      const id = `perm_${whCode}_${parsed.data.userEmail.toLowerCase()}`;
      const permission: WarehousePermissionRecord = {
        id,
        ...parsed.data,
        warehouseCode: whCode,
        userEmail: parsed.data.userEmail.toLowerCase(),
        updatedAt: new Date().toISOString(),
        updatedBy: user.email,
      };
      await this.appendEvents(user, history, [{ kind: "wmsPermission", permission }]);
      return { ok: true, permission };
    });
  }

  @Post("execute")
  @ApiOperation({ summary: "Execute a traceable warehouse movement (GRN, putaway, reserve, pick, pack, dispatch, return, damage, quarantine, expiry)" })
  @ApiZodBody(WmsExecuteSchema)
  @ApiOkResponse({ description: "Immutable movement recorded." })
  async execute(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = WmsExecuteSchema.safeParse(raw);
    check(parsed.success, "Check movement type, warehouse, location, SKU, batch, qty and ref.");
    const input = parsed.data;
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [history, skus] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("skus", { organizationId }),
      ]);
      const state = reconstructWmsState(history);
      if (input.clientOpId && state.appliedClientOps.has(input.clientOpId)) {
        return { ok: true, duplicate: true, clientOpId: input.clientOpId };
      }
      const whCode = norm(input.warehouseCode);
      const locCode = norm(input.locationCode);
      const skuObj = skus.find((s) => norm(s.internalSku) === norm(input.sku));
      check(state.warehouseMap.has(whCode), `Unknown warehouse ${whCode}.`);
      const binObj = state.binMap.get(locCode);
      check(binObj, `Unknown bin location ${locCode}.`);
      check(skuObj, `Unknown SKU ${input.sku}.`);
      // Enforce warehouse-level user permissions for ops when configured
      if (!finance) {
        const perm = state.permissions.find(
          (p) => p.warehouseCode === whCode && p.userEmail.toLowerCase() === user.email.toLowerCase(),
        );
        if (perm) {
          if (["GOODS_RECEIPT", "PUTAWAY", "RETURN_IN"].includes(input.type) && !perm.canReceive) {
            throw new ForbiddenException(`Receiving permission denied at warehouse ${whCode}.`);
          }
          if (["RESERVE", "PICK"].includes(input.type) && !perm.canPick) {
            throw new ForbiddenException(`Picking permission denied at warehouse ${whCode}.`);
          }
          if (input.type === "PACK_VERIFY" && !perm.canPack) {
            throw new ForbiddenException(`Packing permission denied at warehouse ${whCode}.`);
          }
          if (input.type === "DISPATCH_VERIFY" && !perm.canDispatch) {
            throw new ForbiddenException(`Dispatch permission denied at warehouse ${whCode}.`);
          }
        }
      }
      // Enforce storage capacity on incoming physical stock
      if (["GOODS_RECEIPT", "RETURN_IN"].includes(input.type)) {
        assertBinCapacity(state.balances, binObj, input.qty);
      }
      if (["RESERVE", "PICK", "PACK_VERIFY", "DISPATCH_VERIFY"].includes(input.type)) {
        check(
          !state.recallMap.get(`${norm(skuObj.internalSku)}|${norm(input.batchNumber)}`)?.active,
          `Batch ${input.batchNumber} is under active RECALL hold and cannot be allocated or dispatched.`,
        );
      }
      const dir = DEFAULT_BUCKETS_FOR_MOVEMENT[input.type];
      const nextSeq = state.movementsChrono.length + 1;
      const movement = applyMovementToBalances(state.balances, nextSeq, {
        type: input.type,
        warehouseCode: whCode,
        locationCode: locCode,
        sku: skuObj.internalSku,
        batchNumber: input.batchNumber,
        expiryDate: input.expiryDate,
        qty: input.qty,
        bucketFrom: dir.from,
        bucketTo: dir.to,
        ref: input.ref,
        actor: user.email,
        clientOpId: input.clientOpId,
        note: input.note,
      });
      await this.appendEvents(user, history, [{ kind: "wmsMovement", movement }]);
      return { ok: true, duplicate: false, movement };
    });
  }

  @Post("cycle-count")
  @ApiOperation({ summary: "Record a cycle count or physical stock audit; auto-computes variance and submits Maker-Checker adjustment if needed" })
  @ApiZodBody(CycleCountSchema)
  @ApiOkResponse({ description: "Cycle count logged with variance and optional pending adjustment." })
  async cycleCount(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = CycleCountSchema.safeParse(raw);
    check(parsed.success, "Check warehouse, location, SKU, batch, counted qty and reason.");
    const input = parsed.data;
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const whCode = norm(input.warehouseCode);
      const locCode = norm(input.locationCode);
      const skuKey = norm(input.sku);
      const batchKey = norm(input.batchNumber);
      check(state.binMap.has(locCode), `Unknown bin location ${locCode}.`);
      if (!finance) {
        const perm = state.permissions.find(
          (p) => p.warehouseCode === whCode && p.userEmail.toLowerCase() === user.email.toLowerCase(),
        );
        if (perm && !perm.canAdjust) {
          throw new ForbiddenException(`Cycle count / adjustment permission denied at warehouse ${whCode}.`);
        }
      }
      const bal = state.balances.get(balanceKey(whCode, locCode, skuKey, batchKey)) ?? emptyBuckets();
      const systemQty = bal[input.bucket];
      const variance = input.countedQty - systemQty;
      const nowIso = new Date().toISOString();
      const events: WmsAdvancedEvent[] = [
        {
          kind: "wmsMovement",
          movement: {
            id: `mov_${randomUUID().slice(0, 12)}`,
            seq: state.movementsChrono.length + 1,
            at: nowIso,
            type: "CYCLE_COUNT",
            warehouseCode: whCode,
            locationCode: locCode,
            sku: skuKey,
            batchNumber: batchKey,
            qty: input.countedQty,
            bucketFrom: input.bucket,
            bucketTo: input.bucket,
            balanceFromAfter: systemQty,
            balanceToAfter: systemQty,
            ref: `${input.auditType}:${variance >= 0 ? `+${variance}` : variance}`,
            actor: user.email,
            note: `System ${systemQty}, counted ${input.countedQty} (variance ${variance}). ${input.reason}`,
          },
        },
      ];
      let adjustment: AdjustmentRequestRecord | undefined;
      if (variance !== 0) {
        adjustment = {
          id: `adj_${randomUUID().slice(0, 10)}`,
          warehouseCode: whCode,
          locationCode: locCode,
          sku: skuKey,
          batchNumber: batchKey,
          bucket: input.bucket,
          qtyDelta: variance,
          reason: `${input.auditType}: system ${systemQty} vs counted ${input.countedQty} — ${input.reason}`,
          auditType: input.auditType,
          status: "PENDING_APPROVAL",
          requestedBy: user.email,
          requestedAt: nowIso,
        };
        events.push({ kind: "wmsAdjustment", adjustment });
      }
      await this.appendEvents(user, history, events);
      return { ok: true, systemQty, countedQty: input.countedQty, variance, adjustment: adjustment ?? null };
    });
  }

  @Post("adjustments")
  @ApiOperation({ summary: "Request a cycle count or physical audit stock adjustment (requires Maker-Checker approval)" })
  @ApiZodBody(AdjustmentRequestSchema)
  @ApiOkResponse({ description: "Pending adjustment request created." })
  async requestAdjustment(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = AdjustmentRequestSchema.safeParse(raw);
    check(parsed.success, "Check warehouse, location, SKU, batch, non-zero delta and reason.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const locCode = norm(parsed.data.locationCode);
      check(state.binMap.has(locCode), `Unknown bin location ${locCode}.`);
      const adjustment: AdjustmentRequestRecord = {
        id: `adj_${randomUUID().slice(0, 10)}`,
        warehouseCode: norm(parsed.data.warehouseCode),
        locationCode: locCode,
        sku: norm(parsed.data.sku),
        batchNumber: norm(parsed.data.batchNumber),
        bucket: parsed.data.bucket,
        qtyDelta: parsed.data.qtyDelta,
        reason: parsed.data.reason,
        auditType: parsed.data.auditType,
        status: "PENDING_APPROVAL",
        requestedBy: user.email,
        requestedAt: new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "wmsAdjustment", adjustment }]);
      return { ok: true, adjustment };
    });
  }

  @Post("adjustments/:id/decision")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Approve or reject a stock adjustment (Maker-Checker: requester cannot self-approve)" })
  @ApiZodBody(AdjustmentDecisionSchema)
  @ApiOkResponse({ description: "Adjustment decision applied." })
  async decideAdjustment(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = AdjustmentDecisionSchema.safeParse(raw);
    check(parsed.success, "Provide decision and note.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const adj = state.adjustments.find((a) => a.id === id);
      if (!adj) throw new NotFoundException("Adjustment request not found.");
      check(adj.status === "PENDING_APPROVAL", "Adjustment already decided.");
      check(
        adj.requestedBy.toLowerCase() !== user.email.toLowerCase(),
        "Maker-Checker: requester cannot approve or reject their own stock adjustment.",
      );
      const nowIso = new Date().toISOString();
      const updated: AdjustmentRequestRecord = {
        ...adj,
        status: parsed.data.decision,
        decidedBy: user.email,
        decidedAt: nowIso,
        decisionNote: parsed.data.note,
      };
      const events: WmsAdvancedEvent[] = [{ kind: "wmsAdjustment", adjustment: updated }];
      if (parsed.data.decision === "APPROVED") {
        const movement = applyMovementToBalances(state.balances, state.movementsChrono.length + 1, {
          type: "ADJUSTMENT",
          warehouseCode: adj.warehouseCode,
          locationCode: adj.locationCode,
          sku: adj.sku,
          batchNumber: adj.batchNumber,
          qty: Math.abs(adj.qtyDelta),
          bucketFrom: adj.qtyDelta < 0 ? adj.bucket : "EXTERNAL",
          bucketTo: adj.qtyDelta > 0 ? adj.bucket : "EXTERNAL",
          ref: `ADJ:${adj.id}`,
          actor: user.email,
          note: `${adj.auditType}: ${adj.reason}`,
        });
        events.push({ kind: "wmsMovement", movement });
      }
      await this.appendEvents(user, history, events);
      return { ok: true, adjustment: updated };
    });
  }

  @Post("transfers")
  @ApiOperation({ summary: "Initiate an inter-warehouse transfer (moves stock immediately from source available to inTransit)" })
  @ApiZodBody(TransferCreateSchema)
  @ApiOkResponse({ description: "Transfer initiated and in transit." })
  async initiateTransfer(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = TransferCreateSchema.safeParse(raw);
    check(parsed.success, "Check source, destination, SKU, batch, qty and ref.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const fromWh = norm(parsed.data.fromWarehouse);
      const toWh = norm(parsed.data.toWarehouse);
      const fromLoc = norm(parsed.data.fromLocation);
      const toLoc = norm(parsed.data.toLocation);
      check(state.binMap.has(fromLoc) && state.binMap.has(toLoc), "Both source and destination bins must exist.");
      check(fromLoc !== toLoc, "Source and destination bins must differ.");
      const nowIso = new Date().toISOString();
      const transfer: WarehouseTransferRecord = {
        id: `trf_${randomUUID().slice(0, 10)}`,
        fromWarehouse: fromWh,
        fromLocation: fromLoc,
        toWarehouse: toWh,
        toLocation: toLoc,
        sku: norm(parsed.data.sku),
        batchNumber: norm(parsed.data.batchNumber),
        ...(parsed.data.expiryDate ? { expiryDate: parsed.data.expiryDate } : {}),
        qty: parsed.data.qty,
        status: "IN_TRANSIT",
        ref: parsed.data.ref,
        initiatedBy: user.email,
        initiatedAt: nowIso,
        dispatchedAt: nowIso,
      };
      const movOut = applyMovementToBalances(state.balances, state.movementsChrono.length + 1, {
        type: "TRANSFER_OUT",
        warehouseCode: fromWh,
        locationCode: fromLoc,
        sku: transfer.sku,
        batchNumber: transfer.batchNumber,
        expiryDate: transfer.expiryDate,
        qty: transfer.qty,
        bucketFrom: "available",
        bucketTo: "inTransit",
        ref: `TRF:${transfer.id}`,
        actor: user.email,
        note: `Transfer to ${toLoc}`,
      });
      await this.appendEvents(user, history, [
        { kind: "wmsTransfer", transfer },
        { kind: "wmsMovement", movement: movOut },
      ]);
      return { ok: true, transfer, movement: movOut };
    });
  }

  @Post("transfers/:id/receive")
  @ApiOperation({ summary: "Receive an in-transit inter-warehouse transfer into the destination bin" })
  @ApiOkResponse({ description: "Transfer received and available balance incremented." })
  async receiveTransfer(@CurrentUser() user: User, @Param("id") id: string) {
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const trf = state.transfers.find((t) => t.id === id);
      if (!trf) throw new NotFoundException("Transfer not found.");
      check(trf.status === "IN_TRANSIT", "Transfer is not in transit.");
      const toBin = state.binMap.get(trf.toLocation);
      if (toBin) assertBinCapacity(state.balances, toBin, trf.qty);

      const movClear = applyMovementToBalances(state.balances, state.movementsChrono.length + 1, {
        type: "TRANSFER_IN",
        warehouseCode: trf.fromWarehouse,
        locationCode: trf.fromLocation,
        sku: trf.sku,
        batchNumber: trf.batchNumber,
        qty: trf.qty,
        bucketFrom: "inTransit",
        bucketTo: "EXTERNAL",
        ref: `TRF-CLR:${trf.id}`,
        actor: user.email,
      });
      const movIn = applyMovementToBalances(state.balances, state.movementsChrono.length + 2, {
        type: "TRANSFER_IN",
        warehouseCode: trf.toWarehouse,
        locationCode: trf.toLocation,
        sku: trf.sku,
        batchNumber: trf.batchNumber,
        expiryDate: trf.expiryDate,
        qty: trf.qty,
        bucketFrom: "EXTERNAL",
        bucketTo: "available",
        ref: `TRF-RCV:${trf.id}`,
        actor: user.email,
        note: `Received from ${trf.fromLocation}`,
      });
      const updated: WarehouseTransferRecord = {
        ...trf,
        status: "RECEIVED",
        receivedAt: new Date().toISOString(),
        receivedBy: user.email,
      };
      await this.appendEvents(user, history, [
        { kind: "wmsTransfer", transfer: updated },
        { kind: "wmsMovement", movement: movClear },
        { kind: "wmsMovement", movement: movIn },
      ]);
      return { ok: true, transfer: updated };
    });
  }

  @Post("transfers/:id/cancel")
  @ApiOperation({ summary: "Cancel an in-transit transfer and return units cleanly back to source available stock" })
  @ApiOkResponse({ description: "Transfer cancelled and stock restored." })
  async cancelTransfer(@CurrentUser() user: User, @Param("id") id: string) {
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructWmsState(history);
      const trf = state.transfers.find((t) => t.id === id);
      if (!trf) throw new NotFoundException("Transfer not found.");
      check(trf.status === "IN_TRANSIT", "Only in-transit transfers can be cancelled.");
      const movRestore = applyMovementToBalances(state.balances, state.movementsChrono.length + 1, {
        type: "TRANSFER_IN",
        warehouseCode: trf.fromWarehouse,
        locationCode: trf.fromLocation,
        sku: trf.sku,
        batchNumber: trf.batchNumber,
        expiryDate: trf.expiryDate,
        qty: trf.qty,
        bucketFrom: "inTransit",
        bucketTo: "available",
        ref: `TRF-CANCEL:${trf.id}`,
        actor: user.email,
        note: "Transfer cancelled; restored to source available stock.",
      });
      const updated: WarehouseTransferRecord = {
        ...trf,
        status: "CANCELLED",
        receivedAt: new Date().toISOString(),
        receivedBy: user.email,
      };
      await this.appendEvents(user, history, [
        { kind: "wmsTransfer", transfer: updated },
        { kind: "wmsMovement", movement: movRestore },
      ]);
      return { ok: true, transfer: updated };
    });
  }

  @Post("recalls")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Place or lift a batch recall hold (blocks allocation, picking, and dispatch)" })
  @ApiZodBody(RecallSchema)
  @ApiOkResponse({ description: "Recall hold updated." })
  async setRecall(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = RecallSchema.safeParse(raw);
    check(parsed.success, "Provide SKU, batch number, and recall reason.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const recall = {
        sku: norm(parsed.data.sku),
        batchNumber: norm(parsed.data.batchNumber),
        reason: parsed.data.reason,
        active: parsed.data.active,
        updatedBy: user.email,
        updatedAt: new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "wmsRecall", recall }]);
      return { ok: true, recall };
    });
  }

  @Post("sync")
  @ApiOperation({ summary: "Conflict-safe idempotent sync for mobile offline warehouse operation queues" })
  @ApiZodBody(OfflineSyncSchema)
  @ApiOkResponse({ description: "Per-operation sync outcomes (APPLIED, DUPLICATE_SKIPPED, CONFLICT)." })
  async syncOffline(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = OfflineSyncSchema.safeParse(raw);
    check(parsed.success, "Provide 1–50 offline operations, each with a clientOpId.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [history, skus] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("skus", { organizationId }),
      ]);
      const state = reconstructWmsState(history);
      const skuSet = new Set(skus.map((s) => norm(s.internalSku)));
      const events: WmsAdvancedEvent[] = [];
      const results: Array<{ clientOpId: string; status: "APPLIED" | "DUPLICATE_SKIPPED" | "CONFLICT"; message: string }> = [];
      let nextSeq = state.movementsChrono.length;

      for (const op of parsed.data.operations) {
        if (state.appliedClientOps.has(op.clientOpId)) {
          results.push({ clientOpId: op.clientOpId, status: "DUPLICATE_SKIPPED", message: "Already applied earlier." });
          continue;
        }
        try {
          const whCode = norm(op.warehouseCode);
          const locCode = norm(op.locationCode);
          const skuKey = norm(op.sku);
          check(state.warehouseMap.has(whCode), `Unknown warehouse ${whCode}.`);
          const binObj = state.binMap.get(locCode);
          check(binObj, `Unknown bin ${locCode}.`);
          check(skuSet.has(skuKey), `Unknown SKU ${skuKey}.`);
          if (["GOODS_RECEIPT", "RETURN_IN"].includes(op.type)) {
            assertBinCapacity(state.balances, binObj, op.qty);
          }
          if (["RESERVE", "PICK", "PACK_VERIFY", "DISPATCH_VERIFY"].includes(op.type)) {
            check(!state.recallMap.get(`${skuKey}|${norm(op.batchNumber)}`)?.active, `Batch ${op.batchNumber} recalled.`);
          }
          const dir = DEFAULT_BUCKETS_FOR_MOVEMENT[op.type];
          const movement = applyMovementToBalances(state.balances, nextSeq + 1, {
            type: op.type,
            warehouseCode: whCode,
            locationCode: locCode,
            sku: skuKey,
            batchNumber: op.batchNumber,
            expiryDate: op.expiryDate,
            qty: op.qty,
            bucketFrom: dir.from,
            bucketTo: dir.to,
            ref: op.ref,
            actor: user.email,
            clientOpId: op.clientOpId,
            note: op.note,
          });
          nextSeq += 1;
          state.appliedClientOps.add(op.clientOpId);
          events.push({ kind: "wmsMovement", movement });
          results.push({ clientOpId: op.clientOpId, status: "APPLIED", message: `Recorded seq #${movement.seq}` });
        } catch (err) {
          const msg = (err as Error).message || "Sync conflict";
          events.push({ kind: "wmsOfflineOp", clientOpId: op.clientOpId, status: "CONFLICT", note: msg, actor: user.email, at: new Date().toISOString() });
          results.push({ clientOpId: op.clientOpId, status: "CONFLICT", message: msg });
        }
      }
      if (events.length) await this.appendEvents(user, history, events);
      return {
        ok: true,
        applied: results.filter((r) => r.status === "APPLIED").length,
        duplicatesSkipped: results.filter((r) => r.status === "DUPLICATE_SKIPPED").length,
        conflicts: results.filter((r) => r.status === "CONFLICT").length,
        results,
      };
    });
  }

  @Get("export")
  @ApiOperation({ summary: "Export WMS locations, balances, immutable ledger, or transfers as formula-safe CSV" })
  @ApiQuery({ name: "type", required: false, enum: ["locations", "balances", "ledger", "transfers"] })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async exportCsv(
    @CurrentUser() user: User,
    @Query("type") type: string | undefined,
    @Res() res: Response,
  ) {
    const resolved =
      type === "locations" || type === "ledger" || type === "transfers" ? type : "balances";
    const { fileName, csv } = await this.db.readSnapshot(async () => {
      const { finance, organizationId } = await this.scope(user);
      const [history, skus, batches] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("skus", { organizationId }),
        this.db.findMany("inventoryBatches", { organizationId }),
      ]);
      const snap = this.buildSnapshot(history, skus, batches, finance);
      return buildWmsExportCsv(resolved, snap);
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }
}

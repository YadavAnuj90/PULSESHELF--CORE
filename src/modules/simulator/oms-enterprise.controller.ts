import {
  BadRequestException,
  Body,
  ConflictException,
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
import { sha256Hex } from "../../common/utils/crypto.util";
import { randomUUID } from "node:crypto";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ApiAuthSecurity, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { paisa, safe } from "../../common/finance";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type { PoRecord, User } from "../../database/database.types";
import { capacity } from "../billing/policy";
import { check, norm } from "../tax/finance";
import { returns } from "./fulfilment";
import { event, type OperationsEvent } from "./operations";
import {
  AppointmentSchema,
  BULK_PO_HEADER,
  BackorderUpdateSchema,
  BarcodeVerifySchema,
  BulkOrdersSchema,
  CancelOrderSchema,
  CreateOrderSchema,
  LIFECYCLE_STAGES,
  MarketplaceRuleSchema,
  ORDER_PRIORITIES,
  OrderPrioritySchema,
  PodSchema,
  ShortSupplySchema,
  SubstitutionDecisionSchema,
  SubstitutionRequestSchema,
  buildLifecycleSteps,
  buildOmsExportCsv,
  buildOmsIntelligence,
  buildPodDigest,
  computeAutoPriority,
  omsOrderKey,
  parseBulkPoCsv,
  reconstructOmsState,
  type BackorderRecord,
  type OmsEnterpriseEvent,
  type OrderMetaRecord,
  type SubstitutionRecord,
} from "./oms-enterprise";
import { report as supplyReport } from "./supply";
import { SupplyController } from "./supply.controller";

@ApiTags("Enterprise OMS")
@ApiAuthSecurity()
@Controller("operations/oms")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class OmsEnterpriseController {
  constructor(
    private readonly db: DatabaseService,
    private readonly supply: SupplyController,
  ) {}

  private async scope(user: User, writeFinance = false) {
    const organizationId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(org && !org.suspended && org.workspaceMode !== "SANDBOX", "Choose an active live workspace");
    const role = resolveEffectiveRole(user, org);
    const finance = role === "founder" || role === "ca";
    const policy = org.accessRules?.find((r) => r.userId === user.id);
    if (policy) throw new ForbiddenException("Enterprise OMS requires full operations access");
    if (writeFinance && !finance) {
      throw new ForbiddenException("Founder or CA role required for this commercial OMS action");
    }
    return { org, role, finance, organizationId };
  }

  private async appendEvents(user: User, history: OperationsEvent[], payloads: OmsEnterpriseEvent[]) {
    let seq = history.length;
    for (const p of payloads) {
      seq += 1;
      const e = event(user, seq, p);
      await this.db.insertOne("operationsEvents", e);
      history.push(e);
    }
  }

  private async activeLine(organizationId: string, key: string, allowFulfilled = false) {
    const d = await this.supply.load(organizationId);
    const plan = supplyReport(d, true);
    const line = plan.lines.find((l) => omsOrderKey(l.platform, l.po, l.sku) === key);
    if (!line) throw new NotFoundException("Order not found.");
    check(
      line.state !== "Cancelled" &&
        line.state !== "Rejected" &&
        (allowFulfilled || line.state !== "Fulfilled"),
      "This order is no longer open.",
    );
    return {
      d,
      line,
      ships: plan.shipments.filter((s) => s.key === line.key && s.state !== "Cancelled"),
    };
  }

  private ensureMeta(map: Map<string, OrderMetaRecord>, key: string): OrderMetaRecord {
    const existing = map.get(key);
    check(!existing?.cancelled, "This order was cancelled.");
    if (existing) return structuredClone(existing);
    return {
      key,
      priority: "P3_STANDARD",
      pods: [],
      shortSupply: [],
      revisions: [],
      barcodeScans: [],
      updatedAt: new Date().toISOString(),
    };
  }

  private buildSnapshot(
    d: Awaited<ReturnType<SupplyController["load"]>>,
    history: OperationsEvent[],
    finance: boolean,
  ) {
    const supply = supplyReport(d, true);
    const state = reconstructOmsState(history);
    const skuMap = new Map(d.skus.map((s) => [norm(s.internalSku), s]));
    const poById = new Map(d.poRecords.map((p) => [p.id, p]));
    const shipsByKey = new Map<string, typeof supply.shipments>();
    for (const s of supply.shipments) {
      const list = shipsByKey.get(s.key) ?? [];
      list.push(s);
      shipsByKey.set(s.key, list);
    }

    const orders = supply.lines.map((line) => {
      const key = omsOrderKey(line.platform, line.po, line.sku);
      const po = poById.get(line.id);
      const meta = state.meta.get(key);
      const rule = state.ruleMap.get(line.platform);
      const ships = shipsByKey.get(line.key) ?? [];
      const liveShips = ships.filter((s) => s.state !== "Cancelled");
      const skuObj = skuMap.get(norm(line.sku));
      const lifecycle = buildLifecycleSteps(line, ships, meta, skuObj);
      const grnQty = line.accepted;
      const reservedQty = liveShips
        .filter((s) =>
          [
            "Reserved",
            "Picked",
            "Packed",
            "Inspected",
            "Approved",
            "Dispatched",
            "Delivered",
            "Received",
          ].includes(s.state),
        )
        .reduce((n, s) => n + s.qty, 0);
      const terminal =
        Boolean(meta?.cancelled) || line.state === "Rejected" || line.state === "Cancelled";
      const declared = (meta?.shortSupply ?? []).reduce((n, s) => n + s.shortUnits, 0);
      const remainder = Math.max(0, line.remaining);
      const shortUnits = terminal
        ? line.qty
        : line.otif === false || liveShips.some((s) => s.grn)
          ? remainder
          : Math.min(remainder, declared);
      const effectivePenaltyPct = po?.fillRatePenaltyPct ?? rule?.fillRatePenaltyPct ?? 0;
      const orderValuePaisa = finance && po ? safe(paisa(po.unitLandingPriceInr) * line.qty) : null;
      const lostUnits = terminal ? line.qty : line.otif === false ? remainder : 0;
      const lostOrderValuePaisa = finance && po ? safe(paisa(po.unitLandingPriceInr) * lostUnits) : null;
      const penaltyExposurePaisa =
        finance && po
          ? safe(
              Number(
                (BigInt(paisa(po.unitLandingPriceInr)) *
                  BigInt(shortUnits) *
                  BigInt(Math.round(effectivePenaltyPct * 100)) +
                  5000n) /
                  10000n,
              ),
            )
          : null;

      let processingHours: number | null = null;
      if (po?.createdAt) {
        const start = Date.parse(po.createdAt);
        const endIso =
          line.state === "Fulfilled"
            ? liveShips
                .flatMap((s) => (s.grn?.createdAt ? [s.grn.createdAt] : []))
                .sort()
                .at(-1)
            : undefined;
        if (endIso) {
          const endMs = Date.parse(endIso);
          if (Number.isFinite(start) && Number.isFinite(endMs) && endMs >= start) {
            processingHours = Math.round(((endMs - start) / 3_600_000) * 10) / 10;
          }
        }
      }

      const priority = meta?.priorityOverride
        ? meta.priority
        : po
          ? computeAutoPriority(po, rule)
          : "P3_STANDARD";

      return {
        id: line.id,
        key,
        supplyKey: line.key,
        platform: line.platform,
        po: line.po,
        sku: line.sku,
        skuTitle: skuObj?.title || po?.skuTitle || line.sku,
        ean13: skuObj?.ean13Barcode || "",
        supplyModel: po?.supplyModel ?? "OUTRIGHT",
        state: meta?.cancelled ? "Cancelled" : line.state,
        priority,
        due: line.due,
        qty: line.qty,
        reserved: reservedQty,
        grn: grnQty,
        shortUnits,
        stage: lifecycle.currentStage,
        lifecyclePct: lifecycle.pct,
        splitShipmentCount: liveShips.length,
        warehouses: [...new Set(liveShips.flatMap((s) => s.picks.map((p) => p.warehouse)))],
        shipments: liveShips.map((s) => ({
          asn: s.asn,
          picks: s.picks.map((p) => ({
            lot: p.lot,
            batch: p.batch,
            warehouse: p.warehouse,
            qty: p.qty,
          })),
          state: s.state,
          qty: s.qty,
          dispatch: s.dispatch,
          appointment: s.appointment,
          delivery: s.delivery ?? null,
          warehouses: [...new Set(s.picks.map((p) => p.warehouse))],
        })),
        lifecycle,
        appointment: meta?.appointment ?? null,
        cancelled: meta?.cancelled ?? null,
        pods: meta?.pods ?? [],
        shortSupply: meta?.shortSupply ?? [],
        barcodeScans: meta?.barcodeScans ?? [],
        revisions: meta?.revisions ?? [],
        orderValuePaisa,
        orderValueInr: orderValuePaisa !== null ? orderValuePaisa / 100 : null,
        penaltyExposurePaisa,
        penaltyExposureInr: penaltyExposurePaisa !== null ? penaltyExposurePaisa / 100 : null,
        lostOrderValuePaisa,
        lostOrderValueInr: lostOrderValuePaisa !== null ? lostOrderValuePaisa / 100 : null,
        otif: line.otif,
        processingHours,
        warnings: finance ? line.warnings : line.warnings.filter((w) => !w.includes("payout")),
        remaining: line.remaining,
        grns: line.grns.map((g) => ({ id: g.id, qty: g.grnAcceptedQty })),
        source: po?.batchId?.startsWith("oms_manual_")
          ? "Manual"
          : po?.batchId?.startsWith("oms_bulk_")
            ? "Bulk CSV"
            : "Imported",
        financeStatus: finance ? line.financial?.status : null,
      };
    });

    const intelligence = buildOmsIntelligence(orders, finance);
    const reverseReturns = returns(history, finance);

    return {
      ok: true,
      canConfigure: finance,
      revision: supply.revision,
      asOf: supply.asOf,
      bulkTemplateHeader: BULK_PO_HEADER,
      lifecycleStages: LIFECYCLE_STAGES,
      priorities: ORDER_PRIORITIES,
      intelligence,
      orders,
      rules: state.rules,
      backorders: state.backorders,
      substitutions: state.substitutions,
      returns: reverseReturns,
      sorSummary: {
        snapshots: (d.sorSnapshots ?? []).length,
        totalOpeningUnits: (d.sorSnapshots ?? []).reduce((n, s) => n + s.openingStock, 0),
        totalSoldUnits: (d.sorSnapshots ?? []).reduce((n, s) => n + s.soldUnits, 0),
        totalClosingUnits: (d.sorSnapshots ?? []).reduce((n, s) => n + s.reportedClosingStock, 0),
      },
    };
  }

  @Get()
  @ApiOperation({
    summary:
      "Load Enterprise OMS unified inbox, 14-stage lifecycle, fulfilment splits, backorders, substitutions & order intelligence",
  })
  @ApiOkResponse({ description: "Enterprise OMS workspace snapshot." })
  async read(@CurrentUser() user: User) {
    return this.db.readSnapshot(async () => {
      const { finance, organizationId } = await this.scope(user);
      const [d, history] = await Promise.all([
        this.supply.load(organizationId),
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
      ]);
      return this.buildSnapshot(d, history, finance);
    });
  }

  @Post("orders")
  @Roles("founder", "ca")
  @ApiOperation({
    summary: "Create a manual purchase order with duplicate-order and idempotency protection",
  })
  @ApiZodBody(CreateOrderSchema)
  @ApiOkResponse({ description: "Purchase order created." })
  async createOrder(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = CreateOrderSchema.safeParse(raw);
    check(parsed.success, "Check platform, PO number, SKU, quantity, and unit landing price.");
    const input = parsed.data;
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const [history, skus, existingPos] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("skus", { organizationId }),
        this.db.findMany("poRecords", { organizationId }),
      ]);
      const state = reconstructOmsState(history);
      const digest = sha256Hex(
        JSON.stringify({
          ...input,
          poNumber: norm(input.poNumber),
          internalSku: norm(input.internalSku),
        }),
      );
      if (input.idempotencyKey && state.idempotencyKeys.has(input.idempotencyKey)) {
        const prev = history.find(
          (e) =>
            e.payload.kind === "omsOrderCreated" && e.payload.idempotencyKey === input.idempotencyKey,
        )?.payload;
        if (prev?.kind !== "omsOrderCreated" || prev.digest !== digest)
          throw new ConflictException(
            "This request ID is already used for another order. Refresh the inbox.",
          );
        return {
          ok: true,
          duplicate: true,
          orderKey: prev.orderKey,
          message: "Order already recorded.",
        };
      }
      const sku = skus.find((s) => norm(s.internalSku) === norm(input.internalSku));
      check(sku, `Unknown SKU ${input.internalSku}. Create it in SKU Master first.`);
      const key = omsOrderKey(input.platform, input.poNumber, sku.internalSku);
      const dup = existingPos.some((p) => omsOrderKey(p.platform, p.poNumber, p.internalSku) === key);
      if (dup) throw new ConflictException(`Duplicate purchase order already exists: ${key}`);
      safe(paisa(input.unitLandingPriceInr) * input.poQty);
      await capacity(this.db, organizationId, { orders: 1 });

      const nowIso = new Date().toISOString();
      const po: PoRecord = {
        id: randomUUID(),
        batchId: `oms_manual_${randomUUID().slice(0, 8)}`,
        organizationId,
        platform: input.platform,
        poNumber: norm(input.poNumber),
        internalSku: sku.internalSku,
        skuTitle: sku.title,
        supplyModel: input.supplyModel,
        poQty: input.poQty,
        unitLandingPriceInr: input.unitLandingPriceInr,
        fillRatePenaltyPct:
          input.fillRatePenaltyPct ?? state.ruleMap.get(input.platform)?.fillRatePenaltyPct ?? 0,
        expiryDaysLeft: input.expiryDaysLeft,
        creditDays: input.creditDays,
        status: "OPEN",
        createdAt: nowIso,
      };
      await this.db.insertOne("poRecords", po);

      const events: OmsEnterpriseEvent[] = [
        {
          kind: "omsOrderCreated",
          poId: po.id,
          orderKey: key,
          source: "MANUAL",
          digest,
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        },
      ];
      if (input.priority) {
        const meta = this.ensureMeta(state.meta, key);
        meta.priority = input.priority;
        meta.priorityOverride = true;
        meta.updatedAt = nowIso;
        events.push({ kind: "omsOrderMeta", meta });
      }
      await this.appendEvents(user, history, events);
      return { ok: true, duplicate: false, orderKey: key, po };
    });
  }

  @Post("orders/bulk")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Bulk create purchase orders from CSV with duplicate protection" })
  @ApiZodBody(BulkOrdersSchema)
  @ApiOkResponse({ description: "Imported order count." })
  async bulkCreate(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = BulkOrdersSchema.safeParse(raw);
    check(parsed.success, "Provide a valid CSV payload.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const [history, skus, existingPos] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("skus", { organizationId }),
        this.db.findMany("poRecords", { organizationId }),
      ]);
      const existingKeys = new Set(
        existingPos.map((p) => omsOrderKey(p.platform, p.poNumber, p.internalSku)),
      );
      const batchId = `oms_bulk_${randomUUID().slice(0, 8)}`;
      const rules = reconstructOmsState(history).ruleMap;
      const rows = parseBulkPoCsv(parsed.data.csv, skus, existingKeys, organizationId, batchId);
      await capacity(this.db, organizationId, { orders: rows.length });
      const events: OmsEnterpriseEvent[] = [];
      for (const po of rows) {
        po.fillRatePenaltyPct = rules.get(po.platform)?.fillRatePenaltyPct ?? 0;
        await this.db.insertOne("poRecords", po);
        events.push({
          kind: "omsOrderCreated",
          poId: po.id,
          orderKey: omsOrderKey(po.platform, po.poNumber, po.internalSku),
          source: "BULK_CSV",
          evidence: parsed.data.evidence,
        });
      }
      await this.appendEvents(user, history, events);
      return { ok: true, imported: rows.length, batchId };
    });
  }

  @Post("rules")
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Save marketplace-specific fulfilment rules (shelf-life %, penalty %, split limit, substitutions)",
  })
  @ApiZodBody(MarketplaceRuleSchema)
  @ApiOkResponse({ description: "Saved marketplace rule." })
  async saveRule(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = MarketplaceRuleSchema.safeParse(raw);
    check(parsed.success, "Check marketplace rule fields.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const rule = {
        id: `rule_${parsed.data.platform.toLowerCase()}`,
        ...parsed.data,
        updatedAt: new Date().toISOString(),
        updatedBy: user.email,
      };
      await this.appendEvents(user, history, [{ kind: "omsRuleSave", rule }]);
      return { ok: true, rule };
    });
  }

  @Post("orders/:key/priority")
  @ApiOperation({ summary: "Override priority level of a purchase order" })
  @ApiZodBody(OrderPrioritySchema)
  @ApiOkResponse({ description: "Priority updated." })
  async setPriority(@CurrentUser() user: User, @Param("key") rawKey: string, @Body() raw: unknown) {
    const key = rawKey;
    const parsed = OrderPrioritySchema.safeParse(raw);
    check(parsed.success, "Provide a valid priority and reason.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [history, pos] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("poRecords", { organizationId }),
      ]);
      if (!pos.some((p) => omsOrderKey(p.platform, p.poNumber, p.internalSku) === key)) {
        throw new NotFoundException("Order not found.");
      }
      const state = reconstructOmsState(history);
      const meta = this.ensureMeta(state.meta, key);
      const { line } = await this.activeLine(organizationId, key);
      const prev = meta.priorityOverride
        ? meta.priority
        : computeAutoPriority(pos.find((p) => p.id === line.id)!, state.ruleMap.get(line.platform));
      const nowIso = new Date().toISOString();
      meta.priority = parsed.data.priority;
      meta.priorityOverride = true;
      meta.revisions.unshift({
        at: nowIso,
        by: user.email,
        field: "priority",
        from: prev,
        to: parsed.data.priority,
        reason: parsed.data.reason,
      });
      meta.updatedAt = nowIso;
      await this.appendEvents(user, history, [{ kind: "omsOrderMeta", meta }]);
      return { ok: true, meta };
    });
  }

  @Post("orders/:key/appointment")
  @ApiOperation({ summary: "Schedule delivery hub dock appointment for an order" })
  @ApiZodBody(AppointmentSchema)
  @ApiOkResponse({ description: "Appointment scheduled." })
  async scheduleAppointment(
    @CurrentUser() user: User,
    @Param("key") rawKey: string,
    @Body() raw: unknown,
  ) {
    const key = rawKey;
    const parsed = AppointmentSchema.safeParse(raw);
    check(parsed.success, "Provide hub name, dock bay, valid slot times, and confirmation reference.");
    check(
      Date.parse(parsed.data.slotEnd) > Date.parse(parsed.data.slotStart),
      "Slot end must be after slot start.",
    );
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [history, pos] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("poRecords", { organizationId }),
      ]);
      if (!pos.some((p) => omsOrderKey(p.platform, p.poNumber, p.internalSku) === key)) {
        throw new NotFoundException("Order not found.");
      }
      const state = reconstructOmsState(history);
      const meta = this.ensureMeta(state.meta, key);
      const nowIso = new Date().toISOString();
      await this.activeLine(organizationId, key);
      const slot = parsed.data;
      check(Date.parse(slot.slotStart) > Date.now(), "Choose a future appointment");
      for (const other of state.meta.values()) {
        const prior = other.appointment;
        if (!prior || other.cancelled || other.key === key) continue;
        if (norm(prior.hubName) === norm(slot.hubName) && norm(prior.dockBay) === norm(slot.dockBay))
          check(
            Date.parse(slot.slotStart) >= Date.parse(prior.slotEnd) ||
              Date.parse(slot.slotEnd) <= Date.parse(prior.slotStart),
            "Dock bay already booked for this slot",
          );
      }
      const previous = meta.appointment?.confirmationRef;
      meta.appointment = {
        ...parsed.data,
        scheduledBy: user.email,
        scheduledAt: nowIso,
      };
      meta.revisions.unshift({
        at: nowIso,
        by: user.email,
        field: "appointment",
        from: previous ?? "UNSCHEDULED",
        to: `${parsed.data.hubName} / ${parsed.data.dockBay} (${parsed.data.confirmationRef})`,
        reason: "Delivery appointment scheduled",
      });
      meta.updatedAt = nowIso;
      await this.appendEvents(user, history, [{ kind: "omsOrderMeta", meta }]);
      return { ok: true, meta };
    });
  }

  @Post("orders/:key/short-supply")
  @ApiOperation({ summary: "Record short supply on an order and optionally open a tracked backorder" })
  @ApiZodBody(ShortSupplySchema)
  @ApiOkResponse({ description: "Short supply recorded." })
  async recordShortSupply(
    @CurrentUser() user: User,
    @Param("key") rawKey: string,
    @Body() raw: unknown,
  ) {
    const key = rawKey;
    const parsed = ShortSupplySchema.safeParse(raw);
    check(parsed.success, "Provide valid short units and reason.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [history, pos] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("poRecords", { organizationId }),
      ]);
      const po = pos.find((p) => omsOrderKey(p.platform, p.poNumber, p.internalSku) === key);
      if (!po) throw new NotFoundException("Order not found.");
      const state = reconstructOmsState(history);
      const meta = this.ensureMeta(state.meta, key);
      const nowIso = new Date().toISOString();
      const { line } = await this.activeLine(organizationId, key);
      const total = meta.shortSupply.reduce((n, r) => n + r.shortUnits, 0);
      check(
        total + parsed.data.shortUnits <= line.qty && parsed.data.shortUnits <= line.remaining,
        "Short supply exceeds remaining units.",
      );
      meta.shortSupply.unshift({
        id: `shrt_${randomUUID().slice(0, 10)}`,
        shortUnits: parsed.data.shortUnits,
        reason: parsed.data.reason,
        ...(parsed.data.note ? { note: parsed.data.note } : {}),
        recordedBy: user.email,
        recordedAt: nowIso,
      });
      meta.updatedAt = nowIso;
      const events: OmsEnterpriseEvent[] = [{ kind: "omsOrderMeta", meta }];
      let backorder: BackorderRecord | undefined;
      if (parsed.data.createBackorder) {
        backorder = {
          id: `bo_${randomUUID().slice(0, 10)}`,
          orderKey: key,
          platform: po.platform,
          poNumber: po.poNumber,
          sku: po.internalSku,
          shortUnits: parsed.data.shortUnits,
          status: "OPEN",
          ...(parsed.data.expectedRestockDate
            ? { expectedRestockDate: parsed.data.expectedRestockDate }
            : {}),
          note: parsed.data.note || parsed.data.reason,
          createdBy: user.email,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        events.push({ kind: "omsBackorder", backorder });
      }
      await this.appendEvents(user, history, events);
      return { ok: true, meta, backorder };
    });
  }

  @Post("orders/:key/barcode-verify")
  @ApiOperation({ summary: "Verify EAN barcode scan for order execution" })
  @ApiZodBody(BarcodeVerifySchema)
  @ApiOkResponse({ description: "Barcode verification result." })
  async verifyBarcode(@CurrentUser() user: User, @Param("key") rawKey: string, @Body() raw: unknown) {
    const key = rawKey;
    const parsed = BarcodeVerifySchema.safeParse(raw);
    check(parsed.success, "Provide a valid 8–14 digit barcode, batch number, and qty.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [history, pos, skus] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("poRecords", { organizationId }),
        this.db.findMany("skus", { organizationId }),
      ]);
      const po = pos.find((p) => omsOrderKey(p.platform, p.poNumber, p.internalSku) === key);
      if (!po) throw new NotFoundException("Order not found.");
      const sku = skus.find((s) => norm(s.internalSku) === norm(po.internalSku));
      const matched = Boolean(sku?.ean13Barcode && sku.ean13Barcode === parsed.data.ean);
      const state = reconstructOmsState(history);
      const meta = this.ensureMeta(state.meta, key);
      const nowIso = new Date().toISOString();
      const { line, ships } = await this.activeLine(organizationId, key);
      const batch = norm(parsed.data.batchNumber);
      const candidates = ships.filter((s) =>
        ["Reserved", "Picked"].includes(s.state) &&
        (!parsed.data.asn || s.asn === parsed.data.asn) &&
        s.picks.some((p) => norm(p.batch) === batch),
      );
      if (ships.length || parsed.data.asn)
        check(candidates.length === 1, "Choose a reserved or picked shipment containing this batch.");
      // An early SKU check has no ASN and cannot be reused for packing.
      const shipment = candidates[0];
      const scanned = meta.barcodeScans
        .filter((s) => s.matched && s.asn === shipment?.asn &&
          (!shipment || (s.batchNumber === batch && s.ean === parsed.data.ean)))
        .reduce((n, s) => n + s.qty, 0);
      const limit = shipment
        ? shipment.picks.filter((p) => norm(p.batch) === batch).reduce((n, p) => n + p.qty, 0)
        : line.qty;
      check(scanned + parsed.data.qty <= limit, "Scan exceeds the available quantity.");
      meta.barcodeScans.unshift({
        asn: shipment?.asn,
        at: nowIso,
        by: user.email,
        ean: parsed.data.ean,
        batchNumber: norm(parsed.data.batchNumber),
        qty: parsed.data.qty,
        matched,
      });
      meta.updatedAt = nowIso;
      await this.appendEvents(user, history, [{ kind: "omsOrderMeta", meta }]);
      if (!matched) {
        throw new BadRequestException(
          `Barcode mismatch: expected ${sku?.ean13Barcode || "unregistered"}, scanned ${parsed.data.ean}.`,
        );
      }
      return { ok: true, matched: true, scan: meta.barcodeScans[0] };
    });
  }

  @Post("orders/:key/pod")
  @ApiOperation({ summary: "Attach SHA-256 stamped Proof of Delivery (POD) to an order shipment" })
  @ApiZodBody(PodSchema)
  @ApiOkResponse({ description: "POD attached." })
  async attachPod(@CurrentUser() user: User, @Param("key") rawKey: string, @Body() raw: unknown) {
    const key = rawKey;
    const parsed = PodSchema.safeParse(raw);
    check(parsed.success, "Provide ASN, label, and POD link/reference.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [history, pos] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("poRecords", { organizationId }),
      ]);
      if (!pos.some((p) => omsOrderKey(p.platform, p.poNumber, p.internalSku) === key)) {
        throw new NotFoundException("Order not found.");
      }
      const sha256 = buildPodDigest(parsed.data.refOrUrl, parsed.data.asn, parsed.data.label);
      const state = reconstructOmsState(history);
      const meta = this.ensureMeta(state.meta, key);
      const nowIso = new Date().toISOString();
      const { ships } = await this.activeLine(organizationId, key, true);
      check(
        !ships.length || ships.some((s) => s.asn === parsed.data.asn),
        "Choose an ASN linked to this order",
      );
      check(!meta.pods.some((p) => p.sha256 === sha256), "POD already attached");
      const pod = {
        id: `pod_${randomUUID().slice(0, 10)}`,
        asn: parsed.data.asn,
        label: parsed.data.label,
        refOrUrl: parsed.data.refOrUrl,
        ...(parsed.data.signedBy ? { signedBy: parsed.data.signedBy } : {}),
        sha256,
        uploadedBy: user.email,
        uploadedAt: nowIso,
      };
      meta.pods.unshift(pod);
      meta.updatedAt = nowIso;
      await this.appendEvents(user, history, [{ kind: "omsOrderMeta", meta }]);
      return { ok: true, pod };
    });
  }

  @Post("orders/:key/cancel")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Cancel an order with mandatory reason and audit trail" })
  @ApiZodBody(CancelOrderSchema)
  @ApiOkResponse({ description: "Order cancelled." })
  async cancelOrder(@CurrentUser() user: User, @Param("key") rawKey: string, @Body() raw: unknown) {
    const key = rawKey;
    const parsed = CancelOrderSchema.safeParse(raw);
    check(parsed.success, "Provide a cancellation reason.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const [history, pos] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("poRecords", { organizationId }),
      ]);
      const po = pos.find((p) => omsOrderKey(p.platform, p.poNumber, p.internalSku) === key);
      if (!po) throw new NotFoundException("Order not found.");
      const state = reconstructOmsState(history);
      const meta = this.ensureMeta(state.meta, key);
      const { d, line, ships } = await this.activeLine(organizationId, key);
      check(!ships.length, "Cancel reservations first. Orders with shipments cannot be cancelled.");
      const matches = (p: Pick<PoRecord, "platform" | "poNumber" | "internalSku">) =>
        omsOrderKey(p.platform, p.poNumber, p.internalSku) === key;
      check(
        !d.grnRecords.some(matches) &&
          !d.payoutRecords.some(matches) &&
          !line.financial?.posted &&
          !line.financial?.claims.length,
        "Receipt or financial evidence prevents cancellation.",
      );
      await this.supply.commit(
        d,
        {
          kind: line.state === "Received" ? "reject" : "withdraw",
          po: line.id,
          evidence: parsed.data.reason,
        },
        user,
        (await this.scope(user, true)).role,
      );
      const nowIso = new Date().toISOString();
      meta.cancelled = { reason: parsed.data.reason, cancelledBy: user.email, cancelledAt: nowIso };
      meta.revisions.unshift({
        at: nowIso,
        by: user.email,
        field: "status",
        from: po.status,
        to: "CANCELLED",
        reason: parsed.data.reason,
      });
      meta.updatedAt = nowIso;
      const changes: OmsEnterpriseEvent[] = [{ kind: "omsOrderMeta", meta }];
      for (const b of state.backorders)
        if (b.orderKey === key && ["OPEN", "ALLOCATED"].includes(b.status))
          changes.push({
            kind: "omsBackorder",
            backorder: { ...b, status: "CANCELLED", note: parsed.data.reason, updatedAt: nowIso },
          });
      for (const r of state.substitutions)
        if (r.orderKey === key && r.status === "REQUESTED")
          changes.push({
            kind: "omsSubstitution",
            substitution: {
              ...r,
              status: "REJECTED",
              decidedBy: user.email,
              decidedAt: nowIso,
              decisionNote: "PO cancelled",
            },
          });
      await this.appendEvents(user, history, changes);
      return { ok: true, meta };
    });
  }

  @Post("backorders/:id")
  @ApiOperation({ summary: "Update backorder status or restock ETA" })
  @ApiZodBody(BackorderUpdateSchema)
  @ApiOkResponse({ description: "Updated backorder." })
  async updateBackorder(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = BackorderUpdateSchema.safeParse(raw);
    check(parsed.success, "Check backorder status and note.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructOmsState(history);
      const existing = state.backorders.find((b) => b.id === id);
      if (!existing) throw new NotFoundException("Backorder not found.");
      check(
        existing.status === "OPEN" || existing.status === "ALLOCATED",
        "This backorder is already closed.",
      );
      const { line } = await this.activeLine(organizationId, existing.orderKey, true);
      check(!state.meta.get(existing.orderKey)?.cancelled, "Order was cancelled.");
      if (parsed.data.status === "FULFILLED")
        check(line.accepted === line.qty, "Full GRN acceptance is required to fulfil a backorder.");
      if (parsed.data.status === "ALLOCATED")
        check(line.remaining === 0, "Reserve the outstanding quantity first.");
      const updated: BackorderRecord = {
        ...existing,
        status: parsed.data.status,
        ...(parsed.data.expectedRestockDate
          ? { expectedRestockDate: parsed.data.expectedRestockDate }
          : {}),
        note: parsed.data.note,
        updatedAt: new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "omsBackorder", backorder: updated }]);
      return { ok: true, backorder: updated };
    });
  }

  @Post("substitutions")
  @ApiOperation({ summary: "Request a SKU substitution for an order (respects marketplace rule)" })
  @ApiZodBody(SubstitutionRequestSchema)
  @ApiOkResponse({ description: "Substitution request submitted." })
  async requestSubstitution(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = SubstitutionRequestSchema.safeParse(raw);
    check(parsed.success, "Provide order key, substitute SKU, quantity, and reason.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [history, pos, skus] = await Promise.all([
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
        this.db.findMany("poRecords", { organizationId }),
        this.db.findMany("skus", { organizationId }),
      ]);
      const po = pos.find(
        (p) => omsOrderKey(p.platform, p.poNumber, p.internalSku) === parsed.data.orderKey,
      );
      if (!po) throw new NotFoundException("Order not found.");
      const subSku = skus.find((s) => norm(s.internalSku) === norm(parsed.data.substituteSku));
      check(subSku, `Unknown substitute SKU ${parsed.data.substituteSku}.`);
      check(
        norm(subSku.internalSku) !== norm(po.internalSku),
        "Substitute SKU must differ from original SKU.",
      );
      const state = reconstructOmsState(history);
      const rule = state.ruleMap.get(po.platform);
      check(
        rule?.allowSubstitutions !== false,
        `${po.platform} marketplace rule disallows SKU substitutions.`,
      );

      const { line } = await this.activeLine(organizationId, parsed.data.orderKey);
      const committed = state.substitutions
        .filter((r) => r.orderKey === parsed.data.orderKey && r.status !== "REJECTED")
        .reduce((n, r) => n + r.qty, 0);
      check(
        !state.meta.get(parsed.data.orderKey)?.cancelled &&
          committed + parsed.data.qty <= line.remaining,
        "Substitution exceeds remaining units or the order has closed.",
      );
      const substitution: SubstitutionRecord = {
        id: `sub_${randomUUID().slice(0, 10)}`,
        orderKey: parsed.data.orderKey,
        platform: po.platform,
        poNumber: po.poNumber,
        originalSku: po.internalSku,
        substituteSku: subSku.internalSku,
        qty: parsed.data.qty,
        reason: parsed.data.reason,
        status: "REQUESTED",
        requesterId: user.id,
        requestedBy: user.email,
        requestedAt: new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "omsSubstitution", substitution }]);
      return { ok: true, substitution };
    });
  }

  @Post("substitutions/:id/decision")
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Approve or reject a SKU substitution request (Maker-Checker: requester cannot self-approve)",
  })
  @ApiZodBody(SubstitutionDecisionSchema)
  @ApiOkResponse({ description: "Substitution decision recorded." })
  async decideSubstitution(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = SubstitutionDecisionSchema.safeParse(raw);
    check(parsed.success, "Provide decision (APPROVED/REJECTED) and note.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructOmsState(history);
      const existing = state.substitutions.find((s) => s.id === id);
      if (!existing) throw new NotFoundException("Substitution request not found.");
      check(existing.status === "REQUESTED", "Substitution has already been decided.");
      check(
        existing.requesterId !== user.id &&
          existing.requestedBy.toLowerCase() !== user.email.toLowerCase(),
        "Maker-Checker: requester cannot approve or reject their own substitution.",
      );
      if (parsed.data.decision === "APPROVED") {
        const { line } = await this.activeLine(organizationId, existing.orderKey);
        const approved = state.substitutions
          .filter((r) => r.orderKey === existing.orderKey && r.status === "APPROVED")
          .reduce((n, r) => n + r.qty, 0);
        check(
          !state.meta.get(existing.orderKey)?.cancelled &&
            state.ruleMap.get(existing.platform)?.allowSubstitutions &&
            approved + existing.qty <= line.remaining,
          "Order, available quantity or marketplace policy changed",
        );
      }
      const updated: SubstitutionRecord = {
        ...existing,
        status: parsed.data.decision,
        decidedBy: user.email,
        decidedAt: new Date().toISOString(),
        decisionNote: parsed.data.note,
      };
      await this.appendEvents(user, history, [{ kind: "omsSubstitution", substitution: updated }]);
      return { ok: true, substitution: updated };
    });
  }

  @Get("export")
  @ApiOperation({
    summary: "Export Enterprise OMS orders, backorders, or marketplace intelligence as formula-safe CSV",
  })
  @ApiQuery({ name: "type", required: false, enum: ["orders", "backorders", "intelligence"] })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async exportCsv(
    @CurrentUser() user: User,
    @Query("type") type: string | undefined,
    @Res() res: Response,
  ) {
    const resolved = type === "backorders" || type === "intelligence" ? type : "orders";
    const { fileName, csv } = await this.db.readSnapshot(async () => {
      const { finance, organizationId } = await this.scope(user);
      const [d, history] = await Promise.all([
        this.supply.load(organizationId),
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
      ]);
      const snap = this.buildSnapshot(d, history, finance);
      return buildOmsExportCsv(resolved, snap, finance);
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }
}

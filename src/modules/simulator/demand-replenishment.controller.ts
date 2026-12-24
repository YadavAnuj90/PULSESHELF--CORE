import {
  Body,
  Controller,
  Delete,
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
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { paisa, safe } from "../../common/finance";
import { ApiAuthSecurity, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type { User } from "../../database/database.types";
import { EmailService } from "../email/email.service";
import { scenario } from "./planning";
import { action } from "./supply";
import { check, norm, today } from "../tax/finance";
import { event, type OperationsEvent } from "./operations";
import {
  CreateProposalSchema,
  CancelProposalSchema,
  BatchProposalSchema,
  isOpen,
  DispatchProposalSchema,
  OptConfigSchema,
  OverrideSchema,
  ProposalDecisionSchema,
  SupplierNotifySchema,
  VerifyRestockSchema,
  buildDemandReplenishmentSnapshot,
  buildDrExportCsv,
  reconstructDrState,
  type DemandReplenishmentEvent,
  type ModelVersionRecord,
  type ReplenishmentProposal,
} from "./demand-replenishment";
import { SupplyController } from "./supply.controller";

@ApiTags("Demand & Replenishment")
@ApiAuthSecurity()
@Controller("operations/replenishment")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class DemandReplenishmentController {
  constructor(
    private readonly db: DatabaseService,
    private readonly supply: SupplyController,
    private readonly emailService: EmailService,
  ) {}

  private async scope(user: User, writeFinance = false) {
    const organizationId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(org && !org.suspended && org.workspaceMode !== "SANDBOX", "Choose an active live workspace");
    const role = resolveEffectiveRole(user, org);
    const finance = role === "founder" || role === "ca";
    const policy = org.accessRules?.find((r) => r.userId === user.id);
    if (policy) throw new ForbiddenException("Demand & replenishment requires full operations access");
    if (writeFinance && !finance) {
      throw new ForbiddenException(
        "Founder or CA role required for this replenishment configuration or approval",
      );
    }
    return { org, role, finance, organizationId };
  }

  private async appendEvents(user: User, history: OperationsEvent[], payloads: DemandReplenishmentEvent[]) {
    let seq = history.length;
    for (const p of payloads) {
      seq += 1;
      const e = event(user, seq, p);
      await this.db.insertOne("operationsEvents", e);
      history.push(e);
    }
  }

  private params(horizon?: string, delay?: string, demand?: string) {
    const result = scenario
      .pick({ horizon: true, delay: true, demand: true })
      .safeParse({ horizon, delay, demand });
    check(result.success, "Use 1–90 forecast days, 0–90 delay days and 0–300% demand.");
    return result.data;
  }
  private visible(p: ReplenishmentProposal, finance: boolean) {
    return finance ? p : { ...p, rationale: "", eoqQty: null, unitCostInr: null, estimatedSpendPaisa: null };
  }
  @Get()
  @ApiOperation({
    summary:
      "Load PLAN 43 predictive demand forecasts, confidence intervals, EOQ, working-capital caps, backtesting, drift & replenishment proposals",
  })
  @ApiQuery({ name: "horizon", required: false })
  @ApiQuery({ name: "delay", required: false })
  @ApiQuery({ name: "demand", required: false })
  @ApiOkResponse({ description: "Predictive demand & replenishment snapshot." })
  async read(
    @CurrentUser() user: User,
    @Query("horizon") horizon?: string,
    @Query("delay") delay?: string,
    @Query("demand") demand?: string,
  ) {
    return this.db.readSnapshot(async () => {
      const { finance, organizationId } = await this.scope(user);
      const [d, stocks, monitors, history] = await Promise.all([
        this.supply.load(organizationId),
        this.db.findMany("darkStoreStocks", { organizationId }),
        this.db.findMany("pinCodeMonitors", { organizationId }),
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
      ]);
      return buildDemandReplenishmentSnapshot({
        d,
        stocks,
        monitors,
        history,
        finance,
        ...this.params(horizon, delay, demand),
      });
    });
  }

  @Post("config")
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Save EOQ ordering cost, carrying rate %, working capital budget, service-level Z & drift threshold",
  })
  @ApiZodBody(OptConfigSchema)
  @ApiOkResponse({ description: "Optimization config saved." })
  async saveConfig(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = OptConfigSchema.safeParse(raw);
    check(parsed.success, "Check ordering cost, carrying rate, working capital budget, and service-level Z.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const config = {
        ...parsed.data,
        updatedBy: user.email,
        updatedAt: new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "drConfig", config }]);
      return { ok: true, config };
    });
  }

  @Post("evaluate-models")
  @Roles("founder", "ca")
  @ApiOperation({
    summary: "Run historical backtesting across all SKUs and persist a new model version history snapshot",
  })
  @ApiOkResponse({ description: "Model evaluation version records persisted." })
  async evaluateModels(
    @CurrentUser() user: User,
    @Query("horizon") horizon?: string,
    @Query("delay") delay?: string,
    @Query("demand") demand?: string,
  ) {
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const [d, stocks, monitors, history] = await Promise.all([
        this.supply.load(organizationId),
        this.db.findMany("darkStoreStocks", { organizationId }),
        this.db.findMany("pinCodeMonitors", { organizationId }),
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
      ]);
      const state = reconstructDrState(history);
      const snap = buildDemandReplenishmentSnapshot({
        d,
        stocks,
        monitors,
        history,
        finance,
        ...this.params(horizon, delay, demand),
      });
      check(snap.rows.length > 0, "Add a SKU before evaluating models.");
      const versionTag = `v${new Set(state.modelVersions.map((m) => m.version)).size + 1}.${new Date().toISOString().slice(0, 10).replaceAll("-", "")}`;
      const nowIso = new Date().toISOString();
      const events: DemandReplenishmentEvent[] = [];
      const records: ModelVersionRecord[] = [];
      for (const r of snap.rows) {
        const bestName =
          r.modelUsed === "HUMAN_OVERRIDE" || r.modelUsed === "COLD_START"
            ? (r.backtestModels.sort((a, b) => (a.wapePct ?? 999) - (b.wapePct ?? 999))[0]?.model ??
              "MOVING_AVG_7D")
            : r.modelUsed;
        const bestScore = r.backtestModels.find((m) => m.model === bestName);
        const rec: ModelVersionRecord = {
          id: `mdl_${randomUUID().slice(0, 10)}`,
          version: versionTag,
          sku: r.sku,
          selectedModel: bestName,
          wapePct: bestScore?.wapePct ?? null,
          biasPct: bestScore?.biasPct ?? null,
          mae: bestScore?.mae ?? null,
          rmse: bestScore?.rmse ?? null,
          driftStatus: r.driftStatus,
          evaluatedAt: nowIso,
          evaluatedBy: user.email,
          testedDays: bestScore?.testedDays ?? 0,
          forecastModel: r.modelUsed,
          forecastUnits: r.forecastMean,
          horizon: snap.scenario.horizon,
        };
        records.push(rec);
        events.push({ kind: "drModelVersion", record: rec });
      }
      if (events.length) await this.appendEvents(user, history, events);
      return { ok: true, version: versionTag, evaluatedCount: records.length, records };
    });
  }

  @Post("overrides")
  @Roles("founder", "ca")
  @ApiOperation({
    summary: "Apply a human forecast override for a SKU with mandatory reason and expiry date",
  })
  @ApiZodBody(OverrideSchema)
  @ApiOkResponse({ description: "Forecast override stored." })
  async setOverride(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = OverrideSchema.safeParse(raw);
    check(parsed.success, "Provide SKU, daily rate >= 0, horizon, reason, and expiry date.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      check(parsed.data.expiresOn >= today(), "Override expiry must be today or later.");
      check(
        (await this.db.findMany("skus", { organizationId })).some(
          (s) => norm(s.internalSku) === norm(parsed.data.sku),
        ),
        "Unknown SKU.",
      );
      const override = {
        ...parsed.data,
        sku: norm(parsed.data.sku),
        createdBy: user.email,
        createdAt: new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "drOverride", override }]);
      return { ok: true, override };
    });
  }

  @Delete("overrides/:sku")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Remove an active human forecast override for a SKU" })
  @ApiOkResponse({ description: "Override removed." })
  async removeOverride(@CurrentUser() user: User, @Param("sku") sku: string) {
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      check(reconstructDrState(history).overrides.has(norm(sku)), "No override for this SKU.");
      await this.appendEvents(user, history, [{ kind: "drOverrideRemove", sku: norm(sku) }]);
      return { ok: true, removedSku: norm(sku) };
    });
  }

  @Post("proposals")
  @ApiOperation({
    summary: "Create an approval-based suggested purchase order proposal grounded in forecast & constraints",
  })
  @ApiZodBody(CreateProposalSchema)
  @ApiOkResponse({ description: "Pending replenishment proposal created." })
  async createProposal(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = CreateProposalSchema.safeParse(raw);
    check(parsed.success, "Provide SKU, supplier, and positive recommended qty.");
    const result = await this.submitProposals(user, {
      items: [parsed.data],
      scenario: parsed.data.scenario ?? this.params(),
    });
    return { ok: true, proposal: result.proposals[0] };
  }

  @Post("proposals/batch")
  @ApiOperation({ summary: "Queue funded recommendations for independent approval in one transaction" })
  @ApiZodBody(BatchProposalSchema)
  @ApiOkResponse({ description: "Proposals saved for review." })
  async batch(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = BatchProposalSchema.safeParse(raw);
    check(parsed.success, "Choose up to 100 funded SKUs from the current scenario.");
    return this.submitProposals(user, parsed.data);
  }
  private async submitProposals(user: User, request: z.infer<typeof BatchProposalSchema>) {
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [d, stocks, monitors, history] = await Promise.all([
        this.supply.load(organizationId),
        this.db.findMany("darkStoreStocks", { organizationId }),
        this.db.findMany("pinCodeMonitors", { organizationId }),
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
      ]);
      const params = request.scenario;
      const snap = buildDemandReplenishmentSnapshot({
        d,
        stocks,
        monitors,
        history,
        finance: true,
        ...params,
      });
      const proposals: ReplenishmentProposal[] = [];
      for (const item of request.items) {
        const skuKey = norm(item.sku);
        const skuObj = d.skus.find((s) => norm(s.internalSku) === skuKey);
        check(skuObj, `Unknown SKU ${item.sku}.`);
        const row = snap.rows.find((r) => norm(r.sku) === skuKey);
        check(row && row.supplier && row.leadDays, "Set a supplier plan with lead time before ordering.");
        check(
          !proposals.some((p) => p.sku === skuKey) &&
            !snap.proposals.some((p) => p.sku === skuKey && isOpen(p)),
          "This SKU already has an open proposal.",
        );
        check(norm(row.supplier) === norm(item.supplier), "Use the planned supplier.");
        const cappedQty = item.recommendedQty;
        check(cappedQty >= row.moq && cappedQty % row.pack === 0, "Check minimum quantity and pack size.");
        check(cappedQty <= row.capitalConstrainedQty, "Quantity exceeds the current funded recommendation.");
        const unitCost = skuObj.baseCogs;
        check(unitCost && paisa(unitCost) > 0, "Set a positive SKU cost before ordering.");
        const spendPaisa = safe(paisa(unitCost) * cappedQty);
        const proposal: ReplenishmentProposal = {
          id: `prp_${randomUUID().slice(0, 10)}`,
          sku: skuKey,
          supplier: row.supplier,
          requestScenario: params,
          requesterId: user.id,
          recommendedQty: item.recommendedQty,
          capitalConstrainedQty: cappedQty,
          eoqQty: row.eoqQty ?? 0,
          moq: row?.moq ?? 1,
          pack: row?.pack ?? 1,
          unitCostInr: unitCost,
          estimatedSpendPaisa: spendPaisa,
          rationale:
            item.rationale ||
            (row ? row.explainability.join(" · ") : `Suggested replenishment for ${skuKey}`),
          modelUsed: row?.modelUsed ?? "COLD_START",
          status: "PENDING_APPROVAL",
          requestedBy: user.email,
          requestedAt: new Date().toISOString(),
          ...(item.supplierEmail ? { supplierEmail: item.supplierEmail } : {}),
        };
        proposals.push(proposal);
      }
      await this.appendEvents(
        user,
        history,
        proposals.map((proposal) => ({ kind: "drProposal", proposal })),
      );
      return { ok: true, proposals: proposals.map((p) => this.visible(p, finance)) };
    });
  }

  @Post("proposals/:id/decision")
  @Roles("founder", "ca")
  @ApiOperation({
    summary: "Approve or reject a replenishment proposal (Maker-Checker: requester cannot self-approve)",
  })
  @ApiZodBody(ProposalDecisionSchema)
  @ApiOkResponse({ description: "Decision persisted." })
  async decideProposal(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = ProposalDecisionSchema.safeParse(raw);
    check(parsed.success, "Provide decision and note.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructDrState(history);
      const existing = state.proposals.find((p) => p.id === id);
      if (!existing) throw new NotFoundException("Proposal not found.");
      check(existing.status === "PENDING_APPROVAL", "Proposal already decided.");
      check(
        existing.requesterId !== user.id && existing.requestedBy.toLowerCase() !== user.email.toLowerCase(),
        "Maker-Checker: requester cannot approve or reject their own replenishment proposal.",
      );
      if (parsed.data.decision === "APPROVED") {
        const d = await this.supply.load(organizationId);
        const snap = buildDemandReplenishmentSnapshot({
          d,
          finance: true,
          ...existing.requestScenario,
          history: history.filter((e) => e.payload.kind !== "drProposal" || e.payload.proposal.id !== id),
          stocks: await this.db.findMany("darkStoreStocks", { organizationId }),
          monitors: await this.db.findMany("pinCodeMonitors", { organizationId }),
        });
        const row = snap.rows.find((r) => r.sku === existing.sku);
        check(
          row &&
            row.unitCostInr === existing.unitCostInr &&
            row.supplier === existing.supplier &&
            existing.recommendedQty <= row.capitalConstrainedQty &&
            existing.recommendedQty >= row.moq &&
            existing.recommendedQty % row.pack === 0,
          "Stock, supplier or budget changed. Reject and regenerate the proposal.",
        );
      }
      const updated: ReplenishmentProposal = {
        ...existing,
        status: parsed.data.decision,
        decidedBy: user.email,
        decidedAt: new Date().toISOString(),
        decisionNote: parsed.data.note,
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal: updated }]);
      return { ok: true, proposal: updated };
    });
  }

  @Post("proposals/:id/notify-supplier")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Notify supplier for an approved replenishment PO via EmailService" })
  @ApiZodBody(SupplierNotifySchema)
  @ApiOkResponse({ description: "Supplier notification delivery result." })
  async notifySupplier(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = SupplierNotifySchema.safeParse(raw);
    check(parsed.success, "Provide a valid supplier email.");
    const attempt = randomUUID();
    const pending = await this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const p = reconstructDrState(history).proposals.find((p) => p.id === id);
      check(p?.status === "APPROVED", "Only approved, unsent orders can be emailed.");
      check(
        !p.supplierEmail || p.supplierEmail.toLowerCase() === parsed.data.supplierEmail.toLowerCase(),
        "Use the approved supplier email.",
      );
      check(
        p.supplierNotificationStatus !== "PROCESSING" || Date.parse(p.notifyStartedAt!) < Date.now() - 120000,
        "Notification already in progress.",
      );
      const proposal = {
        ...p,
        supplierEmail: parsed.data.supplierEmail,
        notificationAttempt: attempt,
        notifyStartedAt: new Date().toISOString(),
        supplierNotificationStatus: "PROCESSING",
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal }]);
      return proposal;
    });
    // Keep external delivery outside retried MongoDB transactions.
    const mail = await this.emailService
      .sendTransactional({
        idempotencyKey: "replenish-" + user.activeOrganizationId + "-" + id,
        to: pending.supplierEmail,
        subject: `PulseShelf PO ${id} · ${pending.sku} (${pending.recommendedQty} units)`,
        text: `Hello ${pending.supplier},\nPlease confirm dispatch of ${pending.recommendedQty} units of ${pending.sku}.\nOrder reference ${id}\n${parsed.data.message ?? ""}`,
      })
      .catch(() => ({ delivered: false, driver: "resend" as const }));
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const current = reconstructDrState(history).proposals.find((p) => p.id === id);
      check(current?.notificationAttempt === attempt, "This notification was superseded.");
      const proposal: ReplenishmentProposal = {
        ...current,
        status: mail.delivered ? "SUPPLIER_NOTIFIED" : "APPROVED",
        supplierNotificationStatus: mail.delivered
          ? "SENT_EMAIL"
          : mail.driver === "simulated_dev"
            ? "SIMULATED"
            : "FAILED",
        ...(mail.delivered ? { supplierNotifiedAt: new Date().toISOString() } : {}),
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal }]);
      return { ok: mail.delivered, proposal };
    });
  }

  @Post("proposals/:id/cancel")
  @Roles("founder", "ca")
  @ApiZodBody(CancelProposalSchema)
  @ApiOperation({ summary: "Cancel an approved unsent proposal and release its budget" })
  @ApiOkResponse({ description: "Proposal cancelled." })
  async cancel(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = CancelProposalSchema.safeParse(raw);
    check(parsed.success, "Give a cancellation reason.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const p = reconstructDrState(history).proposals.find((p) => p.id === id);
      check(
        p?.status === "APPROVED" && p.supplierNotificationStatus !== "PROCESSING",
        "Only approved, unsent orders can be cancelled.",
      );
      const proposal: ReplenishmentProposal = {
        ...p,
        status: "CANCELLED",
        decisionNote: parsed.data.note,
        decidedBy: user.email,
        decidedAt: new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal }]);
      return { ok: true, proposal };
    });
  }

  @Post("proposals/:id/dispatch")
  @ApiOperation({
    summary: "Record supplier dispatch tracking details for an approved/notified replenishment PO",
  })
  @ApiZodBody(DispatchProposalSchema)
  @ApiOkResponse({ description: "Dispatch tracking saved." })
  async recordDispatch(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = DispatchProposalSchema.safeParse(raw);
    check(parsed.success, "Provide carrier, tracking ref, dispatched qty, and ETA date.");
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructDrState(history);
      const existing = state.proposals.find((p) => p.id === id);
      if (!existing) throw new NotFoundException("Proposal not found.");
      check(
        existing.status === "APPROVED" || existing.status === "SUPPLIER_NOTIFIED",
        "Proposal must be approved or supplier-notified before recording dispatch.",
      );
      check(
        existing.supplierNotificationStatus !== "PROCESSING",
        "Wait for supplier notification to finish.",
      );
      check(
        parsed.data.dispatchedQty <= existing.recommendedQty && parsed.data.etaDate >= today(),
        "Check dispatched quantity and expected arrival.",
      );
      const updated: ReplenishmentProposal = {
        ...existing,
        status: "DISPATCHED",
        dispatch: {
          ...parsed.data,
          dispatchedAt: new Date().toISOString(),
        },
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal: updated }]);
      return { ok: true, proposal: this.visible(updated, finance) };
    });
  }

  @Post("proposals/:id/verify-restock")
  @ApiOperation({ summary: "Verify actual restock against dispatched replenishment proposal" })
  @ApiZodBody(VerifyRestockSchema)
  @ApiOkResponse({ description: "Restock verified and variance recorded." })
  async verifyRestock(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = VerifyRestockSchema.safeParse(raw);
    check(parsed.success, "Provide received qty, GRN reference, and batch number.");
    return this.db.runTransaction(async () => {
      const { organizationId, finance, role } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructDrState(history);
      const existing = state.proposals.find((p) => p.id === id);
      if (!existing) throw new NotFoundException("Proposal not found.");
      check(
        existing.status === "DISPATCHED" && existing.dispatch,
        "Record supplier dispatch before verifying restock.",
      );
      const receipt = parsed.data;
      const day = today();
      check(
        receipt.manufacturedDate <= day && receipt.expiryDate > day,
        "Check manufacture and expiry dates.",
      );
      const total = (existing.restock?.receivedQty ?? 0) + receipt.receivedQty;
      check(total <= existing.dispatch.dispatchedQty, "Received units exceed dispatch.");
      check(
        !receipt.closeShort || (receipt.shortReason && total < existing.recommendedQty),
        "Give a reason to close a shortage.",
      );
      const complete = total === existing.recommendedQty || receipt.closeShort;
      check(
        total < existing.dispatch.dispatchedQty || complete,
        "Document the supplier shortage before final receipt.",
      );
      const d = await this.supply.load(organizationId);
      const batch = norm(receipt.batchNumber),
        warehouse = norm(receipt.warehouse);
      check(!d.oms?.wmsHolds?.includes(JSON.stringify([existing.sku, batch])), "Batch is under recall.");
      check(
        !d.inventoryBatches.some(
          (l) => norm(l.internalSku) === existing.sku && norm(l.batchNumber) === batch,
        ),
        "Batch already exists in supply inventory. Check the original receipt.",
      );
      check(
        !history.some(
          (e) =>
            e.payload.kind === "wmsMovement" &&
            e.payload.movement.type === "GOODS_RECEIPT" &&
            e.payload.movement.sku === existing.sku &&
            e.payload.movement.batchNumber === batch,
        ),
        "Batch already received in WMS.",
      );
      const input = action.safeParse({
        kind: "vendorReceipt",
        supplier: existing.supplier,
        receipt: receipt.grnRef,
        warehouse,
        sku: existing.sku,
        ordered: complete
          ? existing.recommendedQty - (existing.restock?.receivedQty ?? 0)
          : receipt.receivedQty,
        received: receipt.receivedQty,
        rejected: 0,
        due: existing.dispatch.etaDate,
        arrived: day,
        evidence: id,
      });
      check(input.success, "Check receipt details.");
      await this.supply.commit(d, input.data, user, role);
      const lotId = "restock_" + randomUUID(),
        now = new Date().toISOString();
      await this.db.insertOne("inventoryBatches", {
        id: lotId,
        organizationId,
        internalSku: existing.sku,
        batchNumber: batch,
        warehouseLocation: warehouse,
        manufacturedDate: receipt.manufacturedDate,
        expiryDate: receipt.expiryDate,
        qtyAvailable: receipt.receivedQty,
        cartonCount: Math.ceil(receipt.receivedQty / existing.pack),
        createdAt: now,
        updatedAt: now,
      });
      const verified = { ...receipt, verifiedAt: now, verifiedBy: user.email, lotId };
      const updated: ReplenishmentProposal = {
        ...existing,
        status: complete ? "VERIFIED_RESTOCKED" : "DISPATCHED",
        receipts: [...(existing.receipts ?? []), verified],
        restock: { ...verified, receivedQty: total, varianceQty: total - existing.recommendedQty },
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal: updated }]);
      return { ok: true, proposal: this.visible(updated, finance) };
    });
  }

  @Get("export")
  @ApiOperation({
    summary: "Export forecasts, replenishment proposals, or backtest scores as formula-safe CSV",
  })
  @ApiQuery({ name: "type", required: false, enum: ["forecasts", "proposals", "backtest"] })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async exportCsv(
    @CurrentUser() user: User,
    @Query("type") type: string | undefined,
    @Res() res: Response,
    @Query("horizon") horizon?: string,
    @Query("delay") delay?: string,
    @Query("demand") demand?: string,
  ) {
    const resolved = type === "proposals" || type === "backtest" ? type : "forecasts";
    const { fileName, csv } = await this.db.readSnapshot(async () => {
      const { finance, organizationId } = await this.scope(user);
      const [d, stocks, monitors, history] = await Promise.all([
        this.supply.load(organizationId),
        this.db.findMany("darkStoreStocks", { organizationId }),
        this.db.findMany("pinCodeMonitors", { organizationId }),
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
      ]);
      check(!type || ["forecasts", "proposals", "backtest"].includes(type), "Unknown report.");
      const snap = buildDemandReplenishmentSnapshot({
        d,
        stocks,
        monitors,
        history,
        finance,
        ...this.params(horizon, delay, demand),
      });
      return buildDrExportCsv(resolved, snap, finance);
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }
}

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
import { check, norm } from "../tax/finance";
import { event, type OperationsEvent } from "./operations";
import {
  CreateProposalSchema,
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
      throw new ForbiddenException("Founder or CA role required for this replenishment configuration or approval");
    }
    return { org, role, finance, organizationId };
  }

  private async appendEvents(
    user: User,
    history: OperationsEvent[],
    payloads: DemandReplenishmentEvent[],
  ) {
    let seq = history.length;
    for (const p of payloads) {
      seq += 1;
      const e = event(user, seq, p);
      await this.db.insertOne("operationsEvents", e);
      history.push(e);
    }
  }

  @Get()
  @ApiOperation({ summary: "Load PLAN 43 predictive demand forecasts, confidence intervals, EOQ, working-capital caps, backtesting, drift & replenishment proposals" })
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
        horizon: horizon ? Number(horizon) : undefined,
        delay: delay ? Number(delay) : undefined,
        demand: demand ? Number(demand) : undefined,
      });
    });
  }

  @Post("config")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Save EOQ ordering cost, carrying rate %, working capital budget, service-level Z & drift threshold" })
  @ApiZodBody(OptConfigSchema)
  @ApiOkResponse({ description: "Optimization config saved." })
  async saveConfig(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = OptConfigSchema.safeParse(raw);
    check(parsed.success, "Check ordering cost, carrying rate, working capital budget, and service-level Z.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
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
  @ApiOperation({ summary: "Run historical backtesting across all SKUs and persist a new model version history snapshot" })
  @ApiOkResponse({ description: "Model evaluation version records persisted." })
  async evaluateModels(@CurrentUser() user: User) {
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
      const snap = buildDemandReplenishmentSnapshot({ d, stocks, monitors, history, finance });
      const versionTag = `v${state.modelVersions.length + 1}.${new Date().toISOString().slice(0, 10).replaceAll("-", "")}`;
      const nowIso = new Date().toISOString();
      const events: DemandReplenishmentEvent[] = [];
      const records: ModelVersionRecord[] = [];
      for (const r of snap.rows) {
        const bestName =
          r.modelUsed === "HUMAN_OVERRIDE" || r.modelUsed === "COLD_START"
            ? (r.backtestModels.sort((a, b) => (a.wapePct ?? 999) - (b.wapePct ?? 999))[0]?.model ?? "MOVING_AVG_7D")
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
  @ApiOperation({ summary: "Apply a human forecast override for a SKU with mandatory reason and expiry date" })
  @ApiZodBody(OverrideSchema)
  @ApiOkResponse({ description: "Forecast override stored." })
  async setOverride(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = OverrideSchema.safeParse(raw);
    check(parsed.success, "Provide SKU, daily rate >= 0, horizon, reason, and expiry date.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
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
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      await this.appendEvents(user, history, [{ kind: "drOverrideRemove", sku: norm(sku) }]);
      return { ok: true, removedSku: norm(sku) };
    });
  }

  @Post("proposals")
  @ApiOperation({ summary: "Create an approval-based suggested purchase order proposal grounded in forecast & constraints" })
  @ApiZodBody(CreateProposalSchema)
  @ApiOkResponse({ description: "Pending replenishment proposal created." })
  async createProposal(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = CreateProposalSchema.safeParse(raw);
    check(parsed.success, "Provide SKU, supplier, and positive recommended qty.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const [d, stocks, monitors, history] = await Promise.all([
        this.supply.load(organizationId),
        this.db.findMany("darkStoreStocks", { organizationId }),
        this.db.findMany("pinCodeMonitors", { organizationId }),
        this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } }),
      ]);
      const skuKey = norm(parsed.data.sku);
      const skuObj = d.skus.find((s) => norm(s.internalSku) === skuKey);
      check(skuObj, `Unknown SKU ${parsed.data.sku}.`);
      const snap = buildDemandReplenishmentSnapshot({ d, stocks, monitors, history, finance: true });
      const row = snap.rows.find((r) => norm(r.sku) === skuKey);
      const unitCost = skuObj.baseCogs ?? null;
      const cappedQty = row?.capitalConstrainedQty || parsed.data.recommendedQty;
      const spendPaisa = unitCost ? safe(paisa(unitCost) * parsed.data.recommendedQty) : null;

      const proposal: ReplenishmentProposal = {
        id: `prp_${randomUUID().slice(0, 10)}`,
        sku: skuKey,
        supplier: parsed.data.supplier,
        recommendedQty: parsed.data.recommendedQty,
        capitalConstrainedQty: cappedQty,
        eoqQty: row?.eoqQty ?? parsed.data.recommendedQty,
        moq: row?.moq ?? 1,
        pack: row?.pack ?? 1,
        unitCostInr: unitCost,
        estimatedSpendPaisa: spendPaisa,
        rationale:
          parsed.data.rationale ||
          (row ? row.explainability.join(" · ") : `Suggested replenishment for ${skuKey}`),
        modelUsed: row?.modelUsed ?? "COLD_START",
        status: "PENDING_APPROVAL",
        requestedBy: user.email,
        requestedAt: new Date().toISOString(),
        ...(parsed.data.supplierEmail ? { supplierEmail: parsed.data.supplierEmail } : {}),
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal }]);
      return { ok: true, proposal };
    });
  }

  @Post("proposals/:id/decision")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Approve or reject a replenishment proposal (Maker-Checker: requester cannot self-approve)" })
  @ApiZodBody(ProposalDecisionSchema)
  @ApiOkResponse({ description: "Decision persisted." })
  async decideProposal(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = ProposalDecisionSchema.safeParse(raw);
    check(parsed.success, "Provide decision and note.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructDrState(history);
      const existing = state.proposals.find((p) => p.id === id);
      if (!existing) throw new NotFoundException("Proposal not found.");
      check(existing.status === "PENDING_APPROVAL", "Proposal already decided.");
      check(
        existing.requestedBy.toLowerCase() !== user.email.toLowerCase(),
        "Maker-Checker: requester cannot approve or reject their own replenishment proposal.",
      );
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
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructDrState(history);
      const existing = state.proposals.find((p) => p.id === id);
      if (!existing) throw new NotFoundException("Proposal not found.");
      check(
        existing.status === "APPROVED" || existing.status === "SUPPLIER_NOTIFIED",
        "Approve this replenishment proposal before notifying the supplier.",
      );
      const mail = await this.emailService.sendTransactional({
        to: parsed.data.supplierEmail,
        subject: `PulseShelf Replenishment PO ${existing.id} — ${existing.sku} (${existing.recommendedQty} units)`,
        text:
          parsed.data.message ||
          `Hello ${existing.supplier},\nPlease confirm dispatch for ${existing.sku}: ${existing.recommendedQty} units.\nReference: ${existing.id}\nRationale: ${existing.rationale}`,
      });
      const updated: ReplenishmentProposal = {
        ...existing,
        status: "SUPPLIER_NOTIFIED",
        supplierEmail: parsed.data.supplierEmail,
        supplierNotifiedAt: new Date().toISOString(),
        supplierNotificationStatus: mail.delivered ? "SENT_EMAIL" : mail.error ? "FAILED" : "SENT_SIMULATED",
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal: updated }]);
      return { ok: true, proposal: updated };
    });
  }

  @Post("proposals/:id/dispatch")
  @ApiOperation({ summary: "Record supplier dispatch tracking details for an approved/notified replenishment PO" })
  @ApiZodBody(DispatchProposalSchema)
  @ApiOkResponse({ description: "Dispatch tracking saved." })
  async recordDispatch(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = DispatchProposalSchema.safeParse(raw);
    check(parsed.success, "Provide carrier, tracking ref, dispatched qty, and ETA date.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructDrState(history);
      const existing = state.proposals.find((p) => p.id === id);
      if (!existing) throw new NotFoundException("Proposal not found.");
      check(
        existing.status === "APPROVED" || existing.status === "SUPPLIER_NOTIFIED",
        "Proposal must be approved or supplier-notified before recording dispatch.",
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
      return { ok: true, proposal: updated };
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
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany("operationsEvents", { organizationId }, { sort: { sequence: 1 } });
      const state = reconstructDrState(history);
      const existing = state.proposals.find((p) => p.id === id);
      if (!existing) throw new NotFoundException("Proposal not found.");
      check(existing.status === "DISPATCHED", "Record supplier dispatch before verifying restock.");
      const updated: ReplenishmentProposal = {
        ...existing,
        status: "VERIFIED_RESTOCKED",
        restock: {
          ...parsed.data,
          verifiedAt: new Date().toISOString(),
          verifiedBy: user.email,
          varianceQty: parsed.data.receivedQty - existing.recommendedQty,
        },
      };
      await this.appendEvents(user, history, [{ kind: "drProposal", proposal: updated }]);
      return { ok: true, proposal: updated };
    });
  }

  @Get("export")
  @ApiOperation({ summary: "Export forecasts, replenishment proposals, or backtest scores as formula-safe CSV" })
  @ApiQuery({ name: "type", required: false, enum: ["forecasts", "proposals", "backtest"] })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async exportCsv(
    @CurrentUser() user: User,
    @Query("type") type: string | undefined,
    @Res() res: Response,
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
      const snap = buildDemandReplenishmentSnapshot({ d, stocks, monitors, history, finance });
      return buildDrExportCsv(resolved, snap, finance);
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }
}

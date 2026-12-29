import { forecastRequest, forecastHeader, parseDemand, demandIndex } from "./availability-forecast";
import {
  BadRequestException,
  ConflictException,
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
  ServiceUnavailableException,
  UseGuards,
} from "@nestjs/common";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { ApiOkResponse, ApiOperation, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { randomUUID } from "node:crypto";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ApiAuthSecurity, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { assertSafePublicUrl } from "../../common/utils/ssrf-guard.util";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type { User } from "../../database/database.types";
import { EmailService } from "../email/email.service";
import { check } from "../tax/finance";
import { event, type OperationsEvent } from "./operations";
import {
  ALERT_SEVERITIES,
  ALERT_TYPES,
  AlertRulesSchema,
  AssignIncidentSchema,
  CHANNEL_TYPES,
  ChannelUpsertSchema,
  EVIDENCE_TYPES,
  EscalateIncidentSchema,
  EvaluateRequestSchema,
  EvidenceSchema,
  INCIDENT_STATUSES,
  ProgressIncidentSchema,
  PushSubscribeSchema,
  ROOT_CAUSE_CODES,
  ReopenIncidentSchema,
  RootCauseSchema,
  alertTitle,
  assertVerifiedClosure,
  buildEvidenceAttachment,
  buildStockoutExportCsv,
  channelMatchesAlert,
  computeDueAt,
  dispatchChannelAlert,
  encryptChannelTarget,
  evaluateStockoutAlerts,
  formatStockoutAlertMessage,
  maskTarget,
  reconstructAutomationState,
  resolveOwnerForLocation,
  severityRank,
  shouldAutoEscalate,
  toPublicChannel,
  validateWebhookUrl,
  type AlertDeliveryLog,
  type EvaluationSummary,
  type StockoutAutomationEvent,
  type StockoutIncidentRecord,
  type StoredChannelConfig,
} from "./stockout-automation";

const withoutFinance = (message: string) =>
  message.replace(/^Estimated lost sales:.*$/gm, "Estimated lost sales: Restricted");
type Delivery = Parameters<typeof dispatchChannelAlert>[0];
type Receipt = Awaited<ReturnType<typeof dispatchChannelAlert>>;

function channelsFor(channels: StoredChannelConfig[], nowIso: string): StoredChannelConfig[] {
  return channels.some((ch) => ch.type === "IN_APP")
    ? channels
    : [
        ...channels,
        {
          id: "ch_default_inapp",
          type: "IN_APP",
          label: "Workspace Alert Inbox",
          enabled: true,
          targetMasked: "Workspace alert inbox",
          targetEnc: "",
          alertTypes: [...ALERT_TYPES],
          minSeverity: "INFO",
          escalationOnly: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ];
}
@ApiTags("Stockout Alerts")
@ApiAuthSecurity()
@Controller("operations/stockout-alerts")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class StockoutAutomationController {
  constructor(
    private readonly db: DatabaseService,
    private readonly emailService: EmailService,
    private readonly controls: PlatformControlsService,
  ) {}

  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  onModuleInit() {
    if (process.env.NODE_ENV === "test" || process.env.STOCKOUT_SCHEDULER === "off") return;
    this.timer = setInterval(
      () => void this.runScheduled().catch(() => console.error("Stockout scheduler error")),
      60000,
    );
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async runScheduled() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (await this.controls.isPaused("pauseOutboundAlerts")) return;
      for (const org of await this.db.findMany("organizations", {})) {
        if (org.suspended || org.workspaceMode === "SANDBOX") continue;
        try {
          const settings = await this.db.findMany(
            "operationsEvents",
            { organizationId: org.id },
            { sort: { sequence: -1 } },
          );
          const rule = settings.find((e) => e.payload.kind === "saRules")?.payload;
          if (rule?.kind !== "saRules" || !rule.rules.intervalMinutes) continue;
          const last = settings.find(
            (e) => e.payload.kind === "saEvaluation" && e.payload.summary.dispatch !== false,
          )?.payload;
          if (
            last?.kind === "saEvaluation" &&
            Date.now() - Date.parse(last.summary.ranAt) < rule.rules.intervalMinutes * 60000
          )
            continue;
          const owner = await this.db.findOne("users", { id: org.ownerUserId });
          if (owner && org.memberIds.includes(owner.id))
            await this.execute({ ...owner, activeOrganizationId: org.id }, true, true);
        } catch {
          console.error("Stockout check failed", org.id);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  // Commit the incident and pending receipt before any external call. Database retries
  // can replay the transaction without sending a second notification.
  private async withDelivery<T>(
    user: User,
    work: (send: (params: Delivery) => Promise<Receipt>) => Promise<T>,
  ) {
    const jobs: { params: Delivery; log: AlertDeliveryLog }[] = [];
    const result = await this.db.runTransaction(async () => {
      jobs.length = 0;
      return work(async (params) => {
        if (params.channel.type === "IN_APP")
          return dispatchChannelAlert({
            ...params,
            messageText: withoutFinance(params.messageText),
          });
        const { channel, incidentId, dedupKey, alertType, severity } = params;
        const log: AlertDeliveryLog = {
          id: "dlv_" + randomUUID(),
          channelId: channel.id,
          channelType: channel.type,
          channelLabel: channel.label,
          targetMasked: channel.targetMasked,
          status: "PENDING",
          sentAt: new Date().toISOString(),
          incidentId,
          dedupKey,
          alertType,
          severity,
        };
        jobs.push({ params, log });
        return { log };
      });
    });
    if (!jobs.length || !result) return result;
    const out = result as {
      delivery?: AlertDeliveryLog;
      deliveries?: AlertDeliveryLog[];
      evaluation?: EvaluationSummary;
      evaluations?: EvaluationSummary[];
      ok?: boolean;
    };
    const org = await this.db.findOne("organizations", { id: user.activeOrganizationId });
    const members = new Set([
      org?.ownerUserId,
      ...(org?.members ?? []).filter((m) => m.role !== "agency_buyer").map((m) => m.userId),
    ]);
    const completed: StockoutAutomationEvent[] = [];
    const queue = [...jobs];
    await Promise.all(
      Array.from({ length: Math.min(5, queue.length) }, async () => {
        while (queue.length) {
          const job = queue.shift()!;
          const { params, log } = job;
          const receipt = await dispatchChannelAlert({
            ...params,
            pushSubscriptions: params.pushSubscriptions.filter(
              (s) => members.has(s.userId) && !org?.accessRules?.some((r) => r.userId === s.userId),
            ),
            messageText: withoutFinance(params.messageText),
          });
          const updated = { ...receipt.log, id: log.id };
          completed.push({ kind: "saDelivery", log: updated });
          if (out.delivery) {
            out.delivery = updated;
            out.ok = updated.status.startsWith("SENT_");
          }
          if (out.deliveries)
            out.deliveries = out.deliveries.map((l) => (l.id === log.id ? updated : l));
          if (out.evaluation) {
            if (updated.status.startsWith("SENT_")) out.evaluation.deliveriesSent++;
            else out.evaluation.deliveriesFailed++;
          }
        }
      }),
    );
    if (out.evaluation) {
      out.evaluation.deliveriesPending = 0;
      completed.push({ kind: "saEvaluation", summary: out.evaluation });
      if (out.evaluations)
        out.evaluations = out.evaluations.map((e) =>
          e.id === out.evaluation!.id ? out.evaluation! : e,
        );
    }
    await this.db.runTransaction(async () => {
      const organizationId = user.activeOrganizationId;
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      await this.appendEvents(user, history, completed);
    });
    return result;
  }

  private async scope(user: User, writeAdmin = false) {
    const organizationId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(
      org && !org.suspended && org.workspaceMode !== "SANDBOX",
      "Choose an active live workspace",
    );
    const role = resolveEffectiveRole(user, org);
    const finance = role === "founder" || role === "ca";
    const policy = org.accessRules?.find((r) => r.userId === user.id);
    if (policy) {
      throw new ForbiddenException("Stockout alert automation requires full operations access");
    }
    if (writeAdmin && !finance) {
      throw new ForbiddenException("Founder or CA role required to change alert rules or channels");
    }
    return { org, role, finance, organizationId };
  }

  private async loadWorkspaceData(organizationId: string) {
    const f = { organizationId };
    const [history, monitors, darkStoreStocks, skus, runs, states, org] = await Promise.all([
      this.db.findMany("operationsEvents", f, { sort: { sequence: 1 } }),
      this.db.findMany("pinCodeMonitors", f),
      this.db.findMany("darkStoreStocks", f),
      this.db.findMany("skus", f),
      this.db.findMany("marketplaceRuns", f),
      this.db.findMany("collectionStates", f),
      this.db.findOne("organizations", { id: organizationId }),
    ]);
    return {
      history,
      monitors,
      darkStoreStocks,
      skus,
      runs,
      monitorMinutes: org?.pinSchedule?.minutes,
      freshness: Object.fromEntries(states.map((s) => [s.platform, s.payload.rules.stock])),
    };
  }

  private async appendEvents(
    user: User,
    history: OperationsEvent[],
    payloads: StockoutAutomationEvent[],
  ) {
    let seq = history.length;
    for (const payload of payloads) {
      seq += 1;
      const entry = event(user, seq, payload);
      await this.db.insertOne("operationsEvents", entry);
      history.push(entry);
    }
  }

  private decorateIncidents(incidents: StockoutIncidentRecord[], finance: boolean, now: number) {
    return incidents
      .map((inc) => ({
        ...inc,
        overdue: inc.status !== "CLOSED" && now > Date.parse(inc.dueAt),
        estimatedLostSalesPaisa: finance ? inc.estimatedLostSalesPaisa : null,
        estimatedLostSalesInr:
          finance && inc.estimatedLostSalesPaisa !== null
            ? inc.estimatedLostSalesPaisa / 100
            : null,
        formattedMessage: formatStockoutAlertMessage(
          {
            ...inc,
            assignedOwner: inc.ownerName,
            estimatedLostSalesPaisa: finance ? inc.estimatedLostSalesPaisa : null,
          },
          finance,
        ),
      }))
      .sort((a, b) => {
        const closedDiff = Number(a.status === "CLOSED") - Number(b.status === "CLOSED");
        if (closedDiff !== 0) return closedDiff;
        const overdueDiff = Number(b.overdue) - Number(a.overdue);
        if (overdueDiff !== 0) return overdueDiff;
        return Date.parse(b.lastAlertAt) - Date.parse(a.lastAlertAt);
      });
  }

  private buildSnapshot(
    data: Awaited<ReturnType<StockoutAutomationController["loadWorkspaceData"]>>,
    userId: string,
    finance: boolean,
    now: number,
    canManageChannels = false,
  ) {
    const state = reconstructAutomationState(data.history);
    const { alerts } = evaluateStockoutAlerts({
      ...data,
      existingIncidents: state.incidents,
      rules: state.rules,
      now,
      includeFinance: finance,
    });
    const incidents = this.decorateIncidents(state.incidents, finance, now);
    const openIncidents = incidents.filter((i) => i.status !== "CLOSED");
    const closedIncidents = incidents.filter((i) => i.status === "CLOSED");
    const unreadCount = state.notifications.filter((n) => !n.readByUserIds.includes(userId)).length;
    const exposure = new Map<string, number>();
    for (const alert of alerts) {
      const key = JSON.stringify([
        alert.platform,
        alert.darkStoreCode.trim().toUpperCase(),
        alert.sku,
      ]);
      exposure.set(key, Math.max(exposure.get(key) ?? 0, alert.estimatedLostSalesPaisa ?? 0));
    }
    const totalEstimatedDailyLossPaisa = finance
      ? [...exposure.values()].reduce((a, b) => a + b, 0)
      : null;
    const byAlertType: Record<string, number> = {};
    for (const a of alerts) byAlertType[a.alertType] = (byAlertType[a.alertType] ?? 0) + 1;

    return {
      ok: true,
      now,
      canConfigure: finance,
      canManageChannels,
      schedulerEnabled: process.env.STOCKOUT_SCHEDULER !== "off" && process.env.NODE_ENV !== "test",
      pushPublicKey: process.env.WEB_PUSH_RELAY_URL ? process.env.WEB_PUSH_PUBLIC_KEY || "" : "",
      summary: {
        totalAlerts: alerts.length,
        criticalAlerts: alerts.filter((a) => a.severity === "CRITICAL").length,
        predictedOosAlerts: alerts.filter((a) => a.alertType.startsWith("PREDICTED_OOS_")).length,
        immediateOosAlerts: alerts.filter((a) => a.alertType === "IMMEDIATE_OOS").length,
        staleDataAlerts: alerts.filter((a) => a.alertType === "STALE_DATA").length,
        restockConfirmedAlerts: alerts.filter((a) => a.alertType === "RESTOCK_CONFIRMED").length,
        openIncidents: openIncidents.length,
        overdueIncidents: openIncidents.filter((i) => i.overdue).length,
        escalatedIncidents: openIncidents.filter((i) => i.escalationLevel > 0).length,
        reopenedIncidents: incidents.filter((i) => i.reopenCount > 0).length,
        closedIncidents: closedIncidents.length,
        suppressedDuplicates: incidents.reduce((sum, i) => sum + i.suppressedCount, 0),
        enabledChannels: channelsFor(state.channels, new Date(now).toISOString()).filter(
          (c) => c.enabled,
        ).length,
        unreadNotifications: unreadCount,
        pushSubscriptionCount: state.pushSubscriptions.length,
        estimatedDailyLossPaisa: totalEstimatedDailyLossPaisa,
        estimatedDailyLossInr:
          totalEstimatedDailyLossPaisa !== null ? totalEstimatedDailyLossPaisa / 100 : null,
        byAlertType,
      },
      rules: state.rules,
      alerts,
      incidents,
      channels: state.channels.map(toPublicChannel),
      notifications: state.notifications.slice(0, 60).map((n) => ({
        ...n,
        message: finance ? n.message : withoutFinance(n.message),
        read: n.readByUserIds.includes(userId),
      })),
      deliveries: state.deliveries.slice(0, 100),
      evaluations: state.evaluations.slice(0, 15),
      pushSubscriptions: state.pushSubscriptions
        .filter((s) => s.userId === userId)
        .map(({ id, label, endpoint, userEmail, createdAt }) => ({
          id,
          label,
          host: (() => {
            try {
              return new URL(endpoint).origin;
            } catch {
              return "browser-push";
            }
          })(),
          userEmail,
          createdAt,
        })),
      taxonomy: {
        alertTypes: ALERT_TYPES,
        severities: ALERT_SEVERITIES,
        channelTypes: CHANNEL_TYPES,
        incidentStatuses: INCIDENT_STATUSES,
        rootCauseCodes: ROOT_CAUSE_CODES,
        evidenceTypes: EVIDENCE_TYPES,
      },
    };
  }

  @Get()
  @ApiOperation({
    summary:
      "Get stockout alerts, intelligent predictions, incidents, notification channels & delivery logs",
  })
  @ApiOkResponse({ description: "Stockout alert automation command center snapshot." })
  async read(@CurrentUser() user: User) {
    return this.db.readSnapshot(async () => {
      const { finance, role, organizationId } = await this.scope(user);
      const data = await this.loadWorkspaceData(organizationId);
      return this.buildSnapshot(data, user.id, finance, Date.now(), role === "founder");
    });
  }

  @Get("forecast")
  @ApiOperation({
    summary: "Project store depletion, shared inventory and verified stockout tasks",
  })
  async forecast(@CurrentUser() user: User) {
    return this.db.readSnapshot(async () => {
      const { finance, organizationId } = await this.scope(user);
      const data = await this.loadWorkspaceData(organizationId);
      const state = reconstructAutomationState(data.history),
        now = Date.now();
      const { alerts, projections, demand } = evaluateStockoutAlerts({
        ...data,
        existingIncidents: state.incidents,
        rules: state.rules,
        now,
        includeFinance: finance,
      });
      const risk = new Map<string, (typeof alerts)[number]>();
      for (const a of alerts)
        if (!risk.has(a.locationKey) && a.alertType !== "RESTOCK_CONFIRMED")
          risk.set(a.locationKey, a);
      const rows = projections
        .map((p) => {
          const a = risk.get(p.locationKey);
          return {
            ...p,
            alert: a?.alertType,
            owner: a?.assignedOwner,
            risk: a?.estimatedLostSalesPaisa ?? null,
            taskUnits: a?.recommendedReplenishmentUnits ?? 0,
            reason: p.reason || a?.reason || "",
          };
        })
        .sort(
          (a, b) => (a.cover ?? Infinity) - (b.cover ?? Infinity) || (b.risk ?? 0) - (a.risk ?? 0),
        );
      const tasks = this.decorateIncidents(state.incidents, finance, now).map((i) => ({
        id: i.id,
        platform: i.platform,
        sku: i.sku,
        store: i.darkStoreCode,
        pin: i.pinCode,
        city: i.city,
        kind: i.alertType,
        status: i.status,
        owner: i.ownerName,
        units: i.recommendedReplenishmentUnits,
        due: i.dueAt,
        level: i.escalationLevel,
        opened: i.reopenedAt ?? i.openedAt,
        verified: i.resolvedByObservationAt,
        closed: i.resolvedAt,
        overdue: i.overdue,
        cycles: i.reopenCount,
      }));
      return {
        now,
        finance,
        rows,
        tasks,
        template: forecastHeader,
        revision: demand.revision,
        lastImport: finance ? demand.lastImport : null,
        scheduled: demand.scheduled,
        interval:
          process.env.STOCKOUT_SCHEDULER === "off" || process.env.NODE_ENV === "test"
            ? 0
            : state.rules.intervalMinutes,
        channels: channelsFor(state.channels, new Date(now).toISOString())
          .filter((c) => c.enabled)
          .map((c) => c.type),
      };
    });
  }

  @Post("forecast")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Import daily store sales and dated season and promotion changes" })
  @ApiZodBody(forecastRequest)
  async importForecast(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = forecastRequest.safeParse(raw);
    check(parsed.success, "Provide a demand file, source reference and current revision.");
    const { csv, evidence, revision } = parsed.data;
    return this.db.runTransaction(async () => {
      const id = user.activeOrganizationId;
      await this.db.lockFinance(id);
      await this.scope(user, true);
      const data = await this.loadWorkspaceData(id);
      const now = Date.now();
      const rows = parseDemand(csv, now);
      const index = demandIndex(data.history, now);
      if (index.revision !== revision)
        throw new ConflictException("Demand inputs changed. Refresh before importing.");
      const ids = new Set<string>();
      const add = (platform: string, store: string, sku: string) =>
        ids.add(JSON.stringify([platform, store.trim().toUpperCase(), sku.trim().toUpperCase()]));
      for (const m of data.monitors) if (m.enabled) add(m.platform, m.darkStoreCode, m.internalSku);
      for (const m of data.darkStoreStocks) add(m.platform, m.darkStoreCode, m.internalSku);
      for (const r of data.runs)
        if (r.payload.status === "Success")
          for (const l of r.payload.lines) if (l.sku && l.store) add(r.platform, l.store, l.sku);
      rows.forEach((r, i) =>
        check(
          ids.has(JSON.stringify([r.platform, r.store, r.sku])),
          "Row " + (i + 2) + " · Register this platform, store and SKU first.",
        ),
      );
      await this.db.insertOne(
        "operationsEvents",
        event(user, data.history.length + 1, { kind: "availabilityDemand", evidence, rows }),
      );
      return { message: rows.length + " demand rows saved.", revision: revision + 1 };
    });
  }

  @Post("evaluate")
  @ApiOperation({
    summary:
      "Evaluate stockout & predictive alerts, suppress duplicates, auto-create/reopen/auto-close incidents, escalate overdue SLAs, and dispatch channels",
  })
  @ApiZodBody(EvaluateRequestSchema, { required: false })
  @ApiOkResponse({ description: "Evaluation summary with updated alerts and incidents." })
  async evaluate(@CurrentUser() user: User, @Body() raw: { dispatch?: boolean } = {}) {
    const parsed = EvaluateRequestSchema.safeParse(raw ?? {});
    check(parsed.success, "Invalid evaluation request.");
    return this.execute(user, parsed.data.dispatch !== false, false);
  }
  private async execute(user: User, shouldDispatch: boolean, scheduled: boolean) {
    const alertsPaused = await this.controls.isPaused("pauseOutboundAlerts");
    if (scheduled && alertsPaused) return { ok: true, paused: true };
    const effectiveDispatch = shouldDispatch && !alertsPaused;
    return this.withDelivery(user, async (send) => {
      const { organizationId, finance, role } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const data = await this.loadWorkspaceData(organizationId);
      const state = reconstructAutomationState(data.history);

      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      if (scheduled) {
        const interval = state.rules.intervalMinutes;
        if (
          !finance ||
          !interval ||
          now - Date.parse(state.evaluations.find((e) => e.dispatch !== false)?.ranAt || "") <
            interval * 60000
        )
          return;
      }
      const { alerts, verifiedRestocks } = evaluateStockoutAlerts({
        ...data,
        existingIncidents: state.incidents,
        rules: state.rules,
        now,
        includeFinance: true, // internal full precision for outbound notifications
      });

      const incidentsById = new Map(state.incidents.map((i) => [i.id, structuredClone(i)]));
      const activeByLoc = new Map<string, StockoutIncidentRecord>();
      const recentClosedByLoc = new Map<string, StockoutIncidentRecord>();
      const reopenWindowMs = state.rules.reopenWindowDays * 86_400_000;

      for (const inc of incidentsById.values()) {
        if (inc.status !== "CLOSED") {
          activeByLoc.set(inc.locationKey, inc);
        } else if (inc.resolvedAt && now - Date.parse(inc.resolvedAt) <= reopenWindowMs) {
          const prev = recentClosedByLoc.get(inc.locationKey);
          if (!prev || (prev.resolvedAt ?? "") < inc.resolvedAt) {
            recentClosedByLoc.set(inc.locationKey, inc);
          }
        }
      }

      const cooldownMs = state.rules.suppressionCooldownMinutes * 60_000;
      const payloads: StockoutAutomationEvent[] = [];
      const changedIncidentIds = new Set<string>();
      const pendingDispatches: Array<{
        alertType: StockoutAlertItemLike["alertType"];
        severity: StockoutAlertItemLike["severity"];
        dedupKey: string;
        incidentId?: string;
        title: string;
        messageText: string;
        isEscalation: boolean;
      }> = [];

      let incidentsCreated = 0;
      let incidentsReopened = 0;
      let incidentsAutoClosed = 0;
      let incidentsEscalated = 0;
      let duplicatesSuppressed = 0;

      const effectiveChannels = channelsFor(state.channels, nowIso);
      type StockoutAlertItemLike = (typeof alerts)[number];

      // A. Process alerts -> create/update/reopen incidents & queue dispatch
      for (const alert of alerts) {
        if (alert.alertType === "RESTOCK_CONFIRMED") continue;
        if (alert.alertType === "STALE_DATA" && !state.rules.autoCreateIncidentForStale) continue;

        const existingOpen = activeByLoc.get(alert.locationKey);
        if (
          alert.alertType === "HIGH_DEMAND_SPIKE" &&
          existingOpen &&
          verifiedRestocks.has(alert.locationKey) &&
          existingOpen.alertType !== "HIGH_DEMAND_SPIKE"
        )
          continue;
        if (existingOpen) {
          existingOpen.lastAlertByType ??= { [existingOpen.alertType]: existingOpen.lastAlertAt };
          const lastTypeIso = existingOpen.lastAlertByType[alert.alertType];
          const lastMs = lastTypeIso ? Date.parse(lastTypeIso) : NaN;
          const withinCooldown = Number.isFinite(lastMs) && now - lastMs < cooldownMs;

          alert.assignedOwner = existingOpen.ownerName;
          alert.formattedMessage = formatStockoutAlertMessage(alert);
          if (
            alert.alertType !== "HIGH_DEMAND_SPIKE" ||
            existingOpen.alertType === "HIGH_DEMAND_SPIKE"
          ) {
            existingOpen.onHandUnits = alert.onHandUnits;
            existingOpen.dailyRunRate = alert.dailyRunRate;
            existingOpen.coverHours = alert.coverHours;
            existingOpen.estimatedLostSalesPaisa = alert.estimatedLostSalesPaisa;
            existingOpen.recommendedReplenishmentUnits = alert.recommendedReplenishmentUnits;
          }
          if (
            severityRank(alert.severity) >= severityRank(existingOpen.severity) &&
            (alert.alertType !== "HIGH_DEMAND_SPIKE" ||
              existingOpen.alertType === "HIGH_DEMAND_SPIKE")
          ) {
            if (severityRank(alert.severity) > severityRank(existingOpen.severity)) {
              existingOpen.dueAt = [
                existingOpen.dueAt,
                computeDueAt(now, alert.severity, state.rules),
              ].sort()[0];
            }
            existingOpen.dedupKey = alert.dedupKey;
            existingOpen.alertType = alert.alertType;
            existingOpen.severity = alert.severity;
            existingOpen.formattedMessage = alert.formattedMessage;
          }
          existingOpen.updatedAt = nowIso;

          if (withinCooldown) {
            existingOpen.suppressedCount += 1;
            existingOpen.lastSuppressedAt = nowIso;
            duplicatesSuppressed += 1;
            changedIncidentIds.add(existingOpen.id);
            const supLog: AlertDeliveryLog = {
              id: `dlv_${randomUUID().slice(0, 12)}`,
              incidentId: existingOpen.id,
              dedupKey: alert.dedupKey,
              alertType: alert.alertType,
              severity: alert.severity,
              channelId: "suppression",
              channelType: "IN_APP",
              channelLabel: "Duplicate Suppression",
              targetMasked: `Cooldown ${state.rules.suppressionCooldownMinutes}m`,
              status: "SUPPRESSED_DUPLICATE",
              sentAt: nowIso,
            };
            payloads.push({ kind: "saDelivery", log: supLog });
            continue;
          }

          // Record new alert type or refresh after cooldown
          if (effectiveDispatch) existingOpen.lastAlertByType[alert.alertType] = nowIso;
          existingOpen.lastAlertAt = nowIso;
          existingOpen.timeline.unshift({
            at: nowIso,
            actor: user.email,
            action: "ALERT_REFRESHED",
            status: existingOpen.status,
            note: alert.reason,
          });
          changedIncidentIds.add(existingOpen.id);
          pendingDispatches.push({
            alertType: alert.alertType,
            severity: alert.severity,
            dedupKey: alert.dedupKey,
            incidentId: existingOpen.id,
            title: `${alertTitle(alert.alertType)} — ${alert.platform} (${alert.sku})`,
            messageText: alert.formattedMessage,
            isEscalation: false,
          });
          continue;
        }

        const recentClosed = recentClosedByLoc.get(alert.locationKey);
        if (
          recentClosed &&
          alert.observedAt &&
          recentClosed.resolvedByObservationAt &&
          Date.parse(alert.observedAt) <= Date.parse(recentClosed.resolvedByObservationAt)
        )
          continue;
        if (recentClosed) {
          recentClosed.acknowledgedAt = null;
          recentClosed.escalationLevel = 0;
          recentClosed.lastEscalatedAt = null;
          recentClosed.dedupKey = alert.dedupKey;
          alert.assignedOwner = recentClosed.ownerName;
          alert.formattedMessage = formatStockoutAlertMessage(alert);
          recentClosed.status = "REOPENED";
          recentClosed.alertType = alert.alertType;
          recentClosed.severity = alert.severity;
          recentClosed.onHandUnits = alert.onHandUnits;
          recentClosed.dailyRunRate = alert.dailyRunRate;
          recentClosed.coverHours = alert.coverHours;
          recentClosed.estimatedLostSalesPaisa = alert.estimatedLostSalesPaisa;
          recentClosed.recommendedReplenishmentUnits = alert.recommendedReplenishmentUnits;
          recentClosed.lastAlertAt = nowIso;
          recentClosed.lastAlertByType = { [alert.alertType]: effectiveDispatch ? nowIso : null };
          recentClosed.reopenedAt = nowIso;
          recentClosed.reopenCount += 1;
          recentClosed.resolvedAt = null;
          recentClosed.resolvedByObservationAt = null;
          recentClosed.closedReason = null;
          recentClosed.dueAt = computeDueAt(now, alert.severity, state.rules);
          recentClosed.formattedMessage = alert.formattedMessage;
          recentClosed.updatedAt = nowIso;
          recentClosed.timeline.unshift({
            at: nowIso,
            actor: "system",
            action: "AUTO_REOPENED",
            status: "REOPENED",
            note: `Recurring ${alert.alertType} detected within ${state.rules.reopenWindowDays}d window: ${alert.reason}`,
          });
          activeByLoc.set(alert.locationKey, recentClosed);
          recentClosedByLoc.delete(alert.locationKey);
          changedIncidentIds.add(recentClosed.id);
          incidentsReopened += 1;
          pendingDispatches.push({
            alertType: alert.alertType,
            severity: alert.severity,
            dedupKey: alert.dedupKey,
            incidentId: recentClosed.id,
            title: `Reopened: ${alertTitle(alert.alertType)} — ${alert.platform} (${alert.sku})`,
            messageText: alert.formattedMessage,
            isEscalation: false,
          });
          continue;
        }

        // Create brand-new incident
        const owner = resolveOwnerForLocation(state.rules, {
          city: alert.city,
          pinCode: alert.pinCode,
          platform: alert.platform,
          darkStoreCode: alert.darkStoreCode,
        });
        const newInc: StockoutIncidentRecord = {
          id: `inc_${randomUUID().slice(0, 10)}`,
          dedupKey: alert.dedupKey,
          locationKey: alert.locationKey,
          ...(alert.monitorId ? { monitorId: alert.monitorId } : {}),
          alertType: alert.alertType,
          severity: alert.severity,
          status: "OPEN",
          platform: alert.platform,
          sku: alert.sku,
          productTitle: alert.productTitle,
          city: alert.city,
          pinCode: alert.pinCode,
          darkStoreCode: alert.darkStoreCode,
          onHandUnits: alert.onHandUnits,
          dailyRunRate: alert.dailyRunRate,
          coverHours: alert.coverHours,
          estimatedLostSalesPaisa: alert.estimatedLostSalesPaisa,
          recommendedReplenishmentUnits: alert.recommendedReplenishmentUnits,
          ownerName: owner.ownerName,
          ownerEmail: owner.ownerEmail,
          openedAt: nowIso,
          lastAlertAt: nowIso,
          dueAt: computeDueAt(now, alert.severity, state.rules),
          acknowledgedAt: null,
          resolvedAt: null,
          resolvedByObservationAt: null,
          closedReason: null,
          reopenCount: 0,
          reopenedAt: null,
          escalationLevel: 0,
          lastEscalatedAt: null,
          suppressedCount: 0,
          lastSuppressedAt: null,
          lastAlertByType: { [alert.alertType]: effectiveDispatch ? nowIso : null },
          overdue: false,
          rootCause: null,
          evidence: [],
          timeline: [
            {
              at: nowIso,
              actor: "system",
              action: "INCIDENT_CREATED",
              status: "OPEN",
              note: alert.reason,
            },
          ],
          formattedMessage: alert.formattedMessage,
          updatedAt: nowIso,
        };
        incidentsById.set(newInc.id, newInc);
        activeByLoc.set(newInc.locationKey, newInc);
        changedIncidentIds.add(newInc.id);
        incidentsCreated += 1;
        pendingDispatches.push({
          alertType: alert.alertType,
          severity: alert.severity,
          dedupKey: alert.dedupKey,
          incidentId: newInc.id,
          title: `${alertTitle(alert.alertType)} — ${alert.platform} (${alert.sku})`,
          messageText: alert.formattedMessage,
          isEscalation: false,
        });
      }

      // B. Auto-close open incidents ONLY on verified fresh restock (>0 units after openedAt)
      for (const inc of activeByLoc.values()) {
        const restock = verifiedRestocks.get(inc.locationKey);
        if (
          restock &&
          !alerts.some((a) => a.locationKey === inc.locationKey && a.alertType === inc.alertType) &&
          restock.qty > 0 &&
          Date.parse(restock.observedAt) > Date.parse(inc.reopenedAt ?? inc.openedAt)
        ) {
          inc.status = "CLOSED";
          inc.onHandUnits = restock.qty;
          inc.estimatedLostSalesPaisa = null;
          inc.recommendedReplenishmentUnits = 0;
          inc.resolvedAt = nowIso;
          inc.resolvedByObservationAt = restock.observedAt;
          inc.closedReason = `Auto-closed after verified restock (${restock.qty} units, source: ${restock.source}).`;
          inc.overdue = false;
          inc.updatedAt = nowIso;
          inc.timeline.unshift({
            at: nowIso,
            actor: "system",
            action: "AUTO_CLOSED_VERIFIED_RESTOCK",
            status: "CLOSED",
            note: inc.closedReason,
          });
          changedIncidentIds.add(inc.id);
          incidentsAutoClosed += 1;
          const hadDispatchedAlert = Object.values(inc.lastAlertByType ?? {}).some((v) =>
            Boolean(v),
          );
          if (hadDispatchedAlert) {
            pendingDispatches.push({
              alertType: "RESTOCK_CONFIRMED",
              severity: "INFO",
              dedupKey: `${inc.locationKey}|RESTOCK_CONFIRMED`,
              incidentId: inc.id,
              title: `Restock confirmed — ${inc.platform} (${inc.sku})`,
              messageText: formatStockoutAlertMessage(
                {
                  ...inc,
                  alertType: "RESTOCK_CONFIRMED",
                  severity: "INFO",
                  onHandUnits: restock.qty,
                  recommendedReplenishmentUnits: 0,
                  assignedOwner: inc.ownerName,
                },
                true,
              ),
              isEscalation: false,
            });
          }
        } else if (effectiveDispatch && shouldAutoEscalate(inc, state.rules, now)) {
          inc.escalationLevel += 1;
          inc.status = "ESCALATED";
          inc.lastEscalatedAt = nowIso;
          inc.overdue = now > Date.parse(inc.dueAt);
          inc.updatedAt = nowIso;
          inc.timeline.unshift({
            at: nowIso,
            actor: "system",
            action: "AUTO_ESCALATED",
            status: "ESCALATED",
            note: `Priority escalation to Level ${inc.escalationLevel} (${inc.overdue ? "SLA overdue" : "Unacknowledged past threshold"}).`,
          });
          changedIncidentIds.add(inc.id);
          incidentsEscalated += 1;
          pendingDispatches.push({
            alertType: inc.alertType,
            severity: inc.severity,
            dedupKey: `${inc.dedupKey}|ESC_L${inc.escalationLevel}`,
            incidentId: inc.id,
            title: `Escalation L${inc.escalationLevel}: ${alertTitle(inc.alertType)} — ${inc.platform}`,
            messageText: inc.formattedMessage,
            isEscalation: true,
          });
        }
      }

      // Persist changed incidents
      for (const id of changedIncidentIds) {
        payloads.push({ kind: "saIncidentUpsert", incident: incidentsById.get(id)! });
      }

      // Dispatch notifications across matching enabled channels
      let deliveriesSent = 0;
      let deliveriesFailed = 0;
      let deliveriesPending = 0;
      if (effectiveDispatch) {
        for (const item of pendingDispatches) {
          for (const ch of effectiveChannels) {
            if (!channelMatchesAlert(ch, item.alertType, item.severity, item.isEscalation)) {
              continue;
            }
            const res = await send({
              channel: ch,
              alertType: item.alertType,
              severity: item.severity,
              dedupKey: item.dedupKey,
              incidentId: item.incidentId,
              title: item.title,
              messageText: item.messageText,
              emailService: this.emailService,
              pushSubscriptions: state.pushSubscriptions,
              orgId: organizationId,
              actor: user.email,
            });
            payloads.push({ kind: "saDelivery", log: res.log });
            if (res.inAppNotification) {
              payloads.push({ kind: "saNotification", notification: res.inAppNotification });
            }
            if (res.log.status === "PENDING") deliveriesPending++;
            else if (!res.log.status.startsWith("SENT_")) deliveriesFailed += 1;
            else deliveriesSent += 1;
          }
        }
      }

      const summary: EvaluationSummary = {
        dispatch: effectiveDispatch,
        id: `evl_${randomUUID().slice(0, 10)}`,
        ranAt: nowIso,
        actor: user.email,
        alertsDetected: alerts.length,
        incidentsCreated,
        incidentsReopened,
        incidentsAutoClosed,
        incidentsEscalated,
        deliveriesSent,
        duplicatesSuppressed,
        deliveriesFailed,
        deliveriesPending,
      };
      payloads.push({ kind: "saEvaluation", summary });

      await this.appendEvents(user, data.history, payloads);
      const snapshot = this.buildSnapshot(data, user.id, finance, now, role === "founder");
      return {
        ...snapshot,
        evaluation: summary,
      };
    });
  }

  @Post("rules")
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Configure stockout alert thresholds, suppression cooldown, SLA deadlines and regional owners",
  })
  @ApiZodBody(AlertRulesSchema)
  @ApiOkResponse({ description: "Updated alert rules." })
  async saveRules(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = AlertRulesSchema.safeParse(raw);
    check(parsed.success, "Check alert threshold, SLA, cooldown and owner email fields.");
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const rules = {
        ...parsed.data,
        updatedAt: new Date().toISOString(),
        updatedBy: user.email,
      };
      await this.appendEvents(user, history, [{ kind: "saRules", rules }]);
      return { ok: true, rules };
    });
  }

  @Post("channels")
  @Roles("founder")
  @ApiOperation({
    summary:
      "Create or update a notification channel (In-App, Email, WhatsApp, SMS, Slack, Teams, Webhook, Web Push)",
  })
  @ApiZodBody(ChannelUpsertSchema)
  @ApiOkResponse({ description: "Saved notification channel with secrets masked." })
  async upsertChannel(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = ChannelUpsertSchema.safeParse(raw);
    check(parsed.success, "Check channel type, label, target and alert filter selections.");
    const input = parsed.data;
    if (["SLACK", "TEAMS", "WEBHOOK"].includes(input.type) && input.target) {
      try {
        validateWebhookUrl(input.target);
        await assertSafePublicUrl(input.target, { allowOfflineMockExample: true });
      } catch (e) {
        throw new BadRequestException((e as Error).message);
      }
    }
    if (
      input.type === "EMAIL" &&
      (!input.id || input.target) &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.target)
    ) {
      throw new BadRequestException("Enter a valid email recipient for the Email channel.");
    }
    if (["SLACK", "TEAMS", "WEBHOOK"].includes(input.type) && !input.id && !input.target) {
      throw new BadRequestException(
        "Webhook URL is required for Slack, Teams, and Webhook channels.",
      );
    }

    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructAutomationState(history);
      const existing = input.id ? state.channels.find((c) => c.id === input.id) : undefined;
      check(!input.id || existing?.type === input.type, "Unknown channel or changed type");
      if (["SMS", "WHATSAPP"].includes(input.type) && (!existing || input.target))
        check(/^\+?[1-9]\d{9,14}$/.test(input.target), "Enter a valid phone number");
      const nowIso = new Date().toISOString();

      const targetEnc = input.target
        ? encryptChannelTarget(input.target)
        : (existing?.targetEnc ?? "");
      const targetMasked = input.target
        ? maskTarget(input.type, input.target)
        : (existing?.targetMasked ?? maskTarget(input.type, ""));
      const signingSecretEnc =
        input.signingSecret !== undefined
          ? input.signingSecret
            ? encryptChannelTarget(input.signingSecret)
            : undefined
          : existing?.signingSecretEnc;

      const channel: StoredChannelConfig = {
        id: existing?.id ?? `ch_${randomUUID().slice(0, 10)}`,
        type: input.type,
        label: input.label,
        enabled: input.enabled,
        targetMasked,
        targetEnc,
        ...(signingSecretEnc ? { signingSecretEnc } : {}),
        alertTypes: input.alertTypes,
        minSeverity: input.minSeverity,
        escalationOnly: input.escalationOnly,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      await this.appendEvents(user, history, [{ kind: "saChannelSave", channel }]);
      return { ok: true, channel: toPublicChannel(channel) };
    });
  }

  @Delete("channels/:id")
  @Roles("founder")
  @ApiOperation({ summary: "Delete a configured notification channel" })
  @ApiOkResponse({ description: "Channel removed." })
  async deleteChannel(@CurrentUser() user: User, @Param("id") id: string) {
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructAutomationState(history);
      if (!state.channels.some((c) => c.id === id)) {
        throw new NotFoundException("Notification channel not found.");
      }
      await this.appendEvents(user, history, [{ kind: "saChannelDelete", id }]);
      return { ok: true, deletedId: id };
    });
  }

  @Post("channels/:id/test")
  @Roles("founder")
  @ApiOperation({ summary: "Send a formatted stockout test alert to a notification channel" })
  @ApiOkResponse({ description: "Delivery receipt for the test dispatch." })
  async testChannel(@CurrentUser() user: User, @Param("id") id: string) {
    if (await this.controls.isPaused("pauseOutboundAlerts")) {
      throw new ServiceUnavailableException(
        "Outbound alerts are temporarily paused by platform administration.",
      );
    }
    return this.withDelivery(user, async (send) => {
      const { organizationId } = await this.scope(user, true);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructAutomationState(history);
      const channel = state.channels.find((c) => c.id === id);
      if (!channel) throw new NotFoundException("Notification channel not found.");

      const sampleMessage = formatStockoutAlertMessage(
        {
          alertType: "IMMEDIATE_OOS",
          severity: "CRITICAL",
          platform: "Blinkit",
          productTitle: "Rolled Oats 1 kg (Test Alert)",
          sku: "OATS-1KG",
          city: "Gurugram",
          pinCode: "122001",
          darkStoreCode: "GGN-01",
          onHandUnits: 0,
          coverHours: 0,
          estimatedLostSalesPaisa: 480000,
          recommendedReplenishmentUnits: 80,
          assignedOwner: state.rules.defaultOwnerName || "North Region Manager",
        },
        true,
      );

      const res = await send({
        channel,
        alertType: "IMMEDIATE_OOS",
        severity: "CRITICAL",
        dedupKey: "Blinkit|122001|OATS-1KG|TEST",
        title: "PulseShelf Test — Critical stockout (Blinkit)",
        messageText: sampleMessage,
        emailService: this.emailService,
        pushSubscriptions: state.pushSubscriptions,
        orgId: organizationId,
        actor: user.email,
      });

      const payloads: StockoutAutomationEvent[] = [{ kind: "saDelivery", log: res.log }];
      if (res.inAppNotification) {
        payloads.push({ kind: "saNotification", notification: res.inAppNotification });
      }
      await this.appendEvents(user, history, payloads);
      return { ok: true, delivery: res.log, sampleMessage };
    });
  }

  @Post("push/subscribe")
  @ApiOperation({
    summary: "Register a browser Web Push notification subscription for the signed-in user",
  })
  @ApiZodBody(PushSubscribeSchema)
  @ApiOkResponse({ description: "Push subscription stored." })
  async subscribePush(@CurrentUser() user: User, @Body() raw: unknown) {
    const parsed = PushSubscribeSchema.safeParse(raw);
    check(parsed.success, "Valid Web Push endpoint and encryption keys are required.");
    try {
      validateWebhookUrl(parsed.data.endpoint);
      await assertSafePublicUrl(parsed.data.endpoint, { allowOfflineMockExample: true });
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const existing = reconstructAutomationState(history).pushSubscriptions.find(
        (s) => s.endpoint === parsed.data.endpoint,
      );
      if (existing && existing.userId !== user.id)
        throw new ForbiddenException("Subscription belongs to another user");
      const sub = {
        id: existing?.id ?? `psh_${randomUUID().slice(0, 10)}`,
        userId: user.id,
        userEmail: user.email,
        label: parsed.data.label,
        endpoint: parsed.data.endpoint,
        p256dh: parsed.data.p256dh,
        auth: parsed.data.auth,
        createdAt: new Date().toISOString(),
      };
      await this.appendEvents(user, history, [{ kind: "saPushSubscribe", subscription: sub }]);
      return { ok: true, id: sub.id, label: sub.label };
    });
  }

  @Delete("push/:id")
  @ApiOperation({
    summary: "Remove a browser Web Push subscription belonging to the signed-in user",
  })
  @ApiOkResponse({ description: "Push subscription removed." })
  async removePush(@CurrentUser() user: User, @Param("id") id: string) {
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      if (
        !reconstructAutomationState(history).pushSubscriptions.some(
          (s) => s.id === id && s.userId === user.id,
        )
      )
        throw new NotFoundException("Subscription not found");
      await this.appendEvents(user, history, [{ kind: "saPushRemove", id, userId: user.id }]);
      return { ok: true, deletedId: id };
    });
  }

  @Post("notifications/:id/read")
  @ApiOperation({ summary: "Mark one in-app stockout notification (or 'all') as read" })
  @ApiOkResponse({ description: "Notification read state updated." })
  async markRead(@CurrentUser() user: User, @Param("id") id: string) {
    return this.db.runTransaction(async () => {
      const { organizationId } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      if (
        id !== "all" &&
        !reconstructAutomationState(history).notifications.some((n) => n.id === id)
      )
        throw new NotFoundException("Notification not found");
      await this.appendEvents(user, history, [{ kind: "saNotificationRead", id, userId: user.id }]);
      return { ok: true, id };
    });
  }

  @Post("incidents/:id/assign")
  @ApiOperation({
    summary: "Assign owner and optional SLA resolution deadline to a stockout incident",
  })
  @ApiZodBody(AssignIncidentSchema)
  @ApiOkResponse({ description: "Updated incident." })
  async assignIncident(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = AssignIncidentSchema.safeParse(raw);
    check(parsed.success, "Provide a valid owner name, optional email, and ISO due date.");
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructAutomationState(history);
      const inc = state.incidents.find((i) => i.id === id);
      if (!inc) throw new NotFoundException("Incident not found.");
      check(inc.status !== "CLOSED", "Reopen the incident before reassigning.");
      check(
        !parsed.data.dueAt || Date.parse(parsed.data.dueAt) > Date.now(),
        "Choose a future SLA deadline.",
      );
      const nowIso = new Date().toISOString();
      const updated: StockoutIncidentRecord = {
        ...structuredClone(inc),
        ownerName: parsed.data.ownerName,
        ownerEmail: parsed.data.ownerEmail ?? inc.ownerEmail,
        dueAt: parsed.data.dueAt ?? inc.dueAt,
        acknowledgedAt: inc.acknowledgedAt ?? nowIso,
        status: inc.status === "OPEN" ? "ACKNOWLEDGED" : inc.status,
        updatedAt: nowIso,
      };
      updated.formattedMessage = formatStockoutAlertMessage({
        ...updated,
        assignedOwner: updated.ownerName,
      });
      updated.timeline.unshift({
        at: nowIso,
        actor: user.email,
        action: "OWNER_ASSIGNED",
        status: updated.status,
        note: `Assigned to ${updated.ownerName}${parsed.data.dueAt ? ` · SLA ${updated.dueAt}` : ""}${parsed.data.note ? ` · ${parsed.data.note}` : ""}`,
      });
      await this.appendEvents(user, history, [{ kind: "saIncidentUpsert", incident: updated }]);
      return { ok: true, incident: this.decorateIncidents([updated], finance, Date.now())[0] };
    });
  }

  @Post("incidents/:id/progress")
  @ApiOperation({
    summary:
      "Update incident workflow stage (closure strictly requires a verified fresh restock observation > 0 units)",
  })
  @ApiZodBody(ProgressIncidentSchema)
  @ApiOkResponse({ description: "Updated incident." })
  async progressIncident(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = ProgressIncidentSchema.safeParse(raw);
    check(parsed.success, "Provide a valid workflow status and progress note.");
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const data = await this.loadWorkspaceData(organizationId);
      const state = reconstructAutomationState(data.history);
      const inc = state.incidents.find((i) => i.id === id);
      if (!inc) throw new NotFoundException("Incident not found.");
      check(
        inc.status !== "CLOSED",
        "Reopen this closed incident before logging further progress.",
      );

      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const updated: StockoutIncidentRecord = structuredClone(inc);

      if (parsed.data.status === "CLOSED") {
        const { verifiedRestocks, alerts: currentAlerts } = evaluateStockoutAlerts({
          ...data,
          existingIncidents: state.incidents,
          rules: state.rules,
          now,
        });
        check(
          !currentAlerts.some(
            (a) => a.locationKey === updated.locationKey && a.alertType === updated.alertType,
          ),
          "The incident condition is still active",
        );
        const restock = assertVerifiedClosure(updated, verifiedRestocks);
        updated.status = "CLOSED";
        updated.onHandUnits = restock.qty;
        updated.estimatedLostSalesPaisa = null;
        updated.recommendedReplenishmentUnits = 0;
        updated.resolvedAt = nowIso;
        updated.resolvedByObservationAt = restock.observedAt;
        updated.closedReason = `Closed with verified restock (${restock.qty} units) · ${parsed.data.note}`;
        updated.overdue = false;
      } else {
        updated.status = parsed.data.status;
        updated.acknowledgedAt ??= nowIso;

        if (parsed.data.status === "ESCALATED") {
          updated.escalationLevel = Math.min(3, updated.escalationLevel + 1);
          updated.lastEscalatedAt = nowIso;
        }
      }

      updated.updatedAt = nowIso;
      updated.timeline.unshift({
        at: nowIso,
        actor: user.email,
        action: parsed.data.status === "CLOSED" ? "CLOSED_VERIFIED_RESTOCK" : "STATUS_UPDATED",
        status: updated.status,
        note: parsed.data.note,
      });
      await this.appendEvents(user, data.history, [
        { kind: "saIncidentUpsert", incident: updated },
      ]);
      return { ok: true, incident: this.decorateIncidents([updated], finance, now)[0] };
    });
  }

  @Post("incidents/:id/escalate")
  @ApiOperation({
    summary: "Manually escalate incident priority level and notify escalation channels",
  })
  @ApiZodBody(EscalateIncidentSchema)
  @ApiOkResponse({ description: "Escalated incident." })
  async escalateIncident(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = EscalateIncidentSchema.safeParse(raw);
    check(parsed.success, "Provide an escalation reason (min 3 characters).");
    return this.withDelivery(user, async (send) => {
      const { organizationId, finance, role } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructAutomationState(history);
      const inc = state.incidents.find((i) => i.id === id);
      if (!inc) throw new NotFoundException("Incident not found.");
      check(inc.status !== "CLOSED", "Cannot escalate a closed incident.");
      check(inc.escalationLevel < 3, "Already at the highest escalation level.");

      const nowIso = new Date().toISOString();
      const updated: StockoutIncidentRecord = {
        ...structuredClone(inc),
        status: "ESCALATED",
        escalationLevel: Math.min(3, inc.escalationLevel + 1),
        lastEscalatedAt: nowIso,
        updatedAt: nowIso,
      };
      updated.timeline.unshift({
        at: nowIso,
        actor: user.email,
        action: `ESCALATED_L${updated.escalationLevel}`,
        status: "ESCALATED",
        note: parsed.data.reason,
      });
      const payloads: StockoutAutomationEvent[] = [{ kind: "saIncidentUpsert", incident: updated }];

      for (const ch of channelsFor(state.channels, nowIso)) {
        if (!channelMatchesAlert(ch, updated.alertType, updated.severity, true)) continue;
        const res = await send({
          channel: ch,
          alertType: updated.alertType,
          severity: updated.severity,
          dedupKey: `${updated.dedupKey}|MANUAL_ESC_L${updated.escalationLevel}`,
          incidentId: updated.id,
          title: `Escalation L${updated.escalationLevel}: ${alertTitle(updated.alertType)} — ${updated.platform}`,
          messageText: `${updated.formattedMessage}\nEscalation reason: ${parsed.data.reason}`,
          emailService: this.emailService,
          pushSubscriptions: state.pushSubscriptions,
          orgId: organizationId,
          actor: user.email,
        });
        payloads.push({ kind: "saDelivery", log: res.log });
        if (res.inAppNotification) {
          payloads.push({ kind: "saNotification", notification: res.inAppNotification });
        }
      }

      await this.appendEvents(user, history, payloads);
      return { ok: true, incident: this.decorateIncidents([updated], finance, Date.now())[0] };
    });
  }

  @Post("incidents/:id/root-cause")
  @ApiOperation({ summary: "Classify root cause of a stockout incident" })
  @ApiZodBody(RootCauseSchema)
  @ApiOkResponse({ description: "Updated incident with root-cause classification." })
  async setRootCause(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = RootCauseSchema.safeParse(raw);
    check(parsed.success, "Select a valid root-cause code and provide notes.");
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructAutomationState(history);
      const inc = state.incidents.find((i) => i.id === id);
      if (!inc) throw new NotFoundException("Incident not found.");

      const nowIso = new Date().toISOString();
      const updated: StockoutIncidentRecord = {
        ...structuredClone(inc),
        rootCause: {
          code: parsed.data.code,
          notes: parsed.data.notes,
          classifiedBy: user.email,
          classifiedAt: nowIso,
        },
        updatedAt: nowIso,
      };
      updated.timeline.unshift({
        at: nowIso,
        actor: user.email,
        action: "ROOT_CAUSE_CLASSIFIED",
        status: updated.status,
        note: `${parsed.data.code}: ${parsed.data.notes}`,
      });
      await this.appendEvents(user, history, [{ kind: "saIncidentUpsert", incident: updated }]);
      return { ok: true, incident: this.decorateIncidents([updated], finance, Date.now())[0] };
    });
  }

  @Post("incidents/:id/evidence")
  @ApiOperation({
    summary:
      "Attach POD scan, QC photo, packing video, GRN ref or screenshot evidence to an incident",
  })
  @ApiZodBody(EvidenceSchema)
  @ApiOkResponse({ description: "Updated incident with attached SHA-256 stamped evidence." })
  async attachEvidence(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = EvidenceSchema.safeParse(raw);
    check(parsed.success, "Provide valid evidence label, type, and reference/URL.");
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructAutomationState(history);
      const inc = state.incidents.find((i) => i.id === id);
      if (!inc) throw new NotFoundException("Incident not found.");

      let item;
      try {
        item = buildEvidenceAttachment(parsed.data, user.email);
      } catch (e) {
        throw new BadRequestException((e as Error).message);
      }
      const nowIso = new Date().toISOString();
      const updated: StockoutIncidentRecord = structuredClone(inc);
      updated.evidence.unshift(item);
      updated.updatedAt = nowIso;
      updated.timeline.unshift({
        at: nowIso,
        actor: user.email,
        action: "EVIDENCE_ATTACHED",
        status: updated.status,
        note: `${item.type}: ${item.label} (${item.sha256.slice(0, 10)})`,
      });
      await this.appendEvents(user, history, [{ kind: "saIncidentUpsert", incident: updated }]);
      return { ok: true, incident: this.decorateIncidents([updated], finance, Date.now())[0] };
    });
  }

  @Post("incidents/:id/reopen")
  @ApiOperation({ summary: "Explicitly reopen a closed stockout incident with an audit reason" })
  @ApiZodBody(ReopenIncidentSchema)
  @ApiOkResponse({ description: "Reopened incident." })
  async reopenIncident(@CurrentUser() user: User, @Param("id") id: string, @Body() raw: unknown) {
    const parsed = ReopenIncidentSchema.safeParse(raw);
    check(parsed.success, "Provide a reason to reopen this incident.");
    return this.db.runTransaction(async () => {
      const { organizationId, finance } = await this.scope(user);
      await this.db.lockFinance(organizationId);
      const history = await this.db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      const state = reconstructAutomationState(history);
      const inc = state.incidents.find((i) => i.id === id);
      if (!inc) throw new NotFoundException("Incident not found.");
      check(inc.status === "CLOSED", "Only closed incidents can be reopened.");
      check(
        !state.incidents.some((i) => i.locationKey === inc.locationKey && i.status !== "CLOSED"),
        "This location already has an active incident.",
      );

      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const updated: StockoutIncidentRecord = {
        ...structuredClone(inc),
        status: "REOPENED",
        reopenCount: inc.reopenCount + 1,
        reopenedAt: nowIso,
        acknowledgedAt: null,
        lastEscalatedAt: null,
        escalationLevel: 0,
        lastAlertByType: { [inc.alertType]: null },
        resolvedAt: null,
        resolvedByObservationAt: null,
        closedReason: null,
        dueAt: computeDueAt(now, inc.severity, state.rules),
        updatedAt: nowIso,
      };
      updated.timeline.unshift({
        at: nowIso,
        actor: user.email,
        action: "MANUALLY_REOPENED",
        status: "REOPENED",
        note: parsed.data.reason,
      });
      await this.appendEvents(user, history, [{ kind: "saIncidentUpsert", incident: updated }]);
      return { ok: true, incident: this.decorateIncidents([updated], finance, now)[0] };
    });
  }

  @Get("export")
  @ApiOperation({
    summary: "Export active alerts, incidents, or channel delivery logs as formula-safe CSV",
  })
  @ApiQuery({
    name: "type",
    required: false,
    enum: ["alerts", "incidents", "deliveries"],
    description: "Export dataset type",
  })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async exportCsv(
    @CurrentUser() user: User,
    @Query("type") type: string | undefined,
    @Res() res: Response,
  ) {
    const resolvedType = type === "incidents" || type === "deliveries" ? type : "alerts";
    const { fileName, csv } = await this.db.readSnapshot(async () => {
      const { finance, organizationId } = await this.scope(user);
      const data = await this.loadWorkspaceData(organizationId);
      const state = reconstructAutomationState(data.history);
      const { alerts } = evaluateStockoutAlerts({
        ...data,
        existingIncidents: state.incidents,
        rules: state.rules,
        now: Date.now(),
        includeFinance: finance,
      });
      return buildStockoutExportCsv(
        resolvedType,
        {
          alerts,
          incidents: this.decorateIncidents(state.incidents, finance, Date.now()),
          deliveries: state.deliveries,
        },
        finance,
      );
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }
}

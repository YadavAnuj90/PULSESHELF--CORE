import {capacity} from "../billing/policy";
import {account,access as billingAccess} from "../billing/policy";
import {
  Body,
  Controller,
  Get,
  Post,
  UseGuards,
  ConflictException,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
} from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { RolesGuard } from "../../common/guards/roles.guard";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { ApiAuthSecurity } from "../../common/swagger/zod-openapi.util";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { DatabaseService } from "../../database/database.service";
import type { User } from "../../database/database.types";
import { paisa, safe } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import { EmailService } from "../email/email.service";
import { check, norm, today } from "../tax/finance";
import { catalogProviders, isInbox, markets } from "../connectors/providers";
import { accounting } from "../connectors/journals";
import { authorizedSheet, readOrders } from "../connectors/order-sheet";
import { exceptions, incidents, replenishment, suppliers, quality } from "./operations-review";
import { carriers } from "./shipping.controller";
import { postOrder, orderBooks, billingOptions } from "./order-books";
import { forecast, localDemand, returns } from "./fulfilment";
import { reconcile } from "../connectors/commerce";
import { SimulatorService } from "./simulator.service";
import { outstandingOrders } from "./demand-replenishment";
import { SupplyController } from "./supply.controller";
import { report, revision, project } from "./supply";
import {
  command,
  event,
  intake,
  compare,
  watch,
  purchases,
  orderHeader,
  referenceHeader,
  explain,
} from "./operations";

@ApiTags("Operations")
@ApiAuthSecurity()
@Controller("operations")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class OperationsController implements OnModuleInit, OnModuleDestroy {
  constructor(
    private db: DatabaseService,
    private supply: SupplyController,
    private simulator: SimulatorService,
    private mail: EmailService,
    private controls: PlatformControlsService,
  ) {}
  private async context(u: User) {
    const organizationId = u.activeOrganizationId,
      f = { organizationId };
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(org && org.workspaceMode !== "SANDBOX", "Choose a live workspace");
    const access = org.accessRules?.find((r) => r.userId === u.id);
    check(!access, "Use the individual desks with a department profile");
    const { d, role } = await this.supply.read(u);
    const finance = role === "founder" || role === "ca";
    const history = await this.db.findMany("operationsEvents", f, { sort: { sequence: 1 } });
    check(
      history.every((e, i) => e.sequence === i + 1),
      "Operations journal incomplete",
    );
    const monitors = await this.db.findMany("pinCodeMonitors", { ...f, enabled: true });
    const version = sha256Hex(
      JSON.stringify([
        revision(d),
        d.financeEvents.length,
        d.sorSnapshots,
        d.payoutRecords.map((p) => [p.id, p.netPaidInr, p.expectedNetInr]),
        history.length,
        d.reconciliations.map((r) => [
          r.id,
          r.revision,
          r.status,
          r.amountInr,
          r.recoveredAmountInr,
        ]),
      ]),
    );
    return { org, d, role, finance, history, monitors, version, f };
  }
  @Get()
  @ApiOperation({
    summary: "Order inbox, stock alerts, purchasing, reference checks and data source health",
  })
  async desk(@CurrentUser() u: User) {
    return this.db.readSnapshot(async () => {
      const { org, d, finance, history, monitors, version, f } = await this.context(u);
      const supply = report(d, finance);
      const channels = finance
        ? reconcile(
            await this.db.findMany("commerceEvents", f, { sort: { sequence: 1 } }),
            d.financeEvents,
          ).orders.map(({ id, channel, delivery, gstin, gross, gap, issues }) => ({
            id,
            channel,
            delivery,
            gstin,
            gross,
            gap,
            issues,
          }))
        : [];
      const owners = new Map<string, string>();
      for (const { payload: a } of history)
        if (a.kind === "assign" || a.kind === "exception") owners.set(a.line, a.owner);
      function grouped<T>(rows: T[], key: (row: T) => string | undefined) {
        const map = new Map<string, T[]>();
        for (const row of rows) {
          const id = key(row);
          if (id) {
            const bucket = map.get(id) || [];
            bucket.push(row);
            map.set(id, bucket);
          }
        }
        return map;
      }
      const shipments = grouped(supply.shipments, (x) => x.key);
      const timeline = grouped(supply.events, (x) => x.payload.key);
      const books = finance ? orderBooks(d) : undefined;
      const tracking = grouped(history, (e) =>
        e.payload.kind === "registerCarrier" || e.payload.kind === "tracking"
          ? e.payload.asn
          : undefined,
      );
      const orders = supply.lines.map((l) => {
        return {
          ...l,
          books: books?.(l.platform, l.po, l.sku),
          owner: owners.get(l.id) || "",
          value: l.financial?.orderValue ?? null,
          shipments: (shipments.get(l.key) || []).map((x) => ({
            asn: x.asn,
            tracking: (tracking.get(x.asn) || []).map((e) => e.payload),
            state: x.state,
            qty: x.qty,
            appointment: x.appointment,
            model: x.po.supplyModel,
            dispatch: x.dispatch,
            delivery: x.delivery,
            picks: x.picks.map((p, i) => ({
              warehouse: p.warehouse,
              batch: p.batch,
              lot: p.lot,
              expiry: p.expiry,
              qty: p.qty,
              accepted: x.accepted?.[i],
            })),
            value: finance ? safe(paisa(x.po.unitLandingPriceInr) * x.qty) : null,
          })),
          timeline: (timeline.get(l.key) || []).map((x) => ({
            step: x.payload.input.kind,
            evidence: x.payload.input.evidence,
            at: x.createdAt,
            by: x.actor,
          })),
        };
      });
      const connections = (
        await this.db.findMany("erpConnections", f, { omit: ["encryptedConfig"] })
      ).map((c) => ({
        id: c.id,
        canPull:
          finance &&
          (catalogProviders.includes(c.provider) ||
            isInbox(c.provider) ||
            c.provider in markets ||
            accounting.includes(c.provider)),
        verify: accounting.includes(c.provider),
        retryFrom: c.retryFrom,
        label: c.label,
        provider: c.provider,
        status: c.status,
        last: c.lastReportAt || c.lastSyncedAt,
        next: c.nextSyncAt,
        schedule: c.autoSync,
        failures: c.failures,
        attention: !!(c.lastIssue || c.lastError || c.pendingLayout),
        locked: !!c.runId && !!c.lockUntil && c.lockUntil > new Date().toISOString(),
      }));
      const minutes = org.pinSchedule?.minutes || 0;
      const byMonitor = grouped(history, (e) =>
        "monitor" in e.payload ? e.payload.monitor : undefined,
      );
      const prices = new Map(d.skus.map((s) => [norm(s.internalSku), s.mrp]));
      const alerts = monitors.map((m) => {
        const result = watch(m, byMonitor.get(m.id) || [], (minutes || 1440) * 60000);
        const mrp = prices.get(norm(m.internalSku));
        return {
          ...result,
          retailRisk:
            finance && mrp && result.dailyUnitsAtRisk != null
              ? paisa(mrp * result.dailyUnitsAtRisk)
              : null,
        };
      });
      const verified = history
        .filter((e) => e.payload.kind === "reference")
        .map((e) => {
          if (e.payload.kind !== "reference") throw Error();
          const review = history.find((x) => x.payload.kind === "review" && x.payload.id === e.id);
          return {
            id: e.id,
            at: e.createdAt,
            by: e.actor,
            own: e.authorId === u.id,
            ...e.payload,
            review: review?.payload,
            reviewer: review?.actor,
          };
        });
      const claims = finance ? d.reconciliations.filter((c) => !c.inactive).map(explain) : [];
      return {
        version,
        finance,
        user: u.id,
        orders,
        billing: finance ? billingOptions(d) : [],
        carriers: carriers(org.id),
        forecasts: supply.forecasts.map((f) => forecast(f)),
        localDemand: localDemand(alerts, supply),
        returns: returns(history, finance),
        expiry: supply.batches
          .filter((b) => b.days <= 90 && b.bins.some((x) => x.free > 0))
          .map((b) => ({
            batch: b.batch,
            sku: b.sku,
            days: b.days,
            action: b.action,
            loss: b.loss,
            atRisk: b.atRisk,
          })),
        exceptions: exceptions(supply.lines, history),
        incidents: incidents(history),
        replenishment: replenishment(alerts, supply.batches, history),
        suppliers: suppliers(history),
        quality: quality(
          alerts,
          supply,
          d.skus.map((s) => s.internalSku),
          connections,
        ),
        sheet: finance && !!authorizedSheet(org),
        channels,
        otif: supply.otif,
        alerts,
        minutes,
        email: org.pinSchedule?.email || false,
        next: org.pinNext,
        configured: Boolean(process.env.PINCODE_TELEMETRY_API_URL),
        lastProbe: [...history].reverse().find((e) => e.payload.kind === "probe"),
        connections,
        orderHeader,
        referenceHeader,
        claims,
        verified: finance ? verified : [],
        batches: supply.batches,
        requests: purchases(history).map((x) =>
          !finance && x.request.kind === "requisition"
            ? { ...x, request: { ...x.request, rate: null } }
            : x,
        ),
        skus: d.skus.map((s) => s.internalSku),
        today: today(),
      };
    });
  }
  @Post()
  @ApiOperation({
    summary: "Append a version-checked order, stock task, procurement or financial review",
  })
  async write(@CurrentUser() u: User, @Body() raw: unknown) {
    const parsed = z.object({ version: z.string(), action: command }).strict().safeParse(raw);
    check(parsed.success, "Check action fields, dates and reference");
    const a = parsed.data.action;
    let sheetCsv = "", grant = "";
    if (a.kind === "sheet") {
      const ctx = await this.context(u);
      check(
        ctx.finance && ctx.version === parsed.data.version,
        "Refresh and check finance permissions",
      );
      const source = authorizedSheet(ctx.org);
      check(source, "Configure a current spreadsheet grant for this workspace owner");
      grant = sha256Hex(JSON.stringify(source));
      sheetCsv = await readOrders(u.activeOrganizationId);
    }
    return this.db.runTransaction(async () => {
      const organizationId = u.activeOrganizationId;
      await this.db.lockFinance(organizationId);
      const { d, org, role, finance, history, monitors, version } = await this.context(u);
      if (version !== parsed.data.version)
        throw new ConflictException("Records changed. Refresh and check before retrying.");
      const make = (p: Parameters<typeof event>[2]) => event(u, history.length + 1, p);
      const { bins, products } = project(d);
      const free = (lot: string, warehouse: string) =>
        [...bins.values()].find((b) => b.lot === lot && b.warehouse === warehouse)?.free;
      let entry;
      if (a.kind === "invoice" || a.kind === "settle") {
        const ids = await postOrder(this.db, d, org, u, role, a);
        entry = make({ kind: "posting", ids });
      } else if (a.kind === "orders" || a.kind === "sheet") {
        check(finance, "Founder or CA required to import commercial terms");
        if (a.kind === "sheet") {
          const source = authorizedSheet(org);
          check(source && grant === sha256Hex(JSON.stringify(source)), "Spreadsheet access changed. Retry the sync.");
        }
        const id = randomUUID(),
          csv = a.kind === "orders" ? a.csv : sheetCsv,
          rows = intake(csv, d, u, id, a.kind === "sheet");
        if (!rows.length) return { imported: 0 };
        await capacity(this.db,organizationId,{orders:rows.length});
        for (const r of rows) await this.db.insertOne("poRecords", r);
        entry = make({
          kind: "orders",
          ids: rows.map((r) => r.id),
          evidence: a.evidence,
          digest: sha256Hex(csv),
          source: a.kind === "sheet" ? "Google Sheets" : "CSV",
        });
      } else if (a.kind === "reference") {
        check(finance, "Finance role required");
        entry = make({
          kind: "reference",
          evidence: a.evidence,
          results: compare(a.csv, d.reconciliations),
        });
      } else {
        if (a.kind === "registerCarrier") {
          const ship = project(d).ships.get(a.asn);
          check(
            ship &&
              ["Approved", "Dispatched"].includes(ship.state) &&
              carriers(org.id).includes(a.carrier),
            "Choose a configured carrier and approved or dispatched shipment",
          );
          check(
            !history.some(
              (e) =>
                e.payload.kind === "registerCarrier" &&
                (e.payload.asn === a.asn ||
                  (e.payload.carrier === a.carrier && e.payload.tracking === a.tracking)),
            ),
            "Tracking already assigned",
          );
        }
        if (a.kind === "bulk") {
          const lines = report(d, finance).lines;
          check(
            new Set(a.lines).size === a.lines.length &&
              a.lines.every((id) =>
                lines.some((l) => l.id === id && l.state === "Received" && l.versions.length === 1),
              ),
            "Select distinct undecided orders without amendments",
          );
          if (a.decision === "accept")
            check(a.due && a.due >= today(), "Select a current or future due date");
          for (const po of a.lines)
            await this.supply.commit(
              d,
              a.decision === "accept"
                ? { kind: "accept", po, due: a.due!, evidence: a.evidence }
                : { kind: "reject", po, evidence: a.evidence },
              u,
              role,
            );
        }
        if (a.kind === "rma") {
          check(finance, "Finance access required to open a financial return");
          const existing = returns(history, true);
          check(
            !existing.some((x) => norm(x.reference) === norm(a.evidence)),
            "Return reference already used",
          );
          const bin = [...bins.values()].find(
            (b) => b.lot === a.lot && b.warehouse === a.warehouse,
          );
          check(bin, "Unknown lot or warehouse");
          if (a.direction === "Customer") {
            const ship = project(d).ships.get(a.asn || "");
            const index =
              ship?.picks.findIndex((p) => p.lot === a.lot && p.warehouse === a.warehouse) ?? -1;
            const used = existing
              .filter(
                (x) =>
                  x.direction === "Customer" &&
                  x.asn === a.asn &&
                  x.lot === a.lot &&
                  x.stage !== "Cancelled",
              )
              .reduce((n, x) => n + x.qty, 0);
            check(
              ship?.state === "Received" &&
                index >= 0 &&
                used + a.qty <= (ship.accepted?.[index] ?? 0),
              "Return exceeds accepted units for this shipment and batch",
            );
          } else check(!a.asn && a.qty <= bin[a.source], "Check available supplier return stock");
        }
        if (a.kind === "returnStep") {
          const r = returns(history, true).find((x) => x.id === a.id);
          const original = history.find((x) => x.id === a.id)?.payload;
          check(r && original?.kind === "rma", "Unknown return");
          const valid: Record<string, string[]> = {
            Opened: ["Cancelled", "In transit"],
            "In transit": ["Received"],
            Received: ["Credit", "Closed"],
            Credit: ["Credit", "Closed"],
          };
          check(valid[r.stage]?.includes(a.stage), "Invalid return transition");
          check(a.stage === "Credit" || !a.amount, "Amounts require a credit document");
          if (a.stage === "Credit") {
            check(
              finance &&
                a.amount &&
                paisa(a.amount) > 0 &&
                paisa(a.amount) <= r.expected! - r.settled!,
              "Finance approval and a credit within the open balance are required",
            );
            check(
              !history.some(
                (e) =>
                  e.payload.kind === "returnStep" &&
                  e.payload.stage === "Credit" &&
                  norm(e.payload.evidence) === norm(a.evidence),
              ),
              "Credit already applied",
            );
          }
          if (a.stage === "Closed")
            check(finance && r.expected === r.settled, "Reconcile all credits before closure");
          if (a.stage === "Cancelled") check(finance, "Finance approval required");
          const movement = { lot: r.lot, warehouse: r.warehouse, qty: r.qty, evidence: a.evidence };
          if (a.stage === "In transit" && r.direction === "Supplier")
            await this.supply.commit(
              d,
              { ...movement, kind: "rtv", source: original.source },
              u,
              role,
            );
          if (a.stage === "Received" && r.direction === "Customer")
            await this.supply.commit(d, { ...movement, kind: "returnQuarantine" }, u, role);
        }
        if (a.kind === "assign")
          check(
            d.poRecords.some((p) => p.id === a.line),
            "Unknown order",
          );
        if (a.kind === "exception") {
          check(
            a.due >= today() &&
              exceptions(report(d, finance).lines, history).some((x) => x.id === a.line),
            "Choose an active exception and a current or future follow-up date",
          );
        }
        if (a.kind === "progress") {
          const monitor = monitors.find((m) => m.id === a.monitor);
          check(monitor, "Unknown monitor");
          const active = watch(monitor, history, (org.pinSchedule?.minutes || 1440) * 60000);
          check(
            active.owner && active.incident === a.incident && active.status !== "UNKNOWN",
            "Assign a current incident first",
          );
          const last = history
            .slice()
            .reverse()
            .find(
              (e) => e.payload.kind === "progress" && e.payload.incident === a.incident,
            )?.payload;
          check(
            last?.kind !== "progress" || last.stage !== a.stage,
            "Incident already at that stage",
          );
        }
        if (a.kind === "ack") {
          const m = monitors.find((m) => m.id === a.monitor);
          check(m, "Unknown monitor");
          const current = watch(m, history, (org.pinSchedule?.minutes || 1440) * 60000);
          check(
            current.incident === a.incident && current.status !== "UNKNOWN" && !current.owner,
            "Alert already taken or expired",
          );
        }
        if (a.kind === "schedule") {
          check(
            finance && (!a.minutes || process.env.PINCODE_TELEMETRY_API_URL),
            "Finance role and configured telemetry provider required to enable monitoring",
          );
          check(
            !a.email || process.env.RESEND_API_KEY,
            "Configure mail before enabling notifications",
          );
          const next = new Date().toISOString();
          await this.db.updateOne(
            "organizations",
            { id: organizationId },
            {
              pinSchedule: { owner: u.id, minutes: a.minutes, email: a.email, next },
              pinNext: a.minutes ? next : "",
            },
          );
        }
        if (a.kind === "requisition") {
          const open=outstandingOrders(history);
          check(!open.proposals.some(p=>p.sku===a.sku),"Review the existing replenishment proposal for this SKU.");
          if(open.state.config.updatedAt){
            check(safe(open.committed+safe(a.qty*paisa(a.rate)))<=paisa(open.state.config.workingCapitalBudgetInr),
              "Purchase would exceed the configured replenishment budget.");
          }
          check(
            products.has(a.sku) && a.due >= today() && paisa(a.rate) > 0,
            "Check SKU, price and delivery date",
          );
          if (a.replenishment) {
            const current = monitors.map((m) =>
              watch(m, history, (org.pinSchedule?.minutes || 1440) * 60000),
            );
            const plan = replenishment(current, report(d, finance).batches, history).find(
              (x) => x.sku === a.sku,
            );
            check(plan && a.qty <= plan.buy, "Refresh the current uncovered requirement");
          }
          safe(paisa(a.rate) * a.qty);
          check(
            !history.some(
              (x) =>
                x.payload.kind === "requisition" &&
                x.payload.evidence === a.evidence &&
                x.payload.sku === a.sku,
            ),
            "Duplicate requisition",
          );
        }
        if (a.kind === "count") check(free(a.lot, a.warehouse) != null, "Choose a stocked bin");
        if (a.kind === "review") {
          const original = history.find((x) => x.id === a.id);
          check(
            finance &&
              original?.payload.kind === "reference" &&
              original.authorId !== u.id &&
              !history.some((e) => e.payload.kind === "review" && e.payload.id === a.id),
            "Independent finance review required",
          );
          if (a.approved) {
            const csv = [
              referenceHeader,
              ...original.payload.results.map((r) => [r.id, ...r.values].join(",")),
            ].join("\n");
            check(
              original.payload.results.every((r) => !r.differences.length) &&
                compare(csv, d.reconciliations).every((r) => !r.differences.length),
              "Differences must be resolved and checked again",
            );
          }
        }
        if (a.kind === "approve" || a.kind === "reject" || a.kind === "receive") {
          const request = purchases(history).find((x) => x.id === a.id);
          check(request, "Unknown request");
          const r = request.request;
          if (a.kind === "receive") {
            check(
              request.decision === "approve" &&
                r.kind === "requisition" &&
                a.qty <= request.remaining &&
                a.manufactured <= today() &&
                a.expiry > today(),
              "Check approved balance and lot dates",
            );
            check(
              !d.inventoryBatches.some(
                (l) => norm(l.internalSku) === r.sku && norm(l.batchNumber) === a.batch,
              ),
              "Lot already exists",
            );
            const stamp = new Date().toISOString();
            await this.supply.commit(
              d,
              {
                kind: "vendorReceipt",
                supplier: r.supplier,
                receipt: a.evidence,
                sku: r.sku,
                warehouse: r.warehouse,
                ordered: r.qty,
                received: a.qty,
                rejected: 0,
                due: r.due,
                arrived: today(),
                evidence: a.evidence,
              },
              u,
              role,
            );
            await this.db.insertOne("inventoryBatches", {
              id: randomUUID(),
              organizationId,
              internalSku: r.sku,
              batchNumber: a.batch,
              warehouseLocation: r.warehouse,
              manufacturedDate: a.manufactured,
              expiryDate: a.expiry,
              qtyAvailable: a.qty,
              cartonCount: 0,
              createdAt: stamp,
              updatedAt: stamp,
            });
          } else {
            check(
              finance && !request.decision && request.author !== u.id,
              "A different founder or CA must review pending requests",
            );
            if (a.kind === "approve" && r.kind === "count") {
              const prior = history.find((x) => x.id === a.id)!;
              check(
                !d.supplyEvents.some(
                  (e) =>
                    e.createdAt >= prior.createdAt &&
                    e.payload.changes.some((c) => c.after.lot === r.lot),
                ),
                "Stock changed. Submit a new count.",
              );
              const n = free(r.lot, r.warehouse);
              check(n != null, "Missing lot");
              if (n !== r.counted)
                await this.supply.commit(
                  d,
                  {
                    kind: n < r.counted ? "increase" : "decrease",
                    qty: Math.abs(n - r.counted),
                    lot: r.lot,
                    warehouse: r.warehouse,
                    evidence: a.evidence,
                  },
                  u,
                  role,
                );
            }
          }
        }
        entry = make(a);
      }
      await this.db.insertOne("operationsEvents", entry);
      return {
        id: entry.id,
        imported: entry.payload.kind === "orders" ? entry.payload.ids.length : undefined,
      };
    });
  }
  private timer?: NodeJS.Timeout;
  private running = false;
  onModuleInit() {
    if (process.env.NODE_ENV !== "test" && process.env.PINCODE_TELEMETRY_API_URL) {
      this.timer = setInterval(
        () => void this.tick().catch(() => Logger.error("PIN scheduler failed")),
        60000,
      );
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      if (await this.controls.isPaused("pauseConnectorSyncs")) return;
      const now = new Date().toISOString();
      for (const org of await this.db.findMany("organizations", { pinNext: { $lte: now } })) {
        const schedule = org.pinSchedule;
        if (
          !schedule?.minutes ||
          !org.pinNext ||
          org.pinNext > now ||
          org.suspended ||
          org.workspaceMode === "SANDBOX" ||
          !billingAccess(await account(this.db,org)).writable
        )
          continue;
        const user = await this.db.findOne("users", { id: schedule.owner });
        if (
          !user ||
          !(org.ownerUserId === user.id || org.members?.some((m) => m.userId === user.id)) ||
          org.accessRules?.some((r) => r.userId === user.id) ||
          !["founder", "ca"].includes(resolveEffectiveRole(user, org))
        )
          continue;
        const u = { ...user, activeOrganizationId: org.id },
          next = new Date(Date.now() + schedule.minutes * 60000).toISOString();
        if (
          !(await this.db.updateOne(
            "organizations",
            { id: org.id, pinNext: org.pinNext },
            { pinNext: next },
          ))
        )
          continue;
        let checked = 0,
          failed = 0,
          delivery = "No changes";
        const changes: string[] = [];
        const monitors = await this.db.findMany("pinCodeMonitors", {
          organizationId: org.id,
          enabled: true,
        });
        for (const m of monitors) {
          try {
            const r = await this.simulator.pollPinCodeMonitors(
              u,
              { liveProbe: true },
              { id: m.id, freshMinutes: schedule.minutes },
            );
            if ("transitions" in r) {
              changes.push(...(r.transitions || []));
              checked++;
            } else failed++;
          } catch {
            failed++;
          }
        }
        if (changes.length) {
          delivery = "In app";
          if (schedule.email) {
            if (await this.controls.isPaused("pauseOutboundAlerts")) {
              delivery = "Paused (outbound alerts)";
            } else {
              try {
                const sent = await this.mail.sendTransactional({
                  to: u.email,
                  subject: "PulseShelf inventory changes",
                  text: changes.join("\n"),
                });
                delivery = sent.delivered ? "Email delivered" : "Email failed";
              } catch {
                delivery = "Email failed";
              }
            }
          }
        }
        await this.db.runTransaction(async () => {
          await this.db.lockFinance(org.id);
          const seq = await this.db.count("operationsEvents", { organizationId: org.id });
          await this.db.insertOne(
            "operationsEvents",
            event(u, seq + 1, { kind: "probe", failed, checked, delivery, next }),
          );
        });
      }
    } finally {
      this.running = false;
    }
  }
}

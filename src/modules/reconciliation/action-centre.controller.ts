import {account,access as billingAccess} from "../billing/policy";
import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  ConflictException,
  ServiceUnavailableException,
  UseGuards,
  Injectable,
  Logger,
} from "@nestjs/common";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { randomUUID } from "node:crypto";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import type { Organization, User } from "../../database/database.types";
import { DatabaseService } from "../../database/database.service";
import { check, today } from "../tax/finance";
import { month } from "../profitability/margins";
import { paisa } from "../../common/finance";
import { NotificationsService } from "../notifications/notifications.service";
import { ClaimsService } from "./claims.service";
import { verified } from "./claims";
import {
  digest,
  signals,
  answer,
  rule,
  text,
  inr,
  plus,
  type Payload,
  type ActionEvent,
  type Task,
  type Rule,
  type Signal,
} from "./action-centre";
import { upload, analyze } from "./action-centre.documents";

const command = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("save"), rule }),
  z.object({ kind: z.literal("disable"), id: text }),
  z.object({ kind: z.literal("run"), id: text }),
  z.object({ kind: z.literal("track"), key: text, owner: text, due: z.string().date() }),
  z.object({ kind: z.literal("assign"), id: text, owner: text, due: z.string().date() }),
  z.object({ kind: z.literal("decide"), id: text, approve: z.boolean(), note: text }),
  z.object({
    kind: z.literal("finish"),
    id: text,
    note: text,
    actual: z
      .string()
      .regex(/^\d{1,10}(\.\d{1,2})?$/)
      .optional(),
  }),
  z.object({
    kind: z.literal("review"),
    id: text,
    approved: z.boolean(),
    note: text,
    corrections: z.record(z.string().max(120), z.string().max(500)),
  }),
]);
const submit = z.object({ revision: z.number().int().nonnegative(), command });
const staff = (org: Organization) =>
  (org.members ?? []).filter(
    (m) => org.memberIds.includes(m.userId) && ["founder", "ca"].includes(m.role),
  );
function state(events: ActionEvent[]) {
  const tasks = new Map<string, Task>(),
    rules = new Map<string, { id: string; rule: Rule; maker: string }>();
  for (const e of events) {
    const p = e.payload;
    if (p.kind === "task") tasks.set(p.task.id, structuredClone(p.task));
    if (p.kind === "rule") rules.set(e.id, { id: e.id, rule: p.rule, maker: e.authorId });
    if (p.kind === "disable") rules.delete(p.target);
  }
  return { tasks, rules };
}
const identity = ({ priority, ...s }: Signal) => digest({ ...s, refs: [...s.refs].sort() });
const slot = (r: Rule) =>
  new Date(Date.now() + 19800000).toISOString().slice(0, r.schedule === "hourly" ? 13 : 10);
@Injectable()
export class CentreService {
  constructor(
    private db: DatabaseService,
    private claims: ClaimsService,
    private notifications: NotificationsService,
    private controls: PlatformControlsService,
  ) {}
  private timer?: NodeJS.Timeout;
  private running = false;
  onModuleInit() {
    if (
      process.env.NODE_ENV === "test" ||
      process.env.JEST_WORKER_ID ||
      process.env.ACTION_SCHEDULER === "off"
    )
      return;
    this.timer = setInterval(
      () =>
        void this.tick().catch((err) =>
          Logger.error(
            `Action scheduler unavailable: ${err instanceof Error ? err.message : String(err)}`,
          ),
        ),
      60000,
    );
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async data(organizationId: string, m = today().slice(0, 7)) {
    const f = { organizationId },
      sort = { sort: { sequence: 1 as const } };
    return signals(
      {
        supplyEvents: await this.db.findMany("supplyEvents", f, sort),
        inventoryBatches: await this.db.findMany("inventoryBatches", f),
        poRecords: await this.db.findMany("poRecords", f),
        grnRecords: await this.db.findMany("grnRecords", f),
        skus: await this.db.findMany("skus", f),
        rateCards: await this.db.findMany("rateCards", f),
        reconciliations: await this.db.findMany("reconciliations", f),
        payoutRecords: await this.db.findMany("payoutRecords", f),
        financeEvents: await this.db.findMany("financeEvents", f, sort),
        marginEvents: await this.db.findMany("marginEvents", f, sort),
      },
      m,
    );
  }
  async context(id: string) {
    const org = await this.db.findOne("organizations", { id });
    check(org && org.workspaceMode !== "SANDBOX", "Action centre requires a live workspace");
    const events = await this.db.findMany(
      "actionEvents",
      { organizationId: id },
      { sort: { sequence: 1 } },
    );
    check(
      events.every((e, i) => e.sequence === i + 1),
      "Action journal sequence gap",
    );
    return { org, events, ...state(events) };
  }
  async log(
    events: ActionEvent[],
    user: Pick<User, "activeOrganizationId" | "email" | "id">,
    payload: Payload,
  ) {
    const e: ActionEvent = {
      id: randomUUID(),
      sequence: events.length + 1,
      organizationId: user.activeOrganizationId,
      actor: user.email,
      authorId: user.id,
      createdAt: new Date().toISOString(),
      payload,
    };
    await this.db.insertOne("actionEvents", e);
    events.push(e);
    return e.id;
  }
  private async proposal(org: Organization, r: Rule, s: Signal) {
    const owner = staff(org).find((m) => m.userId === r.owner);
    check(owner, "Select a current finance member");
    if ((r.platform !== "Any" && s.platform !== r.platform) || s.trigger !== r.trigger) return;
    if (paisa(r.above) > 0 && (s.impact == null || s.impact <= paisa(r.above))) return;
    if (
      r.within &&
      (!s.due ||
        (s.due.length === 10
          ? s.due
          : new Date(Date.parse(s.due) + 19800000).toISOString().slice(0, 10)) >
          plus(today(), r.within))
    )
      return;
    if (r.action === "claim" && s.managed) return;
    let fingerprint: string | undefined;
    if (r.complete || r.action === "claim") {
      const c = await this.db.findOne("reconciliations", { organizationId: org.id, id: s.caseId });
      if (!c || c.inactive) return;
      const proof = await this.claims.evidence(c);
      if (r.complete && proof.missing.length) return;
      fingerprint = proof.fingerprint;
    }
    const recipient =
      r.action === "email" ? owner.email : r.action === "whatsapp" ? org.whatsappNumber : undefined;
    if (r.action === "whatsapp")
      check(
        recipient && /^\+?[\d -]{10,20}$/.test(recipient),
        "Configure a workspace WhatsApp number",
      );
    if (r.action === "email") check(z.string().email().safeParse(recipient), "Check member email");
    const message = recipient
      ? [
          "PulseShelf · " + org.name,
          s.title,
          s.recommendation,
          s.impact == null ? "" : "Exposure " + inr(s.impact),
          s.due ? "Due " + s.due : "",
        ]
          .filter(Boolean)
          .join("\n")
      : undefined;
    return {
      signal: s,
      owner: r.owner,
      action: r.action,
      recipient,
      message,
      fingerprint,
      due: plus(today(), r.days),
    };
  }
  async preview(id: string, r: Rule) {
    const { org } = await this.context(id);
    check(
      staff(org).some((m) => m.userId === r.owner),
      "Select a current finance member",
    );
    const list = [];
    for (const s of (await this.data(id)).opportunities) {
      const p = await this.proposal(org, r, s);
      if (p) list.push(p);
    }
    return list;
  }
  async run(
    u: Pick<User, "id" | "email" | "activeOrganizationId">,
    ruleId: string,
    scheduled: boolean,
    rev?: number,
  ) {
    const id = u.activeOrganizationId;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(id);
      const { org, events, tasks, rules } = await this.context(id);
      if (rev != null && events.length !== rev)
        throw new ConflictException("Journal changed. Reload.");
      const found = rules.get(ruleId);
      check(found, "Rule disabled or missing");
      const { rule: r, maker } = found;
      const period = scheduled ? slot(r) : "manual";
      if (
        scheduled &&
        (r.schedule === "manual" ||
          events.some(
            (e) =>
              e.payload.kind === "run" && e.payload.ruleId === ruleId && e.payload.slot === period,
          ))
      )
        return;
      let create: Awaited<ReturnType<CentreService["preview"]>>;
      try {
        check(
          staff(org).some((m) => m.userId === maker),
          "Rule maker no longer authorized",
        );
        const access=org.accessRules?.find(a=>a.userId===maker)
        check(!access||(access.write.includes("actions")&&access.approve),"Rule maker restricted")
        check(billingAccess(await account(this.db,org)).writable,"Renew subscription")
        const proposals = await this.preview(id, r);
        create = proposals.filter(
          (p) =>
            ![...tasks.values()].some(
              (t) =>
                t.ruleId === ruleId &&
                identity(t.signal) === identity(p.signal) &&
                t.fingerprint === p.fingerprint &&
                t.recipient === p.recipient &&
                t.message === p.message,
            ),
        );
      } catch (e) {
        if (!scheduled) throw e;
        await this.log(events, u, {
          kind: "run",
          ruleId,
          slot: period,
          count: 0,
          error: "Rule could not run. Check staff, evidence and settings.",
        });
        return;
      }
      for (const p of create) {
        const task: Task = {
          ...p,
          id: randomUUID(),
          maker,
          ruleId,
          stage: r.action === "task" ? "Open" : "Pending",
        };
        await this.log(events, u, { kind: "task", task });
      }
      await this.log(events, u, { kind: "run", ruleId, slot: period, count: create.length });
      return { count: create.length };
    });
  }
  async tick() {
    if (this.running || !this.db.isReady()) return;
    this.running = true;
    try {
      const ids = new Set(
        (await this.db.findMany("actionEvents", {}))
          .filter((e) => e.payload.kind === "rule")
          .map((e) => e.organizationId),
      );
      for (const id of ids) {
        const org = await this.db.findOne("organizations", { id });
        if (!org || org.workspaceMode === "SANDBOX") continue;
        const { rules, events } = await this.context(id);
        for (const { id: ruleId, rule: r, maker } of rules.values()) {
          if (
            r.schedule === "manual" ||
            events.some(
              (e) =>
                e.payload.kind === "run" &&
                e.payload.ruleId === ruleId &&
                e.payload.slot === slot(r),
            )
          )
            continue;
          try {
            await this.run(
              { id: maker, email: "Scheduler", activeOrganizationId: id },
              ruleId,
              true,
            );
          } catch {
            Logger.error("Action rule failed");
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
  async write(u: User, raw: unknown) {
    const p = submit.safeParse(raw);
    check(p.success, "Invalid action, fields or amount");
    const { command: a, revision } = p.data,
      id = u.activeOrganizationId;
    if (a.kind === "run") return this.run(u, a.id, false, revision);
    const result = await this.db.runTransaction(async () => {
      await this.db.lockFinance(id);
      const { events, tasks, rules, org } = await this.context(id);
      if (revision !== events.length)
        throw new ConflictException("Journal changed. Reload before continuing.");
      const record = (v: Payload) => this.log(events, u, v);
      if (a.kind === "save") {
        check(
          staff(org).some((x) => x.userId === a.rule.owner),
          "Choose an active finance member",
        );
        check(
          ![...rules.values()].some((x) => x.rule.name.toLowerCase() === a.rule.name.toLowerCase()),
          "Duplicate rule name",
        );
        await record({ kind: "rule", rule: a.rule });
        return;
      }
      if (a.kind === "disable") {
        check(rules.has(a.id), "Unknown rule");
        await record({ kind: "disable", target: a.id });
        return;
      }
      if (a.kind === "review") {
        const doc = events.find((x) => x.id === a.id && x.payload.kind === "document");
        check(
          doc &&
            doc.payload.kind === "document" &&
            !events.some((x) => x.payload.kind === "review" && x.payload.target === a.id),
          "Unknown or reviewed document",
        );
        const analysis = doc.payload.analysis;
        for (const k of Object.keys(a.corrections)) {
          if (k === "kind") continue;
          const match = /^lines\.(\d+)\.(\w+)$/.exec(k);
          check(
            match && Object.hasOwn(analysis.lines[Number(match[1])] ?? {}, match[2]),
            "Unknown review field",
          );
        }
        check(
          !a.approved || doc.authorId !== u.id,
          "A different finance reviewer must approve extracted data",
        );
        await record({
          kind: "review",
          target: a.id,
          note: a.note,
          approved: a.approved,
          corrections: a.corrections,
        });
        return;
      }
      if (a.kind === "track" || a.kind === "assign")
        check(
          staff(org).some((m) => m.userId === a.owner),
          "Choose a finance member",
        );
      if (a.kind === "track") {
        const signal = (await this.data(id)).opportunities.find((s) => s.key === a.key);
        check(
          signal &&
            ![...tasks.values()].some(
              (t) => t.signal.key === a.key && !["Rejected", "Done"].includes(t.stage),
            ),
          "Opportunity changed or already assigned",
        );
        await record({
          kind: "task",
          task: {
            id: randomUUID(),
            signal,
            owner: a.owner,
            due: a.due,
            action: "task",
            maker: u.id,
            stage: "Open",
          },
        });
        return;
      }
      const task = tasks.get(a.id);
      check(task, "Unknown task");
      if (a.kind === "assign") {
        check(
          task.stage === "Open" && task.action === "task",
          "Only open follow-ups can be reassigned",
        );
        task.owner = a.owner;
        task.due = a.due;
      } else if (a.kind === "finish") {
        check(task.stage === "Open", "Only open tasks can be completed");
        task.stage = "Done";
        task.note = a.note;
        if (task.signal.caseId) {
          const c = await this.db.findOne("reconciliations", {
            organizationId: id,
            id: task.signal.caseId,
          });
          check(c, "Missing claim");
          task.actual = verified(c) - (task.signal.baseline ?? 0);
        } else if (a.actual != null) task.actual = paisa(a.actual);
      } else {
        check(task.stage === "Pending", "Already processed");
        task.note = a.note;
        if (!a.approve) task.stage = "Rejected";
        else {
          check(task.maker !== u.id, "A different finance reviewer must approve");
          const stored = rules.get(task.ruleId ?? "");
          check(
            stored && staff(org).some((m) => m.userId === task.maker) && !org.accessRules?.some(a=>a.userId===task.maker&&(!a.write.includes("actions")||!a.approve)),
            "Rule disabled or maker unavailable",
          );
          const current = (await this.data(id)).opportunities.find(
            (s) => s.key === task.signal.key,
          );
          check(
            current && identity(current) === identity(task.signal),
            "Opportunity changed. Reject and rerun.",
          );
          const proposal = await this.proposal(org, stored.rule, current);
          check(
            proposal &&
              proposal.recipient === task.recipient &&
              proposal.fingerprint === task.fingerprint &&
              proposal.message === task.message,
            "Conditions or evidence changed. Reject and rerun.",
          );
          if (task.action === "claim") {
            await this.claims.change(u, current.caseId!, current.caseRevision!, {
              kind: "create",
              owner: task.owner,
              escalateTo: u.id,
              priority: current.priority === 0 ? "Urgent" : "High",
              days: [3, 7],
            });
            task.stage = "Open";
            task.receipt = current.caseId;
          } else {
            check(task.recipient && task.message, "Missing notification");
            if (await this.controls.isPaused("pauseOutboundAlerts")) {
              throw new ServiceUnavailableException(
                "Outbound alerts are temporarily paused by platform administration.",
              );
            }
            task.stage = "Sending";
          }
        }
      }
      await record({ kind: "task", task });
      return task;
    });
    if (result?.stage === "Sending") {
      let receipt: string | undefined,
        stage: Task["stage"] = "Unknown",
        note = "Delivery uncertain. Reconcile with provider before any retry.";
      try {
        const log = await this.notifications.dispatchMessage(
          id,
          result.recipient!,
          result.message!,
        );
        if (["SENT_EMAIL", "SENT_CLOUD_API"].includes(log.status) && log.externalMessageId) {
          stage = "Done";
          receipt = log.externalMessageId;
          note = "Provider accepted notification";
        } else if (log.status === "SENT_SIMULATED") {
          stage = "Failed";
          note = "Provider unavailable. No delivery.";
        } else if (log.status === "FAILED") {
          stage = "Failed";
          note = "Provider failed. Check delivery log.";
        }
      } catch {}
      await this.db.runTransaction(async () => {
        await this.db.lockFinance(id);
        const { events } = await this.context(id);
        await this.log(events, u, { kind: "task", task: { ...result, stage, receipt, note } });
      });
      return { stage, note };
    }
    return { ok: true };
  }
}
const AskActionSchema = z.object({ question: text, month });

@ApiTags("Actions")
@ApiAuthSecurity()
@Controller("actions")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class CentreController {
  constructor(
    private service: CentreService,
    private db: DatabaseService,
  ) {}
  @Get()
  @ApiOperation({ summary: "Load FinOps Action Centre signals, automation rules, and open tasks" })
  @ApiOkResponse({ description: "Action centre journal, rules, tasks, and prioritized signals." })
  async view(@CurrentUser() u: User) {
    const { org, events, rules, tasks } = await this.service.context(u.activeOrganizationId);
    const s = await this.service.data(org.id);
    return {
      revision: events.length,
      members: staff(org),
      rules: [...rules.values()],
      tasks: [...tasks.values()],
      events,
      ...s,
    };
  }
  @Post("ask")
  @ApiOperation({ summary: "Query deterministic FinOps Q&A engine over monthly workspace signals" })
  @ApiZodBody(AskActionSchema)
  @ApiOkResponse({ description: "Deterministic answer backed by workspace data." })
  @ApiValidationError()
  async ask(@CurrentUser() u: User, @Body() raw: unknown) {
    const p = AskActionSchema.safeParse(raw);
    check(
      p.success && p.data.month <= today().slice(0, 7),
      "Choose a current or prior month and question",
    );
    await this.service.context(u.activeOrganizationId);
    return answer(await this.service.data(u.activeOrganizationId, p.data.month), p.data.question);
  }
  @Post("preview")
  @ApiOperation({ summary: "Preview which workspace opportunities match an automation rule before saving" })
  @ApiZodBody(rule)
  @ApiOkResponse({ description: "Matching signal proposals." })
  @ApiValidationError()
  async preview(@CurrentUser() u: User, @Body() raw: unknown) {
    const p = rule.safeParse(raw);
    check(
      p.success,
      "Check trigger, owner and conditions. Claim actions require the discrepancy trigger.",
    );
    return this.service.preview(u.activeOrganizationId, p.data);
  }
  @Post("documents")
  @ApiOperation({ summary: "Upload and analyze base64 marketplace document against SKU catalog" })
  @ApiZodBody(upload)
  @ApiOkResponse({ description: "Analyzed document event ID." })
  @ApiValidationError()
  async document(@CurrentUser() u: User, @Body() raw: unknown) {
    const x = upload.safeParse(raw);
    check(x.success, "Choose a supported document and marketplace");
    const id = u.activeOrganizationId;
    await this.service.context(id);
    const analysis = await analyze(x.data, await this.db.findMany("skus", { organizationId: id }));
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(id);
      const { events } = await this.service.context(id);
      check(
        !events.some(
          (e) =>
            e.payload.kind === "document" &&
            e.payload.analysis.hash === analysis.hash &&
            e.payload.analysis.platform === analysis.platform &&
            !events.some(
              (x) =>
                x.payload.kind === "review" && x.payload.target === e.id && !x.payload.approved,
            ),
        ),
        "Already analyzed",
      );
      return { id: await this.service.log(events, u, { kind: "document", analysis }) };
    });
  }
  @Post()
  @ApiOperation({ summary: "Submit optimistic-locked Action Centre journal command (save/disable/run/track/assign/decide/finish/review)" })
  @ApiZodBody(submit)
  @ApiOkResponse({ description: "Action command processed." })
  @ApiValidationError()
  write(@CurrentUser() u: User, @Body() raw: unknown) {
    return this.service.write(u, raw);
  }
}

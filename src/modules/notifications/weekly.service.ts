import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { z } from "zod";
import { DatabaseService } from "../../database/database.service";
import type { Organization, User } from "../../database/database.types";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { growthScope } from "../growth-intelligence/growth-scope";
import { shift } from "../growth-ads/ad-insights";
import { ENV } from "../../config/env.config";
import {
  briefText,
  reportCsv,
  scorecard,
  weekStart,
  weeklyReport,
  type WeeklyRecord,
} from "./weekly";

export const WeeklyCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), from: z.string() }),
  z.object({
    action: z.literal("track"),
    from: z.string(),
    key: z.string().min(1).max(32),
    revision: z.number().int().positive(),
    owner: z.string().trim().min(1).max(80),
    due: z.string().regex(/^\d{4}-\d\d-\d\d$/),
    note: z.string().trim().max(300),
    status: z.enum(["Open", "In progress", "Done"]),
  }),
]);
export type WeeklyCommand = z.infer<typeof WeeklyCommandSchema>;
@Injectable()
export class WeeklyService {
  constructor(private readonly db: DatabaseService) {}
  async workspace(user: User) {
    const org = await this.db.findOne("organizations", { id: user.activeOrganizationId });
    if (!org) throw new NotFoundException("Workspace not found.");
    return org;
  }
  private async record(org: Organization, from: string, persist: boolean) {
    const organizationId = growthScope(org),
      where = { organizationId, from };
    const existing = await this.db.findOne("weeklyReports", where);
    if (existing) return existing;
    const report = await weeklyReport(this.db, org, from);
    const record: WeeklyRecord = {
      id: organizationId + ":" + from,
      ...where,
      report,
      revision: persist ? 1 : 0,
      changes: [],
    };
    if (!persist) return record;
    try {
      return await this.db.runTransaction(async () => {
        if (this.db.driverInfo.transactionsEnabled) await this.db.lockFinance(org.id);
        const active = await this.db.findOne("organizations", { id: org.id });
        if (!active || growthScope(active) !== organizationId)
          throw new ConflictException("Workspace changed. Refresh the report.");
        return (
          (await this.db.findOne("weeklyReports", where)) ??
          this.db.insertOne("weeklyReports", record)
        );
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        const saved = await this.db.findOne("weeklyReports", where);
        if (saved) return saved;
      }
      throw err;
    }
  }
  async capture(org: Organization, from = weekStart()) {
    return this.record(org, weekStart(from), true);
  }
  async read(user: User, raw?: string) {
    const org = await this.workspace(user);
    const organizationId = growthScope(org),
      from = weekStart(raw);
    const manager =
      ["founder", "ca"].includes(resolveEffectiveRole(user, org)) &&
      org.workspaceMode !== "SANDBOX";
    const [record, saved, logs, owner] = await Promise.all([
      this.record(org, from, false),
      this.db.findMany("weeklyReports", { organizationId }, { sort: { from: -1 }, limit: 52 }),
      manager
        ? this.db.findMany(
            "briefLogs",
            { organizationId, reportFrom: from },
            { sort: { sentAt: -1 }, limit: 15 },
          )
        : [],
      manager ? this.db.findOne("users", { id: org.ownerUserId }) : null,
    ]);
    const latest = weekStart();
    const weeks = Array.from({ length: 52 }, (_, i) => shift(latest, -7 * i));
    const whatsapp = org.whatsappNumber?.trim();
    return {
      ok: true,
      latest,
      weeks,
      record,
      metrics: scorecard(record.report),
      text: briefText(record.report),
      archive: saved.map((s) => ({
        from: s.from,
        captured: s.report.capturedAt,
        total: s.report.week.actions.length,
        done: s.report.week.actions.filter(
          (t) => s.changes.filter((c) => c.key === t.key).at(-1)?.status === "Done",
        ).length,
      })),
      delivery: manager
        ? {
            enabled: org.mondayBriefEnabled !== false,
            channel: whatsapp ? "WhatsApp" : "Email",
            target: whatsapp || owner?.email || "",
            configured: whatsapp
              ? !!(ENV.whatsappToken && ENV.whatsappPhoneId)
              : !!ENV.resendApiKey,
            logs: logs.map((l) => ({
              id: l.id,
              at: l.sentAt,
              status: l.status,
              channel: l.channel,
              attempt: l.attempt ?? 1,
            })),
          }
        : null,
    };
  }
  async csv(user: User, raw?: string) {
    const org = await this.workspace(user),
      from = weekStart(raw);
    const record = await this.record(org, from, false);
    return { from, csv: reportCsv(record.report, record.changes) };
  }
  async update(user: User, cmd: WeeklyCommand) {
    const org = await this.workspace(user),
      from = weekStart(cmd.from);
    if (cmd.action === "save") {
      const saved = await this.capture(org, from);
      return { ok: true, revision: saved.revision };
    }
    const organizationId = growthScope(org);
    if (!Number.isFinite(Date.parse(cmd.due)) || shift(cmd.due, 0) !== cmd.due || cmd.due < from)
      throw new BadRequestException("Choose a valid due date on or after the report start.");
    if (cmd.status === "Done" && !cmd.note)
      throw new BadRequestException("Record the outcome before marking this done.");
    const saved = await this.db.findOne("weeklyReports", { organizationId, from });
    if (!saved || !saved.report.week.actions.some((a) => a.key === cmd.key))
      throw new NotFoundException("Save the report and choose one of its priorities.");
    if (cmd.revision !== saved.revision)
      throw new ConflictException("This report changed. Refresh before updating.");
    const { key, owner, due, note, status } = cmd;
    const change = { key, owner, due, note, status, by: user.email, at: new Date().toISOString() };
    const updated = await this.db.updateOne(
      "weeklyReports",
      { id: saved.id, organizationId, revision: cmd.revision },
      { changes: [...saved.changes, change], revision: saved.revision + 1 },
    );
    if (!updated)
      throw new ConflictException("Another teammate updated this report. Refresh and try again.");
    return { ok: true, revision: updated.revision };
  }
}

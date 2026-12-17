import {
  Body,
  Controller,
  Get,
  Post,
  UseGuards,
  Query,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiOkResponse } from "@nestjs/swagger";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { ApiAuthSecurity } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { DatabaseService } from "../../database/database.service";
import type { User, ReconciliationItem } from "../../database/database.types";
import { check, today } from "../tax/finance";
import { safe, balance } from "../../common/finance";
import { offers } from "./renewals";

const text = z.string().trim().min(1).max(240);
const platform = z.enum(["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"]);
const command = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("setup"),
    channels: z.array(platform).min(1).max(5),
    history: z.boolean(),
    segment: z.enum(["Brand", "Accounting firm"]),
    pilot: z.boolean(),
  }),
  z.object({ kind: z.literal("feedback"), rating: z.number().int().min(1).max(5), note: text }),
  z.object({ kind: z.literal("testimonial"), quote: text, consent: z.literal(true) }),
  z.object({ kind: z.literal("withdraw") }),
  z.object({
    kind: z.literal("timing"),
    run: text,
    before: z.number().int().positive().max(43200),
    after: z.number().int().nonnegative().max(43200),
  }),
  z.object({
    kind: z.literal("authorize"),
    specialist: text,
    bps: z.number().int().min(0).max(10000),
    reference: text,
    consent: z.literal(true),
  }),
  z.object({ kind: z.literal("revoke") }),
  z.object({ kind: z.literal("assign"), claim: text }),
  z.object({ kind: z.literal("escalate"), claim: text, reference: text, note: text }),
]);
export type SuccessEvent = {
  organizationId: string;
  id: string;
  sequence: number;
  actor: string;
  createdAt: string;
  payload: z.infer<typeof command>;
};
const monthOf = (date: string) => new Date(Date.parse(date) + 19800000).toISOString().slice(0, 7);
const isRun = (a: { action: string; details?: Record<string, unknown> }) =>
  a.action === "RECONCILIATION_RUN" &&
  ["outrightAnalyzed", "sorAnalyzed", "utrBatchesChecked", "matchedExceptions"].some(
    (k) => Number(a.details?.[k]) > 0,
  );
export function managed(events: SuccessEvent[], at: string) {
  let terms: Extract<SuccessEvent["payload"], { kind: "authorize" }> | undefined;
  const assigned = new Set<string>();
  for (const e of events) {
    if (e.createdAt > at) continue;
    const p = e.payload;
    if (p.kind === "authorize" || p.kind === "revoke") {
      terms = p.kind === "authorize" ? p : undefined;
      assigned.clear();
    } else if (p.kind === "assign" && terms) assigned.add(p.claim);
  }
  return { terms, assigned };
}
export function valueReport(cases: ReconciliationItem[], events: SuccessEvent[], month: string) {
  const credits = [];
  let leakage = 0,
    recovered = 0,
    fees = 0;
  const seen = new Set<string>();
  for (const c of cases) {
    if (c.inactive) continue;
    if (monthOf(c.createdAt) === month)
      leakage = safe(leakage + (c.history?.[0]?.amountPaisa ?? balance(c).amountPaisa));
    const ledger = c.allocationLedger ?? [],
      reversed = new Set(ledger.map((e) => e.reverses));
    for (const v of c.workflow?.verified ?? []) {
      const e = ledger.find((x) => x.id === v.entryId);
      if (
        !e ||
        reversed.has(e.id) ||
        seen.has(v.bankId) ||
        monthOf(v.at) !== month ||
        e.amountPaisa !== v.amount ||
        !["BANK_UTR", "PARTIAL_SETTLEMENT"].includes(e.entryType) ||
        e.referenceNumber.trim().toUpperCase() !== v.utr.trim().toUpperCase()
      )
        continue;
      seen.add(v.bankId);
      const { terms, assigned } = managed(events, e.recordedAt < v.at ? e.recordedAt : v.at);
      const service = assigned.has(c.id) ? terms : undefined;
      const fee = safe(Number((BigInt(v.amount) * BigInt(service?.bps ?? 0) + 5000n) / 10000n));
      fees = safe(fees + fee);
      recovered = safe(recovered + v.amount);
      credits.push({
        id: c.id,
        po: c.poNumber,
        platform: c.platform,
        entry: e.id,
        at: v.at,
        amount: v.amount,
        bps: service?.bps,
        reference: service?.reference,
        fee,
      });
    }
  }
  return { leakage, recovered, fees, credits };
}

@ApiTags("Customer success")
@ApiAuthSecurity()
@Controller("success")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class SuccessController {
  constructor(private db: DatabaseService) {}
  private async load(user: User) {
    const organizationId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(
      org && org.workspaceMode !== "SANDBOX",
      "Switch to a live workspace for customer success",
    );
    const events = await this.db.findMany(
      "successEvents",
      { organizationId },
      { sort: { sequence: 1 } },
    );
    return { org, events, organizationId };
  }
  @Get()
  @ApiOperation({
    summary: "Read workspace setup, adoption, managed recovery and monthly outcomes",
  })
  @ApiOkResponse({ description: "Customer journey with ledger-linked monthly totals in paise" })
  async read(@CurrentUser() user: User, @Query("month") selected?: string) {
    const month = selected ?? today().slice(0, 7);
    check(
      /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month <= today().slice(0, 7),
      "Choose a valid reporting month",
    );
    return this.db.readSnapshot(async () => {
      const { org, events, organizationId } = await this.load(user),
        f = { organizationId };
      const latest = [...events].reverse();
      const config = latest.find((e) => e.payload.kind === "setup")?.payload;
      const setup = config?.kind === "setup" ? config : null;
      const channels = setup?.channels ?? org.channels;
      const batches = (
        await this.db.findMany("importBatches", { ...f, status: "COMPLETED" })
      ).filter((x) => x.rowCount > 0 && !x.batchId.startsWith("bch_seed_"));
      const runs = (
        await this.db.findMany(
          "auditLogs",
          { ...f, action: "RECONCILIATION_RUN" },
          { sort: { createdAt: 1 } },
        )
      ).filter(isRun);
      const cases = await this.db.findMany(
        "reconciliations",
        { ...f, inactive: { $ne: true } },
        { omit: ["workflow.packages", "workflow.sends", "workflow.timeline"] },
      );
      const tickets = await this.db.findMany("tickets", f);
      const pending = tickets.filter((t) => t.status !== "Closed");
      const target = Number(process.env.SUPPORT_TARGET_HOURS);
      const hours = Number.isFinite(target) && target > 0 ? target : 24;
      const late = pending.filter((t) => Date.now() - Date.parse(t.createdAt) > hours * 3600000);
      const steps = [
        { label: "Set your workspace goals", done: !!setup, href: "#setup" },
        {
          label: "Map your SKU catalogue",
          done: (await this.db.count("skus", f)) > 0,
          href: "/skus",
        },
        ...channels.map((name) => ({
          label: name + " · import a source report",
          done: batches.some((x) => x.platform === name),
          href: "/imports?source=" + name,
        })),
        ...(setup?.history
          ? [
              {
                label: "Load historical purchase orders and payouts",
                done: channels.every((name) =>
                  ["PO", "PAYOUT"].every((doc) =>
                    batches.some((x) => x.platform === name && x.docType === doc),
                  ),
                ),
                href: "/imports",
              },
            ]
          : []),
        {
          label: "Run reconciliation on source records",
          done: !!runs.length,
          href: "/reconciliation",
        },
      ];
      const adoption = {
        imports: batches.length,
        reconciliations: runs.length,
        claims: cases.filter((c) => c.workflow).length,
        finance: await this.db.count("financeEvents", f),
        market: await this.db.count("marketEvents", f),
      };
      const progress = Math.round((steps.filter((x) => x.done).length * 100) / steps.length);
      const recent = runs.some((x) => Date.now() - Date.parse(x.createdAt) < 30 * 86400000);
      const health =
        !Object.values(adoption).some(Boolean) && !setup
          ? 0
          : Math.round(
              0.4 * progress +
                30 * Number(recent) +
                4 * Object.values(adoption).filter(Boolean).length +
                10 * Number(!late.length),
            );
      const current = managed(events, new Date().toISOString());
      const members = (org.members ?? []).filter(
        (m) => org.memberIds.includes(m.userId) && ["founder", "ca"].includes(m.role),
      );
      const evidence = latest.find((e) =>
        ["testimonial", "withdraw"].includes(e.payload.kind),
      )?.payload;
      const timings = events.filter((e) => e.payload.kind === "timing");
      const monthlyRuns = runs.filter((a) => monthOf(a.createdAt) === month);
      const saved = timings.reduce(
        (n, { payload: p }) =>
          p.kind === "timing" && monthlyRuns.some((x) => x.id === p.run)
            ? n + p.before - p.after
            : n,
        0,
      );
      const invoices = await this.db.findMany("subscriptionInvoices", {
        ...f,
        status: "PAID",
        liveCapture: true,
      });
      const cycles = new Set(invoices.map((i) => monthOf(i.paidAt ?? i.issuedAt)));
      const report = valueReport(cases, events, month);
      const owner = user.id === org.ownerUserId;
      const cohort = { brands: 0, firms: 0, converted: 0, eligible: 0, retained: 0 };
      if (owner) {
        const owned = await this.db.findMany("organizations", {
          ownerUserId: user.id,
          workspaceMode: { $ne: "SANDBOX" },
        });
        const ids = owned.map((o) => o.id);
        const all = await this.db.findMany(
          "successEvents",
          { organizationId: { $in: ids } },
          { sort: { sequence: -1 } },
        );
        const paid = await this.db.findMany("subscriptionInvoices", {
          organizationId: { $in: ids },
          status: "PAID",
          liveCapture: true,
        });
        for (const o of owned) {
          const enrollment = all.find(
            (e) => e.organizationId === o.id && e.payload.kind === "setup",
          )?.payload;
          if (enrollment?.kind !== "setup" || !enrollment.pilot) continue;
          if (enrollment.segment === "Brand") cohort.brands++;
          else cohort.firms++;
          const purchases = paid
            .filter((i) => i.organizationId === o.id && i.paidAt)
            .sort((a, b) => a.paidAt!.localeCompare(b.paidAt!));
          if (!purchases.length) continue;
          cohort.converted++;
          const first = purchases[0],
            end = new Date(first.paidAt!);
          const day = end.getUTCDate();
          end.setUTCDate(1);
          end.setUTCMonth(end.getUTCMonth() + (first.billingCycle === "annual" ? 12 : 1));
          end.setUTCDate(
            Math.min(
              day,
              new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate(),
            ),
          );
          if (end.getTime() <= Date.now()) {
            cohort.eligible++;
            if (purchases.some((i) => i.paidAt! >= end.toISOString())) cohort.retained++;
          }
        }
      }
      return {
        cohort,
        month,
        revision: events.length,
        owner,
        setup,
        steps,
        progress,
        health,
        adoption,
        hours,
        open: pending.length,
        late: late.length,
        firstValueMinutes: runs.length
          ? Math.max(
              0,
              Math.round((Date.parse(runs[0].createdAt) - Date.parse(org.createdAt)) / 60000),
            )
          : null,
        members,
        terms: current.terms,
        active: members.some((m) => m.userId === current.terms?.specialist),
        cases: cases
          .filter((c) => balance(c).outstandingPaisa > 0)
          .map((c) => ({
            id: c.id,
            po: c.poNumber,
            platform: c.platform,
            amount: balance(c).outstandingPaisa,
            assigned: current.assigned.has(c.id),
            stage: c.workflow?.stage ?? "Unmanaged",
          })),
        escalations: latest.filter((e) => e.payload.kind === "escalate"),
        feedback: latest.filter((e) => e.payload.kind === "feedback").slice(0, 10),
        testimonial: evidence?.kind === "testimonial" ? evidence.quote : null,
        runs: monthlyRuns.map((x) => ({
          id: x.id,
          at: x.createdAt,
          logged: timings.some((t) => t.payload.kind === "timing" && t.payload.run === x.id),
        })),
        report: {
          ...report,
          saved,
          workspace: org.name,
          month,
          paidMonths: cycles.size,
          paidUntil: org.paidUntil,
          renewed: cycles.size > 1,
        },
        plans: owner ? offers(org) : [],
        recurring: owner ? org.recurring : undefined,
      };
    });
  }
  @Post()
  @ApiOperation({ summary: "Record setup, feedback, pilot outcomes and managed recovery consent" })
  @ApiOkResponse({ description: "New success event revision" })
  async change(@CurrentUser() user: User, @Body() raw: unknown) {
    const result = z.object({ revision: z.number().int().nonnegative(), command }).safeParse(raw);
    check(result.success, "Check your inputs and explicit authorization");
    const x = result.data.command;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      const { org, events, organizationId } = await this.load(user);
      if (result.data.revision !== events.length)
        throw new ConflictException("Workspace changed. Reload to review.");
      const now = new Date().toISOString();
      const { terms, assigned } = managed(events, now);
      if (
        user.id !== org.ownerUserId &&
        x.kind !== "feedback" &&
        !(x.kind === "escalate" && terms?.specialist === user.id && org.memberIds.includes(user.id))
      )
        throw new ForbiddenException("Workspace owner required");
      if (x.kind === "setup")
        check(new Set(x.channels).size === x.channels.length, "Select unique channels");
      if (x.kind === "authorize") {
        check(
          org.memberIds.includes(x.specialist) &&
            org.members?.some((m) => m.userId === x.specialist && m.role === "ca") &&
            x.specialist !== user.id,
          "Choose another approved CA member",
        );
      }
      if (x.kind === "assign" || x.kind === "escalate") {
        check(
          terms &&
            org.memberIds.includes(terms.specialist) &&
            org.members?.some((m) => m.userId === terms.specialist && m.role === "ca"),
          "Authorize an active specialist first",
        );
        const c = await this.db.findOne("reconciliations", {
          organizationId,
          id: x.claim,
          inactive: { $ne: true },
        });
        check(c && balance(c).outstandingPaisa > 0, "Open case required");
        if (x.kind === "assign") check(!assigned.has(x.claim), "Already assigned");
        else check(assigned.has(x.claim), "Assign this case first");
      }
      if (x.kind === "timing") {
        const run = await this.db.findOne("auditLogs", { organizationId, id: x.run });
        check(
          run &&
            isRun(run) &&
            !events.some((e) => e.payload.kind === "timing" && e.payload.run === x.run),
          "Select an unmeasured reconciliation",
        );
      }
      await this.db.insertOne("successEvents", {
        organizationId,
        id: randomUUID(),
        actor: user.id,
        createdAt: now,
        sequence: events.length + 1,
        payload: x,
      });
      return { ok: true, revision: events.length + 1 };
    });
  }
}

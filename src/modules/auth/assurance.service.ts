import {account,access as billingAccess} from "../billing/policy";
import { dailyRevenue } from "../reconciliation/revenue.controller";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseService } from "../../database/database.service";
import { QueueService } from "../queue/queue.service";
import { inspectClaims } from "../../database/financial-check";
import { balance, safe } from "../../common/finance";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import type { User, Organization } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";

type Output = {
  claims: number;
  journals: number;
  missingHistory: number;
  gross: number;
  recovered: number;
  writtenOff: number;
  open: number;
  debit: number;
  credit: number;
  issues: number;
  examples: { id: string; reason: string }[];
  fingerprint: string;
  authors: string[];
};
export type CheckRun = {
  id: string;
  organizationId: string;
  start: string;
  finished?: string;
  requestedBy: string;
  status: "Running" | "Clear" | "Investigate" | "Changed" | "Failed" | "Empty";
  output?: Output;
  review?: { reviewer: string; at: string; reference: string };
};
const now = () => new Date().toISOString();
@Injectable()
export class AssuranceService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private busy = false;
  constructor(
    private db: DatabaseService,
    private audit: AuditService,
    private queue: QueueService,
  ) {}
  onModuleInit() {
    if (
      process.env.NODE_ENV !== "test" &&
      ["queue", "on"].includes(process.env.FINANCE_MONITOR ?? "")
    ) {
      this.timer = setInterval(
        () => void this.tick().catch(() => Logger.error("Financial monitor unavailable")),
        60000,
      );
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const start = Date.now();
      let after = "";
      for (;;) {
        const orgs = await this.db.findMany(
          "organizations",
          { ...(after ? { id: { $gt: after } } : {}) },
          { sort: { id: 1 }, limit: 50 },
        );
        if (!orgs.length) return;
        for (const org of orgs) {
          after = org.id;
          if (
            org.workspaceMode === "SANDBOX" ||
            !billingAccess(await account(this.db,org)).writable
          )
            continue;
          const day = new Date(start + 19800000).toISOString().slice(0, 10);
          const id = org.id + "-" + day;
          if (!(await this.db.findOne("financialChecks", { id, organizationId: org.id })) || !(await this.db.findOne("revenueEvents",{id,organizationId:org.id}))) {
            try {
              if (process.env.FINANCE_MONITOR === "queue")
                await this.queue.scheduleFinancialCheck(org.id, day);
              else await this.scheduled(org.id, day);
            } catch {
              Logger.warn("Daily finance check unavailable or already reserved");
            }
          }
        }
        if (orgs.length < 50) return;
      }
    } finally {
      this.busy = false;
    }
  }
  async scheduled(organizationId: string, day: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new BadRequestException("Invalid day");
    const org = await this.db.findOne("organizations", { id: organizationId });
    if (
      !org ||
      org.workspaceMode === "SANDBOX" ||
      !billingAccess(await account(this.db,org)).writable
    )
      return { skipped: true };
    const id = organizationId + "-" + day;
    const current = await this.db.findOne("financialChecks", { organizationId, id });
    if (!current) await this.execute(org, "scheduler", id);
    await dailyRevenue(this.db,organizationId,day);
    if (current) {
      if (current.status === "Failed")
        throw new ConflictException("Check failed. Review before manual rerun.");
      return { status: current.status };
    }
    return { id };
  }
  private async org(user: User) {
    const org = await this.db.findOne("organizations", { id: user.activeOrganizationId });
    const profile = org?.accessRules?.find((x) => x.userId === user.id);
    if (
      !org ||
      org.workspaceMode === "SANDBOX" ||
      (profile && (!profile.read.includes("finance") || !profile.read.includes("reconciliation")))
    )
      throw new ForbiddenException("Live finance and reconciliation access required");
    return org;
  }
  async list(user: User) {
    const org = await this.org(user);
    const rows = await this.db.findMany(
      "financialChecks",
      { organizationId: org.id },
      { sort: { start: -1 }, limit: 20 },
    );
    return rows.map((r) => ({
      ...r,
      output: r.output ? { ...r.output, authors: undefined } : undefined,
    }));
  }
  async run(user: User) {
    const org = await this.org(user);
    const last = (
      await this.db.findMany(
        "financialChecks",
        { organizationId: org.id },
        { sort: { start: -1 }, limit: 1 },
      )
    )[0];
    if (last?.status === "Running" && Date.now() - Date.parse(last.start) < 900000)
      throw new ConflictException("A check is already running");
    await this.execute(org, user.id, randomUUID());
    return this.list(user);
  }
  async review(user: User, id: string, fingerprint: string, reference: string) {
    const org = await this.org(user);
    if (
      resolveEffectiveRole(user, org) !== "ca" ||
      org.accessRules?.some((x) => x.userId === user.id && !x.approve)
    )
      throw new ForbiddenException("CA reviewer access required");
    await this.db.runTransaction(async () => {
      const f = { organizationId: org.id, id };
      const r = await this.db.findOne("financialChecks", f);
      if (
        !r ||
        r.status !== "Clear" ||
        !r.output ||
        r.output.fingerprint !== fingerprint ||
        r.review
      )
        throw new ConflictException("Select an unreviewed clear run");
      if (r.requestedBy === user.id || r.output.authors.includes(user.id))
        throw new ForbiddenException("Use an independent reviewer");
      const review = { reviewer: user.id, at: now(), reference };
      if (
        !(await this.db.updateOne(
          "financialChecks",
          { ...f, review: { $exists: false } },
          { review },
        ))
      )
        throw new ConflictException("Already reviewed");
      await this.audit.record({
        organizationId: org.id,
        actor: user,
        action: "FINANCE_CHECK",
        resourceType: "financial_check",
        resourceId: id,
        details: { fingerprint, reference },
      });
    });
    return this.list(user);
  }
  private async execute(org: Organization, requestedBy: string, id: string) {
    const organizationId = org.id;
    const author = new Set<string>();
    const hash = createHash("sha256").update(JSON.stringify(["finance-v1", organizationId]));
    const output: Output = {
      claims: 0,
      journals: 0,
      missingHistory: 0,
      gross: 0,
      recovered: 0,
      writtenOff: 0,
      open: 0,
      debit: 0,
      credit: 0,
      issues: 0,
      examples: [],
      fingerprint: "",
      authors: [],
    };
    const flag = (id: string, reason: string) => {
      output.issues++;
      if (output.examples.length < 30) output.examples.push({ id, reason });
    };
    await this.db.insertOne("financialChecks", {
      organizationId,
      id,
      start: now(),
      requestedBy,
      status: "Running",
    });
    let status: CheckRun["status"] = "Failed";
    try {
      await this.db.readSnapshot(async () => {
        const seen = new Set<string>();
        let cursor = "";
        for (;;) {
          const page = await this.db.findMany(
            "reconciliations",
            { organizationId, ...(cursor ? { id: { $gt: cursor } } : {}) },
            { sort: { id: 1 }, limit: 500 },
          );
          for (const r of page) {
            cursor = r.id;
            output.claims++;
            hash.update(
              JSON.stringify([
                r.id,
                r.platform,
                r.poNumber,
                r.internalSku,
                r.amountInr,
                r.recoveredAmountInr,
                r.status,
                r.inactive,
                r.revision,
                r.history,
                r.allocationLedger,
              ]),
            );
            for (const e of r.allocationLedger ?? []) author.add(e.recordedByUserId);
            if (r.submittedByUserId) author.add(r.submittedByUserId);
            if (!r.history?.length) output.missingHistory++;
            const identity = JSON.stringify([r.platform, r.caseKey || r.lineItemHash || r.id]);
            if (!r.inactive) {
              if (seen.has(identity)) flag(r.id, "Duplicate active case");
              seen.add(identity);
            }
            const issue = inspectClaims([r]).issues[0];
            if (issue) {
              flag(r.id, issue.reason);
              continue;
            }
            if (
              (r.history || []).some(
                (x, i, a) =>
                  ![x.amountPaisa, x.outstandingPaisa, x.recoveredPaisa, x.writtenOffPaisa].every(
                    (v) => Number.isSafeInteger(v) && v >= 0,
                  ) ||
                  x.amountPaisa !== x.outstandingPaisa + x.recoveredPaisa + x.writtenOffPaisa ||
                  !Number.isFinite(Date.parse(x.at)) ||
                  (i && x.at < a[i - 1].at),
              )
            )
              flag(r.id, "Invalid historical balance or timestamp");
            if (r.inactive) continue;
            const b = balance(r);
            output.gross = safe(output.gross + b.amountPaisa);
            output.recovered = safe(output.recovered + b.recoveredPaisa);
            output.writtenOff = safe(output.writtenOff + b.writtenOffPaisa);
            output.open = safe(output.open + b.outstandingPaisa);
          }
          if (page.length < 500) break;
        }
        let sequence = 0;
        for (;;) {
          const entries = await this.db.findMany(
            "financeEvents",
            { organizationId, ...(sequence ? { sequence: { $gt: sequence } } : {}) },
            { sort: { sequence: 1 }, limit: 500 },
          );
          for (const e of entries) {
            output.journals++;
            author.add(e.authorId);
            hash.update(JSON.stringify([e.id, e.sequence, e.payload]));
            if (e.sequence !== sequence + 1) flag(e.id, "Journal sequence gap");
            sequence = e.sequence;
            let delta = 0;
            for (const { debit, credit } of e.payload.lines) {
              if (
                ![debit, credit].every((x) => Number.isSafeInteger(x) && x >= 0) ||
                (debit && credit)
              ) {
                flag(e.id, "Invalid journal line");
                continue;
              }
              delta = safe(delta + debit - credit);
              output.debit = safe(output.debit + debit);
              output.credit = safe(output.credit + credit);
            }
            if (delta) flag(e.id, "Unbalanced journal");
          }
          if (entries.length < 500) break;
        }
        output.fingerprint = hash.digest("hex");
        output.authors = [...author];
      });
      const latest = await this.db.findOne("organizations", { id: organizationId });
      if (!latest) throw new BadRequestException("Workspace unavailable");
      status =
        org.financeRevision !== latest.financeRevision
          ? "Changed"
          : output.issues || output.missingHistory
            ? "Investigate"
            : output.claims || output.journals
              ? "Clear"
              : "Empty";
    } catch {
      Logger.error("Financial checks incomplete");
    }
    await this.db.updateOne(
      "financialChecks",
      { organizationId, id, status: "Running" },
      { finished: now(), status, output },
    );
    if (requestedBy === "scheduler" && ["Failed", "Investigate", "Changed"].includes(status)) {
      const time = now();
      await this.db.insertOne("tickets", {
        id: "check-" + id,
        organizationId,
        author: "Financial monitor",
        owner: org.ownerUserId,
        subject: "Financial check · " + status,
        details: "Open Control room → Financial checks. Run " + id + " requires review.",
        status: "Open",
        createdAt: time,
        updatedAt: time,
        comments: [],
      });
    }
    if (status === "Failed")
      throw new ConflictException("Check failed. Review the source data and retry.");
  }
}

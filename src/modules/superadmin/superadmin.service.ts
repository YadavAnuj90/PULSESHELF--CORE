import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { balance, paisa, safe } from "../../common/finance";
import { resolveIsSuperAdmin } from "../../common/utils/rbac.util";
import { ENV } from "../../config/env.config";
import { DatabaseService } from "../../database/database.service";
import type { User } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { metrics } from "../health/metrics";
import { StorageService } from "../storage/storage.service";
import type {
  RevokeUserSessionsDto,
  UpdateWorkspaceGovernanceDto,
} from "./dto/superadmin.dto";

const PLAN_MONTHLY_PAISA: Record<string, number> = {
  pilot: 0,
  growth: 14_999 * 100,
  scale: 24_999 * 100,
  partner: 39_999 * 100,
};

@Injectable()
export class SuperAdminService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  async getOverview() {
    const [
      orgs,
      users,
      skus,
      importBatches,
      jobs,
      reconciliations,
      invoices,
      leads,
      messages,
      scans,
      connectors,
      aiDecisions,
      recentAudit,
    ] = await Promise.all([
      this.db.findMany("organizations", {}),
      this.db.findMany("users", {}),
      this.db.findMany("skus", {}),
      this.db.findMany("importBatches", {}),
      this.db.findMany("jobs", {}),
      this.db.findMany("reconciliations", {}),
      this.db.findMany("subscriptionInvoices", {}),
      this.db.findMany("pilotLeads", {}),
      this.db.findMany("contactMessages", {}),
      this.db.findMany("scans", {}),
      this.db.findMany("erpConnections", {}),
      this.db.findMany("aiDecisions", {}),
      this.db.findMany("auditLogs", {}, { sort: { createdAt: -1 }, limit: 25 }),
    ]);

    const liveOrgs = orgs.filter((o) => o.workspaceMode !== "SANDBOX");
    const suspendedOrgs = orgs.filter((o) => Boolean(o.suspended));
    const tierCounts = {
      pilot: orgs.filter((o) => o.plan === "pilot").length,
      growth: orgs.filter((o) => o.plan === "growth").length,
      scale: orgs.filter((o) => o.plan === "scale").length,
      partner: orgs.filter((o) => o.plan === "partner").length,
    };

    const estimatedMrrPaisa = orgs
      .filter((o) => !o.suspended && o.workspaceMode !== "SANDBOX")
      .reduce((sum, o) => safe(sum + (PLAN_MONTHLY_PAISA[o.plan] ?? 0)), 0);

    const paidInvoicesPaisa = invoices
      .filter((inv) => inv.status === "PAID")
      .reduce((sum, inv) => safe(sum + paisa(inv.totalAmountInr)), 0);

    let activeClaimsCount = 0;
    let openClaimPaisa = 0;
    let recoveredClaimPaisa = 0;
    for (const r of reconciliations) {
      if (r.inactive) continue;
      activeClaimsCount += 1;
      const b = balance(r);
      openClaimPaisa = safe(openClaimPaisa + b.outstandingPaisa);
      recoveredClaimPaisa = safe(recoveredClaimPaisa + b.recoveredPaisa);
    }

    const nowMs = Date.now();
    const cutoff30d = nowMs - 30 * 86_400_000;
    const recentSignups30d = users.filter((u) => Date.parse(u.createdAt) >= cutoff30d).length;
    const mfaEnabledUsers = users.filter((u) => Boolean(u.factor)).length;

    const failedBatches = importBatches.filter((b) => b.status === "FAILED");
    const failedJobs = jobs.filter((j) => j.status === "FAILED");
    const failingConnectors = connectors.filter(
      (c) => (c.failures ?? 0) > 0 || Boolean(c.lastError),
    );

    const runtime = metrics();

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      infrastructure: {
        nodeEnv: ENV.nodeEnv,
        uptimeSec: Math.round(runtime.uptime),
        rssMb: Math.round((runtime.rss / (1024 * 1024)) * 10) / 10,
        requestsObserved: runtime.requests,
        serverErrorsObserved: runtime.errors,
        p95LatencyMs: Math.round(runtime.p95Ms),
        database: {
          ...this.db.driverInfo,
          ready: this.db.isReady(),
        },
        storage: {
          driver: this.storage.storageDriver,
        },
        queue: {
          driver: ENV.redisUrl && ENV.queueDriver !== "memory" ? "bullmq" : "memory",
          redisConfigured: Boolean(ENV.redisUrl),
        },
        integrations: {
          razorpayLive: Boolean(ENV.razorpayKeyId && ENV.razorpayKeySecret),
          razorpayWebhookProtected: Boolean(ENV.razorpayWebhookSecret),
          resendEmail: Boolean(ENV.resendApiKey),
          inboundEmailHmacProtected: Boolean(ENV.inboundWebhookSecret),
          whatsappCloud: Boolean(ENV.whatsappToken && ENV.whatsappPhoneId),
          googleOAuth: Boolean(process.env.GOOGLE_OAUTH_CLIENT_ID),
          microsoftOAuth: Boolean(process.env.MICROSOFT_OAUTH_CLIENT_ID),
        },
      },
      kpis: {
        totalOrganizations: orgs.length,
        liveOrganizations: liveOrgs.length,
        sandboxOrganizations: orgs.length - liveOrgs.length,
        suspendedOrganizations: suspendedOrgs.length,
        paidTierOrganizations: orgs.length - tierCounts.pilot,
        tierCounts,
        estimatedMrrPaisa,
        estimatedMrrInr: estimatedMrrPaisa / 100,
        estimatedArrInr: (estimatedMrrPaisa * 12) / 100,
        paidInvoicesPaisa,
        paidInvoicesInr: paidInvoicesPaisa / 100,
        totalUsers: users.length,
        recentSignups30d,
        mfaEnabledUsers,
        totalSkus: skus.length,
        activeClaimsCount,
        openClaimPaisa,
        openClaimInr: openClaimPaisa / 100,
        recoveredClaimInr: recoveredClaimPaisa / 100,
        totalImportBatches: importBatches.length,
        failedBatchesCount: failedBatches.length,
        totalJobs: jobs.length,
        failedJobsCount: failedJobs.length,
        totalConnectors: connectors.length,
        failingConnectorsCount: failingConnectors.length,
        totalAiDecisions: aiDecisions.length,
        pilotLeadsCount: leads.length,
        contactMessagesCount: messages.length,
        publicScansCount: scans.length,
      },
      recentFailures: failedBatches
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, 8)
        .map((b) => ({
          id: b.id,
          organizationId: b.organizationId,
          platform: b.platform,
          fileName: b.fileName,
          errorCategory: b.errorCategory ?? "TERMINAL",
          failureReason: b.failureReason ?? b.errorMessage ?? "Import failed",
          createdAt: b.createdAt,
        })),
      recentAudit: recentAudit.slice(0, 12),
    };
  }

  async listWorkspaces(query?: { q?: string; plan?: string; mode?: string }) {
    const [orgs, skus, batches, reconciliations, invoices] = await Promise.all([
      this.db.findMany("organizations", {}, { sort: { createdAt: -1 } }),
      this.db.findMany("skus", {}),
      this.db.findMany("importBatches", {}),
      this.db.findMany("reconciliations", {}),
      this.db.findMany("subscriptionInvoices", {}),
    ]);

    const skuCountByOrg = new Map<string, number>();
    for (const s of skus) {
      skuCountByOrg.set(s.organizationId, (skuCountByOrg.get(s.organizationId) ?? 0) + 1);
    }

    const batchStatsByOrg = new Map<string, { total: number; failed: number }>();
    for (const b of batches) {
      const cur = batchStatsByOrg.get(b.organizationId) ?? { total: 0, failed: 0 };
      cur.total += 1;
      if (b.status === "FAILED") cur.failed += 1;
      batchStatsByOrg.set(b.organizationId, cur);
    }

    const claimStatsByOrg = new Map<string, { count: number; openPaisa: number }>();
    for (const r of reconciliations) {
      if (r.inactive) continue;
      const cur = claimStatsByOrg.get(r.organizationId) ?? { count: 0, openPaisa: 0 };
      cur.count += 1;
      cur.openPaisa = safe(cur.openPaisa + balance(r).outstandingPaisa);
      claimStatsByOrg.set(r.organizationId, cur);
    }

    const paidByOrg = new Map<string, number>();
    for (const inv of invoices) {
      if (inv.status !== "PAID") continue;
      paidByOrg.set(
        inv.organizationId,
        safe((paidByOrg.get(inv.organizationId) ?? 0) + paisa(inv.totalAmountInr)),
      );
    }

    const search = (query?.q ?? "").trim().toLowerCase();
    const filtered = orgs.filter((o) => {
      if (query?.plan && query.plan !== "ALL" && o.plan !== query.plan) return false;
      if (query?.mode && query.mode !== "ALL" && (o.workspaceMode ?? "LIVE") !== query.mode) {
        return false;
      }
      if (search) {
        const hay = `${o.name} ${o.slug} ${o.id} ${o.gstin ?? ""} ${o.ingestEmail}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    return {
      ok: true,
      workspaces: filtered.map((o) => {
        const bs = batchStatsByOrg.get(o.id) ?? { total: 0, failed: 0 };
        const cs = claimStatsByOrg.get(o.id) ?? { count: 0, openPaisa: 0 };
        const paidPaisa = paidByOrg.get(o.id) ?? 0;
        return {
          id: o.id,
          name: o.name,
          slug: o.slug,
          ingestEmail: o.ingestEmail,
          plan: o.plan,
          workspaceMode: o.workspaceMode ?? "LIVE",
          gstin: o.gstin ?? null,
          channels: o.channels,
          memberCount: o.memberIds.length,
          skuCount: skuCountByOrg.get(o.id) ?? 0,
          batchCount: bs.total,
          failedBatchCount: bs.failed,
          claimCount: cs.count,
          openClaimInr: cs.openPaisa / 100,
          paidInvoicesInr: paidPaisa / 100,
          paidUntil: o.paidUntil ?? null,
          supportDays: o.supportDays ?? null,
          suspended: Boolean(o.suspended),
          createdAt: o.createdAt,
        };
      }),
    };
  }

  async updateWorkspaceGovernance(
    actor: User,
    workspaceId: string,
    dto: UpdateWorkspaceGovernanceDto,
  ) {
    const existing = await this.db.findOne("organizations", { id: workspaceId });
    if (!existing) throw new NotFoundException("Workspace not found.");

    if (
      dto.plan === undefined &&
      dto.workspaceMode === undefined &&
      dto.paidUntil === undefined &&
      dto.suspended === undefined &&
      dto.supportDays === undefined
    ) {
      throw new BadRequestException("Provide at least one governance field to update.");
    }

    const patch: Record<string, unknown> = {};
    if (dto.plan !== undefined) patch.plan = dto.plan;
    if (dto.workspaceMode !== undefined) patch.workspaceMode = dto.workspaceMode;
    if (dto.paidUntil !== undefined) patch.paidUntil = dto.paidUntil || undefined;
    if (dto.suspended !== undefined) patch.suspended = dto.suspended;
    if (dto.supportDays !== undefined) patch.supportDays = dto.supportDays;

    const updated = await this.db.updateOne(
      "organizations",
      { id: workspaceId },
      patch,
    );

    await this.audit.record({
      organizationId: workspaceId,
      actor: { id: actor.id, email: actor.email, role: "superadmin" },
      action: "SUPERADMIN_WORKSPACE_UPDATED",
      resourceType: "organization",
      resourceId: workspaceId,
      details: {
        reason: dto.reason,
        before: {
          plan: existing.plan,
          workspaceMode: existing.workspaceMode ?? "LIVE",
          paidUntil: existing.paidUntil ?? null,
          suspended: Boolean(existing.suspended),
        },
        after: {
          plan: updated?.plan ?? existing.plan,
          workspaceMode: updated?.workspaceMode ?? existing.workspaceMode ?? "LIVE",
          paidUntil: updated?.paidUntil ?? null,
          suspended: Boolean(updated?.suspended),
        },
      },
    });

    return { ok: true, workspace: updated };
  }

  async listUsers(q?: string) {
    const [users, orgs] = await Promise.all([
      this.db.findMany("users", {}, { sort: { createdAt: -1 } }),
      this.db.findMany("organizations", {}),
    ]);
    const orgById = new Map(orgs.map((o) => [o.id, o]));
    const search = (q ?? "").trim().toLowerCase();

    const filtered = users.filter((u) => {
      if (!search) return true;
      const org = orgById.get(u.activeOrganizationId);
      const hay = `${u.name} ${u.email} ${u.id} ${u.role} ${org?.name ?? ""}`.toLowerCase();
      return hay.includes(search);
    });

    return {
      ok: true,
      users: filtered.map((u) => {
        const org = orgById.get(u.activeOrganizationId);
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          isSuperAdmin: resolveIsSuperAdmin(u),
          mfaEnabled: Boolean(u.factor),
          tokenVersion: u.tokenVersion ?? 1,
          activeOrganizationId: u.activeOrganizationId,
          activeOrganizationName: org?.name ?? "—",
          createdAt: u.createdAt,
          lastLoginAt: u.lastLoginAt ?? null,
        };
      }),
    };
  }

  async revokeUserSessions(actor: User, targetUserId: string, dto: RevokeUserSessionsDto) {
    const target = await this.db.findOne("users", { id: targetUserId });
    if (!target) throw new NotFoundException("User account not found.");

    const nextVersion = (target.tokenVersion ?? 1) + 1;
    await this.db.updateOne(
      "users",
      { id: target.id },
      { tokenVersion: nextVersion },
    );

    await this.audit.record({
      organizationId: target.activeOrganizationId,
      actor: { id: actor.id, email: actor.email, role: "superadmin" },
      action: "SUPERADMIN_SESSIONS_REVOKED",
      resourceType: "user",
      resourceId: target.id,
      details: {
        targetEmail: target.email,
        newTokenVersion: nextVersion,
        reason: dto.reason,
      },
    });

    return {
      ok: true,
      userId: target.id,
      email: target.email,
      tokenVersion: nextVersion,
    };
  }

  async getPipelineAndConnectors() {
    const [batches, jobs, connectors, orgs] = await Promise.all([
      this.db.findMany("importBatches", {}, { sort: { createdAt: -1 }, limit: 60 }),
      this.db.findMany("jobs", {}, { sort: { createdAt: -1 }, limit: 60 }),
      this.db.findMany("erpConnections", {}, { sort: { updatedAt: -1 } }),
      this.db.findMany("organizations", {}),
    ]);
    const orgNameById = new Map(orgs.map((o) => [o.id, o.name]));

    return {
      ok: true,
      batches: batches.map((b) => ({
        id: b.id,
        batchId: b.batchId,
        organizationId: b.organizationId,
        organizationName: orgNameById.get(b.organizationId) ?? b.organizationId,
        platform: b.platform,
        docType: b.docType ?? "PAYOUT",
        fileName: b.fileName,
        status: b.status,
        rowCount: b.rowCount,
        skippedDuplicateRows: b.skippedDuplicateRows ?? 0,
        errorCategory: b.errorCategory ?? null,
        failureReason: b.failureReason ?? b.errorMessage ?? null,
        createdAt: b.createdAt,
        completedAt: b.completedAt ?? null,
      })),
      jobs: jobs.map((j) => ({
        id: j.id,
        organizationId: j.organizationId,
        organizationName: orgNameById.get(j.organizationId) ?? j.organizationId,
        type: j.type,
        status: j.status,
        attempts: j.attempts ?? 0,
        errorCategory: j.errorCategory ?? null,
        errorMessage: j.error ?? null,
        createdAt: j.createdAt,
        updatedAt: j.updatedAt,
      })),
      connectors: connectors.map((c) => ({
        id: c.id,
        organizationId: c.organizationId,
        organizationName: orgNameById.get(c.organizationId) ?? c.organizationId,
        provider: c.provider,
        accountLabel: c.label,
        status: c.status,
        autoSync: Boolean(c.autoSync),
        failures: c.failures ?? 0,
        lastError: c.lastError ?? null,
        lastTestedAt: c.lastAttemptAt ?? c.lastSyncedAt ?? null,
        nextSyncAt: c.nextSyncAt ?? null,
      })),
    };
  }

  async getLeadsAndBilling() {
    const [leads, messages, scans, invoices, orgs] = await Promise.all([
      this.db.findMany("pilotLeads", {}, { sort: { createdAt: -1 }, limit: 100 }),
      this.db.findMany("contactMessages", {}, { sort: { createdAt: -1 }, limit: 100 }),
      this.db.findMany("scans", {}, { sort: { createdAt: -1 }, limit: 100 }),
      this.db.findMany("subscriptionInvoices", {}, { sort: { issuedAt: -1 }, limit: 100 }),
      this.db.findMany("organizations", {}),
    ]);
    const orgNameById = new Map(orgs.map((o) => [o.id, o.name]));

    return {
      ok: true,
      pilotLeads: leads,
      contactMessages: messages,
      scans: scans.map((s) => ({
        id: s.id,
        fileName: s.fileName,
        platform: s.platformFilter,
        exceptionsCount: s.exceptions.length,
        recoverableInr: s.totalRecoverableInr,
        createdAt: s.createdAt,
      })),
      invoices: invoices.map((inv) => ({
        id: inv.id,
        organizationId: inv.organizationId,
        organizationName: orgNameById.get(inv.organizationId) ?? inv.organizationId,
        invoiceNumber: inv.invoiceNumber,
        plan: inv.plan,
        billingCycle: inv.billingCycle,
        totalAmountInr: inv.totalAmountInr,
        status: inv.status,
        issuedAt: inv.issuedAt,
        paidAt: inv.paidAt ?? null,
      })),
    };
  }

  async listGlobalAuditLogs(query?: { action?: string; organizationId?: string; limit?: number }) {
    const filter: Record<string, unknown> = {};
    if (query?.action && query.action !== "ALL") filter.action = query.action;
    if (query?.organizationId && query.organizationId !== "ALL") {
      filter.organizationId = query.organizationId;
    }

    const limit = Math.min(200, Math.max(10, Number(query?.limit ?? 80)));
    const [logs, orgs] = await Promise.all([
      this.db.findMany("auditLogs", filter, { sort: { createdAt: -1 }, limit }),
      this.db.findMany("organizations", {}),
    ]);
    const orgNameById = new Map(orgs.map((o) => [o.id, o.name]));

    return {
      ok: true,
      logs: logs.map((l) => ({
        ...l,
        organizationName: orgNameById.get(l.organizationId) ?? l.organizationId,
      })),
    };
  }
}

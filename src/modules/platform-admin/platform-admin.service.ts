import {metrics as billingMetrics,refund,contractSchema,refundSchema,credits} from "../billing/management";
import {requireBilling,trialEnd,day,access} from "../billing/policy";
import type {z as schema} from "zod";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ENV } from "../../config/env.config";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import { DatabaseService } from "../../database/database.service";
import type {
  AuditLog,
  Organization,
  PlatformInvite,
  PlatformRole,
  PlatformSession,
  PlatformUser,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { BillingService } from "../billing/billing.service";
import { PLAN_CATALOG } from "../billing/catalog";
import { metrics } from "../health/metrics";
import {
  PlatformAuthService,
  sanitizePlatformUser,
  type PlatformRequestMeta,
} from "../platform-auth/platform-auth.service";
import { StorageService } from "../storage/storage.service";
import type {
  ChangePlatformStaffRoleDto,
  InvitePlatformStaffDto,
  PlatformReasonOnlyDto,
  UpdatePlatformControlsDto,
  UpdatePlatformOrgDto,
  VerifyAuditChainDto,
} from "./dto/platform-admin.dto";

const FORBIDDEN_DETAIL_KEYS = new Set([
  "baseCogs",
  "cogs",
  "cogsInr",
  "cogsPaisa",
  "factoryCost",
  "landedCost",
  "netMargin",
  "netMarginInr",
  "grossProfit",
  "utrNumber",
  "poNumber",
  "debitNoteNumber",
  "bankAccount",
  "bankCreditInr",
  "grossSalesInr",
  "expectedPayoutInr",
  "actualPayoutInr",
  "encryptedConfig",
  "maskedSecret",
  "passwordHash",
  "mfaSecretEnc",
  "pendingMfaSecretEnc",
  "backupCodesHashed",
  "tokenHash",
  "recovery",
  "factor",
  "pendingFactor",
]);

function stripSensitiveDetails(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveDetails(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_DETAIL_KEYS.has(k)) {
      continue;
    }
    out[k] = v && typeof v === "object" ? stripSensitiveDetails(v) : v;
  }
  return out;
}

function summarizeOrganization(org: Organization, ownerEmail: string) {
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    plan: org.plan,
    workspaceMode: org.workspaceMode ?? "LIVE",
    suspended: Boolean(org.suspended),
    paidUntil: org.paidUntil ?? null,
    ownerEmail,
    workspaceCount: 1,
    memberCount: org.members?.length ?? org.memberIds?.length ?? 1,
    channels: org.channels ?? [],
    createdAt: org.createdAt,
  };
}

@Injectable()
export class PlatformAdminService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly platformAuth: PlatformAuthService,
    private readonly billingService: BillingService,
    private readonly controls: PlatformControlsService,
  ) {}

  async getOverview(actor: PlatformUser) {
    const [orgs, usersCount, claimsCount, batches, jobs, invoices, controlsState] =
      await Promise.all([
        this.db.findMany("organizations", {}),
        this.db.count("users", {}),
        this.db.count("reconciliations", {}),
        this.db.findMany("importBatches", {}),
        this.db.findMany("jobs", {}),
        this.db.findMany("subscriptionInvoices", {}, { sort: { issuedAt: -1 } }),
        this.controls.getState(),
      ]);

    const batchesCount = batches.length;
    const orgById = new Map(orgs.map((o) => [o.id, o]));

    const planDistribution: Record<Organization["plan"], number> = {
      pilot: 0,
      growth: 0,
      scale: 0,
      partner: 0,
    };

    let active = 0;
    let suspended = 0;
    let live = 0;
    let sandbox = 0;
    const { mrrInr } = billingMetrics(orgs, invoices);
    let expiredPaidUntilCount = 0;
    const nowMs = Date.now();
    const sevenDaysMs = 7 * day;

    const expiringSoon: Array<{
      orgId: string;
      orgName: string;
      slug: string;
      plan: Organization["plan"];
      kind: "trial" | "paidUntil";
      expiresAt: string;
      daysLeft: number;
    }> = [];
    const recentlyExpired: Array<{
      orgId: string;
      orgName: string;
      slug: string;
      plan: Organization["plan"];
      kind: "trial" | "paidUntil";
      expiredAt: string;
      daysAgo: number;
    }> = [];
    const suspendedCompanies: Array<{
      orgId: string;
      orgName: string;
      slug: string;
      plan: Organization["plan"];
      paidUntil: string | null;
    }> = [];

    for (const org of orgs) {
      planDistribution[org.plan] = (planDistribution[org.plan] ?? 0) + 1;
      if (org.suspended) {
        suspended += 1;
        suspendedCompanies.push({
          orgId: org.id,
          orgName: org.name,
          slug: org.slug,
          plan: org.plan,
          paidUntil: org.paidUntil ?? null,
        });
      } else {
        active += 1;
      }
      if ((org.workspaceMode ?? "LIVE") === "SANDBOX") {
        sandbox += 1;
      } else {
        live += 1;
      }
      if (org.paidUntil && Date.parse(org.paidUntil) < nowMs) {
        expiredPaidUntilCount += 1;
      }

      // Root non-suspended companies checked for expiring/recently expired trial or paidUntil (7-day windows)
      if (!org.billingParent && !org.suspended) {
        const isPaid = Boolean(org.paidUntil && org.plan !== "pilot");
        const kind: "trial" | "paidUntil" = isPaid ? "paidUntil" : "trial";
        const endIso = isPaid ? org.paidUntil! : trialEnd(org);
        const endMs = Date.parse(endIso);
        if (Number.isFinite(endMs)) {
          const deltaMs = endMs - nowMs;
          if (deltaMs > 0 && deltaMs <= sevenDaysMs) {
            expiringSoon.push({
              orgId: org.id,
              orgName: org.name,
              slug: org.slug,
              plan: org.plan,
              kind,
              expiresAt: endIso,
              daysLeft: Math.max(1, Math.ceil(deltaMs / day)),
            });
          } else if (deltaMs <= 0 && deltaMs >= -sevenDaysMs) {
            recentlyExpired.push({
              orgId: org.id,
              orgName: org.name,
              slug: org.slug,
              plan: org.plan,
              kind,
              expiredAt: endIso,
              daysAgo: Math.max(0, Math.floor(Math.abs(deltaMs) / day)),
            });
          }
        }
      }
    }

    expiringSoon.sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
    recentlyExpired.sort((a, b) => Date.parse(b.expiredAt) - Date.parse(a.expiredAt));

    // Failed imports and jobs aggregated by org (counts & timestamps only, zero payloads)
    const failuresByOrg = new Map<
      string,
      {
        orgId: string;
        orgName: string;
        failedImportsCount: number;
        failedJobsCount: number;
        latestFailedAt: string;
      }
    >();
    const bumpFailure = (orgId: string, field: "failedImportsCount" | "failedJobsCount", atIso: string) => {
      if (!orgId) return;
      const org = orgById.get(orgId);
      const cur = failuresByOrg.get(orgId) ?? {
        orgId,
        orgName: org?.name ?? orgId,
        failedImportsCount: 0,
        failedJobsCount: 0,
        latestFailedAt: atIso || "",
      };
      cur[field] += 1;
      if (atIso && atIso > cur.latestFailedAt) cur.latestFailedAt = atIso;
      failuresByOrg.set(orgId, cur);
    };

    for (const b of batches) {
      if (b.status === "FAILED") {
        bumpFailure(b.organizationId, "failedImportsCount", b.createdAt || "");
      }
    }

    // 14-day signup trend buckets (date string YYYY-MM-DD)
    const dayCounts = new Map<string, number>();
    for (let i = 13; i >= 0; i--) {
      const d = new Date(nowMs - i * 86_400_000).toISOString().slice(0, 10);
      dayCounts.set(d, 0);
    }
    for (const org of orgs) {
      const dKey = String(org.createdAt || "").slice(0, 10);
      if (dayCounts.has(dKey)) {
        dayCounts.set(dKey, (dayCounts.get(dKey) ?? 0) + 1);
      }
    }
    const signupsByDay = Array.from(dayCounts.entries()).map(([date, count]) => ({
      date,
      count,
    }));

    let queuedJobs = 0;
    let processingJobs = 0;
    let failedJobs = 0;
    for (const j of jobs) {
      if (j.status === "QUEUED") queuedJobs += 1;
      else if (j.status === "PROCESSING") processingJobs += 1;
      else if (j.status === "FAILED") {
        failedJobs += 1;
        bumpFailure(j.organizationId, "failedJobsCount", j.updatedAt || j.createdAt || "");
      }
    }

    const failedImportsAndJobs = Array.from(failuresByOrg.values()).sort((a, b) =>
      b.latestFailedAt.localeCompare(a.latestFailedAt),
    );

    const redactRevenue = actor.role === "engineer_readonly";
    const allFailedInvoices = invoices.filter((i) => i.status === "FAILED");
    const failedPayments = redactRevenue
      ? []
      : allFailedInvoices.slice(0, 25).map((inv) => ({
          orgId: inv.organizationId,
          orgName: orgById.get(inv.organizationId)?.name ?? inv.organizationId,
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          plan: inv.plan,
          failedAt: inv.issuedAt,
        }));

    return {
      ok: true,
      controls: controlsState,
      tenants: {
        total: orgs.length,
        active,
        suspended,
        live,
        sandbox,
      },
      planDistribution,
      revenue: redactRevenue
        ? { redacted: true, mrrInr: null, arrInr: null }
        : { redacted: false, mrrInr, arrInr: mrrInr * 12 },
      signupsByDay,
      churnIndicators: {
        expiredPaidUntilCount,
        suspendedCount: suspended,
        pilotCount: planDistribution.pilot,
      },
      needsAttention: {
        expiringSoon,
        recentlyExpired,
        failedPaymentsRedacted: redactRevenue,
        failedPaymentsCount: redactRevenue ? null : allFailedInvoices.length,
        failedPayments,
        failedImportsAndJobs,
        suspendedCompanies,
      },
      activityCounts: {
        totalClaimsCount: claimsCount,
        totalImportBatchesCount: batchesCount,
        totalCustomerUsersCount: usersCount,
      },
      health: {
        database: this.db.driverInfo,
        storage: { driver: this.storage.storageDriver },
        queue: {
          driver: ENV.redisUrl && ENV.queueDriver !== "memory" ? "bullmq" : "memory",
          redisConfigured: Boolean(ENV.redisUrl),
          queuedJobs,
          processingJobs,
          failedJobs,
        },
      },
      telemetry: metrics(),
    };
  }

  async listOrganizations(query: {
    q?: string;
    plan?: string;
    mode?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  }) {
    const [orgs, users] = await Promise.all([
      this.db.findMany("organizations", {}, { sort: { createdAt: -1 } }),
      this.db.findMany("users", {}),
    ]);
    const emailById = new Map(users.map((u) => [u.id, u.email]));

    const q = query.q?.trim().toLowerCase() ?? "";
    const planFilter = query.plan?.trim().toLowerCase();
    const modeFilter = query.mode?.trim().toUpperCase();
    const statusFilter = query.status?.trim().toUpperCase();

    const filtered = orgs
      .map((o) => summarizeOrganization(o, emailById.get(o.ownerUserId) ?? "unknown"))
      .filter((item) => {
        if (planFilter && planFilter !== "all" && item.plan !== planFilter) return false;
        if (modeFilter && modeFilter !== "ALL" && item.workspaceMode !== modeFilter) return false;
        if (statusFilter === "ACTIVE" && item.suspended) return false;
        if (statusFilter === "SUSPENDED" && !item.suspended) return false;
        if (q) {
          const hay = `${item.name} ${item.slug} ${item.ownerEmail} ${item.id}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * pageSize;

    return {
      ok: true,
      items: filtered.slice(start, start + pageSize),
      pagination: {
        page: safePage,
        pageSize,
        total,
        totalPages,
      },
    };
  }

  async getOrganizationDetail(orgId: string) {
    const org = await this.db.findOne("organizations", { id: orgId });
    if (!org) {
      throw new NotFoundException("Organization not found.");
    }
    const [owner, importBatchCount, failedBatchCount, openJobCount, connectorCount] =
      await Promise.all([
        this.db.findOne("users", { id: org.ownerUserId }),
        this.db.count("importBatches", { organizationId: org.id }),
        this.db.count("importBatches", { organizationId: org.id, status: "FAILED" }),
        this.db.count("jobs", { organizationId: org.id, status: "QUEUED" }),
        this.db.count("erpConnections", { organizationId: org.id }),
      ]);

    return {
      ok: true,
      organization: summarizeOrganization(org, owner?.email ?? "unknown"),
      counts: {
        importBatchCount,
        failedBatchCount,
        openJobCount,
        connectorCount,
      },
    };
  }

  async updateOrganization(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    orgId: string,
    dto: UpdatePlatformOrgDto,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    if (
      actor.role === "billing" &&
      (dto.workspaceMode !== undefined || dto.suspended !== undefined)
    ) {
      throw new ForbiddenException(
        "Billing role is permitted to update plan and paidUntil only.",
      );
    }

    const org = await this.db.findOne("organizations", { id: orgId });
    if (!org) {
      throw new NotFoundException("Organization not found.");
    }

    const before = {
      plan: org.plan,
      workspaceMode: org.workspaceMode ?? "LIVE",
      paidUntil: org.paidUntil ?? null,
      suspended: Boolean(org.suspended),
    };

    const normalizedPaidUntil =
      dto.paidUntil !== undefined
        ? /^\d{4}-\d{2}-\d{2}$/.test(dto.paidUntil)
          ? `${dto.paidUntil}T23:59:59.000Z`
          : new Date(dto.paidUntil).toISOString()
        : undefined;

    const updates: Partial<Organization> = {
      ...(dto.plan !== undefined ? { plan: dto.plan } : {}),
      ...(dto.workspaceMode !== undefined ? { workspaceMode: dto.workspaceMode } : {}),
      ...(normalizedPaidUntil !== undefined ? { paidUntil: normalizedPaidUntil } : {}),
      ...(dto.suspended !== undefined ? { suspended: dto.suspended } : {}),
    };

    const updated =
      (await this.db.updateOne("organizations", { id: org.id }, updates)) ?? org;

    const after = {
      plan: updated.plan,
      workspaceMode: updated.workspaceMode ?? "LIVE",
      paidUntil: updated.paidUntil ?? null,
      suspended: Boolean(updated.suspended),
    };

    const action =
      dto.suspended !== undefined && dto.suspended !== before.suspended
        ? dto.suspended
          ? "PLATFORM_ORG_SUSPENDED"
          : "PLATFORM_ORG_UNSUSPENDED"
        : "PLATFORM_ORG_UPDATED";

    await this.audit.recordPlatformEvent({
      actor,
      action,
      resourceType: "organization",
      resourceId: org.id,
      orgId: org.id,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { before, after },
    });

    // Write Owner-visible event into target organization's audit log on suspension state changes
    if (action === "PLATFORM_ORG_SUSPENDED" || action === "PLATFORM_ORG_UNSUSPENDED") {
      await this.audit.record({
        organizationId: org.id,
        actorType: "platform",
        actor: { id: actor.id, email: actor.email, role: actor.role },
        action,
        resourceType: "organization",
        resourceId: org.id,
        reason: dto.reason,
        ip: meta.ip,
        userAgent: meta.userAgent,
        details: { before, after },
      });
    }

    const owner = await this.db.findOne("users", { id: updated.ownerUserId });
    return {
      ok: true,
      organization: summarizeOrganization(updated, owner?.email ?? "unknown"),
    };
  }

  async listCustomerUsers(query: { q?: string; page?: number; pageSize?: number }) {
    const [users, orgs] = await Promise.all([
      this.db.findMany("users", {}, { sort: { createdAt: -1 } }),
      this.db.findMany("organizations", {}),
    ]);

    const q = query.q?.trim().toLowerCase() ?? "";
    const filtered = users.filter((u) => {
      if (!q) return true;
      return (
        u.email.toLowerCase().includes(q) ||
        u.name.toLowerCase().includes(q) ||
        u.id.toLowerCase().includes(q)
      );
    });

    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * pageSize;

    const items = filtered.slice(start, start + pageSize).map((u) => {
      const membershipsSummary = orgs
        .filter((o) => o.ownerUserId === u.id || o.memberIds?.includes(u.id))
        .map((o) => {
          const memberRecord = o.members?.find((m) => m.userId === u.id);
          return {
            orgId: o.id,
            orgName: o.name,
            role: memberRecord?.role ?? (o.ownerUserId === u.id ? "founder" : "member"),
          };
        });

      return {
        id: u.id,
        email: u.email,
        name: u.name,
        accountType: u.role,
        activeOrganizationId: u.activeOrganizationId,
        mfaEnabled: Boolean(u.factor),
        tokenVersion: u.tokenVersion ?? 1,
        membershipsSummary,
        createdAt: u.createdAt,
        lastLoginAt: u.lastLoginAt ?? null,
      };
    });

    return {
      ok: true,
      items,
      pagination: {
        page: safePage,
        pageSize,
        total,
        totalPages,
      },
    };
  }

  async revokeCustomerUserSessions(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    userId: string,
    dto: PlatformReasonOnlyDto,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const user = await this.db.findOne("users", { id: userId });
    if (!user) {
      throw new NotFoundException("Customer user not found.");
    }

    const nextTokenVersion = (user.tokenVersion ?? 1) + 1;
    await this.db.updateOne(
      "users",
      { id: user.id },
      { tokenVersion: nextTokenVersion, revoked: [] },
    );

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_CUSTOMER_SESSIONS_REVOKED",
      resourceType: "customer_user",
      resourceId: user.id,
      orgId: user.activeOrganizationId,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: {
        targetUserId: user.id,
        targetEmail: user.email,
        nextTokenVersion,
      },
    });

    return {
      ok: true,
      userId: user.id,
      tokenVersion: nextTokenVersion,
    };
  }

  async listStaff() {
    const [staff, invites] = await Promise.all([
      this.db.findMany("platformUsers", {}, { sort: { createdAt: -1 } }),
      this.db.findMany("platformInvites", {}, { sort: { createdAt: -1 } }),
    ]);

    const nowMs = Date.now();
    const pendingInvites = invites
      .filter((i) => !i.usedAt && !i.revokedAt && Date.parse(i.expiresAt) > nowMs)
      .map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        expiresAt: i.expiresAt,
        createdBy: i.createdBy,
        createdAt: i.createdAt,
      }));

    return {
      ok: true,
      staff: staff.map(sanitizePlatformUser),
      pendingInvites,
    };
  }

  async inviteStaff(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    dto: InvitePlatformStaffDto,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const existing = await this.db.findOne("platformUsers", { email: dto.email });
    if (existing && existing.status === "ACTIVE") {
      throw new ConflictException("An active platform operator already exists for this email.");
    }

    const nowIso = new Date().toISOString();
    const priorInvites = await this.db.findMany("platformInvites", { email: dto.email });
    for (const inv of priorInvites) {
      if (!inv.usedAt && !inv.revokedAt) {
        await this.db.updateOne("platformInvites", { id: inv.id }, { revokedAt: nowIso });
      }
    }

    const rawToken = randomToken(24);
    const invite: PlatformInvite = {
      id: `pinv_${randomToken(8)}`,
      tokenHash: sha256Hex(rawToken),
      email: dto.email,
      role: dto.role,
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      createdBy: actor.id,
      createdAt: nowIso,
    };
    await this.db.insertOne("platformInvites", invite);

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_STAFF_INVITED",
      resourceType: "platform_invite",
      resourceId: invite.id,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { inviteeEmail: dto.email, role: dto.role },
    });

    return {
      ok: true,
      invite: {
        id: invite.id,
        email: invite.email,
        role: invite.role,
        expiresAt: invite.expiresAt,
      },
      invitePath: `/admin/accept-invite/${rawToken}`,
    };
  }

  private async countActiveSuperAdmins(): Promise<number> {
    const admins = await this.db.findMany("platformUsers", {
      role: "super_admin",
      status: "ACTIVE",
    });
    return admins.length;
  }

  private async revokeAllSessionsForStaff(userId: string, nowIso: string) {
    const sessions = await this.db.findMany("platformSessions", { userId });
    for (const s of sessions) {
      if (!s.revokedAt) {
        await this.db.updateOne("platformSessions", { id: s.id }, { revokedAt: nowIso });
      }
    }
  }

  async changeStaffRole(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    staffId: string,
    dto: ChangePlatformStaffRoleDto,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const target = await this.db.findOne("platformUsers", { id: staffId });
    if (!target) {
      throw new NotFoundException("Platform operator not found.");
    }

    if (
      target.role === "super_admin" &&
      target.status === "ACTIVE" &&
      dto.role !== "super_admin"
    ) {
      const activeCount = await this.countActiveSuperAdmins();
      if (activeCount <= 1) {
        throw new BadRequestException("Cannot demote the last active super_admin.");
      }
    }

    const prevRole = target.role;
    const updated =
      (await this.db.updateOne(
        "platformUsers",
        { id: target.id },
        {
          role: dto.role,
          tokenVersion: (target.tokenVersion ?? 1) + 1,
        },
      )) ?? target;

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_STAFF_ROLE_CHANGED",
      resourceType: "platform_user",
      resourceId: target.id,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { targetEmail: target.email, beforeRole: prevRole, afterRole: dto.role },
    });

    return { ok: true, staff: sanitizePlatformUser(updated) };
  }

  async deactivateStaff(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    staffId: string,
    dto: PlatformReasonOnlyDto,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const target = await this.db.findOne("platformUsers", { id: staffId });
    if (!target) {
      throw new NotFoundException("Platform operator not found.");
    }

    if (target.role === "super_admin" && target.status === "ACTIVE") {
      const activeCount = await this.countActiveSuperAdmins();
      if (activeCount <= 1) {
        throw new BadRequestException("Cannot deactivate the last active super_admin.");
      }
    }

    const nowIso = new Date().toISOString();
    const updated = await this.db.runTransaction(async () => {
      const next = await this.db.updateOne(
        "platformUsers",
        { id: target.id },
        {
          status: "DISABLED",
          tokenVersion: (target.tokenVersion ?? 1) + 1,
        },
      );
      await this.revokeAllSessionsForStaff(target.id, nowIso);
      return next ?? target;
    });

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_STAFF_DEACTIVATED",
      resourceType: "platform_user",
      resourceId: target.id,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { targetEmail: target.email },
    });

    return { ok: true, staff: sanitizePlatformUser(updated) };
  }

  async activateStaff(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    staffId: string,
    dto: PlatformReasonOnlyDto,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const target = await this.db.findOne("platformUsers", { id: staffId });
    if (!target) {
      throw new NotFoundException("Platform operator not found.");
    }

    const updated =
      (await this.db.updateOne(
        "platformUsers",
        { id: target.id },
        { status: "ACTIVE" },
      )) ?? target;

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_STAFF_ACTIVATED",
      resourceType: "platform_user",
      resourceId: target.id,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { targetEmail: target.email },
    });

    return { ok: true, staff: sanitizePlatformUser(updated) };
  }

  async resetStaffMfa(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    staffId: string,
    dto: PlatformReasonOnlyDto,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const target = await this.db.findOne("platformUsers", { id: staffId });
    if (!target) {
      throw new NotFoundException("Platform operator not found.");
    }

    const nowIso = new Date().toISOString();
    const updated = await this.db.runTransaction(async () => {
      const next = await this.db.updateOne(
        "platformUsers",
        { id: target.id },
        {
          mfaEnabled: false,
          mfaSecretEnc: "",
          pendingMfaSecretEnc: "",
          pendingMfaExpiresAt: "",
          backupCodesHashed: [],
          tokenVersion: (target.tokenVersion ?? 1) + 1,
        },
      );
      await this.revokeAllSessionsForStaff(target.id, nowIso);
      return next ?? target;
    });

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_MFA_RESET",
      resourceType: "platform_user",
      resourceId: target.id,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { targetEmail: target.email },
    });

    return { ok: true, staff: sanitizePlatformUser(updated) };
  }

  async getBillingSummary() {
    const [orgs, invoices] = await Promise.all([
      this.db.findMany("organizations", {}, { sort: { createdAt: -1 } }),
      this.db.findMany("subscriptionInvoices", {}, { sort: { issuedAt: -1 } }),
    ]);
    const orgNameById = new Map(orgs.map((o) => [o.id, o.name]));

    const stats=billingMetrics(orgs,invoices);
    const planCounts: Record<Organization["plan"], number> = {
      pilot: 0,
      growth: 0,
      scale: 0,
      partner: 0,
    };
    for (const org of orgs) {
      planCounts[org.plan] = (planCounts[org.plan] ?? 0) + 1;

    }

    let failedPaymentCount = 0;
    let refundedCount = 0;
    const sanitizedInvoices = invoices.map((inv) => {
      if (inv.status === "FAILED") failedPaymentCount += 1;
      if (inv.status === "REFUNDED") refundedCount += 1;
      return {
        id: inv.id,
        organizationId: inv.organizationId,
        organizationName: orgNameById.get(inv.organizationId) ?? inv.organizationId,
        invoiceNumber: inv.invoiceNumber,
        creditNoteNumber: inv.creditNoteNumber ?? null,
        paymentMethod: inv.paymentMethod ?? (inv.liveCapture ? "RAZORPAY" : "SANDBOX"),
        bankReference: inv.utrNumber ?? null,
        tdsDeductedInr: inv.tdsDeductedInr ?? null,
        plan: inv.plan,
        billingCycle: inv.billingCycle,
        baseAmountInr: inv.baseAmountInr,
        gstAmountInr: inv.gstAmountInr,
        totalAmountInr: inv.totalAmountInr,
        gstin: inv.gstin ?? null,
        status: inv.status,
        issuedAt: inv.issuedAt,
        paidAt: inv.paidAt ?? null,
        refundedAt: inv.refundedAt ?? null,
        refundReason: inv.refundReason ?? null,
        credits: credits(inv).reduce((n,r)=>n+r.amount,0)/100,
        pendingPaisa:inv.refunds?.find(r=>r.status==="pending")?.amount, pending:inv.refunds?.find(r=>r.status==="pending")?.key,review:inv.review,verified:!!inv.liveCapture,
      };
    });

    const subscriptions = orgs.map((org) => {
      const st = access(org);
      return {
        orgId: org.id,
        orgName: org.name,
        slug: org.slug,
        plan: org.plan,
        monthlyRateInr: PLAN_CATALOG[st.plan]?.monthly ?? 0,
        billingStatus: st.status,
        graceDays: st.graceDays,
        graceDaysLeft: st.graceDaysLeft,
        graceEndsAt: st.graceEndsAt,
        extra: org.billingProfile?.extra ?? {},
        linked: !!org.billingParent,
        trialEndsAt: trialEnd(org),
        promo: org.billingProfile?.promo,
        paidUntil: org.paidUntil ?? null,
        suspended: Boolean(org.suspended),
        gstin: org.gstin ?? null,
      };
    });

    return {
      ok: true,
      summary: {
        ...stats,
        planCounts,
        failedPaymentCount,
        refundedCount,
        totalInvoices: invoices.length,
      },
      subscriptions,
      invoices: sanitizedInvoices,
    };
  }

  async contract(actor:PlatformUser,session:PlatformSession,header:string|undefined,id:string,raw:unknown,meta:PlatformRequestMeta){
 this.platformAuth.assertValidReauthHeader(header,actor,session);
 const parsed=contractSchema.safeParse(raw);requireBilling(parsed.success,"Check offer, extension and reason");
 const a=parsed.data;
 return this.db.runTransaction(async()=>{
 await this.db.lockFinance(id);
 const org=await this.db.findOne("organizations",{id});
 requireBilling(org&&!org.billingParent,"Choose the billing workspace");
 const profile={...org.billingProfile};
 if(a.promo===null)delete profile.promo;
 else if(a.promo)profile.promo=a.promo;
 if(a.extra)profile.extra={...profile.extra,...a.extra};
 if(a.graceDays!==undefined)profile.graceDays=a.graceDays;
 if(a.trialDays)requireBilling(!org.paidUntil,"A paid account cannot receive trial days");
 const trialEndsAt=a.trialDays?new Date(Math.max(Date.now(),Date.parse(trialEnd(org)))+a.trialDays*day).toISOString():trialEnd(org);
 await this.db.updateOne("organizations",{id},{trialEndsAt,billingProfile:profile});
 await this.audit.recordPlatformEvent({actor,action:"PLATFORM_ORG_UPDATED",resourceType:"organization",resourceId:id,orgId:id,reason:a.reason,ip:meta.ip,userAgent:meta.userAgent,details:{...a,trialEndsAt}});
 return {ok:true};
 });
 }

  async runDunningSweep(actor: PlatformUser, meta: PlatformRequestMeta) {
    const result = await this.billingService.runBillingDunningSweep({
      id: actor.id,
      email: actor.email,
      role: actor.role,
    });
    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_BILLING_DUNNING_RUN",
      resourceType: "billing_dunning",
      reason: "Triggered SaaS trial/grace/past-due reminder sweep",
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: {
        evaluated: result.evaluated,
        sentCount: result.sentCount,
        skippedDuplicateCount: result.skippedDuplicateCount,
      },
    });
    return result;
  }

  async getInvoicePdfForAdmin(invoiceId: string) {
    return this.billingService.buildInvoicePdfByIdForAdmin(invoiceId);
  }

  async getCreditNotePdfForAdmin(invoiceId: string) {
    return this.billingService.buildCreditNotePdfByIdForAdmin(invoiceId);
  }

  async exportGstr1Register(
    actor: PlatformUser,
    opts: { month?: string; fy?: string; includeTest?: boolean },
    meta: PlatformRequestMeta,
  ) {
    const result = await this.billingService.buildGstr1SalesRegisterCsv(opts);
    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_GSTR1_EXPORTED",
      resourceType: "billing_gstr1",
      reason: `Exported GSTR-1 sales register (${opts.month || opts.fy || "ALL"})`,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: {
        month: opts.month ?? null,
        fy: opts.fy ?? null,
        includeTest: Boolean(opts.includeTest),
        rowCount: result.rowCount,
      },
    });
    return result;
  }

  async recordOfflineInvoice(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    dto: schema.infer<typeof import("../billing/management").offlineInvoiceSchema>,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);
    const invoice = await this.billingService.recordOfflineSettlement(dto, actor.id);
    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_OFFLINE_INVOICE_RECORDED",
      resourceType: "subscription_invoice",
      resourceId: invoice.id,
      orgId: invoice.organizationId,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: {
        invoiceNumber: invoice.invoiceNumber,
        utrNumber: invoice.utrNumber,
        plan: invoice.plan,
        billingCycle: invoice.billingCycle,
        totalAmountInr: invoice.totalAmountInr,
        tdsDeductedInr: invoice.tdsDeductedInr ?? 0,
      },
    });
    return { ok: true, invoice };
  }
  async refundInvoice(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    invoiceId: string,
    dto: schema.infer<typeof refundSchema>,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const invoice = await this.db.findOne("subscriptionInvoices", { id: invoiceId });
    if (!invoice) {
      throw new NotFoundException("Subscription invoice not found.");
    }
    if (invoice.status === "REFUNDED" && invoice.refunds?.some(r => r.key === dto.requestId)) {
      return {ok:true,invoice:await refund(this.db,invoice,actor.id,dto)};
    }
    if (invoice.status === "REFUNDED") {
      throw new BadRequestException("Invoice has already been refunded.");
    }
    if (invoice.status !== "PAID") {
      throw new BadRequestException(
        `Only PAID invoices can be refunded (current status: ${invoice.status}).`,
      );
    }

    const updated=await refund(this.db,invoice,actor.id,dto);
    await this.audit.recordPlatformEvent({
      actor,
      action:updated.refunds?.at(-1)?.status==="processed"?"PLATFORM_INVOICE_REFUNDED":"PLATFORM_REFUND_REQUESTED",
      resourceType: "subscription_invoice",
      resourceId: invoice.id,
      orgId: invoice.organizationId,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: {
        invoiceNumber: invoice.invoiceNumber,
        totalAmountInr: invoice.totalAmountInr,
        plan: invoice.plan,
      },
    });

    return {
      ok: true,
      invoice: updated,
    };
  }

  async getSupportDashboard() {
    const [leads, inquiries, scans, orgs, batches, jobs] = await Promise.all([
      this.db.findMany("pilotLeads", {}, { sort: { createdAt: -1 }, limit: 100 }),
      this.db.findMany("contactMessages", {}, { sort: { createdAt: -1 }, limit: 100 }),
      this.db.findMany("scans", {}, { sort: { createdAt: -1 } }),
      this.db.findMany("organizations", {}),
      this.db.findMany("importBatches", { status: "FAILED" }),
      this.db.findMany("jobs", { status: "FAILED" }),
    ]);

    const orgNameById = new Map(orgs.map((o) => [o.id, o.name]));
    const nowMs = Date.now();
    const byPlatform: Record<string, number> = {};
    let last24hScans = 0;

    // Aggregate counts ONLY — zero row-level exceptions or customer rupee totals
    for (const s of scans) {
      const key = s.platformFilter || "ALL";
      byPlatform[key] = (byPlatform[key] ?? 0) + 1;
      if (nowMs - Date.parse(s.createdAt) <= 86_400_000) {
        last24hScans += 1;
      }
    }

    const summaryMap = new Map<
      string,
      {
        orgId: string;
        orgName: string;
        failedImportCount: number;
        failedJobCount: number;
        errorCategories: Record<string, number>;
        lastFailureAt: string | null;
      }
    >();

    const ensureOrgSummary = (orgId: string) => {
      let cur = summaryMap.get(orgId);
      if (!cur) {
        cur = {
          orgId,
          orgName: orgNameById.get(orgId) ?? orgId,
          failedImportCount: 0,
          failedJobCount: 0,
          errorCategories: {},
          lastFailureAt: null,
        };
        summaryMap.set(orgId, cur);
      }
      return cur;
    };

    for (const b of batches) {
      const cur = ensureOrgSummary(b.organizationId);
      cur.failedImportCount += 1;
      const cat = b.errorCategory ?? "TERMINAL";
      cur.errorCategories[cat] = (cur.errorCategories[cat] ?? 0) + 1;
      if (!cur.lastFailureAt || b.createdAt > cur.lastFailureAt) {
        cur.lastFailureAt = b.createdAt;
      }
    }
    for (const j of jobs) {
      const cur = ensureOrgSummary(j.organizationId);
      cur.failedJobCount += 1;
      const cat = `${j.type}:${j.errorCategory ?? "RETRYABLE"}`;
      cur.errorCategories[cat] = (cur.errorCategories[cat] ?? 0) + 1;
      if (!cur.lastFailureAt || j.updatedAt > cur.lastFailureAt) {
        cur.lastFailureAt = j.updatedAt;
      }
    }

    return {
      ok: true,
      leads,
      inquiries,
      scannerStats: {
        totalScans: scans.length,
        last24hScans,
        byPlatform,
      },
      orgErrorSummaries: Array.from(summaryMap.values()).sort(
        (a, b) =>
          b.failedImportCount + b.failedJobCount - (a.failedImportCount + a.failedJobCount),
      ),
    };
  }

  async getSystemDashboard() {
    const [jobs, failedBatches, connectors] = await Promise.all([
      this.db.findMany("jobs", {}),
      this.db.findMany("importBatches", { status: "FAILED" }),
      this.db.findMany("erpConnections", {}),
    ]);

    const queueStats = {
      queued: 0,
      processing: 0,
      completed: 0,
      failed: 0,
      deadLettered: 0,
    };
    const failedJobCategories = new Map<string, number>();

    for (const j of jobs) {
      if (j.status === "QUEUED") queueStats.queued += 1;
      else if (j.status === "PROCESSING") queueStats.processing += 1;
      else if (j.status === "COMPLETED") queueStats.completed += 1;
      else if (j.status === "FAILED") {
        queueStats.failed += 1;
        if (j.deadLettered) queueStats.deadLettered += 1;
        const key = `${j.type} · ${j.errorCategory ?? "UNKNOWN"}`;
        failedJobCategories.set(key, (failedJobCategories.get(key) ?? 0) + 1);
      }
    }

    const importFailureCategories = new Map<string, number>();
    for (const b of failedBatches) {
      const key = `${b.platform} · ${b.errorCategory ?? "TERMINAL"}`;
      importFailureCategories.set(key, (importFailureCategories.get(key) ?? 0) + 1);
    }

    const connectorCounts = new Map<
      string,
      { provider: string; connected: number; disconnected: number; failing: number }
    >();
    for (const c of connectors) {
      const cur = connectorCounts.get(c.provider) ?? {
        provider: c.provider,
        connected: 0,
        disconnected: 0,
        failing: 0,
      };
      if (c.status === "CONNECTED") cur.connected += 1;
      else cur.disconnected += 1;
      if ((c.failures ?? 0) > 0) cur.failing += 1;
      connectorCounts.set(c.provider, cur);
    }

    return {
      ok: true,
      health: {
        database: this.db.driverInfo,
        storage: { driver: this.storage.storageDriver },
        queue: {
          driver: ENV.redisUrl && ENV.queueDriver !== "memory" ? "bullmq" : "memory",
          redisConfigured: Boolean(ENV.redisUrl),
        },
        uptimeSec: Math.round(process.uptime()),
        version: "1.1.0",
      },
      telemetry: metrics(),
      queueStats,
      failedJobsByCategory: Array.from(failedJobCategories.entries()).map(
        ([category, count]) => ({ category, count }),
      ),
      importFailuresByReason: Array.from(importFailureCategories.entries()).map(
        ([reasonKey, count]) => ({ reasonKey, count }),
      ),
      connectorHealthCounts: Array.from(connectorCounts.values()),
    };
  }

  private sanitizeAuditEntry(log: AuditLog, actorRole: PlatformRole) {
    const redactForEngineer = actorRole === "engineer_readonly";
    return {
      id: log.id,
      organizationId: log.organizationId,
      sequence: log.sequence ?? null,
      actorType: log.actorType ?? "customer",
      actorId: log.actorId ?? log.actorUserId,
      actorEmail: redactForEngineer ? "[REDACTED]" : log.actorEmail,
      actorRole: log.actorRole,
      action: log.action,
      resourceType: log.resourceType,
      resourceId: log.resourceId ?? null,
      reason: log.reason ?? null,
      ip: redactForEngineer ? "[REDACTED]" : (log.ip ?? null),
      prevHash: log.prevHash ?? null,
      entryHash: log.entryHash ?? null,
      details: redactForEngineer
        ? { redacted: true }
        : ((stripSensitiveDetails(log.details ?? {}) as Record<string, unknown>) ?? {}),
      createdAt: log.createdAt,
    };
  }

  async queryAuditLogs(
    actor: PlatformUser,
    query: {
      actorType?: string;
      orgId?: string;
      action?: string;
      from?: string;
      to?: string;
      limit?: number;
    },
  ) {
    const allLogs = await this.db.findMany("auditLogs", {}, { sort: { createdAt: -1 } });

    const actorTypeFilter = query.actorType?.trim().toLowerCase();
    const orgFilter = query.orgId?.trim();
    const actionFilter = query.action?.trim().toUpperCase();
    const fromMs = query.from ? Date.parse(query.from) : NaN;
    const toMs = query.to ? Date.parse(query.to) : NaN;

    const filtered = allLogs.filter((l) => {
      if (actorTypeFilter && actorTypeFilter !== "all") {
        if ((l.actorType ?? "customer").toLowerCase() !== actorTypeFilter) return false;
      }
      if (orgFilter && orgFilter !== "ALL") {
        const targetOrg = String((l.details as Record<string, unknown> | undefined)?.targetOrgId ?? "");
        if (l.organizationId !== orgFilter && targetOrg !== orgFilter) return false;
      }
      if (actionFilter && actionFilter !== "ALL" && l.action.toUpperCase() !== actionFilter) {
        return false;
      }
      const ts = Date.parse(l.createdAt);
      if (!Number.isNaN(fromMs) && ts < fromMs) return false;
      if (!Number.isNaN(toMs) && ts > toMs) return false;
      return true;
    });

    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    return {
      ok: true,
      logs: filtered.slice(0, limit).map((l) => this.sanitizeAuditEntry(l, actor.role)),
      totalCount: filtered.length,
    };
  }

  async exportAuditCsv(
    actor: PlatformUser,
    query: {
      actorType?: string;
      orgId?: string;
      action?: string;
      from?: string;
      to?: string;
    },
    meta: PlatformRequestMeta,
  ) {
    const res = await this.queryAuditLogs(actor, { ...query, limit: 200 });

    const header = [
      "Audit ID",
      "Chain",
      "Sequence",
      "Timestamp (UTC)",
      "Actor Type",
      "Actor Email",
      "Actor Role",
      "Action",
      "Resource Type",
      "Resource ID",
      "Reason",
      "Entry Hash",
    ];
    const rows = res.logs.map((l) => [
      l.id,
      l.organizationId,
      l.sequence ?? "",
      l.createdAt,
      l.actorType,
      l.actorEmail,
      l.actorRole,
      l.action,
      l.resourceType,
      l.resourceId ?? "",
      l.reason ?? "",
      l.entryHash ?? "",
    ]);

    const csv = [toSafeCsvRow(header), ...rows.map((r) => toSafeCsvRow(r))].join("\n");

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_AUDIT_EXPORTED",
      resourceType: "audit_log",
      reason: "Platform operator exported global audit log CSV",
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { exportedCount: rows.length, orgFilter: query.orgId ?? "ALL" },
    });

    return {
      fileName: `PulseShelf_Platform_Audit_${new Date().toISOString().slice(0, 10)}.csv`,
      csv,
    };
  }

  async verifyAuditChain(
    actor: PlatformUser,
    dto: VerifyAuditChainDto,
    meta: PlatformRequestMeta,
  ) {
    const chainOrgId = dto.orgId || "PLATFORM";
    const result = await this.audit.verifyAuditChain(chainOrgId);

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_AUDIT_CHAIN_VERIFIED",
      resourceType: "audit_chain",
      resourceId: chainOrgId,
      reason: `Verified audit hash chain for ${chainOrgId}`,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { chainOrgId, valid: result.valid, checkedCount: result.checkedCount },
    });

    return {
      ok: true,
      chainOrgId,
      ...result,
    };
  }

  async revokeOrganizationSessions(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    orgId: string,
    dto: PlatformReasonOnlyDto,
    meta: PlatformRequestMeta,
  ) {
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const org = await this.db.findOne("organizations", { id: orgId });
    if (!org) {
      throw new NotFoundException("Organization not found.");
    }

    const memberIds = Array.from(
      new Set([org.ownerUserId, ...(org.memberIds ?? [])].filter(Boolean)),
    );
    const allOrgs = await this.db.findMany("organizations", {});

    let revokedUserCount = 0;
    let multiOrgMemberCount = 0;

    await this.db.runTransaction(async () => {
      for (const userId of memberIds) {
        const user = await this.db.findOne("users", { id: userId });
        if (!user) continue;
        const belongsToOtherOrgs = allOrgs.some(
          (o) => o.id !== org.id && (o.ownerUserId === user.id || o.memberIds?.includes(user.id)),
        );
        if (belongsToOtherOrgs) multiOrgMemberCount += 1;

        await this.db.updateOne(
          "users",
          { id: user.id },
          { tokenVersion: (user.tokenVersion ?? 1) + 1, revoked: [] },
        );
        revokedUserCount += 1;
      }
    });

    const details = {
      orgId: org.id,
      orgName: org.name,
      revokedUserCount,
      multiOrgMemberCount,
    };

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_ORG_SESSIONS_REVOKED",
      resourceType: "organization",
      resourceId: org.id,
      orgId: org.id,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details,
    });

    await this.audit.record({
      organizationId: org.id,
      actorType: "platform",
      actor: { id: actor.id, email: actor.email, role: actor.role },
      action: "PLATFORM_ORG_SESSIONS_REVOKED",
      resourceType: "organization",
      resourceId: org.id,
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details,
    });

    return {
      ok: true,
      ...details,
    };
  }

  async getPlatformControls() {
    const controls = await this.controls.getState();
    return { ok: true, controls };
  }

  async updatePlatformControls(
    actor: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    dto: UpdatePlatformControlsDto,
    meta: PlatformRequestMeta,
  ) {
    if (actor.role !== "super_admin") {
      throw new ForbiddenException("Only super_admin can change emergency platform switches.");
    }
    this.platformAuth.assertValidReauthHeader(reauthHeader, actor, session);

    const { before, after } = await this.controls.updateState(
      {
        ...(dto.pauseSignups !== undefined ? { pauseSignups: dto.pauseSignups } : {}),
        ...(dto.pauseOutboundAlerts !== undefined
          ? { pauseOutboundAlerts: dto.pauseOutboundAlerts }
          : {}),
        ...(dto.pauseConnectorSyncs !== undefined
          ? { pauseConnectorSyncs: dto.pauseConnectorSyncs }
          : {}),
      },
      {
        updatedBy: actor.id,
        updatedByEmail: actor.email,
        reason: dto.reason,
      },
    );

    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_EMERGENCY_SWITCH_UPDATED",
      resourceType: "platform_controls",
      resourceId: "global",
      reason: dto.reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { before, after },
    });

    return { ok: true, controls: after };
  }
}

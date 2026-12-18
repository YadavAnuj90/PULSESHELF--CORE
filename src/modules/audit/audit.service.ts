import { Injectable } from "@nestjs/common";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { DatabaseService } from "../../database/database.service";
import type { AuditAction, AuditActorType, AuditLog, User } from "../../database/database.types";

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

function computeAuditHash(
  entry: Pick<
    AuditLog,
    "organizationId" | "actorUserId" | "action" | "createdAt" | "details"
  >,
  prevHash: string
): string {
  return sha256Hex(
    [
      prevHash,
      entry.organizationId,
      entry.actorUserId,
      entry.action,
      entry.createdAt,
      canonicalJson(entry.details ?? {}),
    ].join("|")
  );
}

@Injectable()
export class AuditService {
  private readonly failureAuditBuckets = new Map<
    string,
    { count: number; windowStart: number; throttledLogged: boolean }
  >();

  constructor(private readonly db: DatabaseService) {}

  async record(input: {
    organizationId: string;
    actor: Pick<User, "id" | "email"> & { role: string };
    action: AuditAction;
    resourceType: string;
    resourceId?: string;
    details?: Record<string, unknown>;
    actorType?: AuditActorType;
    workspaceId?: string;
    reason?: string;
    ip?: string;
    userAgent?: string;
  }): Promise<AuditLog> {
    return this.db.runTransaction(async()=>{
      await this.db.lockAudit(input.organizationId);
      const [latest] = await this.db.findMany(
        "auditLogs",
        { organizationId: input.organizationId },
        { sort: { createdAt: -1 }, limit: 1 }
      );
      const prevHash = latest?.entryHash ?? "GENESIS";
      const sequence = (latest?.sequence ?? 0) + 1;
      // Two events in the same command may have the same wall-clock millisecond.
      const createdAt = new Date(Math.max(Date.now(),latest ? Date.parse(latest.createdAt)+1 : 0)).toISOString();

      const base = {
        organizationId: input.organizationId,
        actorUserId: input.actor.id,
        action: input.action,
        createdAt,
        ...(input.details ? { details: input.details } : {}),
      };
      const entryHash = computeAuditHash(base, prevHash);

      const entry: AuditLog = {
        id: `aud_${randomToken(8)}`,
        organizationId: input.organizationId,
        sequence,
        actorType: input.actorType ?? "customer",
        actorId: input.actor.id,
        ...(input.organizationId !== "PLATFORM" ? { orgId: input.organizationId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        actorUserId: input.actor.id,
        actorEmail: input.actor.email,
        actorRole: input.actor.role,
        action: input.action,
        resourceType: input.resourceType,
        ...(input.resourceId ? { resourceId: input.resourceId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.ip ? { ip: input.ip } : {}),
        ...(input.userAgent ? { userAgent: input.userAgent } : {}),
        ...(input.details ? { details: input.details } : {}),
        prevHash,
        entryHash,
        createdAt,
      };
      await this.db.insertOne("auditLogs", entry, { prepend: true });
      return entry;
    });
  }

  async recordPlatformEvent(input: {
    actor: Pick<User, "id" | "email"> & { role: string };
    action: AuditAction;
    resourceType: string;
    resourceId?: string;
    orgId?: string;
    reason?: string;
    ip?: string;
    userAgent?: string;
    details?: Record<string, unknown>;
  }): Promise<AuditLog> {
    return this.record({
      organizationId: "PLATFORM",
      actorType: "platform",
      actor: input.actor,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      reason: input.reason,
      ip: input.ip,
      userAgent: input.userAgent,
      details: {
        ...(input.orgId ? { targetOrgId: input.orgId } : {}),
        ...(input.details ?? {}),
      },
    });
  }

  /**
   * Rate-limits authentication failure audit appends per (ip, accountKey) within a 60s window
   * so repeated brute-force bursts cannot flood the serialized platform audit chain.
   */
  async recordPlatformFailureEvent(input: {
    ip: string;
    accountKey: string;
    actor: Pick<User, "id" | "email"> & { role: string };
    action: AuditAction;
    resourceType: string;
    reason?: string;
    userAgent?: string;
    details?: Record<string, unknown>;
  }): Promise<AuditLog | null> {
    const key = `${input.ip}::${input.accountKey.trim().toLowerCase()}`;
    const now = Date.now();
    const windowMs = 60_000;
    const maxFailureAuditsPerWindow = 5;

    let bucket = this.failureAuditBuckets.get(key);
    if (!bucket || now - bucket.windowStart >= windowMs) {
      bucket = { count: 0, windowStart: now, throttledLogged: false };
    }
    bucket.count += 1;
    this.failureAuditBuckets.set(key, bucket);

    // Opportunistic prune to keep map bounded
    if (this.failureAuditBuckets.size > 2000) {
      for (const [k, v] of this.failureAuditBuckets.entries()) {
        if (now - v.windowStart >= windowMs) this.failureAuditBuckets.delete(k);
      }
    }

    if (bucket.count <= maxFailureAuditsPerWindow) {
      return this.recordPlatformEvent({
        actor: input.actor,
        action: input.action,
        resourceType: input.resourceType,
        reason: input.reason,
        ip: input.ip,
        userAgent: input.userAgent,
        details: input.details,
      });
    }

    if (!bucket.throttledLogged) {
      bucket.throttledLogged = true;
      return this.recordPlatformEvent({
        actor: input.actor,
        action: "PLATFORM_AUTH_FAILURE_THROTTLED",
        resourceType: input.resourceType,
        reason: "Rate-limiting repetitive authentication failure audit writes for this source",
        ip: input.ip,
        userAgent: input.userAgent,
        details: { suppressedWindowMs: windowMs, threshold: maxFailureAuditsPerWindow },
      });
    }

    return null;
  }

  async verifyAuditChain(organizationId: string): Promise<{
    valid: boolean;
    checkedCount: number;
    brokenAtId?: string;
  }> {
    const allLogs = await this.db.findMany(
      "auditLogs",
      { organizationId },
      { sort: { createdAt: 1 } }
    );

    // Legacy timestamps may tie. Resolve ties by predecessor, while retaining
    // timestamp order and checking every stored hash below.
    let expectedPrevHash = "GENESIS";
    let checkedCount = 0;

    const hashed=allLogs.filter(log=>log.entryHash);
    for (let i=0;i<hashed.length;i++) {
      for(let j=i+1;j<hashed.length && hashed[j].createdAt===hashed[i].createdAt;j++){
        if(hashed[j].prevHash===expectedPrevHash){
          [hashed[i],hashed[j]]=[hashed[j],hashed[i]];
          break;
        }
      }
      const log=hashed[i];
      checkedCount++;
      const actualPrev = log.prevHash ?? "GENESIS";
      const expectedEntryHash = computeAuditHash(log, actualPrev);
      if (actualPrev !== expectedPrevHash || log.entryHash !== expectedEntryHash) {
        return {
          valid: false,
          checkedCount,
          brokenAtId: log.id,
        };
      }
      expectedPrevHash = log.entryHash;
    }

    return { valid: true, checkedCount };
  }

  async listForOrg(
    organizationId: string,
    opts?: {
      action?: string;
      actorEmail?: string;
      resourceType?: string;
      q?: string;
      limit?: number;
    },full=false
  ) {
    const allLogs = await this.db.findMany(
      "auditLogs",
      { organizationId },
      { sort: { createdAt: -1 }, limit: full?undefined:500 }
    );

    const actionCounts = new Map<string, number>();
    for (const l of allLogs) {
      actionCounts.set(l.action, (actionCounts.get(l.action) ?? 0) + 1);
    }

    let filtered = allLogs;
    if (opts?.action && opts.action !== "ALL") {
      filtered = filtered.filter((l) => l.action === opts.action);
    }
    if (opts?.resourceType && opts.resourceType !== "ALL") {
      filtered = filtered.filter((l) => l.resourceType === opts.resourceType);
    }
    if (opts?.actorEmail) {
      const ae = opts.actorEmail.trim().toLowerCase();
      filtered = filtered.filter((l) => l.actorEmail.toLowerCase().includes(ae));
    }
    if (opts?.q) {
      const q = opts.q.trim().toLowerCase();
      filtered = filtered.filter((l) => {
        const hay = `${l.action} ${l.actorEmail} ${l.actorRole} ${l.resourceType} ${l.resourceId ?? ""} ${JSON.stringify(l.details ?? {})}`.toLowerCase();
        return hay.includes(q);
      });
    }

    const limit = Math.min(200, Math.max(1, opts?.limit ?? 50));
    return {
      logs: full?filtered:filtered.slice(0, limit),
      totalCount: filtered.length,
      actionSummary: Array.from(actionCounts.entries())
        .map(([action, count]) => ({ action, count }))
        .sort((a, b) => b.count - a.count),
    };
  }

  async exportCsv(
    organizationId: string,
    opts?: { action?: string; resourceType?: string; q?: string }
  ) {
    const [org, res] = await Promise.all([
      this.db.findOne("organizations", { id: organizationId }),
      this.listForOrg(organizationId, opts, true),
    ]);

    const header = [
      "Audit ID",
      "Timestamp (UTC)",
      "Actor Email",
      "Actor Role",
      "Action",
      "Resource Type",
      "Resource ID",
      "Details JSON",
    ];
    const rows = res.logs.map((l) => [
      l.id,
      l.createdAt,
      l.actorEmail,
      l.actorRole,
      l.action,
      l.resourceType,
      l.resourceId ?? "",
      l.details ? JSON.stringify(l.details) : "",
    ]);

    const csv = [header, ...rows]
      .map((line) =>
        line.map((cell) => `"${String(cell).replace(/^(?=[\s]*[=+@-])/, "'").replaceAll('"', '""')}"`).join(",")
      )
      .join("\n");

    return {
      fileName: `PulseShelf_Audit_Trail_${org?.slug ?? "org"}.csv`,
      csv,
    };
  }
}

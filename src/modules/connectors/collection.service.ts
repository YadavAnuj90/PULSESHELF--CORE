import { credentialState } from "./marketplace";
import { status, sourcesFor, reliability, evaluate, reconcileQuality } from "./reliability";
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { DatabaseService } from "../../database/database.service";
import type { Organization, QCommPlatform, User } from "../../database/database.types";
import { sha256Hex } from "../../common/utils/crypto.util";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { meter } from "../billing/policy";
import { check } from "../tax/finance";
import { GrowthIntelligenceService } from "../growth-intelligence/growth-intelligence.service";
import { GrowthAdsService } from "../growth-ads/growth-ads.service";
import { availabilityForGrowth } from "../growth-intelligence/growth-scope";
import { platforms, RateLimit } from "./marketplace";
import { collectPages, configuredSources } from "./partner-collection";
import {
  controls,
  coverage, coverageScopes,
  defaults,
  parseTargets,
  streams,
  type CollectionState,
  type Stream,
} from "./coverage";

type Command = z.infer<typeof controls>;
type Payload = CollectionState["payload"];
type Stock = (
  u: User,
  p: QCommPlatform,
  sheet?: boolean,
) => Promise<{ message: string; review?: boolean }>;
function record(
  p: Payload,
  actor: string,
  stream: Stream | "all",
  action: string,
  message: string,
  scheduled = false,
  started?: number,
) {
  p.history.unshift({
    durationMs: started === undefined ? undefined : Math.max(0, Date.now() - started),
    at: Date.now(),
    actor,
    stream,
    action,
    message,
    mode: scheduled ? "Scheduled" : "Manual",
  });
  p.history = p.history.slice(0, 50);
}
function allowed(u: User, org: Organization, scope: Stream | "all", write: boolean) {
  const rules = org.accessRules?.find((r) => r.userId === u.id);
  const areas = ["connectors/marketplace", "connectors", "operations", "skus"];
  if (scope === "all" || scope === "shelf") areas.push("growth");
  if (scope === "all" || scope === "ads") areas.push("growth/ads");
  return (
    org.memberIds.includes(u.id) &&
    !org.suspended &&
    org.workspaceMode !== "SANDBOX" &&
    (!write || ["founder", "ca"].includes(resolveEffectiveRole(u, org))) &&
    (!rules || areas.every((k) => rules.read.includes(k) && (!write || rules.write.includes(k))))
  );
}
@Injectable()
export class CollectionService {
  constructor(
    private db: DatabaseService,
    private shelf: GrowthIntelligenceService,
    private ads: GrowthAdsService,
  ) {}
  private async mutate<T>(
    organizationId: string,
    platform: QCommPlatform,
    fn: (p: Payload, org: Organization) => Promise<T>,
  ) {
    const db = this.db;
    return db.runTransaction(async () => {
      if (db.driverInfo.activeDriver === "mongodb" && !db.driverInfo.transactionsEnabled)
        throw new ServiceUnavailableException(
          "Collection requires MongoDB replica-set transactions.",
        );
      await db.lockAudit(organizationId);
      const org = await db.findOne("organizations", { id: organizationId });
      check(org, "Workspace missing.");
      const filter = { organizationId, platform };
      const state: CollectionState = (await db.findOne("collectionStates", filter)) ?? {
        ...filter,
        id: randomUUID(),
        payload: { revision: 0, rules: { ...defaults }, sources: {}, history: [] },
      };
      const out = await fn(state.payload, org);
      await db.upsertOne("collectionStates", filter, state);
      return out;
    });
  }
  async read(u: User, org: Organization) {
    if (!allowed(u, org, "all", false))
      throw new ForbiddenException("Growth, ads and connector read access required.");
    return this.db.readSnapshot(() => this.report(u, org));
  }

  private async report(u: User, org: Organization) {
    const config = configuredSources(),
      db = this.db,
      f = { organizationId: org.id };
    const now = Date.now();
    const [states, stock, watchlist, runs] = await Promise.all([
      db.findMany("collectionStates", f),
      availabilityForGrowth(db, org),
      db.findMany("growthKeywords", f),
      db.findMany("marketplaceRuns", f),
    ]);
    const completed = new Set(runs.map((r) => r.payload.replay));
    const { ranks, prices, ads } = await db.coverageEvidence(org.id, now, coverageScopes({states, watchlist}));
    return {
      now,
      canWrite: allowed(u, org, "all", true),
      scheduler: process.env.CONNECTOR_SCHEDULER !== "off" && process.env.NODE_ENV !== "test",
      markets: coverage({ stock, watchlist, ranks, prices, ads, states }, now).map((m) => {
        const p = states.find((s) => s.platform === m.platform)?.payload;
        const market = {
          ...m,
          revision: p?.revision ?? 0,
          history: p?.history ?? [],
          checks: p?.checks ?? [],
          review: runs.filter(
            (r) =>
              r.platform === m.platform && r.payload.status === "Review" && !completed.has(r.id),
          ).length,
          sources: sourcesFor(config, org, m.platform, p, now),
        };
        return { ...market, quality: reliability(m, market.sources, market.review, p, now) };
      }),
    };
  }
  async update(u: User, a: Exclude<Command, { action: "sync" }>) {
    return this.mutate(u.activeOrganizationId, a.platform, async (p, org) => {
      if (!allowed(u, org, "all", true))
        throw new ForbiddenException("Collection write access required.");
      if (a.revision !== p.revision)
        throw new ConflictException("Settings changed. Refresh and try again.");
      if (a.action === "acknowledge" || a.action === "verify") {
        const { markets, now } = await this.report(u, org);
        const market = markets.find((m) => m.platform === a.platform);
        if (!market || market.quality.signature !== a.signature)
          throw new ConflictException("Reliability changed. Refresh and check the latest signals.");
        const result = evaluate(market, market.sources, market.review, now);
        p.quality = reconcileQuality(
          p.quality,
          result,
          market,
          market.sources,
          now,
          a.action === "acknowledge" ? { actor: u.id, key: a.key, note: a.note } : undefined,
        );
        const message =
          a.action === "acknowledge"
            ? "Acknowledgement recorded."
            : "Coverage verified. " + result.issues.length + " active issues.";
        record(p, u.id, "all", a.action === "acknowledge" ? "Acknowledged" : "Verified", message);
        return { message };
      }
      if (a.action === "rules") {
        parseTargets(a.rules.csv, a.platform);
        p.rules = a.rules;
        record(p, u.id, "all", "Coverage changed", "Minimum " + a.rules.minimum + "%");
      } else {
        const s = (p.sources[a.stream] ??= {});
        check(
          !a.enabled ||
            ["Active", "Expiry unknown", "Renew soon"].includes(
              credentialState(configuredSources().get(org, a.platform, a.stream)),
            ),
          "Connect an authorized source first.",
        );
        s.schedule = { enabled: a.enabled, minutes: a.minutes, owner: org.ownerUserId };
        record(
          p,
          u.id,
          a.stream,
          "Schedule changed",
          a.enabled ? "Every " + a.minutes + " min" : "Paused",
        );
      }
      p.revision++;
      return { message: "Settings saved." };
    });
  }
  async run(
    u: User,
    platform: QCommPlatform,
    stream: Stream,
    stock: Stock,
    scheduled = false,
    fromCollection = false,
  ) {
    const organizationId = u.activeOrganizationId,
      id = randomUUID();
    const job = await this.mutate(organizationId, platform, async (p, org) => {
      if (!allowed(u, org, fromCollection ? "all" : stream, true))
        throw new ForbiddenException("Collection access denied.");
      const g = configuredSources().get(org, platform, stream);
      check(g, "No authorized feed configured for this platform");
      const s = (p.sources[stream] ??= {}),
        now = Date.now(),
        info = status(s, g, org.ownerUserId, now);
      check(info.connected, "Feed access expired. Rotate the grant and sync again.");
      if (scheduled && (info.running || info.nextAt === null || info.nextAt > now)) return null;
      if (info.running) throw new ConflictException("A collection is already running.");
      if (s.retryAt && s.retryAt > now) throw new RateLimit(s.retryAt);
      s.lease = { id, until: now + 480000 };
      s.lastAttempt = now;
      const sourceKey = sha256Hex(g.url);
      return {
        g,
        started: now,
        sourceKey,
        cursor: s.sourceKey === sourceKey ? s.cursor : undefined,
      };
    });
    if (!job) return { message: "Not due." };
    try {
      if (stream !== "stock") await meter(this.db, organizationId, "automations");
      const result = stream === "stock" ? await stock(u, platform, "sheet" in job.g) : null;
      const page =
        stream === "stock" || "sheet" in job.g
          ? null
          : await collectPages(job.g, platform, stream, job.cursor);
      return await this.mutate(organizationId, platform, async (p, org) => {
        const s = p.sources[stream];
        if (s?.lease?.id !== id) throw new ConflictException("Collection lease expired.");
        const activeGrant = configuredSources().get(org, platform, stream);
        if (
          !allowed(u, org, fromCollection ? "all" : stream, true) ||
          activeGrant?.url !== job.g.url ||
          activeGrant.token !== job.g.token ||
          credentialState(activeGrant) === "Expired"
        )
          throw new ForbiddenException("Source access changed.");
        let message = result?.message ?? "No changes.";
        if (page) {
          if (page.ads && platform !== "Minutes") {
            const r = await this.ads.ingestAdReportUpload(
              u,
              "authorized-" + platform + ".csv",
              page.ads,
              platform,
              "AUTHORIZED_FEED",
            );
            message = r.insertedCount + " new ad rows, " + r.updatedCount + " updated.";
          } else if (page.total) {
            const r = await this.shelf.ingestPartnerFeed(u, page.shelf);
            message =
              r.insertedRankCount + " new search results, " + r.insertedPriceCount + " new prices.";
          }
          s.cursor = page.cursor;
          s.sourceKey = job.sourceKey;
        }
        s.outcome = result?.review ? "Review" : "Success";
        s.message = message;
        s.failures = 0;
        delete s.lease;
        delete s.retryAt;
        if (!result?.review) s.lastSuccess = Date.now();
        record(p, u.id, stream, s.outcome, message, scheduled, job.started);
        return result ?? { message };
      });
    } catch (e) {
      const message =
        e instanceof RateLimit
          ? "Marketplace rate limit. Retry after cooldown."
          : e instanceof HttpException && e.getStatus() === 403
            ? "Check workspace permissions and subscription limits."
            : e instanceof HttpException && e.getStatus() === 400
              ? "Invalid report or grant. Check marketplace, fields and dates."
              : "Collection failed. Check connection and retry.";
      await this.mutate(organizationId, platform, async (p) => {
        const s = p.sources[stream];
        if (s?.lease?.id !== id) return;
        delete s.lease;
        s.outcome = "Failed";
        s.message = message;
        s.failures = (s.failures ?? 0) + 1;
        if (e instanceof RateLimit) s.retryAt = e.retryAt;
        record(p, u.id, stream, "Failed", message, scheduled, job.started);
      });
      if (e instanceof HttpException && stream === "stock") throw e;
      throw new HttpException(message, e instanceof HttpException ? e.getStatus() : 503);
    }
  }
  private nextCheck = 0;
  private async monitor(user: User, org: Organization) {
    const { now, markets } = await this.read(user, org);
    for (const m of markets) {
      if (
        !m.rows.length &&
        !m.sources.some((s) => s.connected || s.lastAttempt || s.credential === "Expired") &&
        !m.byKind.some((k) => k.latest) &&
        !m.checks.length
      )
        continue;
      await this.mutate(org.id, m.platform, async (p) => {
        const checks = (p.checks ??= []);
        if (p.revision !== m.revision || (checks[0] && now - checks[0].at < 14 * 60000)) return;
        if (
          reliability(m, m.sources, m.review, p, now).signature !== m.quality.signature ||
          (p.history[0]?.at ?? 0) > now
        )
          return;
        p.quality = reconcileQuality(
          p.quality,
          evaluate(m, m.sources, m.review, now),
          m,
          m.sources,
          now,
        );
        const stale = m.byKind.filter((k) => k.stale).length;
        const failed = m.sources.filter(
          (s) => s.outcome === "Failed" || s.outcome === "Review" || (s.enabled && !s.connected),
        ).length;
        checks.unshift({
          at: now,
          expected: m.rows.length,
          gaps: m.gaps,
          below: m.below,
          stale,
          failed,
        });
        p.checks = checks.slice(0, 96);
      });
    }
  }
  async tick(stock: Stock) {
    const config = configuredSources();
    const checkDue = Date.now() >= this.nextCheck;
    if (checkDue) {
      const existing = await this.db.findMany("collectionStates", {}, { omit: ["payload"] });
      for (const s of existing) config.orgs.add(s.organizationId);
      // Manual imports and setup monitors also need freshness checks without a feed grant.
      const [pins, watches] = await Promise.all([
        this.db.findMany("pinCodeMonitors", { enabled: true }),
        this.db.findMany("growthKeywords", { active: true }),
      ]);
      for (const row of [...pins, ...watches]) config.orgs.add(row.organizationId);
      this.nextCheck = Date.now() + 15 * 60000;
    }
    for (const organizationId of config.orgs) {
      const org = await this.db.findOne("organizations", { id: organizationId });
      if (!org || org.suspended || org.workspaceMode === "SANDBOX") continue;
      const user = await this.db.findOne("users", { id: org.ownerUserId });
      if (!user) continue;
      const states = await this.db.findMany("collectionStates", { organizationId });
      for (const platform of platforms)
        for (const stream of streams) {
          const g = config.get(org, platform, stream);
          if (
            !g ||
            !allowed(user, org, stream, true) ||
            (process.env.FINANCE_REQUIRE_MFA === "on" && !user.factor)
          )
            continue;
          const s = states.find((r) => r.platform === platform)?.payload.sources[stream];
          const info = status(s ?? {}, g, user.id, Date.now());
          if (info.running || info.nextAt === null || info.nextAt > Date.now()) continue;
          try {
            await this.run(
              { ...user, activeOrganizationId: organizationId },
              platform,
              stream,
              stock,
              true,
            );
          } catch {
            Logger.warn("Marketplace collection failed for " + platform + " " + stream);
          }
        }
      if (checkDue && allowed(user, org, "all", false)) {
        try {
          await this.monitor({ ...user, activeOrganizationId: organizationId }, org);
        } catch {
          Logger.warn("Marketplace freshness check failed.");
        }
      }
    }
  }
}

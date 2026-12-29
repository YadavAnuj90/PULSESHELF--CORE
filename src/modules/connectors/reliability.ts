import { credentialState } from "./marketplace";
import type { Organization, QCommPlatform } from "../../database/database.types";
import { streams, type SourceState } from "./coverage";
import type { configuredSources } from "./partner-collection";
import { ConflictException } from "@nestjs/common";
import { sha256Hex } from "../../common/utils/crypto.util";
import type { CollectionState, Stream, coverage } from "./coverage";

type Market = ReturnType<typeof coverage>[number];
type Source = {
  credential?: ReturnType<typeof credentialState>;
  expiresAt?: number;
  stream: Stream;
  connected: boolean;
  enabled: boolean;
  running: boolean;
  failures: number;
  outcome?: string;
  lastSuccess?: number;
  lastAttempt?: number;
  retryAt?: number;
  nextAt: number | null;
  minutes: number;
};
export type QualityIssue = {
  key: string;
  stream: Stream;
  title: string;
  detail: string;
  advice: string;
  severity: "Critical" | "Warning";
  fingerprint: string;
};
type Event = QualityIssue & {
  opened: number;
  acknowledged?: { at: number; actor: string; note: string };
  closed?: number;
  outcome?: "Recovered" | "Scope changed";
};
type Journal = { revision: number; active: Event[]; archive: Event[] };
export type QualityJournal = Journal;
const fingerprint = (v: unknown) => sha256Hex(JSON.stringify(v));

export function evaluate(m: Market, sources: Source[], review: number, now: number) {
  const issues: QualityIssue[] = [];
  const forecast: { kind: string; at: number; count: number }[] = [];
  for (const k of m.byKind) {
    const stream = k.kind === "rank" || k.kind === "price" ? "shelf" : k.kind;
    const rows = m.rows.filter((r) => r.kind === k.kind);
    const gaps = rows.filter((r) => r.status !== "Fresh");
    const ttl = m.policy[k.kind] * 60000;
    const near = rows.flatMap((r) =>
      r.status === "Fresh" &&
      r.observed !== null &&
      r.observed + ttl <= now + Math.min(3600000, ttl / 4)
        ? [r.observed + ttl]
        : [],
    );
    if (near.length) forecast.push({ kind: k.kind, at: Math.min(...near), count: near.length });
    if (!gaps.length && (!k.stale || k.expected)) continue;
    const tally = ["Missing", "Stale", "Unknown"]
      .map((status) => [status, gaps.filter((r) => r.status === status).length])
      .filter((row) => row[1])
      .map((row) => row.join(" "))
      .join(" · ");
    issues.push({
      key: "coverage-" + k.kind,
      stream,
      title: k.kind + " coverage",
      severity: k.meets === false ? "Critical" : "Warning",
      detail: k.expected
        ? k.fresh + " of " + k.expected + " fresh · " + tally
        : "Latest capture outside the freshness limit",
      advice:
        "Check target identifiers, then import recent " +
        k.kind +
        " observations or sync the authorised feed.",
      fingerprint: fingerprint([
        ttl,
        rows.map((r) => JSON.stringify([r.subject, r.city, r.pin, r.store])).sort(),
      ]),
    });
  }
  for (const s of sources) {
    if (s.credential === "Expired" || s.credential === "Renew soon") {
      issues.push({
        key: "access-" + s.stream,
        stream: s.stream,
        title: s.stream + " credentials",
        severity: s.credential === "Expired" ? "Critical" : "Warning",
        detail:
          s.credential === "Expired" ? "Access has expired" : "Access expires within seven days",
        advice: "Rotate the server-side grant, reload the connection and run a successful sync.",
        fingerprint: fingerprint([s.stream, s.credential, s.expiresAt]),
      });
    }
    const retry = (s.retryAt ?? 0) > now;
    const late =
      s.enabled &&
      s.connected &&
      !s.running &&
      !!s.lastAttempt &&
      !!s.nextAt &&
      now > s.nextAt + Math.max(300000, s.minutes * 15000);
    const reviewNeeded = s.stream === "stock" && review > 0;
    const reason =
      s.enabled && !s.connected && s.credential !== "Expired"
        ? "Disconnected"
        : retry
          ? "Rate limited"
          : s.outcome === "Failed"
            ? "Failed"
            : reviewNeeded
              ? "Review required"
              : late
                ? "Schedule overdue"
                : null;
    if (!reason) continue;
    issues.push({
      key: "feed-" + s.stream,
      stream: s.stream,
      title: s.stream + " feed",
      severity:
        s.failures >= 3 || (!s.connected && s.enabled) || reviewNeeded ? "Critical" : "Warning",
      detail:
        reason +
        (reviewNeeded
          ? " · " + review + " unresolved imports"
          : s.failures
            ? " · " + s.failures + " consecutive failures"
            : ""),
      advice: !s.connected
        ? "Restore the authorised connection."
        : retry
          ? "Wait for the provider cooldown before retrying."
          : reviewNeeded
            ? "Resolve the pending import and replay it."
            : late
              ? "Check the scheduler and run a manual sync."
              : "Check feed permissions and source columns, then retry.",
      fingerprint: fingerprint([s.stream, s.enabled, s.connected]),
    });
  }
  const state = issues.some((i) => i.severity === "Critical")
    ? "Critical"
    : issues.length
      ? "Attention"
      : !m.rows.length
        ? "Unscored"
        : forecast.length
          ? "Expiring"
          : "Current";
  return { state, issues, forecast };
}

// Store transitions only. A scope change or a missing grant cannot certify a recovery.
export function reconcileQuality(
  prior: Journal | undefined,
  result: ReturnType<typeof evaluate>,
  m: Market,
  sources: Source[],
  now: number,
  ack?: { key: string; actor: string; note: string },
) {
  const archive = [...(prior?.archive ?? [])];
  const previous = prior?.active ?? [];
  const active: Event[] = result.issues.map((issue) => {
    const old = previous.find((r) => r.key === issue.key && r.fingerprint === issue.fingerprint);
    return { ...issue, opened: old?.opened ?? now, acknowledged: old?.acknowledged };
  });
  for (const old of previous) {
    if (active.some((r) => r.key === old.key && r.fingerprint === old.fingerprint)) continue;
    const kind = m.byKind.find((r) => "coverage-" + r.kind === old.key);
    const targets = m.rows.filter((r) => r.kind === kind?.kind);
    const source = sources.find((s) => s.stream === old.stream);
    const verified = kind
      ? old.fingerprint ===
          fingerprint([
            m.policy[kind.kind] * 60000,
            targets.map((r) => JSON.stringify([r.subject, r.city, r.pin, r.store])).sort(),
          ]) &&
        (targets.length > 0
          ? targets.every((r) => r.status === "Fresh")
          : !!kind.latest && !kind.stale)
      : !!source?.connected &&
        source.outcome === "Success" &&
        (source.lastSuccess ?? 0) >= old.opened;
    archive.unshift({ ...old, closed: now, outcome: verified ? "Recovered" : "Scope changed" });
  }
  if (ack) {
    const item = active.find((r) => r.key === ack.key);
    if (!item || item.acknowledged)
      throw new ConflictException("Issue changed. Refresh the reliability report.");
    item.acknowledged = { at: now, actor: ack.actor, note: ack.note };
  }
  return { active, archive: archive.slice(0, 100), revision: (prior?.revision ?? 0) + 1 };
}

export function reliability(
  m: Market,
  sources: Source[],
  review: number,
  p: CollectionState["payload"] | undefined,
  now: number,
) {
  const result = evaluate(m, sources, review, now);
  const current = reconcileQuality(p?.quality, result, m, sources, now);
  const checks = p?.checks ?? [];
  const revision = p?.quality?.revision ?? 0;
  const signature = fingerprint([m.platform, p?.revision ?? 0, revision, result.issues]);
  return {
    state: result.state,
    forecast: result.forecast,
    signature,
    issues: current.active,
    archive: p?.quality?.archive ?? [],
    pending: (p?.quality?.active ?? []).filter(
      (r) => !current.active.some((a) => a.key === r.key && a.fingerprint === r.fingerprint),
    ).length,
    samples: checks.length,
    passing: checks.filter((c) => c.expected && !c.below && !c.stale && !c.failed).length,
    measured: checks.filter((c) => c.expected).length,
  };
}

type Grant = ReturnType<ReturnType<typeof configuredSources>["get"]>;
export function status(s: SourceState, g: Grant, owner: string, now: number) {
  const credential = credentialState(g, now);
  const connected = !!g && credential !== "Expired";
  const cfg = s.schedule;
  const enabled = cfg ? cfg.enabled && cfg.owner === owner : !!(g?.owner && g.minutes);
  const minutes = cfg?.minutes ?? g?.minutes ?? 60;
  const failures = s.failures ?? 0;
  const delay = failures ? Math.min(minutes, 5 * 2 ** Math.min(failures - 1, 8)) : minutes;
  const nextAt =
    connected && enabled ? Math.max(s.retryAt ?? 0, (s.lastAttempt ?? 0) + delay * 60000) : null;
  return {
    connected,
    credential: credential as ReturnType<typeof credentialState>,
    expiresAt: g?.expiresAt ? Date.parse(g.expiresAt) : undefined,
    provider: g?.provider ?? (g ? "Authorized feed" : "Unconfigured"),
    enabled,
    minutes,
    running: (s.lease?.until ?? 0) > now,
    lastAttempt: s.lastAttempt,
    lastSuccess: s.lastSuccess,
    outcome: s.lease && s.lease.until <= now ? "Failed" : s.outcome,
    message: s.lease && s.lease.until <= now ? "Worker interrupted. Retry collection." : s.message,
    failures,
    retryAt: s.retryAt,
    nextAt: nextAt && !s.lastAttempt ? now : nextAt,
  };
}

export function sourcePerformance(history: CollectionState["payload"]["history"], stream: Stream) {
  const attempts = history.filter(
    (h) => h.stream === stream && ["Success", "Failed", "Review"].includes(h.action),
  );
  const successful = attempts.filter((h) => h.action === "Success").length;
  const durations = attempts
    .flatMap((h) => (h.durationMs === undefined ? [] : [h.durationMs]))
    .sort((a, b) => a - b);
  return {
    attempts: attempts.length,
    successful,
    score: attempts.length ? Math.round((100 * successful) / attempts.length) : null,
    p95Ms: durations.length ? durations[Math.ceil(0.95 * durations.length) - 1] : null,
  };
}
export function sourcesFor(
  config: ReturnType<typeof configuredSources>,
  org: Organization,
  platform: QCommPlatform,
  p: CollectionState["payload"] | undefined,
  now: number,
) {
  return streams
    .filter((k) => platform !== "Minutes" || k !== "ads")
    .map((stream) => ({
      stream,
      performance: sourcePerformance(p?.history ?? [], stream),
      ...status(p?.sources[stream] ?? {}, config.get(org, platform, stream), org.ownerUserId, now),
    }));
}

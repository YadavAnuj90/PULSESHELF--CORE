import { z } from "zod";
import Papa from "papaparse";
import type {
  GrowthAdPerformanceRecord,
  GrowthKeywordWatchlistRecord,
  GrowthRankObservationRecord,
  GrowthPriceObservationRecord,
  QCommPlatform,
} from "../../database/database.types";
import type { availabilityForGrowth } from "../growth-intelligence/growth-scope";
import {
  normalizeCityName,
  normalizeKeywordKey,
} from "../growth-intelligence/providers/growth-observation.provider";
import { check } from "../tax/finance";
import { platformSchema, platforms } from "./marketplace";

export const streams = ["stock", "shelf", "ads"] as const;
export type Stream = (typeof streams)[number];
const kinds = ["stock", "rank", "price", "ads"] as const;
type Kind = (typeof kinds)[number];
export const targetHeader = "kind,subject,city,pin,store";
type Target = { kind: Kind; subject: string; city: string; pin: string; store: string };
const minutes = z.number().int().min(5).max(43200);
export const rules = z.object({
  stock: minutes,
  rank: minutes,
  price: minutes,
  ads: minutes,
  minimum: z.number().int().min(1).max(100),
  csv: z.string().max(160000),
});
export const defaults = {
  stock: 1440,
  rank: 1440,
  price: 1440,
  ads: 2880,
  minimum: 100,
  csv: targetHeader,
};
export const controls = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("verify"),
    platform: platformSchema,
    revision: z.number().int().nonnegative(),
    signature: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.object({
    action: z.literal("acknowledge"),
    platform: platformSchema,
    revision: z.number().int().nonnegative(),
    signature: z.string().regex(/^[a-f0-9]{64}$/),
    key: z.string().min(1).max(64),
    note: z.string().trim().min(3).max(300),
  }),
  z.object({ action: z.literal("sync"), stream: z.enum(streams), platform: platformSchema }),
  z.object({
    action: z.literal("schedule"),
    stream: z.enum(streams),
    platform: platformSchema,
    minutes: z.number().int().min(5).max(1440),
    enabled: z.boolean(),
    revision: z.number().int().nonnegative(),
  }),
  z.object({
    action: z.literal("rules"),
    platform: platformSchema,
    rules,
    revision: z.number().int().nonnegative(),
  }),
]);
export type SourceState = {
  schedule?: { enabled: boolean; minutes: number; owner: string };
  lease?: { id: string; until: number };
  lastAttempt?: number;
  lastSuccess?: number;
  retryAt?: number;
  failures?: number;
  outcome?: "Success" | "Failed" | "Review";
  message?: string;
  cursor?: string;
  sourceKey?: string;
};
export type CollectionState = {
  organizationId: string;
  platform: QCommPlatform;
  id: string;
  payload: {
    quality?: import("./reliability").QualityJournal;
    checks?: {
      at: number;
      expected: number;
      gaps: number;
      stale: number;
      failed: number;
      below: boolean;
    }[];
    rules: typeof defaults;
    revision: number;
    sources: Partial<Record<Stream, SourceState>>;
    history: {
      at: number;
      stream: Stream | "all";
      action: string;
      durationMs?: number;
      message: string;
      actor: string;
      mode: "Manual" | "Scheduled";
    }[];
  };
};

const normalize = (kind: Kind, value: string) =>
  kind === "rank" ? normalizeKeywordKey(value) : value.trim().toUpperCase();
const key = (t: Target) =>
  JSON.stringify([
    t.kind,
    normalize(t.kind, t.subject),
    (t.city ? normalizeCityName(t.city) : "").toLowerCase(),
    t.pin,
    t.store.toUpperCase(),
  ]);
export function parseTargets(csv: string, platform: QCommPlatform) {
  const parsed = Papa.parse<string[]>(csv.trim().replace(/^\uFEFF/, ""), {
    skipEmptyLines: "greedy",
  });
  check(
    !parsed.errors.length &&
      parsed.data.shift()?.join(",") === targetHeader &&
      parsed.data.length <= 1000,
    "Use the target CSV headers and up to 1,000 rows.",
  );
  const found = new Set<string>();
  return parsed.data.map((line, i) => {
    const [raw, subject, city, pin, store] = line.map((s) => s.trim());
    const label = "Coverage row " + (i + 2) + ": ";
    const kind = z.enum(kinds).safeParse(raw);
    check(
      kind.success &&
        line.length === 5 &&
        subject &&
        line.every((s) => s.length <= 120 && !/[\x00-\x1f]/.test(s)),
      label + "check kind, subject and field count.",
    );
    check(!pin || /^[1-9]\d{5}$/.test(pin), label + "enter a six-digit PIN.");
    check(
      kind.data === "stock" ? pin || store : !store,
      label + "a stock target needs a PIN or store. Only stock can have a store.",
    );
    check(
      kind.data !== "ads" || (!pin && platform !== "Minutes"),
      label + "ads require a supported platform and no PIN.",
    );
    const t = {
      kind: kind.data,
      subject: normalize(kind.data, subject),
      city: city ? normalizeCityName(city) : "",
      pin,
      store: store.toUpperCase(),
    };
    check(!found.has(key(t)), label + "duplicate target.");
    found.add(key(t));
    return t;
  });
}
export const istDay = (at: number) => new Date(at + 19800000).toISOString().slice(0, 10);
type Snapshot = {
  stock: Awaited<ReturnType<typeof availabilityForGrowth>> | null;
  watchlist: GrowthKeywordWatchlistRecord[];
  ranks: GrowthRankObservationRecord[];
  prices: GrowthPriceObservationRecord[];
  ads: GrowthAdPerformanceRecord[];
  states: CollectionState[];
};
// Without a target, stream freshness only needs the newest valid capture.
// Keep the full location breakdown for explicit targets and watched keywords.
export function coverageScopes(
  { states, watchlist }: Pick<Snapshot, "states" | "watchlist">,
  platform?: string,
) {
  const markets = platforms.filter((p) => !platform || platform === p);
  return markets.map((market) => {
    const targets = states
      .filter((s) => s.platform === market)
      .flatMap((s) => parseTargets(s.payload.rules.csv, s.platform));
    const kinds = new Set(targets.map((t) => t.kind));
    if (watchlist.some((w) => w.active && w.targetPlatforms.includes(market))) kinds.add("rank");
    return { market, detailed: Array.from(kinds) };
  });
}
export function coverage(input: Snapshot, now = Date.now()) {
  return platforms.map((platform) => {
    const policy = input.states.find((s) => s.platform === platform)?.payload.rules ?? defaults;
    const targets = new Map<string, Target & { origin: string }>();
    const expect = (t: Target, origin: string) => targets.set(key(t), { ...t, origin });
    const observations = new Map<string, { at: number; known: boolean; expired: boolean }>();
    const latest: Partial<Record<Kind, number>> = {};
    function observe(t: Target, at: number | undefined, known = true, expired = false) {
      if (!at || !Number.isFinite(at) || at > now) return;
      latest[t.kind] = Math.max(latest[t.kind] || 0, at);
      // Exact joins, with explicit roll-ups only where the target leaves a dimension blank.
      for (const city of t.city ? [t.city, ""] : [""])
        for (const pin of t.pin ? [t.pin, ""] : [""])
          for (const store of t.store ? [t.store, ""] : [""]) {
            const k = key({ ...t, city, pin, store });
            const old = observations.get(k);
            if (!old || at > old.at || (at === old.at && known && !old.known))
              observations.set(k, { at, known, expired });
          }
    }
    for (const p of input.stock?.pins ?? []) {
      if (p.platform !== platform) continue;
      const t: Target = { kind: "stock", subject: p.sku, city: "", pin: p.pin, store: p.store };
      if (p.monitor) expect(t, "PIN monitor");
      observe(
        { ...t, city: p.city },
        p.observed,
        ["OOS", "IN_STOCK", "AT_RISK", "LOW_STOCK"].includes(p.status),
        p.stale,
      );
    }
    for (const st of input.stock?.stores.stores ?? []) {
      if (st.platform !== platform || st.profile?.active === false) continue;
      for (const line of st.lines) {
        const t: Target = { kind: "stock", subject: line.sku, city: "", store: st.store, pin: "" };
        if (st.profile?.verified) expect(t, "Verified store");
        observe(
          { ...t, city: st.city },
          line.observed,
          !["Unknown", "Delisted", "Non-serviceable", "Stale"].includes(line.status),
          line.status === "Stale",
        );
      }
    }
    for (const w of input.watchlist) {
      if (!w.active || !w.targetPlatforms.includes(platform)) continue;
      const base: Target = { kind: "rank", subject: w.keyword, city: "", pin: "", store: "" };
      for (const city of w.targetCities) expect({ ...base, city }, "Keyword city");
      for (const pin of w.targetPinCodes) expect({ ...base, pin }, "Keyword PIN");
    }
    for (const t of parseTargets(policy.csv, platform)) expect(t, "Custom");
    for (const r of input.ranks)
      if (r.platform === platform && r.provider !== "NICHE_SANDBOX_DEMO")
        observe(
          { kind: "rank", subject: r.keyword, city: r.city, pin: r.pinCode, store: "" },
          Date.parse(r.observedAt),
        );
    for (const r of input.prices)
      if (r.platform === platform && r.provider !== "NICHE_SANDBOX_DEMO")
        observe(
          { kind: "price", subject: r.skuCode, city: r.city, pin: r.pinCode, store: "" },
          Date.parse(r.observedAt),
        );
    for (const r of input.ads)
      if (r.platform === platform && r.sourceKind !== "DEMO_SANDBOX_SEED")
        observe(
          { kind: "ads", subject: r.skuCode, city: r.city, pin: "", store: "" },
          Date.parse(r.date + "T00:00:00+05:30"),
        );
    const rows = [...targets.values()].map((t) => {
      const r = observations.get(key(t));
      const status = !r
        ? "Missing"
        : r.expired || now - r.at > policy[t.kind] * 60000
          ? "Stale"
          : !r.known
            ? "Unknown"
            : "Fresh";
      return { ...t, status, observed: r?.at ?? null };
    });
    const byKind = kinds
      .filter((kind) => platform !== "Minutes" || kind !== "ads")
      .map((kind) => {
        const selected = rows.filter((r) => r.kind === kind);
        const fresh = selected.filter((r) => r.status === "Fresh").length;
        const meets = selected.length ? fresh * 100 >= selected.length * policy.minimum : null;
        return {
          kind,
          fresh,
          expected: selected.length,
          meets,
          latest: latest[kind] ?? null,
          stale: latest[kind] !== undefined && now - latest[kind]! > policy[kind] * 60000,
        };
      });
    return {
      platform,
      policy,
      rows,
      byKind,
      below: byKind.some((r) => r.meets === false),
      gaps: rows.filter((r) => r.status !== "Fresh").length,
    };
  });
}

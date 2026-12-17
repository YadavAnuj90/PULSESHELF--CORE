import { z } from "zod";
import type { DatabaseSchema, Organization, QCommPlatform } from "../../database/database.types";
import { safe, paisa, balance } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import { today, norm, settlementDurations } from "../tax/finance";
import { report as margins } from "./margins";
import { rows } from "./market";

export const version = "IN-Q1-v1";
export const categories = [
  "Food & beverages",
  "Household",
  "Personal care",
  "Health & wellness",
  "Baby care",
  "Pet care",
  "Other FMCG",
] as const;
export const cities = [
  "DELHI",
  "MUMBAI",
  "BENGALURU",
  "PUNE",
  "CHENNAI",
  "HYDERABAD",
  "KOLKATA",
  "AHMEDABAD",
  "GURUGRAM",
  "NOIDA",
  "JAIPUR",
] as const;
export const platforms = ["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"] as const;
export const metrics = [
  "commission",
  "deductions",
  "settlementDays",
  "recovery",
  "returns",
  "rejection",
  "roas",
  "onTime",
  "leakage",
  "growth",
  "availability",
  "firstMonth",
  "secondMonth",
  "thirdMonth",
] as const;
export type Metric = (typeof metrics)[number];
type Values = Partial<Record<Metric, number>>;
type Point = { platform: QCommPlatform; city?: string; values: Values };
type Snapshot = {
  quarter: string;
  category: (typeof categories)[number];
  points: Point[];
  digest: string;
  version: string;
};
export type BenchmarkEvent = {
  id: string;
  actor: string;
  organizationId: string;
  createdAt: string;
  sequence: number;
  payload: { kind: "authorize"; snapshot: Snapshot } | { kind: "withdraw"; target: string };
};
type Sources = Pick<
  DatabaseSchema,
  | "payoutRecords"
  | "financeEvents"
  | "marginEvents"
  | "marketEvents"
  | "supplyEvents"
  | "reconciliations"
  | "grnRecords"
  | "rateCards"
  | "sorSnapshots"
>;
export const minSize = 10;
export const dateOf = (s: string) =>
  s.length === 10 ? s : new Date(Date.parse(s) + 19800000).toISOString().slice(0, 10);
const sum = (ns: number[]) => ns.reduce((a, b) => safe(a + b), 0);
const round = (n: number) => Math.round(n * 100) / 100;
const ratio = (n: number, d: number) => (d > 0 ? round((n * 100) / d) : undefined);
const avg = (list: number[]) =>
  list.length ? round(list.reduce((a, b) => a + b, 0) / list.length) : undefined;
const clamp = (x: number) => Math.min(100, Math.max(0, x));
const inverse = (x?: number) => (x == null ? undefined : clamp(100 - x));
const known = (values: (number | undefined)[]) => values.filter((x): x is number => x != null);
export function quarter(day: string, shift = 0) {
  const n = Number(day.slice(0, 4)) * 4 + Math.floor((Number(day.slice(5, 7)) - 1) / 3) + shift;
  return Math.floor(n / 4) + "-Q" + ((n % 4) + 1);
}
export const quarters = (asOf = today()) =>
  Array.from({ length: 8 }, (_, i) => quarter(asOf, -i - 1));
export function mature(q: string, asOf = today()) {
  return (
    /^20\d{2}-Q[1-4]$/.test(q) &&
    Date.UTC(Number(q.slice(0, 4)), Number(q.at(-1)) * 3, 1) + 90 * 86400000 <= Date.parse(asOf)
  );
}
const isCity = (x: string) => cities.some((c) => c === x);
export function analyse(s: Sources, q: string, category: Snapshot["category"], asOf = today()) {
  const start = q.slice(0, 4) + "-" + String(Number(q.at(-1)) * 3 - 2).padStart(2, "0") + "-01";
  const prior = quarter(start, -1);
  const periods = [q, prior, quarter(start, -2), quarter(start, -3), quarter(start, -4)];
  const sales = s.payoutRecords.map((p) => ({ ...p, day: dateOf(p.payoutDate) }));
  const settlement = settlementDurations(s.financeEvents, asOf);
  const margin = margins(s.financeEvents, s.marginEvents, start.slice(0, 7)).quarters.find(
    (x) => x.label === q.replace("-", " "),
  );
  const feeds = rows(s.marketEvents);
  const ships = new Map<
    string,
    NonNullable<Sources["supplyEvents"][number]["payload"]["delivery"]>
  >();
  for (const e of s.supplyEvents) {
    const ship = e.payload.delivery;
    if (ship) ships.set(ship.asn, ship);
  }
  const points: Point[] = [];
  const markets = platforms
    .map((platform) => {
      const history = periods.map((period) => {
        const list = sales.filter((x) => x.platform === platform && quarter(x.day) === period);
        const gross = sum(list.map((x) => paisa(x.grossSalesInr))),
          commission = sum(list.map((x) => paisa(x.commissionInr))),
          net = sum(list.map((x) => paisa(x.netPaidInr)));
        return {
          period,
          gross,
          commission,
          net,
          rate: ratio(commission, gross),
          deductions: ratio(safe(gross - net), gross),
          count: list.length,
        };
      });
      const current = history[0],
        gross = current.gross;
      const claims = s.reconciliations
        .filter(
          (x) =>
            !x.inactive &&
            x.platform === platform &&
            quarter(dateOf(x.docDate || x.createdAt)) === q,
        )
        .map(balance);
      const amount = sum(claims.map((x) => x.amountPaisa));
      const receipts = s.grnRecords.filter(
        (x) => x.platform === platform && quarter(dateOf(x.grnDate)) === q,
      );
      const returns = s.sorSnapshots.filter(
        (x) => x.platform === platform && quarter(dateOf(x.createdAt)) === q,
      );
      const shipments = [...ships.values()].filter(
        (x) =>
          x.po.platform === platform &&
          x.state === "Received" &&
          x.delivery &&
          quarter(x.delivery) === q,
      );
      const days = settlement.filter((x) => x.platform === norm(platform) && quarter(x.date) === q);
      let paid = 0,
        spend = 0;
      const local = new Map<string, { seen: number; available: number }>();
      for (const x of feeds) {
        if (
          (x.kind !== "shelf" && x.kind !== "ads") ||
          x.platform !== platform ||
          quarter(dateOf(x.at)) !== q
        )
          continue;
        if (x.kind === "ads") {
          paid = safe(paid + x.paid);
          spend = safe(spend + x.spend);
        } else if (x.owner === "own" && x.stock != null && isCity(x.city)) {
          const city = local.get(x.city) ?? { seen: 0, available: 0 };
          city.seen++;
          if (x.stock > 0) city.available++;
          local.set(x.city, city);
        }
      }
      const locations = [...local]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([city, x]) => ({
          city,
          observations: x.seen,
          availability: ratio(x.available, x.seen)!,
        }));
      for (const x of locations)
        points.push({ platform, city: x.city, values: { availability: x.availability } });
      const months = [0, 1, 2].map((i) =>
        sum(
          sales
            .filter(
              (x) =>
                x.platform === platform &&
                quarter(x.day) === q &&
                (Number(x.day.slice(5, 7)) - 1) % 3 === i,
            )
            .map((x) => paisa(x.grossSalesInr)),
        ),
      );
      const values: Values = {
        commission: current.rate,
        deductions: current.deductions,
        settlementDays: avg(days.map((x) => x.days)),
        recovery: ratio(sum(claims.map((x) => x.recoveredPaisa)), amount),
        returns: ratio(
          sum(returns.map((x) => x.rtvUnits)),
          sum(returns.map((x) => safe(x.soldUnits + x.rtvUnits))),
        ),
        rejection: ratio(
          sum(receipts.map((x) => x.grnRejectedQty)),
          sum(receipts.map((x) => x.invoicedQty)),
        ),
        roas: spend ? round(paid / spend) : undefined,
        onTime: ratio(
          shipments.filter((x) => x.delivery! <= x.appointment).length,
          shipments.length,
        ),
        leakage: claims.length ? ratio(amount, gross) : undefined,
        growth: current.count ? ratio(safe(gross - history[1].gross), history[1].gross) : undefined,
        firstMonth: ratio(months[0], gross),
        secondMonth: ratio(months[1], gross),
        thirdMonth: ratio(months[2], gross),
      };
      if (known(Object.values(values)).length) points.push({ platform, values });
      const contracts = s.rateCards
        .filter((x) => x.platform === platform)
        .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))
        .map((x) => ({
          scope: x.categoryOrSku,
          from: x.effectiveFrom.slice(0, 10),
          until: x.effectiveTo?.slice(0, 10),
          commission: x.commissionPct,
          creditDays: x.creditDays,
        }));
      const profit = margin?.groups.platform?.find((x) => norm(x.label) === norm(platform));
      return {
        platform,
        history,
        values,
        months,
        locations,
        contracts,
        contribution: profit?.contribution,
        margin: profit?.marginPct,
        coverage: {
          payouts: current.count,
          settlements: days.length,
          claims: claims.length,
          receipts: receipts.length,
          shipments: shipments.length,
          returns: returns.length,
        },
      };
    })
    .filter(
      (x) =>
        x.history.some((v) => v.count) ||
        known(Object.values(x.values)).length ||
        x.locations.length ||
        x.contracts.length ||
        x.contribution != null,
    );
  const total = sum(markets.map((x) => x.history[0].gross));
  const scores = markets.map((x) => {
    const v = x.values;
    const financial = avg(
      known([inverse(v.deductions), v.recovery, inverse(v.leakage)]).map(clamp),
    );
    const operations = avg(known([inverse(v.returns), inverse(v.rejection), v.onTime]).map(clamp));
    return { platform: x.platform, financial, operations, share: ratio(x.history[0].gross, total) };
  });
  const finance = avg(known(scores.map((x) => x.financial))),
    operations = avg(known(scores.map((x) => x.operations)));
  const brand = finance != null && operations != null ? avg([finance, operations]) : undefined;
  const dependency = total > 0 ? Math.max(...known(scores.map((x) => x.share))) : undefined;
  const digest = sha256Hex(
    JSON.stringify([version, q, category, points, markets.map((x) => x.coverage)]),
  );
  return {
    markets,
    scores,
    finance,
    operations,
    brand,
    dependency,
    opportunity: inverse(brand),
    total,
    snapshot: { quarter: q, category, points, digest, version },
  };
}

const approval = z
  .object({
    version: z.literal(version),
    quarter: z.string(),
    privacyReview: z.string().trim().min(4),
    competitionReview: z.string().trim().min(4),
    contributions: z
      .array(z.object({ id: z.string().uuid(), group: z.string().trim().min(1).max(100) }).strict())
      .min(minSize)
      .max(5000),
  })
  .strict();
export function releases(raw = process.env.BENCHMARK_APPROVALS_JSON) {
  if (!raw) return [];
  try {
    const approved = z.array(approval).max(8).parse(JSON.parse(raw));
    if (new Set(approved.map((x) => x.quarter)).size !== approved.length) return [];
    return approved.filter(
      (x) =>
        mature(x.quarter) &&
        x.privacyReview !== x.competitionReview &&
        new Set(x.contributions.map((y) => norm(y.group))).size === x.contributions.length,
    );
  } catch {
    return [];
  }
}
export function current(history: BenchmarkEvent[], q: string) {
  const removed = new Set(
    history.flatMap((e) => (e.payload.kind === "withdraw" ? [e.payload.target] : [])),
  );
  return history
    .filter(
      (e) =>
        e.payload.kind === "authorize" && e.payload.snapshot.quarter === q && !removed.has(e.id),
    )
    .sort((a, b) => b.sequence - a.sequence)[0];
}
export type Published = {
  quarter: string;
  category: string;
  platform: string;
  city?: string;
  values: Values;
};
export function publish(
  manifest: ReturnType<typeof releases>[number],
  history: BenchmarkEvent[],
  orgs: Organization[],
): Published[] {
  const ids = new Map(history.map((x) => [x.id, x]));
  const byOrg = new Map(orgs.map((x) => [x.id, x]));
  const seen = new Set<string>();
  const buckets = new Map<string, { row: Published; samples: Map<Metric, number[]> }>();
  for (const contribution of manifest.contributions) {
    const event = ids.get(contribution.id);
    if (!event || event.payload.kind !== "authorize") return [];
    const org = byOrg.get(event.organizationId),
      s = event.payload.snapshot;
    // A changed membership invalidates the complete release, never a subtraction query.
    if (
      !org ||
      org.workspaceMode === "SANDBOX" ||
      org.ownerUserId !== event.actor ||
      !org.memberIds.includes(event.actor) ||
      seen.has(event.actor) ||
      s.version !== version ||
      s.quarter !== manifest.quarter ||
      !categories.includes(s.category) ||
      current(
        history.filter((x) => x.organizationId === org.id),
        s.quarter,
      )?.id !== event.id
    )
      return [];
    seen.add(event.actor);
    const unique = new Set<string>();
    for (const point of s.points) {
      const { platform, city } = point;
      if (!platforms.includes(platform) || (city !== undefined && !isCity(city))) return [];
      const key = JSON.stringify([s.category, platform, city]);
      if (unique.has(key)) return [];
      unique.add(key);
      if (!buckets.has(key))
        buckets.set(key, {
          row: { quarter: s.quarter, category: s.category, platform, city, values: {} },
          samples: new Map(),
        });
      const { samples } = buckets.get(key)!;
      for (const metric of metrics) {
        const value = point.values[metric];
        if (!Number.isFinite(value) || value == null || Math.abs(value) > 10000) continue;
        if (!samples.has(metric)) samples.set(metric, []);
        samples.get(metric)!.push(value);
      }
    }
  }
  const result: Published[] = [];
  for (const { row, samples } of buckets.values()) {
    for (const [metric, list] of samples) {
      if (list.length < minSize) continue;
      list.sort((a, b) => a - b);
      const i = Math.floor(list.length / 2),
        median = list.length % 2 ? list[i] : (list[i] + list[i - 1]) / 2;
      const step = metric === "roas" ? 0.5 : 1;
      row.values[metric] = Math.round(median / step) * step;
    }
    if (Object.keys(row.values).length) result.push(row);
  }
  return result.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

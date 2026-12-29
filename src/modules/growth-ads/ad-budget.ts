import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { safe } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import type { DatabaseService } from "../../database/database.service";
import { type AdContext, analyze, ist, shift, metrics, targetId, sorted } from "./ad-insights";

const key = z.string().regex(/^[0-9a-f]{64}$/);
const update = { id: z.string().uuid(), revision: z.number().int().positive() };
export const BudgetCommandSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("propose"),
    source: key,
    destination: key,
    proof: key,
    amount: z.number().int().positive().safe(),
    note: z.string().trim().min(2).max(240),
  }),

  z.object({ action: z.literal("approve"), ...update }),
  z.object({ action: z.literal("apply"), ...update }),
  z.object({ action: z.literal("cancel"), ...update }),
  z.object({ action: z.literal("measure"), ...update }),
]);
export type BudgetCommand = z.infer<typeof BudgetCommandSchema>;
type Metrics = ReturnType<typeof metrics>;
type Leg = { id: string; label: string; daily: number; metrics: Metrics };
export type AdPlan = {
  id: string;
  organizationId: string;
  revision: number;
  payload: {
    state: "Proposed" | "Approved" | "Applied" | "Cancelled" | "Measured";
    proof: string;
    source: Leg;
    destination: Leg;
    amount: number;
    note: string;
    estimatedDailySalesDelta: number;
    createdAt: string;
    appliedAt?: string;
    outcome?: {
      from: string;
      to: string;
      source: Metrics;
      destination: Metrics;
      spendChange: number;
      salesChange: number;
      roasChange: number | null;
    };
    history: { at: string; by: string; action: string }[];
  };
};
const dateRange = (s: string, e: string) => ({ dateFrom: s, dateTo: e });
export function budgetView(ctx: AdContext, plans: AdPlan[]) {
  const today = ist(ctx.now),
    start = today.slice(0, 7) + "-01",
    end = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 0)).toISOString().slice(0, 10);
  const month = metrics(ctx.records.filter((r) => r.date >= start && r.date <= today));
  const budget = ctx.config.monthlyAdBudgetPaise;
  const daysLeft = Number(end.slice(8)) - Number(today.slice(8)) + 1;
  const remaining = safe(budget - month.spend);
  const from = shift(today, -7),
    to = shift(today, -1);
  const week = ctx.records.filter((r) => r.date >= from && r.date <= to);
  const { analysis } = analyze(ctx, dateRange(from, to));
  const current = analysis.targets;
  const leg = (t: (typeof current)[number]): Leg => ({
    id: t.id,
    label: [t.platform, t.city, t.campaign, t.group, t.keyword || "Product", t.sku].join(" · "),
    daily: Math.floor(t.metrics.spend / 7),
    metrics: t.metrics,
  });
  const sources: Leg[] = [],
    destinations: Leg[] = [];
  for (const t of current) {
    const m = t.metrics;
    if (!t.fresh || m.days !== 7 || m.spend < 700) continue;
    const guard = ctx.margins.get(t.sku.toUpperCase())?.preAdMarginRatio;
    if (t.zero || t.low || (t.stockPct ?? 0) >= 25) sources.push(leg(t));
    else if (
      t.stockPct === 0 &&
      !t.limited &&
      t.city !== "Pan-India" &&
      !t.branded &&
      m.orders >= 10 &&
      m.sales * 0.82 > m.spend * ctx.config.targetRoas &&
      (guard == null || m.sales * 0.82 * guard > m.spend) &&
      remaining > 0
    )
      destinations.push(leg(t));
  }
  const proof = sha256Hex(
    JSON.stringify([
      from,
      to,
      ctx.config.targetRoas,
      budget,
      month.spend,
      [sources, destinations].map((list) => [...list].sort((a, b) => a.id.localeCompare(b.id))),
    ]),
  );
  const byTarget = new Map<string, typeof week>();
  for (const r of ctx.records) {
    const key = targetId(r),
      items = byTarget.get(key) ?? [];
    items.push(r);
    byTarget.set(key, items);
  }
  const items = plans
    .map(({ id, revision, payload: p }) => {
      const start = p.appliedAt ? shift(ist(Date.parse(p.appliedAt)), 1) : null;
      const finish = start ? shift(start, 6) : null;
      const post = (l: Leg) =>
        metrics(
          (byTarget.get(l.id) ?? []).filter(
            (r) => start && finish && r.date >= start && r.date <= finish && r.date < today,
          ),
        );
      const source = post(p.source),
        destination = post(p.destination);
      const ready = p.state === "Applied" && source.days === 7 && destination.days === 7;
      return {
        id,
        revision,
        ...p,
        changed: p.proof !== proof,
        ready,
        sourceDays: source.days,
        destinationDays: destination.days,
        start,
        finish,
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    usingDefaults: !!ctx.usingDefaults,
    targetRoas: ctx.config.targetRoas,
    today,
    from,
    to,
    proof,
    sources,
    destinations,
    items,
    month: {
      from: start,
      to: end,
      days: month.days,
      budget,
      spend: month.spend,
      remaining,
      dailyLimit: Math.max(0, Math.floor(remaining / daysLeft)),
      projected: month.days ? Math.round((month.spend / month.days) * Number(end.slice(8))) : null,
      coverage: sorted(week.map((r) => r.date)).length,
    },
  };
}
export async function changeBudget(
  db: DatabaseService,
  organizationId: string,
  by: string,
  cmd: BudgetCommand,
  ctx: AdContext,
  plans: AdPlan[],
) {
  const v = budgetView(ctx, plans),
    at = new Date(ctx.now).toISOString(),
    event = { by, at, action: cmd.action };
  if (cmd.action === "propose") {
    const source = v.sources.find((s) => s.id === cmd.source),
      destination = v.destinations.find((d) => d.id === cmd.destination);
    if (!source || !destination || v.proof !== cmd.proof)
      throw new ConflictException("Refresh to review the latest eligible targets.");
    const max = Math.floor(Math.min(source.daily, destination.daily) / 5);
    if (cmd.amount > max)
      throw new BadRequestException("Transfer at most 20% of the smaller average daily spend.");
    if (
      plans.some(
        ({ payload: p }) =>
          !["Cancelled", "Measured"].includes(p.state) &&
          [p.source.id, p.destination.id].some((k) => k === source.id || k === destination.id),
      )
    )
      throw new ConflictException("One of these targets already has an active plan.");
    const estimatedDailySalesDelta = safe(
      Math.round(
        cmd.amount *
          ((0.82 * destination.metrics.sales) / destination.metrics.spend -
            source.metrics.sales / source.metrics.spend),
      ),
    );
    if (estimatedDailySalesDelta <= 0)
      throw new BadRequestException(
        "This pair has no projected sales gain after allowing for reduced returns.",
      );
    const id = randomUUID();
    await db.insertOne("growthAdPlans", {
      id,
      organizationId,
      revision: 1,
      payload: {
        state: "Proposed",
        proof: v.proof,
        source,
        destination,
        amount: cmd.amount,
        note: cmd.note,
        estimatedDailySalesDelta,
        createdAt: at,
        history: [event],
      },
    });
    return { ok: true, id, revision: 1 };
  }
  const item = plans.find((p) => p.id === cmd.id);
  if (!item) throw new NotFoundException("Budget plan not found.");
  const p = item.payload;
  if (cmd.revision !== item.revision) throw new ConflictException("This plan has changed.");
  if (cmd.action === "cancel" && ["Proposed", "Approved", "Applied"].includes(p.state))
    p.state = "Cancelled";
  else if (
    (cmd.action === "approve" && p.state === "Proposed") ||
    (cmd.action === "apply" && p.state === "Approved")
  ) {
    if (
      p.proof !== v.proof ||
      !v.sources.some((s) => s.id === p.source.id) ||
      !v.destinations.some((d) => d.id === p.destination.id)
    )
      throw new ConflictException(
        "The evidence changed. Cancel this plan and review a new proposal.",
      );
    p.state = cmd.action === "apply" ? "Applied" : "Approved";
    if (p.state === "Applied") p.appliedAt = at;
  } else if (cmd.action === "measure" && p.state === "Applied") {
    const info = v.items.find((i) => i.id === item.id)!;
    if (!info.ready)
      throw new ConflictException(
        "Seven completed report days are required for both targets after application.",
      );
    const from = info.start!,
      to = info.finish!;
    const after = ctx.records.filter((r) => r.date >= from && r.date <= to);
    const post = (l: Leg) => metrics(after.filter((r) => targetId(r) === l.id));
    const source = post(p.source),
      destination = post(p.destination);
    const beforeSpend = p.source.metrics.spend + p.destination.metrics.spend,
      beforeSales = p.source.metrics.sales + p.destination.metrics.sales;
    const spend = source.spend + destination.spend,
      sales = source.sales + destination.sales;
    p.outcome = {
      from,
      to,
      source,
      destination,
      spendChange: safe(spend - beforeSpend),
      salesChange: safe(sales - beforeSales),
      roasChange: spend
        ? Math.round((sales / spend - beforeSales / beforeSpend) * 100) / 100
        : null,
    };
    p.state = "Measured";
  } else throw new ConflictException("Check the current plan status.");
  p.history.push(event);
  const revision = item.revision + 1;
  const updated = await db.updateOne(
    "growthAdPlans",
    { organizationId, id: item.id, revision: cmd.revision },
    { revision, payload: p },
  );
  if (!updated) throw new ConflictException("This plan was already changed.");
  return { ok: true, id: item.id, revision };
}

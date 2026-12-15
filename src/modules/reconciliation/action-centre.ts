import { z } from "zod";
import { createHash } from "node:crypto";
import type { DatabaseSchema, ReconciliationItem as Case } from "../../database/database.types";
import { balance, hours, paisa, safe } from "../../common/finance";
import { active, reportBooks, today } from "../tax/finance";
import { report as margins } from "../profitability/margins";
import { report as inventory, type Data } from "../simulator/supply";
import { platforms } from "./intelligence";
import { verified } from "./claims";
import type { Analysis } from "./action-centre.documents";
export const text = z.string().trim().min(1).max(250);
export const rule = z
  .object({
    name: text,
    trigger: z.enum(["claim", "deduction", "invoice", "stock", "expiry", "margin"]),
    platform: platforms.or(z.literal("Any")),
    above: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/),
    within: z.number().int().min(0).max(365),
    complete: z.boolean(),
    action: z.enum(["task", "claim", "email", "whatsapp"]),
    owner: text,
    schedule: z.enum(["manual", "hourly", "daily"]),
    days: z.number().int().min(0).max(90),
  })
  .strict()
  .refine(
    (x) => x.trigger === "claim" || (!x.complete && x.action !== "claim"),
    "Choose discrepancy for evidence and claim actions",
  );
export type Rule = z.infer<typeof rule>;
export type Signal = {
  key: string;
  trigger: Rule["trigger"];
  title: string;
  impact: number | null;
  due?: string;
  platform?: string;
  formula: string;
  refs: string[];
  route: string;
  recommendation: string;
  caseId?: string;
  caseRevision?: number;
  baseline?: number;
  managed?: boolean;
  priority?: number;
};
export type Task = {
  id: string;
  signal: Signal;
  owner: string;
  due: string;
  maker: string;
  action: Rule["action"];
  stage: "Pending" | "Open" | "Rejected" | "Done" | "Sending" | "Failed" | "Unknown";
  ruleId?: string;
  recipient?: string;
  message?: string;
  fingerprint?: string;
  receipt?: string;
  actual?: number;
  note?: string;
};
export type Payload =
  | { kind: "rule"; rule: Rule }
  | { kind: "disable"; target: string }
  | { kind: "run"; ruleId: string; slot: string; count: number; error?: string }
  | { kind: "task"; task: Task }
  | { kind: "document"; analysis: Analysis }
  | {
      kind: "review";
      target: string;
      approved: boolean;
      note: string;
      corrections: Record<string, string>;
    };
export type ActionEvent = {
  id: string;
  organizationId: string;
  sequence: number;
  actor: string;
  authorId: string;
  createdAt: string;
  payload: Payload;
};
export const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const day = 86400000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const plus = (d: string, n: number) => date(Date.parse(d) + n * day);
const total = (a: number[]) => a.reduce((v, n) => safe(v + n), 0);
export const inr = (v: number) =>
  (v / 100).toLocaleString("en-IN", { style: "currency", currency: "INR" });
const median = (values: number[]) => {
  const a = [...values].sort((a, b) => a - b);
  return a.length ? (a[Math.floor(a.length / 2)] + a[Math.floor((a.length - 1) / 2)]) / 2 : null;
};
const stamp = (c: Case) => (c.docDate || c.createdAt).slice(0, 10);
export function classify(s: string) {
  return (
    ([
      ["Damage", /damag|breakage/i],
      ["Expiry", /expir|shelf.life/i],
      ["Short receipt", /short|missing|grn/i],
      ["Commission", /commission|trade.margin/i],
      ["Advertising", /advert|campaign|ad spend/i],
      ["Logistics", /freight|shipping|handling/i],
      ["Promotion", /promo|discount/i],
      ["Tax", /gst|tds|tcs/i],
      ["Penalty", /penalty|fill.rate|late delivery/i],
      ["Returns", /return|rtv/i],
    ].find(([, p]) => (p as RegExp).test(s))?.[0] as string) || "Unclassified"
  );
}
export function signals(d: Data & Pick<DatabaseSchema, "marginEvents">, month: string) {
  const asOf = today(),
    now = Date.now();
  const all = d.reconciliations.filter((c) => !c.inactive);
  const opportunities: Signal[] = [];
  const claims = all
    .filter((c) => balance(c).outstandingPaisa > 0)
    .map((c) => {
      const b = balance(c),
        due =
          c.slaExpiresAt ||
          new Date(Date.parse(c.createdAt) + c.deadlineHours * 3600000).toISOString();
      const peers = all.filter(
        (x) =>
          x.id !== c.id &&
          x.platform === c.platform &&
          classify(x.issueType) === classify(c.issueType) &&
          Date.parse(x.createdAt) <= now - 90 * day,
      );
      const wins = peers.filter((x) => {
        const reversed = new Set(x.allocationLedger?.map((e) => e.reverses));
        return (x.workflow?.verified || []).some(
          (v) =>
            x.allocationLedger?.some((e) => e.id === v.entryId) &&
            !reversed.has(v.entryId) &&
            Date.parse(v.at) >= Date.parse(x.createdAt) &&
            Date.parse(v.at) <= Date.parse(x.createdAt) + 90 * day,
        );
      });
      const probability = peers.length >= 5 ? Math.round((100 * wins.length) / peers.length) : null;
      const h = hours(c);
      opportunities.push({
        key: "claim/" + c.id,
        trigger: "claim",
        caseId: c.id,
        caseRevision: c.revision ?? 0,
        managed: !!c.workflow,
        baseline: verified(c),
        platform: c.platform,
        title: c.platform + " · " + c.poNumber + " / " + c.internalSku + " · " + c.issueType,
        impact: b.outstandingPaisa,
        due,
        formula: "Claim less recoveries and write-offs. See case deadline for urgency.",
        refs: [c.id],
        route: "/claims",
        recommendation:
          h === 0
            ? "Review expired deadline and escalation options"
            : c.workflow
              ? "Follow up with the assigned owner"
              : "Check required evidence and prepare a claim",
        priority: h <= 48 ? 0 : 1,
      });
      return {
        id: c.id,
        po: c.poNumber,
        platform: c.platform,
        hours: h,
        due,
        amount: b.outstandingPaisa,
        category: classify(c.issueType),
        probability,
        wins: wins.length,
        peers: peers.map((x) => x.id),
      };
    })
    .sort((a, b) => a.hours - b.hours || b.amount - a.amount);
  const deductions = all
    .filter((x) => stamp(x).slice(0, 7) === month)
    .map((x) => {
      const category = classify(x.issueType),
        amount = balance(x).amountPaisa;
      const prior = all.filter(
        (y) =>
          y.platform === x.platform &&
          classify(y.issueType) === category &&
          stamp(y) < month + "-01" &&
          stamp(y) >= plus(month + "-01", -90),
      );
      const values = prior.map((y) => balance(y).amountPaisa),
        center = median(values);
      const threshold =
        center != null && prior.length >= 5
          ? Math.ceil(
              center +
                Math.max(
                  center,
                  3 * 1.4826 * (median(values.map((n) => Math.abs(center - n))) ?? 0),
                ),
            )
          : null;
      const abnormal = threshold != null && amount > threshold;
      if (abnormal && balance(x).outstandingPaisa > 0)
        opportunities.push({
          key: "deduction/" + x.id,
          trigger: "deduction",
          title: "Unusual " + category + " · " + x.poNumber,
          platform: x.platform,
          impact: balance(x).outstandingPaisa,
          refs: [x.id, ...prior.map((y) => y.id)],
          formula:
            "Gross deduction " +
            inr(amount) +
            " exceeds 90-day comparison threshold " +
            inr(threshold!),
          route: "/reconciliation",
          recommendation: "Compare debit and contract terms",
        });
      return {
        id: x.id,
        po: x.poNumber,
        platform: x.platform,
        issue: x.issueType,
        category,
        amount,
        threshold,
        abnormal,
        peers: prior.map((y) => y.id),
      };
    });
  const book = reportBooks(
    d.financeEvents,
    { credits: [], payouts: [], invoices: [], recoveries: [], reserved: new Set() },
    asOf.slice(0, 7),
  );
  const entries = active(book.events).filter((e) => e.payload.date <= asOf);
  const settled = book.invoices.flatMap((i) => {
    const paid = entries
      .filter(
        (e) =>
          i.ids.includes(e.id) &&
          e.payload.kind === "ADVICE" &&
          !entries.some((r) => r.payload.kind === "RETURN" && r.payload.utr === e.payload.utr),
      )
      .map((e) => e.payload.date)
      .sort()
      .at(-1);
    if (
      i.balance ||
      !paid ||
      entries.some(
        (e) => i.ids.includes(e.id) && ["CREDIT", "OFFSET", "DEBIT"].includes(e.payload.kind),
      )
    )
      return [];
    return [{ id: i.id, platform: i.platform, days: (Date.parse(paid) - Date.parse(i.due)) / day }];
  });
  const cash = book.invoices
    .filter((i) => i.balance > 0)
    .map((i) => {
      const sample = settled.filter((s) => s.platform === i.platform),
        delay = sample.length >= 3 ? Math.round(median(sample.map((x) => x.days))!) : null;
      const expected = plus(i.due, delay ?? 0);
      if (i.days || expected <= plus(asOf, 7))
        opportunities.push({
          key: "invoice/" + i.id,
          trigger: "invoice",
          title: i.platform + " · " + i.invoice,
          platform: i.platform,
          impact: i.balance,
          due: i.due,
          refs: i.ids,
          route: "/finance",
          formula: "Invoice less linked credits and payments",
          recommendation: "Confirm the expected payment date",
          priority: i.days ? 0 : 1,
        });
      return {
        id: i.id,
        invoice: i.invoice,
        platform: i.platform,
        amount: i.balance,
        due: i.due,
        expected,
        late: expected < asOf,
        delay,
        sample: sample.map((x) => x.id),
        refs: i.ids,
      };
    })
    .sort((a, b) => a.expected.localeCompare(b.expected));
  const supply = inventory(d, true);
  const demand = supply.forecasts.map((x) => {
    const stockout = x.rate && x.rate > 0 ? plus(asOf, Math.floor(x.available / x.rate)) : null;
    const refs = [
      ...d.poRecords.filter((p) => p.internalSku.toUpperCase() === x.sku).map((p) => p.id),
      ...d.supplyEvents
        .filter(
          (e) =>
            ("sku" in e.payload.input && e.payload.input.sku === x.sku) ||
            e.payload.changes.some((c) =>
              supply.batches.some((b) => b.sku === x.sku && b.id === c.after.lot),
            ),
        )
        .map((e) => e.id),
      ...supply.batches.filter((b) => b.sku === x.sku).map((b) => b.id),
    ];
    if (x.suggested || (stockout && stockout <= plus(asOf, 7)))
      opportunities.push({
        key: "stock/" + x.sku,
        trigger: "stock",
        title: x.sku + " · " + x.available + " available",
        impact: x.lost,
        due: stockout ?? undefined,
        refs,
        route: "/supply",
        formula: "ATP divided by adjusted 28-day daily demand. Exposure at MRP.",
        recommendation: x.suggested
          ? "Review replenishment of " + x.suggested + " units"
          : "Check supplier lead time and coverage",
      });
    return { ...x, stockout, refs };
  });
  const expiry = supply.batches.filter((x) => x.atRisk && x.atRisk > 0);
  for (const x of expiry)
    opportunities.push({
      key: "expiry/" + x.id,
      trigger: "expiry",
      title: x.sku + " / " + x.batch + " · " + x.atRisk + " units at risk",
      impact: x.loss,
      due: x.expiry,
      refs: [...new Set([x.id, ...(demand.find((v) => v.sku === x.sku)?.refs ?? [])])],
      route: "/supply",
      formula: "Estimated unsold units at expiry × SKU cost",
      recommendation: x.action,
    });
  const pnl = margins(d.financeEvents, d.marginEvents, month);
  const previous = plus(month + "-01", -1).slice(0, 7),
    prior = pnl.trends.find((x) => x.month === previous)?.total;
  const drivers =
    pnl.total && prior
      ? ["revenue", ...pnl.costs]
          .map((k) => {
            const a = pnl.total![k as keyof typeof prior] as number,
              b = prior[k as keyof typeof prior] as number;
            return { name: k, impact: safe(k === "revenue" ? a - b : b - a) };
          })
          .sort((a, b) => a.impact - b.impact)
      : [];
  const marginRefs = [
    ...pnl.evidence.map((e) => e.id),
    ...(drivers.length
      ? margins(d.financeEvents, d.marginEvents, previous).evidence.map((e) => e.id)
      : []),
  ];
  const drop = prior && pnl.total ? safe(prior.contribution - pnl.total.contribution) : null;
  if (
    drop != null &&
    (drop > 0 ||
      (prior?.marginPct != null &&
        pnl.total?.marginPct != null &&
        prior.marginPct > pnl.total.marginPct))
  )
    opportunities.push({
      key: "margin/" + month,
      trigger: "margin",
      title: "Margin deterioration · " + month,
      impact: Math.max(0, drop),
      refs: marginRefs,
      route: "/margins",
      formula: "Prior month versus current contribution and margin rate",
      recommendation: "Review " + (drivers[0]?.name || "expense") + " and sales mix",
    });
  const losses = (pnl.total ? (pnl.groups.sku ?? []) : [])
    .filter((x) => x.contribution < 0)
    .sort((x, y) => x.contribution - y.contribution);
  for (const x of losses)
    opportunities.push({
      key: "loss/" + month + "/" + x.label,
      trigger: "margin",
      title: x.label + " · negative contribution",
      impact: -x.contribution,
      refs: pnl.rows.filter((r) => r.dims.sku === x.label).flatMap((r) => r.trace.map((v) => v.id)),
      route: "/margins",
      formula: "Revenue excluding GST less allocated costs",
      recommendation: "Review selling price and direct costs",
    });
  return {
    month,
    asOf,
    claims,
    deductions,
    cash,
    demand,
    expiry,
    opportunities: opportunities.sort(
      (a, b) => (a.priority ?? 1) - (b.priority ?? 1) || (b.impact ?? 0) - (a.impact ?? 0),
    ),
    margin: {
      current: pnl.total,
      previous: prior,
      previousMonth: previous,
      drivers,
      refs: [...new Set(marginRefs)],
      drop,
      losses,
      issues: pnl.issues,
    },
    ledger: book.ledger
      .map((x) => ({
        ...x,
        refs: entries
          .filter((c) => c.payload.platform === x.platform && c.payload.invoice)
          .map((c) => c.id),
      }))
      .sort((a, b) => b.closing - a.closing),
  };
}
export function answer(s: ReturnType<typeof signals>, question: string) {
  const q = question.toLowerCase(),
    m = s.margin;
  let summary = "",
    formula = "",
    records: unknown[] = [],
    route = "/actions";
  if (/margin|profit.*(fall|decreas|declin|drop)/.test(q)) {
    route = "/margins";
    formula =
      "Change in contribution = change in net-of-GST sales minus each change in costs. Margin rate = contribution / sales.";
    summary =
      m.drop == null
        ? "Both " + s.month + " and " + m.previousMonth + " need complete monthly records."
        : (m.drop > 0
            ? "Contribution fell by "
            : m.drop < 0
              ? "Contribution increased by "
              : "No change in contribution · ") +
          inr(Math.abs(m.drop)) +
          ". Margin rate " +
          (m.previous?.marginPct ?? "unknown") +
          " → " +
          (m.current?.marginPct ?? "unknown") +
          "%. " +
          (m.drivers[0]?.impact < 0
            ? "Largest negative driver · " + m.drivers[0].name + " " + inr(m.drivers[0].impact)
            : "No negative driver.");
    records = [m];
  } else if (/owes?|receivabl|outstanding|unpaid/.test(q)) {
    route = "/finance";
    formula =
      "Open invoices and notes less linked payments, credits and offsets, grouped by marketplace.";
    const top = s.ledger[0];
    summary =
      top?.closing > 0
        ? top.platform + " has the largest open balance at " + inr(top.closing) + "."
        : "No open invoice balance recorded.";
    records = s.ledger;
  } else if (/deduct|abnormal|anomal/.test(q)) {
    route = "/reconciliation";
    formula =
      "Gross active discrepancy amount grouped by recorded issue for " +
      s.month +
      ". Anomaly threshold = median + max(median, 3 × 1.4826 × median absolute deviation), five or more earlier records.";
    const groups = new Map<string, number>();
    for (const x of s.deductions)
      groups.set(x.category, safe((groups.get(x.category) ?? 0) + x.amount));
    const top = [...groups].sort((a, b) => b[1] - a[1])[0];
    summary = top
      ? "Largest recorded deduction category · " +
        top[0] +
        " " +
        inr(top[1]) +
        " across the selected month. " +
        s.deductions.filter((x) => x.abnormal).length +
        " flagged for review."
      : "No deductions recorded for " + s.month + ".";
    records = s.deductions;
  } else if (/claim|recovery|dispute/.test(q)) {
    route = "/claims";
    formula =
      "Outstanding = claim − recovery − write-off. Ordered by remaining SLA hours, then largest balance. Probability estimates any verified recovery within 90 days from at least five mature comparable records.";
    const urgent = s.claims.filter((x) => x.hours <= 48);
    summary =
      urgent.length +
      " claims due or overdue within 48 hours · " +
      inr(total(urgent.map((x) => x.amount))) +
      " open.";
    records = s.claims;
  } else if (/replenish|stockout|inventory|demand|expir/.test(q)) {
    route = "/supply";
    formula =
      "28-day demand adjusted by planning multipliers. Stockout = available units / daily demand. Expiry exposure uses earliest expiry first.";
    const targets = s.demand.filter(
      (x) => x.suggested || (x.stockout && x.stockout <= plus(s.asOf, 7)),
    );
    summary =
      targets.length +
      " SKUs need a stock review. " +
      s.expiry.length +
      " lots have expiry exposure.";
    records = [...targets, ...s.expiry];
  } else if (/losing|loss|unprofitable|products|skus/.test(q)) {
    route = "/margins";
    formula =
      "Sales excluding GST less product cost and allocated expenses by SKU for " + s.month + ".";
    summary = !m.current
      ? "Complete the month's profitability inputs first."
      : m.losses.length
        ? m.losses.length +
          " loss-making SKUs. Largest loss · " +
          m.losses[0].label +
          " " +
          inr(-m.losses[0].contribution)
        : "No negative SKU contributions found.";
    records = [{ losses: m.losses, refs: m.refs, issues: m.issues }];
  } else if (/cash|settle|delay/.test(q)) {
    route = "/finance";
    formula =
      "Invoice due date plus marketplace median payment delay for at least three fully cash-settled invoices. Otherwise use due date. Excludes overdue forecasts from projected inflow.";
    summary =
      inr(
        total(s.cash.filter((x) => !x.late && x.expected <= plus(s.asOf, 30)).map((x) => x.amount)),
      ) +
      " projected in the next 30 days. " +
      s.cash.filter((x) => x.late).length +
      " past forecast.";
    records = s.cash;
  } else {
    summary =
      "Choose a question about margins, claims, receivables, deductions, product losses, inventory or cash flow.";
    formula = "No calculation performed.";
  }
  return { summary, formula, records, route, asOf: s.asOf, month: s.month };
}

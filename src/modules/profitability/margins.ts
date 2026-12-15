import { createHash } from "node:crypto";
import { z } from "zod";
import { paisa, safe } from "../../common/finance";
import { active, check, norm, type BookEvent } from "../tax/finance";

export const dimensions = [
  "sku",
  "platform",
  "city",
  "warehouse",
  "store",
  "category",
  "brand",
  "campaign",
  "month",
  "quarter",
] as const;
const scope = ["all", "invoice", ...dimensions.slice(0, 8)] as const;
export const costs = [
  "product",
  "packaging",
  "freight",
  "warehouseCost",
  "commission",
  "promotion",
  "returns",
  "damage",
  "expiry",
  "advertising",
  "overhead",
] as const;
type Cost = (typeof costs)[number];
const text = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^|\x00-\x1f]+$/);
const tag = text.transform(norm);
const money = z
  .string()
  .regex(/^\d{1,10}(\.\d{1,2})?$/)
  .transform(paisa);
const positive = money.refine((v) => v > 0);
const units = z.number().int().positive().max(10000000);
export const month = z.string().regex(/^20\d\d-(0[1-9]|1[012])$/);
const item = z
  .object({
    sku: tag,
    units,
    amount: positive,
    city: tag,
    warehouse: tag,
    store: tag,
    category: tag,
    brand: tag,
    campaign: tag,
  })
  .strict();
const rule = {
  category: z.enum([
    "freight",
    "warehouseCost",
    "commission",
    "promotion",
    "returns",
    "damage",
    "expiry",
    "advertising",
    "overhead",
  ]),
  basis: z.enum(["revenue", "units", "equal"]),
  scope: z.enum(scope),
  value: z.string().trim().max(120),
};
const budgetFields = Object.fromEntries(costs.map((k) => [k, money])) as Record<Cost, typeof money>;
export const command = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("split"),
      sale: text,
      items: z.array(item).min(1).max(100),
      evidence: text,
    })
    .strict(),
  z
    .object({
      kind: z.literal("rate"),
      from: z.string().date(),
      sku: tag,
      product: positive,
      packaging: money,
      evidence: text,
    })
    .strict(),
  z
    .object({ kind: z.literal("expense"), month, ...rule, amount: positive, evidence: tag })
    .strict(),
  z.object({ kind: z.literal("fee"), fee: text, ...rule }).strict(),
  z
    .object({ kind: z.literal("budget"), month, revenue: money, ...budgetFields, evidence: text })
    .strict(),
  z.object({ kind: z.literal("void"), target: text, evidence: text }).strict(),
  z
    .object({ kind: z.literal("review"), month, evidence: text, digest: z.string().length(64) })
    .strict(),
]);
type Input = z.infer<typeof command>;
export type MarginEvent = {
  id: string;
  organizationId: string;
  sequence: number;
  actor: string;
  authorId: string;
  createdAt: string;
  financeRevision: number;
  payload: Input;
};
type Of<K extends Input["kind"]> = Extract<Input, { kind: K }>;
const sum = (a: number[]) => a.reduce((s, v) => safe(s + v), 0);
const net = (e: BookEvent) => e.payload.amount - e.payload.igst - e.payload.cgst - e.payload.sgst;
const period = (e: BookEvent) => e.payload.date.slice(0, 7);
const relevant = (books: BookEvent[]) =>
  active(books).filter((e) => ["SALE", "CREDIT", "DEBIT", "FEE"].includes(e.payload.kind));
function live(history: MarginEvent[]) {
  const voided = new Set(
    history.flatMap((e) => (e.payload.kind === "void" ? [e.payload.target] : [])),
  );
  return history.filter((e) => !voided.has(e.id) && e.payload.kind !== "void");
}
export function validate(p: Input, history: MarginEvent[], books: BookEvent[], user: string) {
  const docs = relevant(books),
    events = live(history),
    rows = events.map((e) => e.payload);
  if (p.kind === "split") {
    const sale = docs.find((e) => e.id === p.sale && e.payload.kind === "SALE");
    check(
      sale && sum(p.items.map((i) => i.amount)) === net(sale),
      "Items must equal the active invoice excluding GST",
    );
    check(
      !rows.some((x) => x.kind === "split" && x.sale === p.sale),
      "Void the previous split first",
    );
  }
  if (p.kind === "rate")
    check(
      !rows.some((x) => x.kind === "rate" && x.from === p.from && x.sku === p.sku),
      "Duplicate effective rate",
    );
  if (p.kind === "fee" || p.kind === "expense") {
    check(p.scope === "all" ? !p.value : !!p.value, "Supply a scope value only for targeted costs");
    if (p.scope === "invoice")
      check(
        docs.some((e) => e.id === p.value && e.payload.kind === "SALE"),
        "Choose a live invoice ID",
      );
    if (p.kind === "expense") {
      check(
        !rows.some((x) => x.kind === "expense" && x.evidence === p.evidence),
        "Duplicate expense reference",
      );
      check(
        !docs.some((e) => e.payload.kind === "FEE" && norm(e.payload.ref) === p.evidence),
        "Classify the booked fee instead",
      );
    } else {
      const fee = docs.find((e) => e.id === p.fee && e.payload.kind === "FEE");
      check(
        fee && !rows.some((x) => x.kind === "fee" && x.fee === p.fee),
        "Unknown or already mapped fee",
      );
      check(
        !rows.some((x) => x.kind === "expense" && x.evidence === norm(fee.payload.ref)),
        "Void duplicate external expense first",
      );
    }
  }
  if (p.kind === "budget")
    check(
      !rows.some((x) => x.kind === "budget" && x.month === p.month),
      "Void prior budget before replacing",
    );
  if (p.kind === "void")
    check(
      events.some((e) => e.id === p.target && e.payload.kind !== "review"),
      "Choose an active input",
    );
  if (p.kind === "review") {
    const report = calculate(books, history, p.month);
    check(
      !report.issues.length && report.rows.length && report.digest === p.digest && !report.review,
      "Complete inputs and reload before sign-off",
    );
    check(
      !report.contributors.includes(user),
      "A different user must review the supporting entries",
    );
  }
}
// Largest remainders, stable input order for equal fractions.
export function allocate(amount: number, weights: number[]) {
  const denominator = BigInt(sum(weights));
  check(denominator > 0n && weights.every((v) => v >= 0), "Missing allocation base");
  const parts = weights.map((w, i) => {
    const n = BigInt(Math.abs(amount)) * BigInt(w);
    return { i, v: Number(n / denominator), r: n % denominator };
  });
  let extra = Math.abs(amount) - sum(parts.map((x) => x.v));
  for (const x of [...parts].sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1))) {
    if (extra-- <= 0) break;
    x.v++;
  }
  return parts.map((x) => (amount < 0 ? -x.v : x.v));
}
type Figures = Record<Cost, number> & { revenue: number };
const blank = (): Figures =>
  Object.fromEntries(["revenue", ...costs].map((k) => [k, 0])) as Figures;
export function waterfall(f: Figures) {
  const {
    revenue,
    product,
    packaging,
    freight,
    warehouseCost,
    commission,
    promotion,
    returns,
    damage,
    expiry,
    advertising,
    overhead,
  } = f;
  const realization = safe(revenue - sum([promotion, returns, commission]));
  const gross = safe(realization - product);
  const cm1 = safe(gross - packaging - freight);
  const cm2 = safe(cm1 - warehouseCost - damage - expiry);
  const cm3 = safe(cm2 - advertising);
  const contribution = safe(cm3 - overhead);
  return {
    ...f,
    realization,
    gross,
    cm1,
    cm2,
    cm3,
    contribution,
    marginPct: revenue > 0 ? Number(((contribution * 100) / revenue).toFixed(2)) : null,
    grossPct: realization > 0 ? Number(((gross * 100) / realization).toFixed(2)) : null,
    breakEvenAcos:
      revenue > 0 && contribution + advertising >= 0
        ? Number((((contribution + advertising) * 100) / revenue).toFixed(2))
        : null,
  };
}
type Line = {
  dims: Record<(typeof dimensions)[number], string>;
  invoice: string;
  sale: string;
  units: number;
  figures: Figures;
  trace: { id: string; role: string; amount: number; weight?: number; base?: number }[];
};
function aggregate(rows: Line[]) {
  const f = blank();
  for (const row of rows)
    for (const k of Object.keys(f) as (keyof Figures)[]) f[k] = safe(f[k] + row.figures[k]);
  return waterfall(f);
}
function groups(rows: Line[], dimension: (typeof dimensions)[number]) {
  const map = new Map<string, Line[]>();
  for (const r of rows) {
    const label = r.dims[dimension],
      bucket = map.get(label) ?? [];
    bucket.push(r);
    map.set(label, bucket);
  }
  return Array.from(map, ([label, items]) => ({ label, ...aggregate(items) })).sort(
    (a, b) => a.contribution - b.contribution,
  );
}
function calculate(books: BookEvent[], history: MarginEvent[], m: string) {
  const docs = relevant(books),
    inputs = live(history),
    issues: string[] = [],
    rows: Line[] = [];
  const used = new Map<string, MarginEvent | BookEvent>();
  function use(e: MarginEvent | BookEvent) {
    used.set(e.id, e);
  }
  const splits = new Map<string, { id: string; items: Of<"split">["items"] }>();
  const rates = new Map<string, { id: string; rate: Of<"rate"> }[]>();
  const rules: { id: string; p: Of<"expense"> | Of<"fee">; amount: number; fee?: BookEvent }[] = [];
  let budget: ReturnType<typeof waterfall> | null = null;
  for (const e of inputs) {
    const p = e.payload;
    if (p.kind === "split") splits.set(p.sale, { id: e.id, items: p.items });
    if (p.kind === "rate") {
      const list = rates.get(p.sku) ?? [];
      list.push({ id: e.id, rate: p });
      rates.set(p.sku, list);
    }
    if (p.kind === "expense" && p.month === m) {
      use(e);
      rules.push({ id: e.id, p, amount: p.amount });
    }
    if (p.kind === "budget" && p.month === m) {
      use(e);
      const f = blank();
      for (const k of Object.keys(f) as (keyof Figures)[]) f[k] = p[k];
      budget = waterfall(f);
    }
  }
  const byId = new Map([...inputs, ...docs].map((e) => [e.id, e]));
  for (const list of rates.values()) list.sort((a, b) => b.rate.from.localeCompare(a.rate.from));
  for (const doc of docs.filter((e) => period(e) === m)) {
    const r = doc.payload;
    use(doc);
    if (r.kind === "FEE") {
      const mapped = inputs.find((e) => e.payload.kind === "fee" && e.payload.fee === doc.id);
      if (!mapped || mapped.payload.kind !== "fee") {
        issues.push("Classify fee " + r.ref + " · " + r.platform);
        continue;
      }
      use(mapped);
      rules.push({ id: mapped.id, p: mapped.payload, amount: net(doc), fee: doc });
      continue;
    }
    const sale =
      r.kind === "SALE"
        ? doc
        : docs.find((e) => e.payload.kind === "SALE" && r.links.includes(e.id));
    const split = sale && splits.get(sale.id);
    if (!sale || !split) {
      issues.push("Missing invoice detail · " + r.platform + " / " + r.invoice);
      continue;
    }
    use(sale);
    use(byId.get(split.id)!);
    const amounts = allocate(
      r.kind === "CREDIT" ? -net(doc) : net(doc),
      split.items.map((i) => i.amount),
    );
    split.items.forEach((item, i) => {
      const { amount, units, ...labels } = item;
      const figures = blank(),
        sold = r.kind === "SALE" ? units : 0;
      figures.revenue = amounts[i];
      const trace: Line["trace"] = [
        { id: doc.id, role: r.kind, amount: amounts[i], weight: amount, base: net(sale) },
        { id: split.id, role: "invoice split", amount },
      ];
      if (sold) {
        const rate = rates.get(item.sku)?.find((x) => x.rate.from <= r.date);
        if (!rate) issues.push("Missing cost · " + item.sku + " on " + r.date);
        else {
          use(byId.get(rate.id)!);
          for (const k of ["product", "packaging"] as const) {
            figures[k] = safe(rate.rate[k] * sold);
            trace.push({ id: rate.id, role: k, amount: figures[k], weight: sold });
          }
        }
      }
      rows.push({
        dims: {
          ...labels,
          platform: r.platform,
          month: m,
          quarter: m.slice(0, 4) + " Q" + Math.ceil(+m.slice(-2) / 3),
        },
        invoice: r.invoice,
        sale: sale.id,
        units: sold,
        figures,
        trace,
      });
    });
  }
  for (const { id, p, amount, fee } of rules) {
    const targets = rows.filter(
      (x) =>
        x.units > 0 &&
        (!fee ||
          (x.dims.platform === fee.payload.platform &&
            byId.get(x.sale)?.payload.kind === "SALE" &&
            (byId.get(x.sale) as BookEvent).payload.gstin === fee.payload.gstin)) &&
        (p.scope === "all" ||
          (p.scope === "invoice"
            ? x.sale === p.value
            : x.dims[p.scope as keyof Line["dims"]] === norm(p.value))),
    );
    if (!targets.length && amount === 0) continue;
    if (!targets.length) {
      issues.push(
        "Unallocated " + p.category + " · " + (fee?.payload.ref ?? (p as Of<"expense">).evidence),
      );
      continue;
    }
    const weights = targets.map((x) =>
      p.basis === "revenue" ? x.figures.revenue : p.basis === "units" ? x.units : 1,
    );
    const shares = allocate(amount, weights),
      base = sum(weights);
    targets.forEach((row, i) => {
      row.figures[p.category] = safe(row.figures[p.category] + shares[i]);
      row.trace.push({ id, role: p.category, amount: shares[i], weight: weights[i], base });
      if (fee) row.trace.push({ id: fee.id, role: "Fee source", amount, base });
    });
  }
  const digest = createHash("sha256")
    .update(JSON.stringify(["margins-v1", m, [...used.keys()].sort(), rows]))
    .digest("hex");
  const review = !issues.length
    ? inputs.find(
        (e) => e.payload.kind === "review" && e.payload.month === m && e.payload.digest === digest,
      )
    : undefined;
  const total = issues.length || !rows.length ? null : aggregate(rows);
  const variance =
    budget && total
      ? ["revenue", ...costs]
          .map((k) => {
            const field = k as keyof Figures;
            return {
              field,
              impact:
                field === "revenue" ? total[field] - budget![field] : budget![field] - total[field],
            };
          })
          .sort((a, b) => a.impact - b.impact)
      : [];
  const gap = total && budget ? safe(total.contribution - budget.contribution) : null;
  const summary = !total
    ? issues.length
      ? "Inputs incomplete. Resolve exceptions before relying on profit."
      : "No sales activity."
    : (total.contribution < 0 ? "Loss" : "Contribution") +
      " of INR " +
      (Math.abs(total.contribution) / 100).toFixed(2) +
      (gap === null
        ? ". No budget supplied."
        : ". " +
          (Math.abs(gap) / 100).toFixed(2) +
          " INR " +
          (gap < 0 ? "below" : gap === 0 ? "in line with" : "above") +
          " plan.") +
      (variance[0]?.impact < 0 ? " Largest drag from " + variance[0].field + "." : "");
  return {
    month: m,
    total,
    budget,
    gap,
    variance,
    summary,
    digest,
    review,
    issues: [...new Set(issues)],
    rows,
    contributors: [...new Set([...used.values()].map((e) => e.authorId))],
    evidence: [...used.values()],
  };
}
export function report(books: BookEvent[], history: MarginEvent[], m: string) {
  const docs = relevant(books),
    inputs = live(history);
  const months = new Set([
    m,
    ...docs.map(period),
    ...inputs.flatMap((e) => ("month" in e.payload ? [e.payload.month] : [])),
  ]);
  const results = [...months].sort().map((k) => calculate(books, history, k));
  const selected = results.find((x) => x.month === m)!;
  const trends = results.map(({ month, total, budget, gap, review, issues }) => ({
    month,
    total,
    budget,
    gap,
    reviewed: !!review,
    exceptions: issues.length,
  }));
  const quarters = [
    ...new Set(trends.map((x) => x.month.slice(0, 4) + " Q" + Math.ceil(+x.month.slice(-2) / 3))),
  ].map((label) => {
    const slice = results.filter(
      (x) => x.month.slice(0, 4) + " Q" + Math.ceil(+x.month.slice(-2) / 3) === label,
    );
    const rows = slice.flatMap((x) => x.rows);
    return {
      label,
      months: slice.map((x) => x.month),
      groups:
        rows.length && !slice.some((x) => x.issues.length)
          ? Object.fromEntries(dimensions.map((k) => [k, groups(rows, k)]))
          : {},
      total: rows.length && !slice.some((x) => x.issues.length) ? aggregate(rows) : null,
    };
  });
  return {
    ...selected,
    revision: history.length,
    financeRevision: books.length,
    dimensions,
    costs,
    groups: selected.total
      ? Object.fromEntries(dimensions.map((k) => [k, groups(selected.rows, k)]))
      : {},
    trends,
    quarters,
    history,
    documents: docs.map((e) => ({
      id: e.id,
      kind: e.payload.kind,
      date: e.payload.date,
      invoice: e.payload.invoice,
      platform: e.payload.platform,
      gstin: e.payload.gstin,
      ref: e.payload.ref,
      amount: net(e),
      mapped: inputs.some(
        (x) =>
          (x.payload.kind === "split" && x.payload.sale === e.id) ||
          (x.payload.kind === "fee" && x.payload.fee === e.id),
      ),
    })),
  };
}

const pct = z
  .string()
  .regex(/^\d{1,3}(\.\d{1,2})?$/)
  .transform(paisa)
  .refine((n) => n <= 10000);
const scenario = z
  .object({
    sku: text,
    platform: text,
    units,
    price: positive,
    discount: pct,
    trade: pct,
    product: positive,
    packaging: money,
    fulfilment: money,
    advertising: money,
    fixed: money,
  })
  .strict();
export const scenarios = z.object({ base: scenario, best: scenario, worst: scenario }).strict();
export function simulate(x: z.infer<typeof scenario>) {
  const rate = (amount: number, bps: number) =>
    safe(Number((BigInt(amount) * BigInt(bps) + 5000n) / 10000n));
  const f = blank();
  f.revenue = safe(x.price * x.units);
  f.promotion = rate(f.revenue, x.discount);
  f.commission = rate(f.revenue - f.promotion, x.trade);
  f.product = safe(x.product * x.units);
  f.packaging = safe(x.packaging * x.units);
  f.freight = safe(x.fulfilment * x.units);
  f.advertising = x.advertising;
  f.overhead = x.fixed;
  const total = waterfall(f);
  const target = sum([f.product, f.packaging, f.freight, f.advertising, f.overhead]);
  function viable(price: number) {
    const revenue = safe(price * x.units),
      after = revenue - rate(revenue, x.discount);
    return after - rate(after, x.trade) >= target;
  }
  let lo = 0,
    hi = Math.min(999999999999, Math.floor(Number.MAX_SAFE_INTEGER / x.units));
  if (!viable(hi)) return { ...total, breakEvenPrice: null };
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (viable(mid)) hi = mid;
    else lo = mid + 1;
  }
  return { ...total, breakEvenPrice: lo };
}

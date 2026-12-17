import { balance, paisa, safe } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import type { DatabaseSchema } from "../../database/database.types";
import { scheduledInvoices } from "../tax/finance";
import { investigate, effectiveCard, feeTerm } from "./investigate";
import { charges, policies, selectPolicy, Doc, Sources } from "./intelligence";

const hash = (x: unknown) => sha256Hex(JSON.stringify(x));
const sum = (xs: number[]) => xs.reduce((a, b) => safe(a + b), 0);
const period = (timestamp: string) =>
  new Date(Date.parse(timestamp) + 19800000).toISOString().slice(0, 7);
const norm = (s: string) => s.trim().toUpperCase();
const money = (n: number) => "₹" + (n / 100).toFixed(2);
type Data = Sources & Pick<DatabaseSchema, "investigations" | "financeEvents" | "supplyEvents">;
type Evidence = {
  id: string;
  kind: string;
  ref: string;
  date: string;
  amount?: number;
  qty?: number;
  batch?: string;
  estimatedDate?: boolean;
};
type Context = {
  version?: string;
  platform: string;
  po: string;
  sku: string;
  docs: Evidence[];
  claims: string[];
};
type Signal = Context & {
  key: string;
  fingerprint: string;
  rule: string;
  reason: string;
  action: string;
  risk: number;
  estimate: number;
};
export type Decision = {
  key: string;
  fingerprint: string;
  status: "Investigating" | "Cleared" | "Confirmed" | "Open";
  note: string;
  owner: string;
};
function collect<T>(items: T[], key: (item: T) => string) {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(item);
  }
  return map;
}
function evidence({
  id,
  kind,
  ref,
  date,
  amount,
  qty,
  batch,
  estimatedDate,
  gross,
}: Doc): Evidence {
  return { id, kind, ref, date, amount: amount ?? gross, qty, batch, estimatedDate };
}
const median = (xs: number[]) => {
  xs.sort((a, b) => a - b);
  const i = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[i] : (xs[i - 1] + xs[i]) / 2;
};

export function assess(s: Data, day: string, decisions: Decision[] = []) {
  const groups = investigate(s, s.investigations, day);
  const approved = policies(s.investigations).filter((x) => x.decision === "approve");
  const signals: Signal[] = [];
  const platforms = new Set<string>();
  function flag(
    context: Context,
    rule: string,
    anchor: string,
    risk: number,
    reason: string,
    action: string,
    estimate = 0,
  ) {
    const { platform, po, sku, docs, claims } = context;
    platforms.add(platform);
    const key = hash([platform, po, sku, rule, anchor]);
    const sorted = [...docs].sort(
      (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
    );
    signals.push({
      platform,
      po,
      sku,
      claims,
      docs: sorted,
      key,
      rule,
      reason,
      action,
      risk,
      estimate,
      fingerprint: hash([key, context.version, sorted, claims, reason, estimate]),
    });
  }
  const previews: {
    platform: string;
    po: string;
    sku: string;
    gross: number;
    fees: number | null;
    issues: string[];
    terms: string[];
  }[] = [];
  const orders = new Map(s.poRecords.map((o) => [o.id, o]));
  const notes = new Map(s.debitNotes.map((o) => [o.id, o]));
  const rows = new Map(s.reconciliations.filter((x) => !x.inactive).map((x) => [x.id, x]));
  const all = new Map<string, Doc>();
  const contexts = new Map<string, Context>();
  const observations: { context: Context; rate: number; kind: string }[] = [];
  for (const g of groups) {
    const { platform, po, sku, category } = g;
    platforms.add(platform.toUpperCase());
    const ctx = {
      platform: norm(platform),
      po,
      sku,
      version: g.fingerprint,
      docs: g.docs.map(evidence),
      claims: g.cases.map((x) => x.id).sort(),
    };
    for (const d of g.docs) {
      if (all.has(d.id)) continue;
      all.set(d.id, d);
      contexts.set(d.id, ctx);
      const o = orders.get(d.id);
      if (d.kind !== "PO" || !o || o.status !== "OPEN") continue;
      const gross = d.amount!,
        issues: string[] = [],
        terms: string[] = [];
      const policy = selectPolicy(approved, { ...d, sku, date: day }, category)?.payload.policy;
      const card = effectiveCard(s, platform, sku, category, day);
      let fees = 0;
      for (const charge of charges) {
        const term = feeTerm(policy, card, charge, gross);
        if (!term) continue;
        const fee = term.calculate(d.qty);
        fees = safe(fees + fee);
        terms.push(
          charge +
            " " +
            money(fee) +
            " · " +
            (term.r?.clause || "Rate card " + card?.categoryOrSku),
        );
      }
      if (!terms.length) issues.push("No priced terms for this order");
      if (!gross || o.poQty <= 0) issues.push("Missing order value or quantity");
      if (o.expiryDaysLeft <= 0) issues.push("Verify shelf life");
      if (card && card.creditDays !== o.creditDays)
        issues.push("PO credit period differs from rate card");
      if (fees > gross) issues.push("Fees exceed gross");
      previews.push({ platform, po, sku, gross, fees: terms.length ? fees : null, issues, terms });
      if (issues.length)
        flag(
          ctx,
          "Dispatch review",
          d.id,
          60,
          issues.join(" · "),
          "Verify terms and stock before releasing this order.",
        );
    }

    for (const control of ["debit", "delay"] as const) {
      const issues = g.checks.filter((c) => c.flag && c.control === control);
      if (!issues.length) continue;
      const display = control === "delay" ? (n: number) => n + " days" : money;
      flag(
        ctx,
        control === "delay" ? "Contract delay" : "Excess debit",
        g.key,
        75,
        issues
          .map(
            (c) =>
              c.label +
              " · " +
              display(c.actual) +
              " vs " +
              display(c.expected) +
              (c.source ? " · " + c.source : ""),
          )
          .join(" / "),
        control === "delay"
          ? "Check agreed credit days against cumulative settlement coverage."
          : "Verify debit notes against the original invoice.",
      );
    }
    const excess = g.checks.filter((c) => c.flag && c.control === "fee");
    if (excess.length)
      flag(
        ctx,
        "Contract overcharge",
        g.key,
        85,
        excess
          .map(
            (c) =>
              c.label +
              " · " +
              money(c.actual) +
              " vs " +
              money(c.expected) +
              " · " +
              c.clause +
              " (" +
              c.source +
              ")",
          )
          .join(" / "),
        "Check the signed clause and dispute any unsupported excess.",
        sum(excess.map((c) => c.actual - c.expected)),
      );
    const unknown = g.warnings.filter((x) => x.startsWith("Unexplained "));
    if (unknown.length)
      flag(
        ctx,
        "Unverified charge",
        g.key,
        70,
        unknown.join(" · "),
        "Request authorization or add the missing commercial rule.",
      );
    const settlements = g.docs.filter((x) => x.kind === "Settlement" && x.gross);
    const gross = sum(settlements.map((x) => x.gross!));
    if (gross && settlements.every((x) => x.amount !== undefined))
      observations.push({
        context: ctx,
        kind: "Unusual deduction",
        rate: (gross - sum(settlements.map((x) => x.amount!))) / gross,
      });
    const ordered = sum(g.docs.filter((x) => x.kind === "PO").map((x) => x.qty || 0));
    if (ordered)
      observations.push({
        context: ctx,
        kind: "Return spike",
        rate:
          sum(g.docs.filter((x) => notes.get(x.id)?.reason === "RTV").map((x) => x.qty || 0)) /
          ordered,
      });
    for (const id of ctx.claims) {
      const entries = rows.get(id)?.allocationLedger || [];
      const byId = new Map(entries.map((x) => [x.id, x]));
      for (const e of entries) {
        const orig = e.reverses && byId.get(e.reverses);
        if (!orig || period(orig.recordedAt) === period(e.recordedAt)) continue;
        flag(
          {
            ...ctx,
            docs: [
              ...ctx.docs,
              ...[orig, e].map((x) => ({
                id: x.id,
                kind: x.entryType,
                date: x.recordedAt,
                amount: x.amountPaisa,
                ref: x.referenceNumber,
              })),
            ],
          },
          "Cross-period reversal",
          e.id,
          65,
          "An allocation was reversed in a different reporting month.",
          "Verify both period closes and approval evidence.",
        );
      }
    }
  }
  for (const peers of collect(observations, (x) =>
    hash([x.context.platform, x.context.sku, x.kind]),
  ).values()) {
    if (peers.length < 4) continue;
    const med = median(peers.map((x) => x.rate)),
      mad = median(peers.map((x) => Math.abs(x.rate - med)));
    for (const x of peers)
      if (x.rate > med + Math.max(0.05, 3 * mad))
        flag(
          x.context,
          x.kind,
          x.context.po,
          75,
          (x.rate * 100).toFixed(1) +
            "% vs " +
            (med * 100).toFixed(1) +
            "% median across " +
            peers.length +
            " orders for this SKU. Threshold is median plus the greater of 5 points and 3 median absolute deviations.",
          x.kind === "Return spike"
            ? "Review RTV quantities against order units and return evidence."
            : "Compare gross less payout with itemized deductions.",
        );
  }
  const docs = [...all.values()];
  const financial = docs.filter((d) => ["Invoice", "Credit", "Debit"].includes(d.kind) && d.ref);
  const fiscal = (d: Doc) => Number(d.date.slice(0, 4)) - Number(Number(d.date.slice(5, 7)) < 4);
  for (const matches of collect(financial, (d) =>
    hash([
      d.platform,
      d.kind,
      norm(d.raw?.gstin || ""),
      fiscal(d),
      norm(d.ref),
      d.raw?.lineId?.trim() || [d.po, d.sku],
    ]),
  ).values()) {
    if (matches.length < 2) continue;
    const first = matches[0];
    flag(
      { ...contexts.get(first.id)!, docs: matches.map(evidence) },
      "Repeated " + first.kind.toLowerCase(),
      hash([
        norm(first.ref),
        fiscal(first),
        norm(first.raw?.gstin || ""),
        first.raw?.lineId?.trim(),
      ]),
      90,
      matches.length + " entries share reference " + first.ref + " and line scope.",
      "Verify originals and split lines before posting or paying.",
    );
  }
  const noteKey = (d: Doc) =>
    hash([d.platform, d.po, d.sku, norm((d.kind === "Debit" ? d.ref : d.linked) || "")]);
  const debits = collect(
    financial.filter((d) => d.kind === "Debit"),
    noteKey,
  );
  for (const [k, credits] of collect(
    financial.filter((d) => d.kind === "Credit"),
    noteKey,
  )) {
    const deb = debits.get(k) || [],
      credit = sum(credits.map((x) => x.amount || 0)),
      debit = sum(deb.map((x) => x.amount || 0));
    if (!deb.length || credit > debit)
      flag(
        contexts.get(credits[0].id)!,
        "Credit mismatch",
        k,
        80,
        !deb.length
          ? "No matching debit on this order line."
          : money(credit) + " credits exceed " + money(debit) + " debits.",
        "Confirm the debit reference and credit allocations.",
      );
  }

  const ships = new Map<string, NonNullable<Data["supplyEvents"][number]["payload"]["delivery"]>>();
  for (const e of s.supplyEvents) {
    const d = e.payload.delivery;
    if (d) ships.set(d.asn, d);
  }
  const bins = new Map<
    string,
    { platform: string; warehouse: string; total: number; missing: number; refs: Evidence[] }
  >();
  for (const d of ships.values())
    if (d.state === "Received" && d.accepted) {
      d.picks.forEach((pick, i) => {
        const platform = norm(d.po.platform),
          warehouse = norm(pick.warehouse),
          key = hash([platform, warehouse]);
        const b = bins.get(key) ?? {
          platform,
          warehouse,
          total: 0,
          missing: 0,
          refs: [] as Evidence[],
        };
        b.total += pick.qty;
        const short = Math.max(0, pick.qty - d.accepted![i]);
        b.missing += short;
        if (short)
          b.refs.push({
            id: d.asn + "-" + i,
            kind: "Short units",
            ref: d.asn,
            date: d.grn?.grnDate || d.dispatch,
            qty: short,
          });
        bins.set(key, b);
      });
    }
  const warehouses = [...bins.values()].map(({ refs, ...b }) => {
    const count = new Set(refs.map((x) => x.ref)).size;
    platforms.add(b.platform);
    if (count >= 2)
      flag(
        { platform: b.platform, po: "", sku: "", docs: refs, claims: [] },
        "Repeated shortage",
        b.warehouse,
        85,
        b.warehouse + " · " + b.missing + " short units across " + count + " shipments.",
        "Audit warehouse picks and receiving scans by ASN.",
      );
    return { ...b, count, risk: b.total ? Math.round((100 * b.missing) / b.total) : null };
  });
  const calendar = scheduledInvoices(s.financeEvents, day)
    .filter((x) => x.balance > 0)
    .map((x) => {
      const platform = norm(x.platform),
        late = Math.max(0, (Date.parse(day) - Date.parse(x.due)) / 86400000);
      platforms.add(platform);
      if (late)
        flag(
          {
            platform,
            po: "",
            sku: "",
            docs: [
              { id: x.id, ref: x.invoice, kind: "Invoice due", amount: x.balance, date: x.due },
            ],
            claims: [],
          },
          "Settlement delay",
          x.id,
          late >= 14 ? 85 : 50,
          x.invoice + " · due " + x.due + " · " + money(x.balance) + " outstanding.",
          "Check remittance and escalate overdue invoices.",
        );
      return { ...x, platform, late };
    })
    .sort((a, b) => a.due.localeCompare(b.due));
  const latest = new Map(decisions.map((x) => [x.key, x]));
  const repeated = collect(signals, (x) => hash([x.platform, x.sku, x.rule]));
  const cases = signals
    .map((x) => {
      const last = latest.get(x.key);
      const occurrences = repeated.get(hash([x.platform, x.sku, x.rule]))!.length;
      return {
        ...x,
        occurrences,
        risk: Math.min(100, x.risk + (occurrences > 1 ? 10 : 0)),
        status: last?.fingerprint === x.fingerprint ? last.status : "Open",
        owner: last?.owner,
      };
    })
    .sort((a, b) => b.risk - a.risk);
  const active = cases.filter((x) => x.status !== "Cleared");
  const linked = new Set(active.flatMap((x) => x.claims));
  const markets = [...platforms]
    .map((platform) => {
      const subset = active.filter((x) => x.platform === platform);
      return {
        platform,
        risk: Math.min(100, sum(subset.map((x) => x.risk)) / 5),
        count: subset.length,
      };
    })
    .sort((a, b) => b.risk - a.risk);
  const summary = {
    day,
    health: markets.length ? 100 - Math.round(markets[0].risk) : null,
    count: active.length,
    outstanding: sum([...linked].map((id) => balance(rows.get(id)!).outstandingPaisa)),
    overdue: sum(calendar.filter((x) => x.late).map((x) => x.balance)),
    preventable: sum(active.map((x) => x.estimate)),
  };
  return { summary, markets, warehouses, cases, calendar, previews };
}

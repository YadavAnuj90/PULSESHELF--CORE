import { paisa, safe } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import type { InvestigationEvent as Event } from "../../database/database.types";
import {
  charges,
  Doc,
  documents,
  Draft,
  EventData,
  policies,
  prorate,
  selectPolicy,
  Sources,
  total,
} from "./intelligence";

type Check = {
  label: string;
  expected: number;
  actual: number;
  unit: "paise" | "units" | "days";
  difference: number;
  flag: boolean;
  control?: "fee" | "debit" | "delay";
  formula: string;
  source: string;
  clause: string;
};
export function investigate(s: Sources, events: Event[], today: string, preview?: Draft) {
  const active: Draft[] = policies(events).filter((d) => d.decision === "approve");
  if (preview) active.push(preview);
  const docs = documents(s);
  const links = new Map<string, Extract<EventData, { kind: "match" }>>();
  const reviews = new Map<string, Extract<EventData, { kind: "review" }>>();
  for (const { payload: e } of events) {
    if (e.kind === "source") docs.push(...e.docs);
    if (e.kind === "match") for (const id of e.ids) links.set(id, e);
    if (e.kind === "review") for (const k of e.keys) reviews.set(k, e);
  }
  const key = (platform: string, po: string, sku: string) => JSON.stringify([platform, po, sku]);
  const groups = new Map<string, Doc[]>();
  const put = (k: string, d?: Doc) => {
    if (!groups.has(k)) groups.set(k, []);
    if (d) groups.get(k)!.push(d);
  };
  const banks: Doc[] = [];
  const owners = new Map<string, string>();
  const linked = (d: Doc) => links.get(d.id)?.mode === "link";
  for (const d of docs) {
    const link = links.get(d.id);
    if (d.kind === "Bank" && (!link || link.mode === "reset")) {
      banks.push(d);
      continue;
    }
    const k =
      link?.mode === "unlink" || (!linked(d) && (!d.po || !d.sku))
        ? key(d.platform, "Unmatched", d.id)
        : link?.mode === "link"
          ? key(d.platform, link.po, link.sku)
          : key(d.platform, d.po, d.sku);
    owners.set(d.id, k);
    put(k, d);
  }
  const claims = new Map<string, Sources["reconciliations"]>();
  for (const r of s.reconciliations) {
    if (r.inactive) continue;
    const k = key(r.platform, r.poNumber, r.internalSku);
    put(k);
    if (!claims.has(k)) claims.set(k, []);
    claims.get(k)!.push(r);
  }
  // Collapse connected bank references before summing. A settlement belongs to one component.
  const parent = new Map<string, string>();
  const root = (k: string) => {
    let p = k;
    while (parent.has(p)) p = parent.get(p)!;
    return p;
  };
  const bankKeys = new Map<string, string>();
  for (const b of banks) {
    const keys = [...new Set(b.pos || [])].filter(Boolean).map((po) => key(b.platform, po, ""));
    if (!keys.length) {
      put(key(b.platform, "Unmatched", b.id), b);
      continue;
    }
    for (const k of keys.slice(1))
      if (root(k) !== root(keys[0])) parent.set(root(k), root(keys[0]));
    bankKeys.set(b.id, keys[0]);
  }
  for (const b of banks) if (bankKeys.has(b.id)) put(root(bankKeys.get(b.id)!), b);
  const settlementPools = new Map<string, Doc[]>();
  for (const d of docs)
    if (d.kind === "Settlement") {
      const [platform, po] = JSON.parse(owners.get(d.id)!);
      if (po === "Unmatched") continue;
      const k = root(key(platform, po, ""));
      if (!settlementPools.has(k)) settlementPools.set(k, []);
      settlementPools.get(k)!.push(d);
    }
  const results = [];
  for (const [k, rows] of groups) {
    const [platform, po, sku] = JSON.parse(k) as [string, string, string];
    const by = (kind: Doc["kind"]) => rows.filter((r) => r.kind === kind);
    const inv = by("Invoice"),
      orders = by("PO"),
      grn = by("GRN"),
      payments = by("Settlement"),
      debits = by("Debit"),
      credits = by("Credit"),
      erp = by("ERP"),
      bank = by("Bank");
    const checks: Check[] = [],
      warnings: string[] = [];
    const review = reviews.get(k);
    const cases = (claims.get(k) || []).map((r) => ({
      id: r.id,
      status: r.status,
      issue: r.issueType,
      expected: paisa(r.expectedPayoutInr),
      actual: paisa(r.actualPayoutInr),
      recorded: paisa(r.amountInr),
      batches: r.sourceBatches || [r.batchId],
      history: r.history || [],
      revision: r.revision || 0,
    }));
    const categories = [...new Set(rows.map((r) => r.category).filter(Boolean))];
    if (categories.length > 1) warnings.push("Conflicting categories. Review rule scope.");
    const category = categories.length === 1 ? categories[0]! : "";
    const choose = (d: Doc) => selectPolicy(active, { ...d, sku }, d.category || category);
    const check = (
      label: string,
      expected: number,
      actual: number,
      formula: string,
      unit: Check["unit"] = "paise",
      source = "",
      clause = "",
      tolerance = 0,
      excessOnly = false,
      control?: Check["control"],
    ) => {
      const difference = safe(actual - expected);
      checks.push({
        label,
        expected,
        actual,
        difference,
        unit,
        formula,
        source,
        clause,
        control,
        flag: (excessOnly ? difference : Math.abs(difference)) > tolerance,
      });
    };
    const qty = total(inv, "qty"),
      billed = total(inv, "amount"),
      accepted = total(grn, "qty"),
      gross = total(payments, "gross"),
      paid = total(payments, "amount");
    const invoicePolicy = inv.length ? choose(inv[0]) : undefined;
    if (inv.length && new Set(inv.map((d) => choose(d)?.id)).size > 1)
      warnings.push("Invoices span different agreements. Review price tolerances by invoice.");
    if (!inv.length && payments.length) warnings.push("Settlement has no supporting invoice");
    if (grn.length && !inv.length && !orders.length)
      warnings.push("Receipt has no supporting PO or invoice");
    if (credits.length && !debits.length) warnings.push("Credit has no linked debit");
    if (by("Charges").length && !payments.length)
      warnings.push("Charges have no marketplace settlement");
    const tol = paisa(invoicePolicy?.payload.policy.tolerance || 0);
    if (po === "Unmatched") warnings.push("Manual assignment required");
    if (cases.length && !rows.length)
      warnings.push("Posted case has no exact source group. Inspect its archived batches.");
    if (orders.length && !inv.length) warnings.push("Invoice missing");
    if (inv.length && !orders.length) warnings.push("PO missing");
    if (inv.length && orders.length) {
      const ordered = total(orders, "qty");
      check("PO vs invoice", ordered, qty, "Ordered units vs invoiced units", "units");
      if (ordered)
        check(
          "Invoice price",
          prorate(total(orders, "amount"), qty, ordered),
          billed,
          "PO value × invoiced units ÷ ordered units",
          "paise",
          invoicePolicy?.id,
          "",
          tol,
        );
    }
    if (inv.length && !grn.length) warnings.push("GRN missing");
    if (inv.length && grn.length)
      check("Invoice vs GRN", qty, accepted, "Invoiced units vs accepted units", "units");
    if (grn.length && payments.length && qty)
      check(
        "GRN vs settlement",
        prorate(billed, accepted, qty),
        gross,
        "Invoice value × accepted units ÷ invoiced units vs reported gross",
        "paise",
        invoicePolicy?.id,
        "",
        tol,
      );
    if (inv.length && !payments.length) warnings.push("Settlement missing");
    if (inv.length && debits.length)
      check(
        "Debits above invoice",
        billed,
        total(debits, "amount"),
        "Total invoice value vs debit notes",
        "paise",
        "",
        "",
        0,
        true,
        "debit",
      );
    const refs = new Set<string>();
    for (const d of debits) {
      if (refs.has(d.ref)) warnings.push("Possible duplicate deduction " + d.ref);
      refs.add(d.ref);
    }
    if (debits.length) {
      check(
        "Debit vs credit notes",
        total(debits, "amount"),
        total(credits, "amount"),
        "Debits vs credits in this PO and SKU group",
      );
      if (!credits.length) warnings.push("Missing credit note. Confirm a credit is owed.");
      if (credits.some((c) => c.linked && !refs.has(c.linked)))
        warnings.push("Credit references an unknown debit");
      if (credits.some((c) => !c.linked) && debits.length > 1)
        warnings.push("Credits lack debit references. Review allocation.");
      for (const ref of refs) {
        const linkedCredits = credits.filter((c) => c.linked === ref);
        if (linkedCredits.length)
          check(
            "Credit allocation " + ref,
            total(
              debits.filter((d) => d.ref === ref),
              "amount",
            ),
            total(linkedCredits, "amount"),
            "Matched by debit reference",
          );
      }
    }
    if (erp.length && payments.length)
      check(
        "ERP vs marketplace",
        total(erp, "amount"),
        paid,
        "ERP net receipts vs marketplace net paid",
      );
    else if (erp.length) warnings.push("Marketplace settlement missing");
    if (bank.length) {
      const related = sku ? payments : settlementPools.get(k) || [];
      if (related.length)
        check(
          "Settlement vs bank",
          total(related, "amount"),
          total(bank, "amount"),
          "Net payouts vs bank credits across all connected PO references",
        );
      else warnings.push("Bank credit has no matching settlement");
    }
    for (const d of by("SOR")) {
      check(
        "SOR inventory",
        d.expected!,
        d.qty!,
        "Opening + receipts − sold − returned",
        "units",
        d.id,
      );
      if (d.expected! < 0) warnings.push("Reported sales and returns exceed inventory");
    }
    let cumulative = 0;
    let coverage = 0;
    let paymentIndex = 0;
    const sortedPayments = [...payments].sort((a, b) => a.date.localeCompare(b.date));
    for (const d of [...inv].sort((a, b) => a.date.localeCompare(b.date))) {
      // Uncontracted earlier invoices also consume coverage from split payments.
      cumulative = safe(cumulative + d.amount!);
      while (coverage < cumulative && paymentIndex < sortedPayments.length) {
        coverage = safe(coverage + sortedPayments[paymentIndex++].gross!);
      }
      const p = choose(d);
      if (!p || !d.amount) continue;
      const reached = coverage >= cumulative ? sortedPayments[paymentIndex - 1] : undefined;
      if (reached && reached.date < d.date) {
        warnings.push("Gross coverage predates invoice " + d.ref + ". Verify any advance.");
        continue;
      }
      const days = Math.floor((Date.parse(reached?.date || today) - Date.parse(d.date)) / 86400000);
      check(
        "Settlement delay " + d.ref,
        p.payload.policy.creditDays,
        days,
        "Invoice date to cumulative gross coverage, or review date",
        "days",
        p.id,
        "",
        0,
        true,
        "delay",
      );
    }
    const details = by("Charges");
    const detailedRefs = new Set(details.map((d) => d.ref));
    if (detailedRefs.size < details.length)
      warnings.push("Repeated charge reference. Verify split or duplicate deductions.");
    if (details.length && payments.length && total(details, "gross") !== gross)
      warnings.push("Charge statement gross differs from settlement gross");
    for (const d of details.length ? details : payments) {
      const p = choose(d),
        policy = p?.payload.policy;
      const card = effectiveCard(s, platform, sku, category, d.date);
      if (!policy && !card) warnings.push("No applicable agreement or rate card for " + d.date);
      let fees = 0;
      for (const charge of charges) {
        const actual = d.fees?.[charge];
        if (actual === undefined) continue;
        fees = safe(fees + actual);
        const term = feeTerm(policy, card, charge, d.gross!);
        if (!term) {
          if (actual) warnings.push("Unexplained " + charge + " on " + d.ref);
          continue;
        }
        const { basis, value, r } = term;
        const units = d.qty ?? (payments.length === 1 && grn.length ? accepted : undefined);
        if (basis === "perUnit" && units === undefined) {
          warnings.push("Unit count needed for " + charge);
          continue;
        }
        const expected = term.calculate(units);
        check(
          (r?.classification || charge) + " · " + d.ref,
          expected,
          actual,
          basis === "percent"
            ? value + "% of gross"
            : basis === "perUnit"
              ? value + " INR × " + units + " units"
              : "Fixed INR " + value,
          "paise",
          r ? p!.id : card!.id,
          r?.clause || "Rate card " + card?.categoryOrSku,
          paisa(policy?.tolerance || 0),
          true,
          "fee",
        );
      }
      if (d.kind === "Settlement")
        check(
          "Unexplained payment difference",
          safe(d.gross! - fees),
          d.amount!,
          "Reported gross − commission − advertising vs net received",
          "paise",
          p?.id,
          "",
          paisa(policy?.tolerance || 0),
        );
    }
    if (details.length && payments.length) {
      const fee = details.reduce(
        (n, d) => Object.values(d.fees || {}).reduce((a, b) => safe(a + b), n),
        0,
      );
      const feePolicies = new Set(details.map((d) => choose(d)?.id));
      const policy = feePolicies.size === 1 ? choose(details[0]) : undefined;
      if (feePolicies.size > 1)
        warnings.push("Charges use multiple policies. Check individual tolerances.");
      check(
        paid > gross - fee ? "Overpayment" : "Short payment",
        safe(gross - fee),
        paid,
        "Settlement gross − itemized charges vs net received",
        "paise",
        policy?.id,
        "",
        paisa(policy?.payload.policy.tolerance || 0),
      );
    }
    const evidence = [...rows, ...(!sku && bank.length ? settlementPools.get(k) || [] : [])].sort(
      (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
    );
    const notes = [...new Set(warnings)].sort();
    const fingerprint = sha256Hex(
      JSON.stringify([
        checks,
        notes,
        evidence.map((d) => [
          d.id,
          d.amount,
          d.qty,
          d.gross,
          d.fees,
          d.date,
          links.get(d.id)?.mode,
        ]),
        cases.map((r) => [r.id, r.revision]),
      ]),
    );
    const manual = rows.some(linked);
    results.push({
      key: k,
      platform,
      po,
      sku,
      category,
      docs: evidence,
      checks,
      warnings: notes,
      cases,
      fingerprint,
      confidence: manual
        ? "Manual"
        : notes.length
          ? "Needs review"
          : bank.length
            ? "PO reference"
            : "PO + SKU",
      state: review?.fingerprints[k] === fingerprint ? review.state : "Open",
      note: review?.note,
      flagged: notes.length > 0 || checks.some((c) => c.flag) || cases.length > 0,
    });
  }
  return results;
}

export function effectiveCard(
  s: Sources,
  platform: string,
  sku: string,
  category: string,
  date: string,
) {
  return s.rateCards
    .filter(
      (r) =>
        r.platform === platform &&
        [sku, category, "DEFAULT"].includes(r.categoryOrSku) &&
        (r.effectiveFrom || "1970-01-01").slice(0, 10) <= date &&
        (!r.effectiveTo || r.effectiveTo.slice(0, 10) >= date),
    )
    .sort(
      (a, b) =>
        [sku, category, "DEFAULT"].indexOf(a.categoryOrSku) -
          [sku, category, "DEFAULT"].indexOf(b.categoryOrSku) ||
        (b.effectiveFrom || "").localeCompare(a.effectiveFrom || ""),
    )[0];
}
export function feeTerm(
  policy: Draft["payload"]["policy"] | undefined,
  card: Sources["rateCards"][number] | undefined,
  charge: (typeof charges)[number],
  gross: number,
) {
  const r = policy?.rules
    .filter((r) => r.charge === charge && paisa(r.minGross) <= gross)
    .sort((a, b) => b.priority - a.priority || b.minGross - a.minGross)[0];
  const basis =
    r?.basis ||
    (card && charge === "commission"
      ? "percent"
      : card && charge === "handling"
        ? "perUnit"
        : undefined);
  if (!basis) return;
  const value = r
    ? r.value
    : charge === "commission"
      ? card!.commissionPct
      : card!.handlingFeePerUnitInr;
  return {
    r,
    basis,
    value,
    calculate: (units?: number) =>
      basis === "percent"
        ? prorate(gross, paisa(value), 10000)
        : basis === "perUnit"
          ? safe(units! * paisa(value))
          : paisa(value),
  };
}

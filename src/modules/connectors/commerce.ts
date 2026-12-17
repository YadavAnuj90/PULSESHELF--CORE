import { randomUUID } from "node:crypto";
import Papa from "papaparse";
import { z } from "zod";
import { safe, paisa } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";
import { active, norm, parseRows, templates, today, check, type BookEvent } from "../tax/finance";
import type { DatabaseService } from "../../database/database.service";

export const channels = {
  "Quick commerce": ["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"],
  "E-commerce": [
    "Amazon India",
    "Flipkart",
    "Meesho",
    "Myntra",
    "AJIO",
    "Nykaa",
    "JioMart",
    "ONDC",
  ],
  "Direct to consumer": ["Shopify", "WooCommerce"],
  "Modern retail": ["Reliance Retail", "DMart", "More Retail", "Spencer's"],
};
export const providers = ["Razorpay", "Cashfree", "PayU", "Shiprocket", "Delhivery"];
export const custom = ["Quick", "Retail", "Distributor"];
const aliases = new Map([
  ["SWIGGY INSTAMART", "Instamart"],
  ["FLIPKART MINUTES", "Minutes"],
]);
export const header =
  "date,channel,gstin,order,event,reference,amount,provider,utr,due,igst,cgst,sgst,hsn";
export const kinds = [
  "ORDER",
  "COD_ORDER",
  "DELIVERED",
  "RTO",
  "REFUND",
  "COD_COLLECTION",
  "FEE_ALLOWED",
  "FEE_CHARGED",
  "PROMO_ALLOWED",
  "PROMO_CHARGED",
  "TCS",
  "TDS",
  "PAYOUT",
] as const;
export const submission = z
  .object({ source: z.string().trim().min(1).max(120), csv: z.string().min(1).max(500000) })
  .strict();
type Kind = (typeof kinds)[number];
type Entry = {
  date: string;
  channel: string;
  gstin: string;
  order: string;
  event: Kind;
  reference: string;
  amount: number;
  provider: string;
  utr: string;
  sale?: string;
};
type Batch = { kind: "batch"; source: string; hash: string; rows: Entry[] };
type Review = { kind: "accept" | "reject" | "void"; target: string; note: string };
export type CommerceEvent = {
  id: string;
  organizationId: string;
  actor: string;
  createdAt: string;
  sequence: number;
  payload: Batch | Review;
};
const sum = (ns: number[]) => ns.reduce((a, b) => safe(a + b), 0);
const order = (r: Entry) => ["ORDER", "COD_ORDER"].includes(r.event);
const key = (r: Entry) => JSON.stringify([r.channel, r.gstin, r.order]);
const ref = (r: Entry) => JSON.stringify([norm(r.channel), r.gstin, r.reference]);
const unique = (r: Entry) => JSON.stringify([key(r), r.event, r.reference]);
function channel(name: string) {
  const known =
    Object.values(channels)
      .flat()
      .find((x) => norm(x) === norm(name)) || aliases.get(norm(name));
  if (known) return known;
  const [prefix, label, ...other] = name.split(":");
  const type = custom.find((x) => norm(x) === norm(prefix));
  check(
    type && label && !other.length && /^[a-z0-9][a-z0-9 .&'-]{1,60}$/i.test(label.trim()),
    "Choose a supported channel or use Quick:Name, Retail:Name or Distributor:Name",
  );
  return type + ": " + norm(label);
}
export function parseCommerce(csv: string) {
  const parsed = Papa.parse<string[]>(csv.trim(), { skipEmptyLines: "greedy" });
  const fields = parsed.data.shift()?.map((x) => x.trim().toLowerCase()) || [];
  const names = header.split(",");
  check(
    !parsed.errors.length &&
      parsed.data.length > 0 &&
      parsed.data.length <= 500 &&
      fields.length === new Set(fields).size &&
      fields.every((x) => names.includes(x)) &&
      names.slice(0, 7).every((x) => fields.includes(x)),
    "Expected 1–500 rows with the India commerce template headers",
  );
  const seen = new Set<string>();
  return parsed.data.map((line, index) => {
    const at = "Row " + (index + 2) + " · ";
    check(line.length === fields.length, at + "check column count");
    const get = (k: string) => line[fields.indexOf(k)]?.trim() || "";
    const date = get("date"),
      gstin = norm(get("gstin")),
      event = norm(get("event")) as Kind,
      reference = norm(get("reference")),
      id = norm(get("order")),
      utr = norm(get("utr"));
    check(
      z.string().date().safeParse(date).success && date <= today() && date >= "2000-01-01",
      at + "invalid or future event date",
    );
    check(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(gstin), at + "check GSTIN");
    check(kinds.includes(event), at + "unknown event");
    check(
      [id, reference, ...(event === "PAYOUT" ? [utr] : [])].every((x) =>
        /^[A-Z0-9][A-Z0-9 ._:/#-]{0,99}$/.test(x),
      ),
      at + "check order, reference and payout UTR",
    );
    check(event === "PAYOUT" || !utr, at + "UTR belongs on a payout");
    const name = channel(get("channel"));
    const provider = providers.find((x) => norm(x) === norm(get("provider"))) || name;
    check(
      !get("provider") || norm(provider) === norm(get("provider")),
      at + "unsupported provider",
    );
    check(
      /^\d{1,12}(?:\.\d{1,2})?$/.test(get("amount")),
      at + "use nonnegative INR with up to two decimals",
    );
    const amount = paisa(get("amount"));
    check(
      ["DELIVERED", "RTO"].includes(event) ? amount === 0 : amount > 0,
      at + "delivery and RTO require zero, other amounts must be positive",
    );
    const r: Entry = {
      date,
      channel: name,
      gstin,
      order: id,
      event,
      reference,
      amount,
      provider,
      utr,
    };
    const details = names.slice(9).map(get);
    if (details.some(Boolean)) {
      check(
        order(r) && details.every(Boolean),
        at + "provide all invoice fields on the order only",
      );
      r.sale = Papa.unparse([
        templates.SALE.split(","),
        [date, name, gstin, reference, id, details[0], get("amount"), ...details.slice(1)],
      ]);
      parseRows("SALE", r.sale);
    }
    check(!seen.has(unique(r)), at + "duplicate order event");
    seen.add(unique(r));
    return r;
  });
}
export function batches(events: CommerceEvent[]) {
  check(
    events.every((e, i) => e.sequence === i + 1),
    "Commerce journal sequence gap",
  );
  const statuses = new Map<string, Review>();
  for (const e of events) if (e.payload.kind !== "batch") statuses.set(e.payload.target, e.payload);
  return events.flatMap((e) =>
    e.payload.kind === "batch"
      ? [
          {
            ...e.payload,
            id: e.id,
            actor: e.actor,
            createdAt: e.createdAt,
            status: statuses.get(e.id)?.kind || "pending",
            note: statuses.get(e.id)?.note,
          },
        ]
      : [],
  );
}
export function validate(rows: Entry[]) {
  const seen = new Set<string>(),
    invoices = new Set<string>(),
    single = new Set<string>();
  for (const r of rows) {
    check(!seen.has(unique(r)), "Duplicate event for " + r.order + " · " + r.reference);
    seen.add(unique(r));
    if (order(r)) {
      check(!invoices.has(ref(r)), "Invoice already linked to another order");
      invoices.add(ref(r));
    }
    if (order(r) || ["DELIVERED", "RTO"].includes(r.event)) {
      const k = key(r) + (order(r) ? "order" : "shipment");
      check(!single.has(k), "Duplicate order or conflicting shipment outcome for " + r.order);
      single.add(k);
    }
  }
}
export const journal = (db: DatabaseService, organizationId: string) =>
  db.findMany("commerceEvents", { organizationId }, { sort: { sequence: 1 } });
export async function stage(
  db: DatabaseService,
  organizationId: string,
  actor: string,
  raw: unknown,
  sandbox = false,
) {
  const input = submission.safeParse(raw);
  check(input.success, "Provide a source and CSV");
  const { source, csv } = input.data,
    rows = parseCommerce(csv);
  validate(rows);
  if (sandbox) return { sandbox: true, validated: rows.length };
  const events = await journal(db, organizationId);
  const hash = sha256Hex(
    JSON.stringify([...rows].sort((a, b) => unique(a).localeCompare(unique(b)))),
  );
  const list = batches(events);
  const existing = list.find((x) => x.hash === hash && ["pending", "accept"].includes(x.status));
  if (existing) return { id: existing.id, duplicate: true };
  validate([...list.filter((x) => x.status === "accept").flatMap((x) => x.rows), ...rows]);
  const id = randomUUID();
  await db.insertOne("commerceEvents", {
    id,
    actor,
    organizationId,
    sequence: events.length + 1,
    createdAt: new Date().toISOString(),
    payload: { kind: "batch", source, hash, rows },
  });
  return { id, staged: rows.length };
}
export function reconcile(events: CommerceEvent[], books: BookEvent[]) {
  const list = batches(events);
  const rows = list
    .filter((x) => x.status === "accept")
    .flatMap((x) => x.rows.map((r) => ({ ...r, batch: x.id })));
  validate(rows);
  const live = active(books).map((x) => x.payload);
  const returned = new Set(live.filter((r) => r.kind === "RETURN").map((r) => r.utr));
  const banks = new Map(live.filter((r) => r.kind === "BANK").map((r) => [r.utr, r]));
  const invoices = new Map(
    live
      .filter((r) => r.kind === "SALE")
      .map((r) => [JSON.stringify([r.platform, r.gstin, r.invoice]), r]),
  );
  const allocations = new Map<string, number>(),
    paid = new Map<string, number>();
  for (const x of live)
    if (x.kind === "ADVICE" && !returned.has(x.utr)) {
      const k = JSON.stringify([x.platform, x.gstin, x.invoice, x.utr]);
      allocations.set(k, safe((allocations.get(k) || 0) + x.amount));
    }
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!groups.has(key(r))) groups.set(key(r), []);
    groups.get(key(r))!.push(r);
    if (r.event === "PAYOUT") paid.set(r.utr, safe((paid.get(r.utr) || 0) + r.amount));
  }
  const orders = [...groups.values()].map((items) => {
    const base = items.find(order),
      first = base || items[0],
      { channel, order: id, gstin } = first;
    const total = (...types: Kind[]) =>
      sum(items.filter((x) => types.includes(x.event)).map((x) => x.amount));
    const has = (k: Kind) => items.some((x) => x.event === k);
    const cod = base?.event === "COD_ORDER",
      rto = has("RTO"),
      delivered = has("DELIVERED");
    const payout = total("PAYOUT"),
      collected = total("COD_COLLECTION"),
      refund = total("REFUND");
    const fees = total("FEE_CHARGED"),
      promo = total("PROMO_CHARGED");
    const approved = total("FEE_ALLOWED", "PROMO_ALLOWED"),
      tax = total("TCS", "TDS");
    const disputed = safe(
      Math.max(0, fees - total("FEE_ALLOWED")) + Math.max(0, promo - total("PROMO_ALLOWED")),
    );
    const invoice = base && invoices.get(ref(base));
    const linked = !!invoice && invoice.amount === base?.amount && invoice.po === id;
    const issues: string[] = [];
    if (!base) issues.push("Missing order");
    if (base && items.some((x) => x.date < base.date && !x.event.endsWith("_ALLOWED")))
      issues.push("Event predates order");
    if (invoice && !linked) issues.push("Invoice differs from finance");
    if (base && refund > base.amount) issues.push("Refund exceeds order");
    if (cod && !rto && !delivered) issues.push("Awaiting delivery evidence");
    if (collected && !cod) issues.push("Unexpected COD collection");
    if (cod && delivered && collected !== base?.amount)
      issues.push("COD collection differs from order");
    if (rto && invoice) issues.push("Confirm finance credit or reversal for RTO");
    if (rto && cod && (collected || payout || refund)) issues.push("COD activity on RTO");
    if (rto && base && !cod && refund !== base.amount) issues.push("Check RTO refund");
    if (disputed) issues.push("Charges exceed allowances");
    const eligible = base && !(cod && !delivered && !rto) && refund <= base.amount;
    const due = eligible ? safe((rto && cod ? 0 : base.amount - refund) - approved - tax) : null;
    const gap = due == null ? null : safe(due - payout);
    if (gap != null && gap > 0) issues.push("Short settlement");
    if (gap != null && gap < 0) issues.push("Check excess payment or debit");
    let verified = 0;
    const utrs = new Set(items.filter((x) => x.event === "PAYOUT").map((x) => x.utr));
    for (const utr of utrs) {
      const part = sum(items.filter((x) => x.utr === utr).map((x) => x.amount));
      const bank = banks.get(utr);
      const k = JSON.stringify([norm(channel), gstin, base?.reference, utr]);
      if (returned.has(utr)) issues.push("Bank return · " + utr);
      else if (!bank) issues.push("Missing bank receipt · " + utr);
      else if (bank.amount !== paid.get(utr)) issues.push("UTR total differs · " + utr);
      else if (!linked || allocations.get(k) !== part)
        issues.push("Check invoice allocation · " + utr);
      else verified = safe(verified + part);
    }
    if (!invoice && base && !rto) issues.push("Invoice absent from finance");
    return {
      id,
      key: sha256Hex(key(first)),
      channel,
      gstin,
      invoice: base?.reference,
      mode: cod ? "COD" : base ? "Prepaid / trade" : "Unknown",
      delivery: rto ? "RTO" : delivered ? "Delivered" : "Unconfirmed",
      gross: base?.amount,
      refund,
      approved,
      fees,
      promo,
      disputed,
      tax,
      collected,
      payout,
      due,
      gap,
      verified,
      issues,
      linked,
      hasInvoice: !!invoice,
      canPost: !!base?.sale && !invoice && !rto && (!cod || delivered) && refund <= base.amount,
      items: items.sort((a, b) => a.date.localeCompare(b.date)),
    };
  });
  const overview = {
    orders: orders.length,
    review: orders.filter((x) => x.issues.length).length,
    short: sum(orders.map((x) => Math.max(0, x.gap ?? 0))),
    verified: sum(orders.map((x) => x.verified)),
    payout: sum(orders.map((x) => x.payout)),
    disputed: sum(orders.map((x) => x.disputed)),
  };
  return {
    orders,
    overview,
    batches: list.reverse(),
    revision: events.length,
    books: books.length,
  };
}

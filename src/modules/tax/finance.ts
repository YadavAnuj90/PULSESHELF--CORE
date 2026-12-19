import { BadRequestException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { paisa, safe } from "../../common/finance";
import { z } from "zod";
import Papa from "papaparse";

export const accounts = {
  AR: "Trade receivables",
  SALES: "Sales",
  BANK: "Bank",
  CLEARING: "Unapplied receipts",
  TCS: "TCS receivable",
  TDS: "TDS receivable",
  INPUT: "Input GST",
  OUTPUT: "Output GST",
  FEE: "Marketplace fees",
  PAYABLE: "Trade payable",
  RECOVERY: "Claim recovery",
  OPENING: "Opening equity",
};
type Code = keyof typeof accounts;
type Line = { code: Code; ledger: string; debit: number; credit: number };
export const templates = {
  SALE_SPLIT: "date,platform,gstin,invoice,po,due,amount,igst,cgst,sgst,hsn",
  SALE: "date,platform,gstin,invoice,po,due,amount,igst,cgst,sgst,hsn",
  OPENING: "date,platform,gstin,invoice,po,due,amount",
  RETURN: "date,utr,ref,note",
  OFFSET: "date,platform,gstin,invoice,ref,amount",
  BANK: "date,bank,utr,amount,platform",
  ADVICE: "date,platform,gstin,invoice,utr,ref,amount,tcs,tds,payoutId",
  CREDIT: "date,platform,gstin,invoice,ref,amount,igst,cgst,sgst,hsn",
  DEBIT: "date,platform,gstin,invoice,ref,amount,igst,cgst,sgst,hsn",
  FEE: "date,platform,gstin,ref,amount,igst,cgst,sgst,hsn",
  GSTR1: "date,platform,gstin,ref,amount,igst,cgst,sgst,hsn",
  GSTR2B: "date,platform,gstin,ref,amount,igst,cgst,sgst",
  GSTR8: "date,platform,gstin,ref,amount",
  FORM26AS: "date,platform,gstin,ref,amount",
  RECOVERY: "date,ref",
  REMINDER: "date,platform,gstin,invoice,due,note",
  CONFIRM: "date,platform,gstin,invoice,amount,ref",
  MAP: "date,code,ledger",
  REVERSE: "date,target,note",
  ERP: "date,target,ref",
  REVIEW: "date,note",
  LOCK: "date,note",
  REOPEN: "date,note",
};
type Kind = keyof typeof templates;
export type InvoiceItem = {
  asn: string;
  po: string;
  sku: string;
  title: string;
  units: number;
  unitPrice: number;
  snapshot?: string;
  batch?: string;
  sold?: number;
};
export type Row = {
  items?: InvoiceItem[];
 shipment?:{asn:string;seller:string;sellerAddress:string;sellerGstin:string;buyer:string;buyerAddress:string;place:string;sku:string;title:string;units:number;unitPrice:number};
  kind: Kind;
  date: string;
  platform: string;
  gstin: string;
  invoice: string;
  po: string;
  parts?: { po: string; amount: number; igst: number; cgst: number; sgst: number }[];
  due: string;
  amount: number;
  igst: number;
  cgst: number;
  sgst: number;
  tcs: number;
  tds: number;
  bank: string;
  utr: string;
  ref: string;
  hsn: string;
  payoutId: string;
  code: Code;
  ledger: string;
  note: string;
  target: string;
  restored?: { platform: string; gstin: string; invoice: string; amount: number }[];
  links: string[];
  lines: Line[];
};
export type BookEvent = {
  id: string;
  organizationId: string;
  sequence: number;
  actor: string;
  authorId: string;
  createdAt: string;
  payload: Row;
};
export type Sources = {
  reserved: Set<string>;
  invoices: {
    gstin?: string;
    id: string;
    platform: string;
    invoice: string;
    po: string;
    amount: number | undefined;
    date: string;
  }[];
  payouts: { id: string; platform: string; po: string; sku?: string; amount: number; date: string }[];
  credits: {
    id: string;
    utr: string;
    amount: number;
    platform: string;
    date: string;
    claimed: boolean;
  }[];
  recoveries: {
    id: string;
    claim: string;
    amount: number;
    platform: string;
    utr: string;
    bankId: string;
    date: string;
  }[];
};
export const today = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
export function check(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new BadRequestException(msg);
}
export const norm = (s: string) => s.trim().toUpperCase();
const total = (ns: number[]) => ns.reduce((a, b) => safe(a + b), 0);
const tax = (r: Row) => total([r.igst, r.cgst, r.sgst]);
const gross = (r: Row) => total([r.amount, r.tcs, r.tds]);
const key = (r: Row) => [r.platform, r.gstin, r.invoice].join("|");
const sale = (r: Row) => r.kind === "SALE" || r.kind === "OPENING";
const effect = (r: Row) =>
  sale(r) || r.kind === "DEBIT"
    ? r.amount
    : r.kind === "CREDIT" || r.kind === "OFFSET"
      ? -r.amount
      : r.kind === "ADVICE"
        ? -gross(r)
        : 0;
const returns = ["GSTR1", "GSTR2B", "GSTR8", "FORM26AS"];
export function parseRows(kind: string, csv: string) {
  check(Object.hasOwn(templates, kind), "Choose a finance template");
  const fields = templates[kind as Kind].split(",");
  const p = Papa.parse<string[]>(csv.trim(), { skipEmptyLines: "greedy" });
  check(
    !p.errors.length &&
      p.data
        .shift()
        ?.map((x) => x.trim())
        .join(",") === templates[kind as Kind] &&
      p.data.length > 0 &&
      p.data.length <= 500,
    "Use the exact header and 1–500 complete CSV rows",
  );
  const parsed = p.data.map((cells, i) => {
    const at = "Row " + (i + 2) + ": ";
    check(cells.length === fields.length, at + "wrong column count");
    const r: Record<string, any> = {
      kind,
      amount: 0,
      igst: 0,
      cgst: 0,
      sgst: 0,
      tcs: 0,
      tds: 0,
      lines: [],
      links: [],
    };
    fields.forEach((f, j) => {
      const v = cells[j].trim();
      check(
        (v || f === "payoutId" || (kind === "BANK" && f === "platform")) &&
          v.length <= 200 &&
          !/[|\x00-\x1f]/.test(v),
        at + "check " + f,
      );
      if (["amount", "igst", "cgst", "sgst", "tcs", "tds"].includes(f)) {
        check(/^\d{1,12}(\.\d{1,2})?$/.test(v), at + "use nonnegative INR with up to two decimals");
        r[f] = paisa(v);
      } else
        r[f] =
          ["platform", "gstin", "invoice", "po", "utr", "bank", "code"].includes(f) ||
          (f === "ref" && kind !== "RECOVERY")
            ? norm(v)
            : v;
    });
    check(
      z.string().date().safeParse(r.date).success && r.date <= today() && r.date >= "2000-01-01",
      at + "invalid or future posting date",
    );
    if (r.due)
      check(
        z.string().date().safeParse(r.due).success && (kind === "OPENING" || r.due >= r.date),
        at + "check due date",
      );
    if (r.gstin)
      check(
        /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(r.gstin),
        at + "invalid GSTIN format",
      );
    if (r.hsn) check(/^\d{4}(\d{2}){0,2}$/.test(r.hsn), at + "check HSN format");
    if (fields.includes("amount"))
      check(
        (r.amount > 0 || kind === "CONFIRM" || returns.includes(kind)) &&
          tax(r as Row) <= r.amount &&
          !(r.igst && (r.cgst || r.sgst)),
        at + "check gross amount and GST heads",
      );
    return r as Row;
  });
  if (kind !== "SALE_SPLIT") return parsed;
  const groups = new Map<string, Row>();
  for (const r of parsed) {
    const { po, amount, igst, cgst, sgst } = r;
    let sale = groups.get(key(r));
    if (!sale) {
      sale = { ...r, kind: "SALE", amount: 0, igst: 0, cgst: 0, sgst: 0, parts: [] };
      groups.set(key(r), sale);
    }
    check(
      sale.date === r.date && sale.due === r.due && sale.hsn === r.hsn,
      "Split invoice dates and HSN must agree",
    );
    check(!sale.parts!.some((x) => x.po === po), "Duplicate PO in split invoice");
    sale.parts!.push({ po, amount, igst, cgst, sgst });
    for (const f of ["amount", "igst", "cgst", "sgst"] as const) sale[f] = safe(sale[f] + r[f]);
    check(!(sale.igst && (sale.cgst || sale.sgst)), "Mixed invoice tax heads");
  }
  for (const sale of groups.values()) {
    check(sale.parts!.length > 1, "Use SALE for a single PO");
    sale.po = sale.parts!.map((p) => p.po).join(", ");
  }
  return [...groups.values()];
}
export function invoiceItems(r: Row): InvoiceItem[] {
  return r.items ?? (r.shipment ? [{ ...r.shipment, po: r.po }] : []);
}
export function invoiceCovers(r: Row, platform: string, po: string, sku: string) {
  if (r.platform !== norm(platform)) return false;
  const items = invoiceItems(r);
  return items.length
    ? items.some(i => i.po === norm(po) && norm(i.sku) === norm(sku))
    : r.parts ? r.parts.some(p => p.po === norm(po)) : r.po === norm(po);
}
// PO allocations release cash after a bank return. Tax withheld stays applied.
export function invoiceAllocation(rows: BookEvent[]) {
  const returned = new Set(rows.filter(e => e.payload.kind === "RETURN").map(e => e.payload.utr));
  const allocated = new Map<string, number>();
  const idFor = (r: Row, po: string) => JSON.stringify([key(r), po]);
  for (const {payload:r} of rows) {
    if (r.kind !== "ADVICE") continue;
    const id = idFor(r, r.po);
    const paid = returned.has(r.utr) ? safe(r.tcs + r.tds) : gross(r);
    allocated.set(id, safe((allocated.get(id) ?? 0) + paid));
  }
  return (r: Row, po: string, balance: number) => {
    const part = r.parts?.find(p => p.po === norm(po));
    if (!part) return balance;
    const remaining = part.amount - (allocated.get(idFor(r, part.po)) ?? 0);
    return Math.max(0, Math.min(balance, remaining));
  };
}
export function active(events: BookEvent[]) {
  const voided = new Set(
    events.filter((e) => e.payload.kind === "REVERSE").map((e) => e.payload.target),
  );
  return events.filter((e) => !voided.has(e.id) && e.payload.kind !== "REVERSE");
}
export function locks(events: BookEvent[]) {
  const stack: Row[] = [];
  for (const e of events) {
    if (e.payload.kind === "LOCK") stack.push(e.payload);
    if (e.payload.kind === "REOPEN") stack.pop();
  }
  return stack.at(-1);
}
const stamp = (r: Row) => r.date.slice(0, 7);
function approved(events: BookEvent[], month: string) {
  const last = [...events]
    .reverse()
    .find(
      (e) =>
        stamp(e.payload) <= month &&
        !["ERP", "REMINDER", "CONFIRM", "LOCK"].includes(e.payload.kind),
    );
  return last?.payload.kind === "REVIEW" && stamp(last.payload) === month;
}
function chart(events: BookEvent[]) {
  const map = { ...accounts };
  for (const { payload: r } of events) if (r.kind === "MAP") map[r.code] = r.ledger;
  return map;
}
export function append(
  events: BookEvent[],
  r: Row,
  s: Sources,
  user: { id: string; email: string; activeOrganizationId: string },
  role: string,
) {
  const k = r.kind,
    month = stamp(r),
    lock = locks(events),
    live = active(events),
    rows = live.map((e) => e.payload),
    map = chart(events);
  const id = randomUUID();
  if (k === "REOPEN")
    check(
      role === "founder" && lock?.kind === "LOCK" && month === stamp(lock),
      "Founder must reopen the latest close",
    );
  else
    check(
      lock?.kind !== "LOCK" || month > stamp(lock),
      "Books closed through " + lock?.date.slice(0, 7),
    );
  const line = (code: Code, n: number, ledger = map[code]) => {
    if (n) r.lines.push({ code, ledger, debit: Math.max(0, n), credit: Math.max(0, -n) });
  };
  const same = live.filter((e) => key(e.payload) === key(r));
  const source = same.find((e) => sale(e.payload));
  if (r.invoice && !sale(r)) {
    check(source && source.payload.date <= r.date, "Invoice missing or posted later");
    r.po = source.payload.po;
    r.links.push(source.id);
  }
  if (sale(r)) {
    check(!source, "Duplicate invoice");
    const candidates = s.invoices.filter(
      (x) => x.platform === r.platform && x.invoice === r.invoice,
    );
    const docs = candidates.filter((x) => !x.gstin || x.gstin === r.gstin);
    check(
      !docs.some((d) => !d.gstin) ||
        !rows.some(
          (x) =>
            sale(x) && x.platform === r.platform && x.invoice === r.invoice && x.gstin !== r.gstin,
        ),
      "Reused invoice number requires GSTIN on source documents",
    );
    check(
      !docs.some((d) => d.gstin) || !docs.some((d) => !d.gstin),
      "Mixed GSTIN coverage on source documents",
    );
    if (docs.length) {
      check(
        docs.every((x) => x.amount !== undefined) &&
          (r.parts ?? [r]).every(
            (part) =>
              total(docs.filter((x) => x.po === part.po).map((x) => x.amount!)) === part.amount,
          ) &&
          total(docs.map((x) => x.amount!)) === r.amount,
        "Source PO or invoice value differs",
      );
      r.links.push(...docs.map((x) => x.id));
    }
  }
  if (["SALE", "DEBIT", "CREDIT", "FEE"].includes(k)) {
    if (k === "SALE") r.ref = r.invoice;
    check(
      !rows.some(
        (x) =>
          x.gstin === r.gstin &&
          x.platform === r.platform &&
          x.ref === r.ref &&
          (k === "FEE" ? x.kind === "FEE" : ["SALE", "CREDIT", "DEBIT"].includes(x.kind)),
      ),
      "Duplicate document",
    );
    const fee = k === "FEE",
      sign = k === "CREDIT" ? -1 : 1;
    line(fee ? "PAYABLE" : "AR", fee ? -r.amount : sign * r.amount);
    line(fee ? "FEE" : "SALES", (fee ? 1 : -sign) * (r.amount - tax(r)));
    line(fee ? "INPUT" : "OUTPUT", (fee ? 1 : -sign) * tax(r));
  }
  if (k === "OPENING") {
    line("AR", r.amount);
    line("OPENING", -r.amount);
  }
  if (k === "BANK") {
    check(!s.reserved.has(r.utr), "UTR already allocated to a recovery");
    check(
      !rows.some((x) => x.utr === r.utr && ["BANK", "RECOVERY"].includes(x.kind)),
      "Duplicate bank UTR",
    );
    const credits = s.credits.filter((x) => x.utr === r.utr);
    if (credits.length) {
      const b = credits[0];
      check(
        credits.length === 1 &&
          !b.claimed &&
          b.amount === r.amount &&
          b.date === r.date &&
          (!r.platform || r.platform === b.platform),
        "Statement conflict or recovery already claimed",
      );
      r.platform = b.platform;
      r.links.push(b.id);
    }
    line("BANK", r.amount);
    line("CLEARING", -r.amount);
  }
  if (k === "OFFSET") {
    const fee = live.find(
      (e) =>
        e.payload.kind === "FEE" &&
        e.payload.ref === r.ref &&
        e.payload.platform === r.platform &&
        e.payload.gstin === r.gstin,
    );
    check(fee && fee.payload.date <= r.date, "Fee voucher missing or dated later");
    const applied = rows.filter((x) => x.kind === "OFFSET" && x.links.includes(fee.id));
    check(
      !applied.some((x) => x.invoice === r.invoice) &&
        total([...applied.map((x) => x.amount), r.amount]) <= fee.payload.amount,
      "Duplicate or excessive fee offset",
    );
    r.links.push(fee.id);
    line("PAYABLE", r.amount);
    line("AR", -r.amount);
  }
  if (k === "RETURN") {
    const bank = live.find((e) => e.payload.kind === "BANK" && e.payload.utr === r.utr);
    check(
      bank &&
        bank.payload.date <= r.date &&
        !rows.some((x) => x.kind === "RETURN" && (x.utr === r.utr || x.ref === r.ref)),
      "Unknown or already returned receipt",
    );
    const allocations = live.filter((e) => e.payload.kind === "ADVICE" && e.payload.utr === r.utr);
    check(
      allocations.every((e) => e.payload.date <= r.date),
      "Return predates allocation",
    );
    r.amount = bank.payload.amount;
    r.bank = bank.payload.bank;
    r.links.push(bank.id, ...allocations.map((e) => e.id));
    r.restored = allocations.map(({ payload: { platform, gstin, invoice, amount } }) => ({
      platform,
      gstin,
      invoice,
      amount,
    }));
    const allocated = total(r.restored.map((x) => x.amount));
    line("AR", allocated);
    line("CLEARING", r.amount - allocated);
    line("BANK", -r.amount);
  }
  if (k === "ADVICE") {
    check(!rows.some((x) => x.kind === "RETURN" && x.utr === r.utr), "Bank receipt returned");
    const b = live.find((e) => e.payload.kind === "BANK" && e.payload.utr === r.utr);
    check(
      b && b.payload.date <= r.date && (!b.payload.platform || b.payload.platform === r.platform),
      "Receipt missing, later or on another platform",
    );
    const used = rows.filter((x) => x.kind === "ADVICE");
    check(
      !used.some((x) => key(r) === key(x) && x.utr === r.utr && x.ref === r.ref),
      "Duplicate advice",
    );
    check(
      total([...used.filter((x) => x.utr === r.utr).map((x) => x.amount), r.amount]) <=
        b.payload.amount,
      "Receipt already allocated or exceeded",
    );
    r.links.push(b.id);
    if (source?.payload.parts) check(r.payoutId, "Select a payout for split invoice allocations");
    if (r.payoutId) {
      const p = s.payouts.find((x) => x.id === r.payoutId);
      const returned = new Set(rows.filter((x) => x.kind === "RETURN").map((x) => x.utr));
      check(
        p &&
          p.platform === r.platform &&
          (source?.payload.items
            ? source.payload.items.some(item => item.po === p.po && norm(item.sku) === p.sku)
            : !source?.payload.shipment || p.sku === norm(source.payload.shipment.sku)) &&
          (source?.payload.parts?.some((x) => x.po === p.po) ?? p.po === r.po) &&
          total([
            ...used.filter((x) => x.payoutId === p.id && !returned.has(x.utr)).map((x) => x.amount),
            r.amount,
          ]) <= p.amount,
        "Check payout, PO and remaining payout amount",
      );
      if (source?.payload.parts) {
        const part = source.payload.parts.find((x) => x.po === p.po)!;
        const paid = used.filter((x) => key(x) === key(r) && x.po === p.po && x.payoutId);
        check(
          total([...paid.map((x) => (returned.has(x.utr) ? x.tcs + x.tds : gross(x))), gross(r)]) <=
            part.amount,
          "Allocation exceeds invoice PO share",
        );
        r.po = p.po;
      }
      r.links.push(p.id);
    }
    line("CLEARING", r.amount);
    line("TCS", r.tcs);
    line("TDS", r.tds);
    line("AR", -gross(r));
  }
  if (k === "RECOVERY") {
    const v = s.recoveries.find((x) => x.id === r.ref);
    check(
      v && v.date <= r.date && !rows.some((x) => x.utr === v.utr),
      "Missing, later or already booked recovery",
    );
    r.utr = v.utr;
    r.platform = v.platform;
    r.amount = v.amount;
    r.links.push(v.claim, v.bankId, v.id);
    line("BANK", r.amount);
    line("RECOVERY", -r.amount);
  }
  if (returns.includes(k))
    check(
      !rows.some(
        (x) =>
          x.kind === k &&
          x.ref === r.ref &&
          x.platform === r.platform &&
          x.gstin === r.gstin &&
          stamp(x) === month,
      ),
      "Duplicate return row",
    );
  if (k === "MAP") {
    check(
      Object.hasOwn(map, r.code) &&
        !Object.entries(map).some(
          ([code, name]) => code !== r.code && norm(name) === norm(r.ledger),
        ),
      "Use a valid code and distinct ledger",
    );
  }
  if (k === "REVERSE" || k === "ERP") {
    const e = events.find((x) => x.id === r.target);
    check(e && e.payload.date <= r.date, "Check target event and date");
    r.links.push(e.id);
    if (k === "ERP") {
      check(
        e.payload.lines.length &&
          !rows.some((x) => x.kind === "ERP" && (x.ref === r.ref || x.target === r.target)),
        "Duplicate ERP reference or invalid voucher",
      );
    } else {
      check(
        live.includes(e) &&
          (e.payload.lines.length || returns.includes(e.payload.kind)) &&
          !rows.some((x) => x.kind !== "ERP" && x.links.includes(e.id)),
        "Reverse dependent allocations first or check target",
      );
      check(
        stamp(e.payload) === month,
        "Use the original month for a void and reopen closed books first",
      );
      r.lines = e.payload.lines.map((l) => ({ ...l, credit: l.debit, debit: l.credit }));
    }
  }
  if (k === "REVIEW")
    check(
      !events.some(
        (e) =>
          stamp(e.payload) < month &&
          (!lock || stamp(e.payload) > stamp(lock)) &&
          e.payload.lines.length,
      ),
      "Review earlier periods first",
    );
  if (k === "REVIEW")
    check(
      role === "ca" &&
        !events.some(
          (e) =>
            stamp(e.payload) === month &&
            e.authorId === user.id &&
            (e.payload.lines.length || returns.includes(e.payload.kind)),
        ),
      "An independent CA must review this period",
    );
  if (k === "LOCK") {
    const view = reportBooks(events, s, month);
    check(
      role === "founder" && view.checklist.every((c) => c.ok),
      "Founder must complete the closing checklist",
    );
  }
  check(
    total(r.lines.map((l) => l.debit)) === total(r.lines.map((l) => l.credit)),
    "Unbalanced journal",
  );
  events.push({
    id,
    organizationId: user.activeOrganizationId,
    sequence: events.length + 1,
    authorId: user.id,
    actor: user.email,
    createdAt: new Date().toISOString(),
    payload: r,
  });
  if (["ADVICE", "CREDIT", "REVERSE", "OFFSET"].includes(k)) {
    const balances = new Map<string, number>();
    for (const { payload: x } of movements(active(events)).sort((a, b) =>
      a.payload.date.localeCompare(b.payload.date),
    )) {
      if (!effect(x)) continue;
      const n = safe((balances.get(key(x)) || 0) + effect(x));
      check(n >= 0, "Invoice would become overallocated");
      balances.set(key(x), n);
    }
  }
}

type Figures = { amount: number; igst: number; cgst: number; sgst: number; hsn: string };
function papers(period: BookEvent[]) {
  const byRef = new Map<
    string,
    {
      form: string;
      platform: string;
      gstin: string;
      ref: string;
      books?: Figures;
      filed?: Figures;
      ids: string[];
    }
  >();
  const totals = new Map<
    string,
    {
      gstin: string;
      outwardTaxable: number;
      inputTaxable: number;
      output: number;
      input: number;
      matchedInput: number;
    }
  >();
  for (const { id, payload: r } of period) {
    const out = ["SALE", "DEBIT", "CREDIT"].includes(r.kind),
      fee = r.kind === "FEE",
      filed = returns.includes(r.kind);
    if (!out && !fee && !filed && r.kind !== "ADVICE") continue;
    const sign = r.kind === "CREDIT" ? -1 : 1;
    const t = totals.get(r.gstin) ?? {
      gstin: r.gstin,
      outwardTaxable: 0,
      inputTaxable: 0,
      output: 0,
      input: 0,
      matchedInput: 0,
    };
    if (out || fee) {
      const base = fee ? "inputTaxable" : "outwardTaxable",
        head = fee ? "input" : "output";
      t[base] = safe(t[base] + sign * (r.amount - tax(r)));
      t[head] = safe(t[head] + sign * tax(r));
    }
    totals.set(r.gstin, t);
    for (const form of filed
      ? [r.kind]
      : out
        ? ["GSTR1"]
        : fee
          ? ["GSTR2B"]
          : ["GSTR8", "FORM26AS"]) {
      const amount = r.kind === "ADVICE" ? (form === "GSTR8" ? r.tcs : r.tds) : r.amount;
      if (!amount && !filed) continue;
      const k = [form, r.platform, r.gstin, r.ref].join("|");
      const row = byRef.get(k) ?? {
        form,
        platform: r.platform,
        gstin: r.gstin,
        ref: r.ref,
        ids: [] as string[],
        books: undefined,
        filed: undefined,
      };
      row.ids.push(id);
      const side = filed ? "filed" : "books";
      const f: Figures = row[side] ?? { amount: 0, igst: 0, cgst: 0, sgst: 0, hsn: r.hsn };
      for (const head of ["amount", "igst", "cgst", "sgst"] as const)
        f[head] = safe(f[head] + (head === "amount" ? amount : r[head]));
      row[side] = f;
      byRef.set(k, row);
    }
  }
  const comparisons = Array.from(byRef.values(), (x) => {
    const a = x.books,
      b = x.filed;
    const status = !a
      ? "Return only"
      : !b
        ? "Books only"
        : a.amount !== b.amount
          ? "Amount mismatch"
          : taxHeads(a) !== taxHeads(b)
            ? "Tax mismatch"
            : a.igst !== b.igst || a.cgst !== b.cgst
              ? "Head mismatch"
              : x.form === "GSTR1" && a.hsn !== b.hsn
                ? "HSN mismatch"
                : "Matched";
    if (status === "Matched" && x.form === "GSTR2B") {
      const t = totals.get(x.gstin)!;
      t.matchedInput = safe(t.matchedInput + taxHeads(a!));
    }
    return { ...x, status };
  });
  return { comparisons, gstr3b: [...totals.values()] };
}
function taxHeads(r: Figures) {
  return total([r.cgst, r.sgst, r.igst]);
}
// Restore only returned cash. A bank debit alone does not reverse tax withheld.
function movements(live: BookEvent[]): BookEvent[] {
  return live.flatMap((e) => [
    e,
    ...(e.payload.restored ?? []).map((item) => ({
      ...e,
      payload: { ...e.payload, ...item, kind: "DEBIT" as const },
    })),
  ]);
}
// Final clearing of sales by remittance advice, including returned and reversed payments.
export function settlementDurations(events: BookEvent[], asOf: string) {
  const postings = movements(active(events.filter(e => e.payload.date <= asOf)))
    .sort((a,b)=>a.payload.date.localeCompare(b.payload.date)||a.sequence-b.sequence);
  const invoices = new Map<string,{platform:string;date:string;balance:number;cleared?:string}>();
  for (const {payload:r} of postings) {
    if (!r.invoice) continue;
    if (r.kind==="SALE") invoices.set(key(r),{platform:r.platform,date:r.date,balance:0});
    const item=invoices.get(key(r));
    if (!item) continue;
    item.balance=safe(item.balance+effect(r));
    if(item.balance>0) item.cleared=undefined;
    else if(r.kind==="ADVICE" && !item.cleared) item.cleared=r.date;
  }
  return [...invoices.values()].flatMap(x=>x.cleared?[{platform:norm(x.platform),date:x.cleared,days:(Date.parse(x.cleared)-Date.parse(x.date))/86400000}]:[]);
}
// Use the same signed postings, split allocations and reversal rules as Finance.
export function scheduledInvoices(all: BookEvent[], asOf: string, platform?: string) {
  const live = active(all.filter(e => stamp(e.payload) <= asOf.slice(0,7)));
  const balances = new Map<string, number>();
  for (const {payload:r} of movements(live)) {
    if (r.invoice) balances.set(key(r),safe((balances.get(key(r)) ?? 0)+effect(r)));
  }
  return live.filter(({payload:r})=>sale(r) && (!platform || norm(platform)===norm(r.platform)))
    .map(({id,payload:r})=>({id,platform:r.platform,invoice:r.invoice,gstin:r.gstin,due:r.due,balance:balances.get(key(r)) ?? 0}));
}
export function reportBooks(all: BookEvent[], s: Sources, month: string) {
  const events = all.filter((e) => stamp(e.payload) <= month),
    live = active(events),
    period = live.filter((e) => stamp(e.payload) === month);
  const end = new Date(Date.UTC(+month.slice(0, 4), +month.slice(-2), 0))
    .toISOString()
    .slice(0, 10);
  const asOf = end < today() ? end : today(),
    lock = locks(all);
  const ledger = new Map<
    string,
    { platform: string; opening: number; movement: number; closing: number }
  >();
  const byInvoice = new Map<string, BookEvent[]>(),
    paid = new Map<string, number>(),
    erp = new Set<string>();
  const returned = new Set(
    live.filter((e) => e.payload.kind === "RETURN").map((e) => e.payload.utr),
  );
  for (const e of movements(live)) {
    const r = e.payload;
    if (r.kind === "ERP") erp.add(r.target);
    if (r.kind === "ADVICE") paid.set(r.utr, safe((paid.get(r.utr) || 0) + r.amount));
    if (!r.invoice) continue;
    const k = key(r),
      group = byInvoice.get(k) ?? [];
    group.push(e);
    byInvoice.set(k, group);
    const item = ledger.get(r.platform) ?? {
      platform: r.platform,
      opening: 0,
      movement: 0,
      closing: 0,
    };
    const field = stamp(r) < month || r.kind === "OPENING" ? "opening" : "movement";
    item[field] = safe(item[field] + effect(r));
    item.closing = safe(item.closing + effect(r));
    ledger.set(r.platform, item);
  }
  const calendar = new Map<string, number>();
  const invoices = live
    .filter((e) => sale(e.payload))
    .map((e) => {
      const r = e.payload,
        group = byInvoice.get(key(r))!,
        balance = total(group.map((x) => effect(x.payload)));
      const days = Math.max(0, (Date.parse(asOf) - Date.parse(r.due)) / 86400000);
      if (balance) calendar.set(r.due, safe((calendar.get(r.due) || 0) + balance));
      const confirmation = group.filter((x) => x.payload.kind === "CONFIRM").at(-1)?.payload;
      return {
        id: e.id,
        platform: r.platform,
        invoice: r.invoice,
        gstin: r.gstin,
        po: r.po,
        parts: r.parts,
        due: r.due,
        amount: r.amount,
        balance,
        days,
        bucket: !balance
          ? "Paid"
          : !days
            ? "Current"
            : days <= 30
              ? "1–30"
              : days <= 60
                ? "31–60"
                : days <= 90
                  ? "61–90"
                  : "91+",
        reminder: group.filter((x) => x.payload.kind === "REMINDER").at(-1)?.payload.due,
        confirmation,
        ids: group.map((x) => x.id),
      };
    });
  const candidatesByBalance = new Map<string, string[]>();
  for (const x of invoices) {
    if (!x.balance) continue;
    for (const platform of [x.platform, ""]) {
      const k = platform + "|" + x.balance;
      const group = candidatesByBalance.get(k) ?? [];
      group.push(x.id);
      candidatesByBalance.set(k, group);
    }
  }
  const receipts = live
    .filter((e) => e.payload.kind === "BANK")
    .map((e) => {
      const r = e.payload,
        left = returned.has(r.utr) ? 0 : r.amount - (paid.get(r.utr) || 0);
      const candidates = left
        ? (candidatesByBalance.get((r.platform || "") + "|" + left) ?? [])
        : [];
      return {
        id: e.id,
        bank: r.bank,
        platform: r.platform,
        utr: r.utr,
        date: r.date,
        amount: r.amount,
        left,
        candidates,
        status: returned.has(r.utr)
          ? "Returned"
          : !left
            ? "Allocated"
            : candidates.length > 1
              ? "Ambiguous"
              : candidates.length
                ? "Review match"
                : left < r.amount
                  ? "Excess / partial"
                  : !r.platform
                    ? "Unidentified"
                    : "Review split or short payment",
      };
    });
  const traceGroups: string[][] = [];
  const byPeriod = new Map<string, BookEvent[]>();
  for (const e of live) {
    const k = stamp(e.payload),
      group = byPeriod.get(k) ?? [];
    group.push(e);
    byPeriod.set(k, group);
    if (e.payload.links.length) traceGroups.push([e.id, ...e.payload.links]);
  }
  for (const group of byPeriod.values())
    for (const row of papers(group).comparisons) traceGroups.push(row.ids);
  const work = papers(period),
    vouchers = events.filter((e) => e.payload.lines.length);
  const overdue = total(invoices.map((x) => (x.days ? x.balance : 0))),
    outstanding = total(invoices.map((x) => x.balance));
  const checklist = [
    {
      label: "Earlier activity periods closed",
      ok: !events.some(
        (e) =>
          stamp(e.payload) < month &&
          (!lock || stamp(e.payload) > stamp(lock)) &&
          (e.payload.lines.length || returns.includes(e.payload.kind)),
      ),
    },
    { label: "Period ended", ok: end < today() },
    {
      label: "Balanced journals and receivables",
      ok:
        vouchers.every((e) => total(e.payload.lines.map((x) => x.debit - x.credit)) === 0) &&
        total(
          vouchers.flatMap((e) =>
            e.payload.lines.filter((x) => x.code === "AR").map((x) => x.debit - x.credit),
          ),
        ) === outstanding,
    },
    { label: "Receipts allocated", ok: receipts.every((x) => !x.left) },
    {
      label: "Recovery proofs current",
      ok: live.every(
        (e) => e.payload.kind !== "RECOVERY" || s.recoveries.some((x) => x.id === e.payload.ref),
      ),
    },
    { label: "ERP references recorded", ok: vouchers.every((e) => erp.has(e.id)) },
    { label: "Tax comparisons matched", ok: work.comparisons.every((x) => x.status === "Matched") },
    { label: "Independent CA review", ok: approved(events, month) },
  ];
  return {
    month,
    asOf,
    revision: all.length,
    traceGroups,
    templates,
    accounts: chart(all),
    closedThrough: lock?.kind === "LOCK" ? stamp(lock) : null,
    checklist,
    events,
    ledger: [...ledger.values()],
    invoices,
    receipts,
    ...work,
    outstanding,
    overdue,
    unapplied: total(receipts.map((x) => x.left)),
    calendar: [...calendar].sort().map(([date, amount]) => ({ date, amount })),
    sources: {
      invoices: s.invoices,
      payouts: s.payouts,
      credits: s.credits,
      recoveries: s.recoveries,
    },
  };
}

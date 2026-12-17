import { BadRequestException } from "@nestjs/common";
import { z } from "zod";
import Papa from "papaparse";
import { paisa, safe } from "../../common/finance";
import type {
  DatabaseSchema as DB,
  InvestigationEvent as Event,
  QCommPlatform,
} from "../../database/database.types";

export const platforms = z.enum(["Blinkit", "Zepto", "Minutes", "Instamart", "BigBasket"]);
export const charges = [
  "commission",
  "tradeMargin",
  "discount",
  "promotion",
  "advertising",
  "logistics",
  "handling",
  "warehouse",
  "expiry",
  "damage",
  "returns",
  "penalty",
  "other",
] as const;
type Charge = (typeof charges)[number];
const date = z.string().date();
const token = z.string().trim().min(1).max(160);
const amount = z
  .number()
  .finite()
  .nonnegative()
  .max(1e10)
  .refine((n) => paisa(n) / 100 === n, "Use at most two decimals");
export const rule = z
  .object({
    charge: z.enum(charges),
    basis: z.enum(["percent", "perUnit", "flat"]),
    value: amount,
    minGross: amount.default(0),
    priority: z.number().int().min(0).max(999).default(0),
    classification: token,
    clause: z.string().trim().min(3).max(2000),
  })
  .refine((r) => r.basis !== "percent" || r.value <= 100, "Percent exceeds 100");
export const agreement = z
  .object({
    platform: platforms,
    name: token,
    sku: z.string().trim().max(100).default(""),
    category: z.string().trim().max(100).default(""),
    start: date,
    end: date,
    tolerance: amount,
    matchPriority: z.number().int().min(0).max(999).default(0),
    creditDays: z.number().int().min(0).max(730),
    rules: z.array(rule).min(1).max(100),
    text: z.string().min(3).max(250000),
    fileName: token,
    hash: z.string().length(64),
  })
  .superRefine((p, ctx) => {
    if (p.end < p.start || (p.sku && p.category))
      ctx.addIssue({ code: "custom", message: "Check agreement dates and scope" });
    const keys = new Set<string>();
    for (const r of p.rules) {
      const key = [r.charge, r.priority, r.minGross].join("/");
      if (keys.has(key) || !p.text.includes(r.clause))
        ctx.addIssue({
          code: "custom",
          message: "Use distinct priorities and exact source clauses",
        });
      keys.add(key);
    }
  });
export type Policy = z.infer<typeof agreement>;
export function extract(text: string) {
  const suggestions: z.infer<typeof rule>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const charge = charges.find((c) =>
      new RegExp("\\b" + c.replace("tradeMargin", "trade\\s*margin") + "\\b", "i").test(line),
    );
    const value = line.match(/(\d+(?:\.\d+)?)\s*(%|(?:inr|rs\.?)?\s*(?:\/|per)\s*unit)/i);
    if (charge && value)
      suggestions.push({
        charge,
        basis: value[2] === "%" ? "percent" : "perUnit",
        value: Number(value[1]),
        minGross: 0,
        priority: 0,
        classification: charge + " above agreement",
        clause: line.trim(),
      });
  }
  return {
    suggestions,
    creditDays: Number(
      text.match(/(?:credit|settlement|payment)\D{0,20}(\d{1,3})\s*days/i)?.[1] ?? 0,
    ),
    dates: text.match(/\b\d{4}-\d\d-\d\d\b/g) || [],
  };
}
type Kind =
  | "PO"
  | "Invoice"
  | "GRN"
  | "Debit"
  | "Credit"
  | "Settlement"
  | "Bank"
  | "ERP"
  | "SOR"
  | "Charges";
export type Doc = {
  id: string;
  kind: Kind;
  platform: QCommPlatform;
  po: string;
  sku: string;
  ref: string;
  date: string;
  batch: string;
  amount?: number;
  gross?: number;
  qty?: number;
  fees?: Partial<Record<Charge, number>>;
  category?: string;
  linked?: string;
  raw?: Record<string, string>;
  pos?: string[];
  expected?: number;
  estimatedDate?: boolean;
};
export type EventData =
  | { kind: "source"; hash: string; fileName: string; docs: Doc[] }
  | { kind: "draft"; policy: Policy; version: number }
  | { kind: "approve" | "reject"; target: string }
  | {
      kind: "match";
      ids: string[];
      mode: "link" | "unlink" | "reset";
      po: string;
      sku: string;
      reason: string;
    }
  | {
      kind: "review";
      keys: string[];
      note: string;
      state: "Open" | "Reviewed";
      fingerprints: Record<string, string>;
    };
export function parseSource(csv: string, platform: QCommPlatform, batch: string) {
  const data = Papa.parse<Record<string, string>>(csv.replace(/^\uFEFF/, ""), {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.trim(),
  });
  const fields = data.meta.fields || [];
  if (
    data.errors.length ||
    !data.data.length ||
    data.data.length > 5000 ||
    fields.some(
      (k) =>
        ![
          "kind",
          "po",
          "sku",
          "ref",
          "date",
          "category",
          "amount",
          "qty",
          "lineId","gstin",
          ...charges,
        ].includes(k),
    )
  )
    throw new BadRequestException("Use the investigation CSV template with 1–5000 rows");
  const seen = new Set<string>();
  return data.data.map((raw, i): Doc => {
    const { kind, po, sku, ref, date: day } = raw;
    const invalid = () => {
      throw new BadRequestException("Invalid or repeated source line " + (i + 2));
    };
    if (
      ![po, sku, ref].every((v) => token.safeParse(v).success) ||
      !date.safeParse(day).success ||
      !["Invoice", "ERP", "Charges"].includes(kind)
    )
      invalid();
    const gstin=raw.gstin?.trim().toUpperCase();
    if(gstin&&!/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(gstin))invalid();
    const key = JSON.stringify([
      kind,gstin,
      platform,
      ref.trim(),
      po.trim(),
      sku.trim(),
      raw.lineId?.trim() || "",
    ]);
    if (seen.has(key)) invalid();
    seen.add(key);
    const money = (v: string) => {
      if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(v)) invalid();
      return paisa(v);
    };
    const doc: Doc = {
      kind: kind as Kind,
      platform,
      id: batch + "_" + i,
      batch,
      ref: ref.trim(),
      po: po.trim(),
      sku: sku.trim(),
      date: day,
      category: raw.category?.trim(),
      raw,
    };
    if (kind === "Charges") {
      doc.fees = {};
      for (const c of charges) if (raw[c]?.trim()) doc.fees[c] = money(raw[c].trim());
      if (!Object.keys(doc.fees).length) invalid();
      doc.gross = money(raw.amount);
    } else doc.amount = money(raw.amount);
    if (kind !== "ERP") {
      if (!/^\d{1,9}$/.test(raw.qty) || Number(raw.qty) < 1) invalid();
      doc.qty = Number(raw.qty);
    }
    return doc;
  });
}
export type Sources = Pick<
  DB,
  | "poRecords"
  | "grnRecords"
  | "debitNotes"
  | "creditNotes"
  | "payoutRecords"
  | "bankSettlements"
  | "sorSnapshots"
  | "rateCards"
  | "reconciliations"
>;
export function documents(s: Sources) {
  const docs: Doc[] = [];
  const base = (
    r: {
      id: string;
      batchId: string;
      platform: QCommPlatform;
      createdAt: string;
      poNumber?: string;
      internalSku?: string;
    },
    kind: Kind,
    day?: string,
  ): Doc => ({
    id: r.id,
    kind,
    platform: r.platform,
    po: r.poNumber || "",
    sku: r.internalSku || "",
    batch: r.batchId,
    ref: r.poNumber || r.id,
    date: (day || r.createdAt).slice(0, 10),
    estimatedDate: !day,
  });
  for (const r of s.poRecords)
    docs.push({
      ...base(r, "PO"),
      qty: r.poQty,
      amount: safe(r.poQty * paisa(r.unitLandingPriceInr)),
    });
  for (const r of s.grnRecords) docs.push({ ...base(r, "GRN", r.grnDate), qty: r.grnAcceptedQty });
  for (const r of s.payoutRecords)
    docs.push({
      ...base(r, "Settlement", r.payoutDate),
      amount: paisa(r.netPaidInr),
      gross: paisa(r.grossSalesInr),
      fees: { commission: paisa(r.commissionInr), advertising: paisa(r.adSpendInr) },
    });
  for (const r of s.debitNotes)
    docs.push({
      ...base(r, "Debit"),
      ref: r.debitNoteNumber,
      amount: paisa(r.amountInr),
      qty: r.qtyDeducted,
    });
  for (const r of s.creditNotes)
    docs.push({
      ...base(r, "Credit", r.issueDate),
      ref: r.creditNoteNumber,
      linked: r.linkedDebitNoteNumber,
      amount: paisa(r.amountInr),
    });
  for (const r of s.bankSettlements.filter(x=>!x.recoveryClaimId))
    docs.push({
      ...base(r, "Bank", r.settlementDate),
      ref: r.utrNumber,
      pos: r.matchedPoNumbers,
      amount: paisa(r.bankCreditInr),
    });
  for (const r of s.sorSnapshots)
    docs.push({
      ...base(r, "SOR"),
      qty: r.reportedClosingStock,
      expected: r.openingStock + r.grnIn - r.soldUnits - r.rtvUnits,
      amount: paisa(r.unitValueInr),
      raw: {
        opening: String(r.openingStock),
        received: String(r.grnIn),
        sold: String(r.soldUnits),
        returned: String(r.rtvUnits),
      },
    });
  return docs;
}
export type Draft = Event & { payload: Extract<EventData, { kind: "draft" }> };
export function policies(events: Event[]) {
  const decisions = new Map<string, string>();
  for (const { payload: e } of events)
    if (e.kind === "approve" || e.kind === "reject") decisions.set(e.target, e.kind);
  return events
    .filter((e): e is Draft => e.payload.kind === "draft")
    .map((d) => ({ ...d, decision: decisions.get(d.id) || "pending" }));
}
export function scope(p: Policy) {
  return JSON.stringify([p.platform, p.sku, p.category]);
}
export function selectPolicy(active: Draft[], doc: Doc, category: string) {
  const effective = active.filter(
    ({ payload: { policy: p } }) =>
      p.platform === doc.platform &&
      (!p.sku || doc.sku === p.sku) &&
      (!p.category || p.category === category) &&
      p.start <= doc.date &&
      doc.date <= p.end,
  );
  const latest = new Map<string, Draft>();
  for (const d of effective) {
    const k = scope(d.payload.policy);
    if ((latest.get(k)?.payload.version || 0) < d.payload.version) latest.set(k, d);
  }
  return [...latest.values()].sort((a, b) => {
    const rank = (p: Policy) => (p.sku ? 2 : p.category ? 1 : 0);
    return (
      b.payload.policy.matchPriority - a.payload.policy.matchPriority ||
      rank(b.payload.policy) - rank(a.payload.policy) ||
      b.payload.version - a.payload.version
    );
  })[0];
}
export const total = (rows: Doc[], field: "qty" | "amount" | "gross") =>
  rows.reduce((v, d) => safe(v + (d[field] ?? 0)), 0);
export function prorate(n: number, a: number, b: number) {
  if (!Number.isSafeInteger(b) || b <= 0) throw new BadRequestException("Invalid allocation basis");
  const product = BigInt(n) * BigInt(a);
  return safe(Number((product + BigInt(Math.floor(b / 2))) / BigInt(b)));
}

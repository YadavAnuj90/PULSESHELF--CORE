import { randomUUID } from "node:crypto";
import Papa from "papaparse";
import { z } from "zod";
import type {
  PinCodeMonitorRecord,
  PoRecord,
  User,
  ReconciliationItem,
} from "../../database/database.types";
import { balance, paisa, safe, variance } from "../../common/finance";
import { check, norm } from "../tax/finance";
import type { Data } from "./supply";

const ref = z.string().trim().min(1).max(160);
const tag = ref.transform(norm);
const units = z.number().int().positive().max(10000000);
const amount = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/);
const evidence = { evidence: ref };
const csv = z.string().min(1).max(500000);
const billingLine = z.object({
  asn: ref,
  snapshot: ref.optional(),
  units: units.optional(),
  gross: amount,
  igst: amount,
  cgst: amount,
  sgst: amount,
});
export const command = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("registerCarrier"), asn: ref, carrier: ref, tracking: ref }),
  z.object({
    kind: z.literal("invoice"),
    ...billingLine.shape,
    extra: z.array(billingLine).max(49).default([]),
    invoice: tag,
    seller: ref,
    sellerAddress: ref,
    sellerGstin: tag.refine((v) => /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(v)),
    buyer: ref,
    buyerAddress: ref,
    place: ref,
    gstin: tag,
    hsn: ref,
    date: z.string().date(),
    due: z.string().date(),
  }),
  z.object({
    kind: z.literal("settle"),
    saleId: ref,
    payout: ref,
    mode: z.enum(["new", "existing"]),
    receipt: amount.optional(),
    bank: ref.optional(),
    utr: tag,
    amount,
    tcs: amount,
    tds: amount,
    date: z.string().date(),
    reference: ref,
  }),
  z.object({
    kind: z.literal("bulk"),
    lines: z.array(ref).min(1).max(100),
    decision: z.enum(["accept", "reject"]),
    due: z.string().date().optional(),
    ...evidence,
  }),
  z.object({
    kind: z.literal("rma"),
    direction: z.enum(["Customer", "Supplier"]),
    party: tag,
    lot: ref,
    warehouse: tag,
    asn: ref.optional(),
    source: z.enum(["free", "damaged", "quarantine"]),
    qty: units,
    expected: amount,
    reason: z.enum(["Damage", "Expiry", "Quality", "Wrong item", "Recall", "Other"]),
    ...evidence,
  }),
  z.object({
    kind: z.literal("returnStep"),
    id: ref,
    stage: z.enum(["In transit", "Received", "Credit", "Closed", "Cancelled"]),
    amount: amount.optional(),
    ...evidence,
  }),
  z.object({ kind: z.literal("orders"), csv, ...evidence }),
  z.object({
    kind: z.literal("exception"),
    line: ref,
    owner: ref,
    due: z.string().date(),
    ...evidence,
  }),
  z.object({
    kind: z.literal("progress"),
    monitor: ref,
    incident: ref,
    stage: z.enum(["Investigating", "Escalated", "Awaiting restock"]),
    ...evidence,
  }),
  z.object({ kind: z.literal("sheet"), ...evidence }),
  z.object({ kind: z.literal("assign"), line: ref, owner: ref, ...evidence }),
  z.object({
    kind: z.literal("requisition"),
    replenishment: z.boolean().optional(),
    supplier: tag,
    sku: tag,
    warehouse: tag,
    qty: units,
    rate: amount,
    due: z.string().date(),
    ...evidence,
  }),
  z.object({
    kind: z.literal("count"),
    lot: ref,
    warehouse: tag,
    counted: units.or(z.literal(0)),
    ...evidence,
  }),
  z.object({ kind: z.literal("approve"), id: ref, ...evidence }),
  z.object({ kind: z.literal("reject"), id: ref, ...evidence }),
  z.object({
    kind: z.literal("receive"),
    id: ref,
    batch: tag,
    manufactured: z.string().date(),
    expiry: z.string().date(),
    qty: units,
    ...evidence,
  }),
  z.object({ kind: z.literal("ack"), monitor: ref, incident: ref, owner: ref, ...evidence }),
  z.object({
    kind: z.literal("schedule"),
    minutes: z.union([z.literal(0), z.literal(15), z.literal(60), z.literal(1440)]),
    email: z.boolean(),
  }),
  z.object({ kind: z.literal("reference"), csv, ...evidence }),
  z.object({ kind: z.literal("review"), id: ref, approved: z.boolean(), ...evidence }),
]);
type Command = z.infer<typeof command>;
export type OrderPosting = Extract<Command, { kind: "invoice" | "settle" }>;
type Payload =
  | import("./demand-replenishment").DemandReplenishmentEvent
  | import("./oms-enterprise").OmsEnterpriseEvent
  | import("./wms-advanced").WmsAdvancedEvent
  | import("./stockout-automation").StockoutAutomationEvent
  | import("./store-intelligence").StoreChange
  | import("./pin-intelligence").PinChange
  | import("./availability-forecast").AvailabilityDemand
  | import("./shipping.controller").CarrierUpdate
  | { kind: "posting"; ids: string[] }
  | Exclude<Command, { csv: string } | OrderPosting>
  | { kind: "orders"; evidence: string; ids: string[]; digest: string; source: string }
  | { kind: "reference"; evidence: string; results: ReturnType<typeof compare> }
  | {
      kind: "stock";
      monitor: string;
      status: string;
      at: string;
      qty: number;
      source: string;
      incident: string;
      previous?: string;
      pin: string;
      sku: string;
      platform: string;
    }
  | { kind: "probe"; failed: number; checked: number; next: string; delivery: string };
export type OperationsEvent = {
  id: string;
  organizationId: string;
  sequence: number;
  authorId: string;
  actor: string;
  createdAt: string;
  payload: Payload;
};
export function event(
  user: Pick<User, "activeOrganizationId" | "email" | "id">,
  sequence: number,
  payload: Payload,
): OperationsEvent {
  return {
    id: randomUUID(),
    organizationId: user.activeOrganizationId,
    sequence,
    authorId: user.id,
    actor: user.email,
    createdAt: new Date().toISOString(),
    payload,
  };
}
export const orderHeader = "platform,po,sku,units,unit_price,model,credit_days";
export const referenceHeader = "claim_id,expected,actual,claim,recovered,written_off,outstanding";
function rows(csv: string, header: string) {
  const parsed = Papa.parse<string[]>(csv.trim(), { skipEmptyLines: "greedy" });
  const head = parsed.data.shift();
  check(
    !parsed.errors.length &&
      head?.length === header.split(",").length &&
      head?.join(",") === header &&
      parsed.data.length > 0 &&
      parsed.data.length <= 500,
    "Use the template and 1–500 rows",
  );
  return parsed.data.map((r, i) => {
    check(r.length === head.length, "Wrong column count on row " + (i + 2));
    return r.map((v) => v.trim());
  });
}
export function intake(csv: string, d: Pick<Data,"skus"|"poRecords">, user: User, batchId: string, incremental = false) {
  const key = (p: string, o: string, s: string) => JSON.stringify([p, norm(o), norm(s)]);
  const seen = new Set<string>();
  const catalogue = new Map(d.skus.map((s) => [norm(s.internalSku), s]));
  const existing = new Map(d.poRecords.map((x) => [key(x.platform, x.poNumber, x.internalSku), x]));
  return rows(csv, orderHeader)
    .map(([platform, po, sku, n, price, model, days], i): PoRecord => {
      const product = catalogue.get(norm(sku));
      check(
        product &&
          ["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"].includes(platform) &&
          ["OUTRIGHT", "SOR"].includes(model) &&
          ref.safeParse(po).success &&
          /^\d+$/.test(n) &&
          units.safeParse(+n).success &&
          amount.safeParse(price).success &&
          paisa(price) > 0 &&
          /^\d{1,3}$/.test(days),
        "Invalid order or unknown SKU on row " + (i + 2),
      );
      safe(paisa(price) * Number(n));
      const k = key(platform, po, sku);
      check(!seen.has(k), "Duplicate platform, order and SKU on row " + (i + 2));
      seen.add(k);
      const prior = existing.get(k);
      check(
        !prior ||
          (incremental &&
            prior.poQty === +n &&
            prior.creditDays === +days &&
            prior.supplyModel === model &&
            paisa(prior.unitLandingPriceInr) === paisa(price)),
        "Existing order on row " + (i + 2) + ". Review revisions in Supply.",
      );
      return {
        id: randomUUID(),
        batchId,
        organizationId: user.activeOrganizationId,
        platform: platform as PoRecord["platform"],
        poNumber: norm(po),
        internalSku: product.internalSku,
        skuTitle: product.title,
        supplyModel: model as PoRecord["supplyModel"],
        poQty: +n,
        unitLandingPriceInr: +price,
        fillRatePenaltyPct: 0,
        expiryDaysLeft: 0,
        creditDays: +days,
        status: "OPEN",
        createdAt: new Date().toISOString(),
      };
    })
    .filter((x) => !existing.has(key(x.platform, x.poNumber, x.internalSku)));
}
export function compare(csv: string, claims: ReconciliationItem[]) {
  const seen = new Set<string>();
  return rows(csv, referenceHeader).map(([id, ...values]) => {
    const c = claims.find((r) => r.id === id && !r.inactive);
    check(
      c && !seen.has(id) && values.every((v) => amount.safeParse(v).success),
      "Unknown, duplicate or invalid reference line " + id,
    );
    seen.add(id);
    const b = balance(c),
      actual = [
        paisa(c.expectedPayoutInr),
        paisa(c.actualPayoutInr),
        b.amountPaisa,
        b.recoveredPaisa,
        b.writtenOffPaisa,
        b.outstandingPaisa,
      ];
    const names = referenceHeader.split(",").slice(1);
    return {
      id,
      values,
      differences: actual.flatMap((n, i) =>
        n === paisa(values[i]) ? [] : [{ field: names[i], deltaPaisa: n - paisa(values[i]) }],
      ),
    };
  });
}
export function explain(c: ReconciliationItem) {
  const short = /short.receipt/i.test(c.issueType)
    ? Math.max(0, c.invoicedQty - c.grnAcceptedQty)
    : 0;
  const gap = variance(c.expectedPayoutInr, c.actualPayoutInr);
  return {
    id: c.id,
    sku: c.internalSku,
    po: c.poNumber,
    platform: c.platform,
    short,
    gap,
    expected: c.expectedPayoutInr,
    actual: c.actualPayoutInr,
    ...balance(c),
    note:
      short > 0 && c.grnAcceptedQty > 0
        ? "Verify shortage unit cost separately from unpaid accepted units"
        : gap !== c.amountInr
          ? "Check deduction or contract adjustment"
          : "Payout variance",
  };
}
export function watch(
  m: PinCodeMonitorRecord,
  events: OperationsEvent[],
  maxAge: number,
  now = Date.now(),
) {
  const observations = events.filter(
    (e) => e.payload.kind === "stock" && e.payload.monitor === m.id,
  );
  const latest = observations.at(-1)?.payload;
  const age = m.lastCheckedAt ? now - Date.parse(m.lastCheckedAt) : NaN;
  const status =
    m.observationSource && age >= 0 && age <= maxAge && m.lastStatus ? m.lastStatus : "UNKNOWN";
  const incident = latest?.kind === "stock" && latest.status !== "IN_STOCK" ? latest.incident : "";
  const ack = [...events]
    .reverse()
    .find(
      (e) =>
        e.payload.kind === "ack" && e.payload.monitor === m.id && e.payload.incident === incident,
    )?.payload;
  const action = ack?.kind === "ack" ? ack : undefined;
  return {
    ...m,
    status,
    incident,
    owner: action?.owner,
    task: action?.evidence,
    history: observations.slice(-30).reverse(),
    dailyUnitsAtRisk: status === "OOS" ? m.dailyRunRate : null,
    suggested:
      status === "UNKNOWN"
        ? null
        : Math.max(0, Math.ceil(m.dailyRunRate * m.safetyStockDays) - (m.lastOnHandEstimate ?? 0)),
  };
}
export function observation(
  m: PinCodeMonitorRecord,
  history: OperationsEvent[],
): Payload | undefined {
  if (!m.lastStatus || !m.lastCheckedAt || m.lastOnHandEstimate == null || !m.observationSource)
    return;
  const prev = [...history]
    .reverse()
    .find((e) => e.payload.kind === "stock" && e.payload.monitor === m.id)?.payload;
  const previous = prev?.kind === "stock" ? prev : undefined;
  if (previous && Date.parse(previous.at) >= Date.parse(m.lastCheckedAt)) return;
  return {
    kind: "stock",
    monitor: m.id,
    status: m.lastStatus,
    at: m.lastCheckedAt,
    source: m.observationSource,
    qty: m.lastOnHandEstimate,
    previous: previous?.status,
    incident:
      previous && previous.status !== "IN_STOCK" && m.lastStatus !== "IN_STOCK"
        ? previous.incident
        : randomUUID(),
    pin: m.pinCode,
    sku: m.internalSku,
    platform: m.platform,
  };
}
export function purchases(events: OperationsEvent[]) {
  return events.flatMap((e) => {
    const a = e.payload;
    if (a.kind !== "requisition" && a.kind !== "count") return [];
    const decision = events.find(
      (x) => (x.payload.kind === "approve" || x.payload.kind === "reject") && x.payload.id === e.id,
    );
    const received = events.reduce(
      (n, x) => n + (x.payload.kind === "receive" && x.payload.id === e.id ? x.payload.qty : 0),
      0,
    );
    return [
      {
        id: e.id,
        author: e.authorId,
        request: a,
        decision: decision?.payload.kind,
        received,
        remaining: a.kind === "requisition" ? a.qty - received : 0,
      },
    ];
  });
}

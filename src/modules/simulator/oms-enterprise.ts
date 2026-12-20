import { randomUUID } from "node:crypto";
import Papa from "papaparse";
import { z } from "zod";
import { paisa, safe } from "../../common/finance";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import { sha256Hex } from "../../common/utils/crypto.util";
import type { PoRecord, QCommPlatform, SkuMaster } from "../../database/database.types";
import { check, norm } from "../tax/finance";
import type { OperationsEvent } from "./operations";
import type { report as supplyReport } from "./supply";

export const ORDER_PRIORITIES = ["P1_CRITICAL", "P2_HIGH", "P3_STANDARD", "P4_LOW"] as const;
export type OrderPriority = (typeof ORDER_PRIORITIES)[number];

export const LIFECYCLE_STAGES = [
  "ORDER_RECEIVED",
  "VALIDATION",
  "ACCEPTANCE",
  "INVENTORY_ALLOCATION",
  "PICKING",
  "PACKING",
  "QUALITY_CHECK",
  "INVOICE_ASN",
  "DISPATCH",
  "DELIVERY",
  "GRN",
  "SETTLEMENT",
  "FINANCIAL_RECONCILIATION",
  "CLOSURE",
] as const;
export type LifecycleStage = (typeof LIFECYCLE_STAGES)[number];

export type MarketplaceRule = {
  id: string;
  platform: QCommPlatform;
  customerTier: string;
  minShelfLifePct: number;
  fillRatePenaltyPct: number;
  maxSplitShipments: number;
  requireBarcodeQc: boolean;
  allowSubstitutions: boolean;
  autoPriorityMinValueInr: number;
  updatedAt: string;
  updatedBy: string;
};

export type OrderMetaRecord = {
  key: string; // platform|po|sku
  priority: OrderPriority;
  priorityOverride?: boolean;
  appointment?: {
    hubName: string;
    dockBay: string;
    slotStart: string;
    slotEnd: string;
    confirmationRef: string;
    carrier?: string;
    scheduledBy: string;
    scheduledAt: string;
  };
  cancelled?: {
    reason: string;
    cancelledBy: string;
    cancelledAt: string;
  };
  pods: {
    id: string;
    asn: string;
    label: string;
    refOrUrl: string;
    signedBy?: string;
    sha256: string;
    uploadedBy: string;
    uploadedAt: string;
  }[];
  shortSupply: {
    id: string;
    shortUnits: number;
    reason: string;
    note?: string;
    recordedBy: string;
    recordedAt: string;
  }[];
  revisions: {
    at: string;
    by: string;
    field: string;
    from: string;
    to: string;
    reason: string;
  }[];
  barcodeScans: {
    asn?: string;
    at: string;
    by: string;
    ean: string;
    batchNumber: string;
    qty: number;
    matched: boolean;
  }[];
  updatedAt: string;
};

export type BackorderRecord = {
  id: string;
  orderKey: string;
  platform: QCommPlatform;
  poNumber: string;
  sku: string;
  shortUnits: number;
  status: "OPEN" | "ALLOCATED" | "FULFILLED" | "CANCELLED";
  expectedRestockDate?: string;
  note: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type SubstitutionRecord = {
  id: string;
  orderKey: string;
  platform: QCommPlatform;
  poNumber: string;
  originalSku: string;
  substituteSku: string;
  qty: number;
  reason: string;
  status: "REQUESTED" | "APPROVED" | "REJECTED";
  requestedBy: string;
  requesterId?: string;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
};

export type OmsEnterpriseEvent =
  | { kind: "omsRuleSave"; rule: MarketplaceRule }
  | { kind: "omsOrderMeta"; meta: OrderMetaRecord }
  | { kind: "omsBackorder"; backorder: BackorderRecord }
  | { kind: "omsSubstitution"; substitution: SubstitutionRecord }
  | {
      kind: "omsOrderCreated";
      poId: string;
      orderKey: string;
      source: "MANUAL" | "BULK_CSV";
      digest?: string;
      evidence?: string;
      idempotencyKey?: string;
    };

// === Zod Schemas ===

const platformEnum = z.enum(["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"]);

export const CreateOrderSchema = z.object({
  platform: platformEnum,
  poNumber: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[^|\x00-\x1f]+$/),
  internalSku: z.string().trim().min(1).max(80),
  poQty: z.number().int().positive().max(10_000_000),
  unitLandingPriceInr: z.number().positive().max(10_000_000).multipleOf(0.01),
  supplyModel: z.enum(["OUTRIGHT", "SOR"]).default("OUTRIGHT"),
  creditDays: z.number().int().min(0).max(180).default(30),
  expiryDaysLeft: z.number().int().min(0).max(365).default(7),
  fillRatePenaltyPct: z.number().min(0).max(100).multipleOf(0.01).optional(),
  priority: z.enum(ORDER_PRIORITIES).optional(),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
});

export const BulkOrdersSchema = z.object({
  csv: z.string().min(1).max(500_000),
  evidence: z.string().trim().min(2).max(160).default("Bulk CSV order import"),
});

export const MarketplaceRuleSchema = z.object({
  platform: platformEnum,
  customerTier: z.string().trim().min(2).max(40).default("STANDARD"),
  minShelfLifePct: z.number().min(0).max(100),
  fillRatePenaltyPct: z.number().min(0).max(100).multipleOf(0.01),
  maxSplitShipments: z.number().int().min(1).max(20),
  requireBarcodeQc: z.boolean(),
  allowSubstitutions: z.boolean(),
  autoPriorityMinValueInr: z.number().min(0).max(100_000_000),
});

export const OrderPrioritySchema = z.object({
  priority: z.enum(ORDER_PRIORITIES),
  reason: z.string().trim().min(2).max(300),
});

export const AppointmentSchema = z.object({
  hubName: z.string().trim().min(2).max(120),
  dockBay: z.string().trim().min(1).max(40),
  slotStart: z.string().datetime(),
  slotEnd: z.string().datetime(),
  confirmationRef: z.string().trim().min(2).max(80),
  carrier: z.string().trim().max(80).optional(),
});

export const CancelOrderSchema = z.object({
  reason: z.string().trim().min(3).max(400),
});

export const ShortSupplySchema = z.object({
  shortUnits: z.number().int().positive().max(10_000_000),
  reason: z.enum([
    "STOCK_OUT",
    "SHELF_LIFE_FAIL",
    "QC_REJECT",
    "CAPACITY_CAP",
    "CARRIER_SHORT",
    "OTHER",
  ]),
  note: z.string().trim().max(300).optional(),
  createBackorder: z.boolean().default(true),
  expectedRestockDate: z.string().date().optional(),
});

export const BarcodeVerifySchema = z.object({
  asn: z.string().trim().min(1).max(180).optional(),
  ean: z
    .string()
    .trim()
    .regex(/^\d{8,14}$/, "Enter an 8–14 digit barcode"),
  batchNumber: z.string().trim().min(1).max(80),
  qty: z.number().int().positive().max(1_000_000),
});

export const PodSchema = z.object({
  asn: z.string().trim().min(1).max(80),
  label: z.string().trim().min(2).max(120),
  refOrUrl: z.string().trim().min(2).max(500),
  signedBy: z.string().trim().max(100).optional(),
});

export const BackorderUpdateSchema = z.object({
  status: z.enum(["OPEN", "ALLOCATED", "FULFILLED", "CANCELLED"]),
  expectedRestockDate: z.string().date().optional(),
  note: z.string().trim().min(2).max(300),
});

export const SubstitutionRequestSchema = z.object({
  orderKey: z.string().trim().min(3).max(200),
  substituteSku: z.string().trim().min(1).max(80),
  qty: z.number().int().positive().max(10_000_000),
  reason: z.string().trim().min(3).max(400),
});

export const SubstitutionDecisionSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  note: z.string().trim().min(2).max(300),
});

export const omsOrderKey = (platform: string, po: string, sku: string) =>
  `${platform}|${norm(po)}|${norm(sku)}`;

export const DEFAULT_MARKETPLACE_RULES: MarketplaceRule[] = [
  {
    id: "rule_blinkit",
    platform: "Blinkit",
    customerTier: "QCOMM_TIER1",
    minShelfLifePct: 70,
    fillRatePenaltyPct: 5,
    maxSplitShipments: 3,
    requireBarcodeQc: true,
    allowSubstitutions: false,
    autoPriorityMinValueInr: 100000,
    updatedAt: "",
    updatedBy: "system",
  },
  {
    id: "rule_zepto",
    platform: "Zepto",
    customerTier: "QCOMM_TIER1",
    minShelfLifePct: 75,
    fillRatePenaltyPct: 6,
    maxSplitShipments: 2,
    requireBarcodeQc: true,
    allowSubstitutions: false,
    autoPriorityMinValueInr: 80000,
    updatedAt: "",
    updatedBy: "system",
  },
  {
    id: "rule_instamart",
    platform: "Instamart",
    customerTier: "QCOMM_TIER1",
    minShelfLifePct: 65,
    fillRatePenaltyPct: 4,
    maxSplitShipments: 3,
    requireBarcodeQc: true,
    allowSubstitutions: true,
    autoPriorityMinValueInr: 100000,
    updatedAt: "",
    updatedBy: "system",
  },
  {
    id: "rule_minutes",
    platform: "Minutes",
    customerTier: "QCOMM_TIER1",
    minShelfLifePct: 70,
    fillRatePenaltyPct: 5,
    maxSplitShipments: 2,
    requireBarcodeQc: true,
    allowSubstitutions: false,
    autoPriorityMinValueInr: 75000,
    updatedAt: "",
    updatedBy: "system",
  },
  {
    id: "rule_bigbasket",
    platform: "BigBasket",
    customerTier: "ECOM_TIER1",
    minShelfLifePct: 60,
    fillRatePenaltyPct: 3,
    maxSplitShipments: 4,
    requireBarcodeQc: true,
    allowSubstitutions: true,
    autoPriorityMinValueInr: 120000,
    updatedAt: "",
    updatedBy: "system",
  },
];

export const BULK_PO_HEADER = "platform,po,sku,units,unit_price,model,credit_days";

export function reconstructOmsState(history: OperationsEvent[]) {
  const rules = new Map<QCommPlatform, MarketplaceRule>(
    DEFAULT_MARKETPLACE_RULES.map((r) => [r.platform, r]),
  );
  const meta = new Map<string, OrderMetaRecord>();
  const backorders = new Map<string, BackorderRecord>();
  const substitutions = new Map<string, SubstitutionRecord>();
  const idempotencyKeys = new Set<string>();

  for (const e of history) {
    const p = e.payload;
    if (p.kind === "omsRuleSave") rules.set(p.rule.platform, p.rule);
    else if (p.kind === "omsOrderMeta") meta.set(p.meta.key, p.meta);
    else if (p.kind === "omsBackorder") backorders.set(p.backorder.id, p.backorder);
    else if (p.kind === "omsSubstitution") substitutions.set(p.substitution.id, p.substitution);
    else if (p.kind === "omsOrderCreated" && p.idempotencyKey) {
      idempotencyKeys.add(p.idempotencyKey);
    }
  }

  return {
    rules: [...rules.values()],
    ruleMap: rules,
    meta,
    backorders: [...backorders.values()].reverse(),
    substitutions: [...substitutions.values()].reverse(),
    idempotencyKeys,
  };
}

export function computeAutoPriority(po: PoRecord, rule: MarketplaceRule | undefined): OrderPriority {
  const valueInr = safe(po.poQty * paisa(po.unitLandingPriceInr)) / 100;
  const threshold = rule?.autoPriorityMinValueInr ?? 100000;
  const daysRemaining =
    po.expiryDaysLeft - Math.max(0, Math.floor((Date.now() - Date.parse(po.createdAt)) / 86400000) || 0);
  if (daysRemaining <= 2 || valueInr >= threshold * 1.5 || po.fillRatePenaltyPct >= 6) {
    return "P1_CRITICAL";
  }
  if (daysRemaining <= 5 || valueInr >= threshold || po.supplyModel === "SOR") {
    return "P2_HIGH";
  }
  if (valueInr >= threshold * 0.25) return "P3_STANDARD";
  return "P4_LOW";
}

export function buildLifecycleSteps(
  line: ReturnType<typeof supplyReport>["lines"][number],
  shipments: ReturnType<typeof supplyReport>["shipments"],
  meta: OrderMetaRecord | undefined,
  skuMaster: SkuMaster | undefined,
): {
  currentStage: LifecycleStage;
  completedCount: number;
  pct: number;
  steps: { stage: LifecycleStage; label: string; done: boolean; detail: string }[];
} {
  const liveShips = shipments.filter((s) => s.state !== "Cancelled");
  const hasState = (states: string[]) =>
    liveShips
      .filter((s) => states.includes(s.state))
      .reduce((n, s) => n + (s.grn?.grnAcceptedQty ?? s.qty), 0) >= line.qty && line.qty > 0;
  const accepted = line.state !== "Received" && line.state !== "Rejected" && line.state !== "Cancelled";
  const cancelled = Boolean(meta?.cancelled) || line.state === "Cancelled" || line.state === "Rejected";
  const reserved = hasState([
    "Reserved",
    "Picked",
    "Packed",
    "Inspected",
    "Approved",
    "Dispatched",
    "Delivered",
    "Received",
  ]);
  const picked = hasState([
    "Picked",
    "Packed",
    "Inspected",
    "Approved",
    "Dispatched",
    "Delivered",
    "Received",
  ]);
  const packed = hasState(["Packed", "Inspected", "Approved", "Dispatched", "Delivered", "Received"]);
  const qcDone = hasState(["Inspected", "Approved", "Dispatched", "Delivered", "Received"]);
  const acceptedQty = line.accepted;
  const reservedQty = liveShips
    .filter((s) =>
      [
        "Reserved",
        "Picked",
        "Packed",
        "Inspected",
        "Approved",
        "Dispatched",
        "Delivered",
        "Received",
      ].includes(s.state),
    )
    .reduce((n, s) => n + s.qty, 0);
  const invoiced = Boolean(line.financial?.posted) && liveShips.length > 0;
  const dispatched = hasState(["Dispatched", "Delivered", "Received"]);
  const delivered = hasState(["Delivered", "Received"]);
  const grnDone = acceptedQty === line.qty && hasState(["Received"]);
  const settled = line.financial?.status === "Cash matched";
  const reconciled =
    settled && invoiced && line.financial?.open === 0 && line.financial.invoiceOpen === 0;
  const closed = !cancelled && line.state === "Fulfilled" && grnDone && reconciled;

  const steps: { stage: LifecycleStage; label: string; done: boolean; detail: string }[] = [
    {
      stage: "ORDER_RECEIVED",
      label: "Order Received",
      done: true,
      detail: `PO ${line.po} (${line.qty} units)`,
    },
    {
      stage: "VALIDATION",
      label: "Validation",
      done: Boolean(skuMaster),
      detail: skuMaster ? `SKU matched · HSN ${skuMaster.hsnCode || "missing"}` : "SKU master missing",
    },
    {
      stage: "ACCEPTANCE",
      label: "Acceptance",
      done: accepted && !cancelled,
      detail: cancelled
        ? "Cancelled / Rejected"
        : accepted
          ? `Accepted · due ${line.due || "TBD"}`
          : "Pending acceptance",
    },
    {
      stage: "INVENTORY_ALLOCATION",
      label: "Inventory Allocation",
      done: reserved,
      detail: `${reservedQty} allocated`,
    },
    {
      stage: "PICKING",
      label: "Picking",
      done: picked,
      detail: picked ? "Batch picked" : "Pending pick",
    },
    {
      stage: "PACKING",
      label: "Packing",
      done: packed,
      detail: packed ? "Cartons packed" : "Pending pack",
    },
    {
      stage: "QUALITY_CHECK",
      label: "Quality Check",
      done: qcDone,
      detail: qcDone ? "Barcode / dock QC passed" : "Pending QC scan",
    },
    {
      stage: "INVOICE_ASN",
      label: "Invoice & ASN",
      done: invoiced,
      detail: `${liveShips.length} ASN${liveShips.length === 1 ? "" : "s"}`,
    },
    {
      stage: "DISPATCH",
      label: "Dispatch",
      done: dispatched,
      detail: dispatched ? "Handed to carrier" : "Pending dispatch",
    },
    {
      stage: "DELIVERY",
      label: "Delivery",
      done: delivered,
      detail:
        !delivered && meta?.pods.length
          ? "POD on file · awaiting shipment confirmation"
          : meta?.pods.length
            ? `POD attached (${meta.pods.length})`
            : delivered
              ? "Delivered"
              : "In transit / pending",
    },
    { stage: "GRN", label: "GRN", done: grnDone, detail: `${acceptedQty} accepted at hub` },
    {
      stage: "SETTLEMENT",
      label: "Settlement",
      done: settled,
      detail: settled ? "Bank payout posted" : "Awaiting payout",
    },
    {
      stage: "FINANCIAL_RECONCILIATION",
      label: "Financial Reconciliation",
      done: reconciled,
      detail: reconciled ? "0-paisa balanced" : "Pending full match",
    },
    { stage: "CLOSURE", label: "Closure", done: closed, detail: closed ? "Verified closed" : "Open" },
  ];

  const completedCount = steps.filter((s) => s.done).length;
  const current = steps.find((s) => !s.done) ?? steps[steps.length - 1];
  return {
    currentStage: current.stage,
    completedCount,
    pct: Math.round((completedCount / steps.length) * 100),
    steps,
  };
}

export function parseBulkPoCsv(
  csv: string,
  skus: SkuMaster[],
  existingKeys: Set<string>,
  orgId: string,
  batchId: string,
): PoRecord[] {
  const parsed = Papa.parse<string[]>(csv.trim(), { skipEmptyLines: "greedy" });
  const header = parsed.data
    .shift()
    ?.map((h) => h.trim().toLowerCase())
    .join(",");
  check(
    !parsed.errors.length &&
      header === BULK_PO_HEADER &&
      parsed.data.length > 0 &&
      parsed.data.length <= 500,
    `Use CSV header "${BULK_PO_HEADER}" with 1–500 rows.`,
  );
  const skuMap = new Map(skus.map((s) => [norm(s.internalSku), s]));
  const seenInFile = new Set<string>();
  const nowIso = new Date().toISOString();

  return parsed.data.map((cells, idx) => {
    check(cells.length === 7, `Row ${idx + 2}: expected 7 columns.`);
    const [platform, po, sku, units, price, model, creditDays] = cells.map((c) => c.trim());
    check(
      /^\d+$/.test(units) && /^\d+(?:\.\d{1,2})?$/.test(price) && /^\d+$/.test(creditDays),
      "Check integer units, INR and credit days on row " + (idx + 2),
    );
    const validated = CreateOrderSchema.safeParse({
      platform,
      poNumber: po,
      internalSku: sku,
      poQty: Number(units),
      unitLandingPriceInr: Number(price),
      supplyModel: model,
      creditDays: Number(creditDays),
    });
    check(validated.success, `Row ${idx + 2}: invalid order field values.`);
    const d = validated.data;
    const skuObj = skuMap.get(norm(d.internalSku));
    check(skuObj, `Row ${idx + 2}: unknown SKU ${d.internalSku}.`);
    const k = omsOrderKey(d.platform, d.poNumber, skuObj.internalSku);
    check(!seenInFile.has(k), `Row ${idx + 2}: duplicate order in CSV (${k}).`);
    check(!existingKeys.has(k), `Row ${idx + 2}: duplicate order already exists (${k}).`);
    seenInFile.add(k);
    safe(paisa(d.unitLandingPriceInr) * d.poQty);

    return {
      id: randomUUID(),
      batchId,
      organizationId: orgId,
      platform: d.platform,
      poNumber: norm(d.poNumber),
      internalSku: skuObj.internalSku,
      skuTitle: skuObj.title,
      supplyModel: d.supplyModel,
      poQty: d.poQty,
      unitLandingPriceInr: d.unitLandingPriceInr,
      fillRatePenaltyPct: d.fillRatePenaltyPct ?? 0,
      expiryDaysLeft: d.expiryDaysLeft,
      creditDays: d.creditDays,
      status: "OPEN",
      createdAt: nowIso,
    };
  });
}

export function buildOmsIntelligence(
  orders: Array<{
    platform: QCommPlatform;
    qty: number;
    grn: number;
    state: string;
    otif: boolean | null;
    orderValuePaisa: number | null;
    penaltyExposurePaisa: number | null;
    lostOrderValuePaisa: number | null;
    processingHours: number | null;
    shortUnits: number;
  }>,
  includeFinance: boolean,
) {
  const totalOrders = orders.length;
  const totalQty = orders.reduce((n, o) => n + o.qty, 0);
  const totalGrn = orders.reduce((n, o) => n + o.grn, 0);
  const rejectedCount = orders.filter((o) => o.state === "Rejected" || o.state === "Cancelled").length;
  const otifScored = orders.filter((o) => o.otif !== null);
  const procTimes = orders.map((o) => o.processingHours).filter((v): v is number => v !== null);
  const totalPenaltyPaisa = includeFinance
    ? orders.reduce((n, o) => n + (o.penaltyExposurePaisa ?? 0), 0)
    : null;
  const totalLostValuePaisa = includeFinance
    ? orders.reduce((n, o) => n + (o.lostOrderValuePaisa ?? 0), 0)
    : null;

  const byPlatform = new Map<string, typeof orders>();
  for (const o of orders) {
    const bucket = byPlatform.get(o.platform) ?? [];
    bucket.push(o);
    byPlatform.set(o.platform, bucket);
  }

  const marketplacePerformance = [...byPlatform.entries()].map(([platform, rows]) => {
    const pQty = rows.reduce((n, r) => n + r.qty, 0);
    const pGrn = rows.reduce((n, r) => n + r.grn, 0);
    const pOtif = rows.filter((r) => r.otif !== null);
    const pRej = rows.filter((r) => r.state === "Rejected" || r.state === "Cancelled").length;
    const pLost = includeFinance ? rows.reduce((n, r) => n + (r.lostOrderValuePaisa ?? 0), 0) : null;
    const pPenalty = includeFinance ? rows.reduce((n, r) => n + (r.penaltyExposurePaisa ?? 0), 0) : null;
    return {
      platform,
      orderCount: rows.length,
      totalQty: pQty,
      grnAcceptedQty: pGrn,
      shortUnits: rows.reduce((n, r) => n + r.shortUnits, 0),
      fillRatePct: pQty > 0 ? Math.round((pGrn / pQty) * 1000) / 10 : 0,
      otifPct:
        pOtif.length > 0
          ? Math.round((pOtif.filter((r) => r.otif).length / pOtif.length) * 1000) / 10
          : null,
      rejectionRatePct: rows.length > 0 ? Math.round((pRej / rows.length) * 1000) / 10 : 0,
      penaltyExposureInr: pPenalty !== null ? pPenalty / 100 : null,
      lostOrderValueInr: pLost !== null ? pLost / 100 : null,
    };
  });

  return {
    totalOrders,
    totalQty,
    totalGrn,
    fillRatePct: totalQty > 0 ? Math.round((totalGrn / totalQty) * 1000) / 10 : 0,
    otifPct:
      otifScored.length > 0
        ? Math.round((otifScored.filter((o) => o.otif).length / otifScored.length) * 1000) / 10
        : null,
    rejectionRatePct: totalOrders > 0 ? Math.round((rejectedCount / totalOrders) * 1000) / 10 : 0,
    avgProcessingHours:
      procTimes.length > 0
        ? Math.round((procTimes.reduce((a, b) => a + b, 0) / procTimes.length) * 10) / 10
        : null,
    penaltyExposurePaisa: totalPenaltyPaisa,
    penaltyExposureInr: totalPenaltyPaisa !== null ? totalPenaltyPaisa / 100 : null,
    lostOrderValuePaisa: totalLostValuePaisa,
    lostOrderValueInr: totalLostValuePaisa !== null ? totalLostValuePaisa / 100 : null,
    marketplacePerformance,
  };
}

export function buildPodDigest(refOrUrl: string, asn: string, label: string): string {
  check(!/^(javascript|data|vbscript):/i.test(refOrUrl.trim()), "Unsafe POD URL scheme rejected.");
  return sha256Hex(JSON.stringify([norm(asn), label.trim(), refOrUrl.trim()]));
}

export function buildOmsExportCsv(
  type: "orders" | "backorders" | "intelligence",
  payload: {
    orders: Array<{
      key: string;
      platform: string;
      po: string;
      sku: string;
      supplyModel: string;
      priority: string;
      state: string;
      stage: string;
      lifecyclePct: number;
      qty: number;
      reserved: number;
      grn: number;
      shortUnits: number;
      splitShipmentCount: number;
      orderValueInr: number | null;
      penaltyExposureInr: number | null;
      lostOrderValueInr: number | null;
    }>;
    backorders: BackorderRecord[];
    intelligence: ReturnType<typeof buildOmsIntelligence>;
  },
  includeFinance: boolean,
): { fileName: string; csv: string } {
  const row = toSafeCsvRow;
  if (type === "backorders") {
    const header = [
      "ID",
      "Platform",
      "PO",
      "SKU",
      "Short Units",
      "Status",
      "Restock ETA",
      "Note",
      "Created At",
    ];
    const lines = payload.backorders.map((b) =>
      row([
        b.id,
        b.platform,
        b.poNumber,
        b.sku,
        b.shortUnits,
        b.status,
        b.expectedRestockDate ?? "",
        b.note,
        b.createdAt,
      ]),
    );
    return { fileName: "pulseshelf-oms-backorders.csv", csv: [row(header), ...lines].join("\n") };
  }
  if (type === "intelligence") {
    const header = [
      "Platform",
      "Orders",
      "Ordered Qty",
      "GRN Qty",
      "Short Units",
      "Fill Rate %",
      "OTIF %",
      "Rejection %",
      ...(includeFinance ? ["Penalty Exposure (INR)", "Lost Order Value (INR)"] : []),
    ];
    const lines = payload.intelligence.marketplacePerformance.map((m) =>
      row([
        m.platform,
        m.orderCount,
        m.totalQty,
        m.grnAcceptedQty,
        m.shortUnits,
        m.fillRatePct,
        m.otifPct ?? "",
        m.rejectionRatePct,
        ...(includeFinance
          ? [m.penaltyExposureInr?.toFixed(2) ?? "", m.lostOrderValueInr?.toFixed(2) ?? ""]
          : []),
      ]),
    );
    return { fileName: "pulseshelf-oms-intelligence.csv", csv: [row(header), ...lines].join("\n") };
  }
  const header = [
    "Platform",
    "PO",
    "SKU",
    "Model",
    "Priority",
    "State",
    "Lifecycle Stage",
    "Progress %",
    "PO Qty",
    "Reserved",
    "GRN",
    "Short Units",
    "Shipments",
    ...(includeFinance ? ["Order Value (INR)", "Penalty Exposure (INR)", "Lost Value (INR)"] : []),
  ];
  const lines = payload.orders.map((o) =>
    row([
      o.platform,
      o.po,
      o.sku,
      o.supplyModel,
      o.priority,
      o.state,
      o.stage,
      o.lifecyclePct,
      o.qty,
      o.reserved,
      o.grn,
      o.shortUnits,
      o.splitShipmentCount,
      ...(includeFinance
        ? [
            o.orderValueInr?.toFixed(2) ?? "",
            o.penaltyExposureInr?.toFixed(2) ?? "",
            o.lostOrderValueInr?.toFixed(2) ?? "",
          ]
        : []),
    ]),
  );
  return { fileName: "pulseshelf-oms-orders.csv", csv: [row(header), ...lines].join("\n") };
}

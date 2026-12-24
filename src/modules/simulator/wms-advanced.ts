import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import type { InventoryBatchRecord, SkuMaster } from "../../database/database.types";
import { check, norm, today } from "../tax/finance";
import type { OperationsEvent } from "./operations";

export const STOCK_BUCKETS = [
  "available",
  "reserved",
  "damaged",
  "quarantined",
  "inTransit",
  "expired",
  "returned",
] as const;
export type StockBucket = (typeof STOCK_BUCKETS)[number];

export const ZONE_TYPES = ["AMBIENT", "COLD", "QUARANTINE", "RETURNS", "STAGING"] as const;
export type ZoneType = (typeof ZONE_TYPES)[number];

export const MOVEMENT_TYPES = [
  "GOODS_RECEIPT",
  "PUTAWAY",
  "RESERVE",
  "PICK",
  "PACK_VERIFY",
  "DISPATCH_VERIFY",
  "CYCLE_COUNT",
  "ADJUSTMENT",
  "TRANSFER_OUT",
  "TRANSFER_IN",
  "RELEASE",
  "DELIVERY_CONFIRM",
  "RETURN_INSPECT",
  "RETURN_IN",
  "DAMAGE_MARK",
  "QUARANTINE_MOVE",
  "EXPIRY_HOLD",
  "RECALL_LOCK",
] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

export type WarehouseRecord = {
  code: string;
  name: string;
  city: string;
  pincode: string;
  maxCapacityUnits: number;
  pickStrategy: "FEFO" | "FIFO";
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

export type BinLocationRecord = {
  locationCode: string; // WH-GGN/Z1/R02/S01/B04
  warehouseCode: string;
  zone: string;
  zoneType: ZoneType;
  rack: string;
  shelf: string;
  bin: string;
  pickSequence: number;
  capacityUnits: number;
  barcode: string;
  qrPayload: string;
  active: boolean;
  createdAt: string;
};

export type WarehousePermissionRecord = {
  id: string;
  warehouseCode: string;
  userEmail: string;
  canReceive: boolean;
  canPick: boolean;
  canPack: boolean;
  canDispatch: boolean;
  canAdjust: boolean;
  canApproveAdjustment: boolean;
  updatedAt: string;
  updatedBy: string;
};

export type InventoryMovementRecord = {
  id: string;
  seq: number;
  at: string;
  type: MovementType;
  warehouseCode: string;
  locationCode: string;
  sku: string;
  batchNumber: string;
  expiryDate?: string;
  qty: number;
  bucketFrom: StockBucket | "EXTERNAL";
  bucketTo: StockBucket | "EXTERNAL";
  balanceFromAfter: number | null;
  balanceToAfter: number | null;
  ref: string;
  actor: string;
  destinationLocation?:string;
  clientOpId?: string;
  note?: string;
};

export type AdjustmentRequestRecord = {
  id: string;
  warehouseCode: string;
  locationCode: string;
  sku: string;
  batchNumber: string;
  bucket: StockBucket;
  qtyDelta: number; // positive or negative
  reason: string;
  auditType: "CYCLE_COUNT" | "PHYSICAL_AUDIT" | "DAMAGE" | "SHRINKAGE" | "CORRECTION";
  status: "PENDING_APPROVAL" | "APPROVED" | "REJECTED";
  requestedBy: string;
  requesterId?: string;
  expectedQty?: number;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
};

export type WarehouseTransferRecord = {
  id: string;
  fromWarehouse: string;
  fromLocation: string;
  toWarehouse: string;
  toLocation: string;
  sku: string;
  batchNumber: string;
  expiryDate?: string;
  qty: number;
  status: "INITIATED" | "IN_TRANSIT" | "RECEIVED" | "CANCELLED";
  ref: string;
  initiatedBy: string;
  initiatedAt: string;
  dispatchedAt?: string;
  receivedAt?: string;
  receivedBy?: string;
};

export type RecallHoldRecord = {
  batchNumber: string;
  sku: string;
  reason: string;
  active: boolean;
  updatedBy: string;
  updatedAt: string;
};

export type WmsAdvancedEvent =
  | { kind: "wmsWarehouse"; warehouse: WarehouseRecord }
  | { kind: "wmsBin"; bin: BinLocationRecord }
  | { kind: "wmsPermission"; permission: WarehousePermissionRecord }
  | { kind: "wmsMovement"; movement: InventoryMovementRecord }
  | { kind: "wmsAdjustment"; adjustment: AdjustmentRequestRecord }
  | { kind: "wmsTransfer"; transfer: WarehouseTransferRecord }
  | { kind: "wmsRecall"; recall: RecallHoldRecord }
  | { kind: "wmsOfflineOp"; clientOpId: string; status: "APPLIED" | "CONFLICT"; note: string; actor: string; at: string };

// === Zod Schemas ===

export const WarehouseSchema = z.object({
  code: z.string().trim().min(2).max(24).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().trim().min(2).max(100),
  city: z.string().trim().min(2).max(96),
  pincode: z.string().trim().regex(/^[1-9]\d{5}$/, "Enter a valid 6-digit Indian PIN code"),
  maxCapacityUnits: z.number().int().positive().max(100_000_000),
  pickStrategy: z.enum(["FEFO", "FIFO"]).default("FEFO"),
  active: z.boolean().default(true),
});

export const BinLocationSchema = z.object({
  warehouseCode: z.string().trim().min(2).max(24),
  zone: z.string().trim().min(1).max(16).regex(/^[a-z0-9_-]+$/i),
  zoneType: z.enum(ZONE_TYPES).default("AMBIENT"),
  rack: z.string().trim().min(1).max(16).regex(/^[a-z0-9_-]+$/i),
  shelf: z.string().trim().min(1).max(16).regex(/^[a-z0-9_-]+$/i),
  bin: z.string().trim().min(1).max(16).regex(/^[a-z0-9_-]+$/i),
  pickSequence: z.number().int().min(1).max(1_000_000).default(100),
  capacityUnits: z.number().int().positive().max(10_000_000),
  active: z.boolean().default(true),
});

export const WarehousePermissionSchema = z.object({
  warehouseCode: z.string().trim().min(2).max(24),
  userEmail: z.string().trim().email(),
  canReceive: z.boolean().default(true),
  canPick: z.boolean().default(true),
  canPack: z.boolean().default(true),
  canDispatch: z.boolean().default(true),
  canAdjust: z.boolean().default(false),
  canApproveAdjustment: z.boolean().default(false),
});

export const WmsExecuteSchema = z.object({
  type: z.enum([
    "GOODS_RECEIPT",
    "PUTAWAY",
    "RESERVE",
    "PICK",
    "PACK_VERIFY",
    "DISPATCH_VERIFY",
    "RELEASE",
  "DELIVERY_CONFIRM",
  "RETURN_INSPECT",
  "RETURN_IN",
    "DAMAGE_MARK",
    "QUARANTINE_MOVE",
    "EXPIRY_HOLD",
  ]),
  warehouseCode: z.string().trim().min(2).max(24),
  locationCode: z.string().trim().min(2).max(96),
  sku: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  batchNumber: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  expiryDate: z.string().date().optional(),
  qty: z.number().int().positive().max(10_000_000),
  ref: z.string().trim().min(2).max(120),
  note: z.string().trim().max(300).optional(),
  destinationLocation:z.string().trim().min(2).max(96).optional(),
  clientOpId: z.string().trim().min(4).max(120).optional(),
});

export const AdjustmentRequestSchema = z.object({
  warehouseCode: z.string().trim().min(2).max(24),
  locationCode: z.string().trim().min(2).max(96),
  sku: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  batchNumber: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  bucket: z.enum(STOCK_BUCKETS).default("available"),
  qtyDelta: z.number().int().min(-10000000).max(10000000).refine((n) => n !== 0, "Adjustment delta cannot be 0"),
  reason: z.string().trim().min(3).max(400),
  auditType: z.enum(["CYCLE_COUNT", "PHYSICAL_AUDIT", "DAMAGE", "SHRINKAGE", "CORRECTION"]).default("CYCLE_COUNT"),
});

export const CycleCountSchema = z.object({
  warehouseCode: z.string().trim().min(2).max(24),
  locationCode: z.string().trim().min(2).max(96),
  sku: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  batchNumber: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  bucket: z.enum(STOCK_BUCKETS).default("available"),
  countedQty: z.number().int().min(0).max(10_000_000),
  auditType: z.enum(["CYCLE_COUNT", "PHYSICAL_AUDIT"]).default("CYCLE_COUNT"),
  reason: z.string().trim().min(3).max(400),
});

export const AdjustmentDecisionSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  note: z.string().trim().min(2).max(300),
});

export const TransferCreateSchema = z.object({
  fromWarehouse: z.string().trim().min(2).max(24),
  fromLocation: z.string().trim().min(2).max(96),
  toWarehouse: z.string().trim().min(2).max(24),
  toLocation: z.string().trim().min(2).max(96),
  sku: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  batchNumber: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  expiryDate: z.string().date().optional(),
  qty: z.number().int().positive().max(10_000_000),
  ref: z.string().trim().min(2).max(120),
});

export const RecallSchema = z.object({
  sku: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  batchNumber: z.string().trim().min(1).max(80).regex(/^[^|\x00-\x1f]+$/),
  reason: z.string().trim().min(3).max(400),
  active: z.boolean().default(true),
});

export const OfflineSyncSchema = z.object({
  expectedVersion: z.number().int().nonnegative().optional(),
  operations: z.array(WmsExecuteSchema.extend({ clientOpId: z.string().trim().min(4).max(120) })).min(1).max(50),
});

// === Helpers ===

export function makeLocationCode(wh: string, zone: string, rack: string, shelf: string, bin: string) {
  return [wh, zone, rack, shelf, bin].map((x) => norm(x)).join("/");
}

export function makeQrPayload(locationCode: string) {
  return `PSLOC:${locationCode.replaceAll("/", ":")}`;
}

export function makeBinBarcode(locationCode: string) {
  let h = 2166136261;
  for (let i = 0; i < locationCode.length; i++) {
    h ^= locationCode.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const code = String(Math.abs(h)).padStart(10, "0").slice(0, 10);
  return `29${code}`;
}

export type BucketBalances = Record<StockBucket, number>;
export const emptyBuckets = (): BucketBalances => ({
  available: 0,
  reserved: 0,
  damaged: 0,
  quarantined: 0,
  inTransit: 0,
  expired: 0,
  returned: 0,
});

export const balanceKey = (wh: string, loc: string, sku: string, batch: string) =>
  `${norm(wh)}|${norm(loc)}|${norm(sku)}|${norm(batch)}`;

export const DEFAULT_BUCKETS_FOR_MOVEMENT: Record<
  z.infer<typeof WmsExecuteSchema>["type"],
  { from: StockBucket | "EXTERNAL"; to: StockBucket | "EXTERNAL" }
> = {
  GOODS_RECEIPT: { from: "EXTERNAL", to: "quarantined" },
  PUTAWAY: { from: "quarantined", to: "available" },
  RESERVE: { from: "available", to: "reserved" },
  PICK: { from: "reserved", to: "reserved" },
  PACK_VERIFY: { from: "reserved", to: "reserved" },
  DISPATCH_VERIFY: { from: "reserved", to: "inTransit" },
  RELEASE: { from: "reserved", to: "available" },
  DELIVERY_CONFIRM: { from: "inTransit", to: "EXTERNAL" },
  RETURN_INSPECT: { from: "returned", to: "quarantined" },
  RETURN_IN: { from: "EXTERNAL", to: "returned" },
  DAMAGE_MARK: { from: "available", to: "damaged" },
  QUARANTINE_MOVE: { from: "available", to: "quarantined" },
  EXPIRY_HOLD: { from: "available", to: "expired" },
};

export function reconstructWmsState(history: OperationsEvent[]) {
  const warehouses = new Map<string, WarehouseRecord>();
  const bins = new Map<string, BinLocationRecord>();
  const permissions = new Map<string, WarehousePermissionRecord>();
  const movements: InventoryMovementRecord[] = [];
  const adjustments = new Map<string, AdjustmentRequestRecord>();
  const transfers = new Map<string, WarehouseTransferRecord>();
  const recalls = new Map<string, RecallHoldRecord>();
  const appliedClientOps = new Set<string>();
  const balances = new Map<string, BucketBalances>();
  const version = history.filter(e => e.payload.kind.startsWith("wms") && e.payload.kind !== "wmsOfflineOp").length;

  const ensureBal = (k: string) => {
    let b = balances.get(k);
    if (!b) {
      b = emptyBuckets();
      balances.set(k, b);
    }
    return b;
  };

  for (const e of history) {
    const p = e.payload;
    if (p.kind === "wmsWarehouse") warehouses.set(p.warehouse.code, p.warehouse);
    else if (p.kind === "wmsBin") bins.set(p.bin.locationCode, p.bin);
    else if (p.kind === "wmsPermission") permissions.set(p.permission.id, p.permission);
    else if (p.kind === "wmsAdjustment") adjustments.set(p.adjustment.id, p.adjustment);
    else if (p.kind === "wmsTransfer") transfers.set(p.transfer.id, p.transfer);
    else if (p.kind === "wmsRecall") recalls.set(`${norm(p.recall.sku)}|${norm(p.recall.batchNumber)}`, p.recall);
    else if (p.kind === "wmsMovement") {
      const m = p.movement;
      movements.push(m);
      if (m.clientOpId) appliedClientOps.add(m.clientOpId);
      const b = ensureBal(balanceKey(m.warehouseCode, m.locationCode, m.sku, m.batchNumber));
      if (m.bucketFrom !== "EXTERNAL" && m.bucketFrom !== m.bucketTo) {
        b[m.bucketFrom] = m.balanceFromAfter ?? Math.max(0, b[m.bucketFrom] - m.qty);
      } else if (m.type === "ADJUSTMENT" && m.bucketFrom === "EXTERNAL" && m.balanceToAfter !== null) {
        b[m.bucketTo as StockBucket] = m.balanceToAfter;
        continue;
      }
      if (m.bucketTo !== "EXTERNAL" && m.bucketFrom !== m.bucketTo) {
        const dest=m.destinationLocation?ensureBal(balanceKey(m.warehouseCode,m.destinationLocation,m.sku,m.batchNumber)):b;
        dest[m.bucketTo] = m.balanceToAfter ?? dest[m.bucketTo] + m.qty;
      }
    }
  }

  return {
    version,
    warehouses: [...warehouses.values()],
    warehouseMap: warehouses,
    bins: [...bins.values()],
    binMap: bins,
    permissions: [...permissions.values()],
    movements: [...movements].reverse(),
    movementsChrono: movements,
    adjustments: [...adjustments.values()].reverse(),
    transfers: [...transfers.values()].reverse(),
    recalls: [...recalls.values()],
    recallMap: recalls,
    appliedClientOps,
    balances,
  };
}

export function applyMovementToBalances(
  balances: Map<string, BucketBalances>,
  nextSeq: number,
  params: {
    type: MovementType;
    warehouseCode: string;
    locationCode: string;
    sku: string;
    batchNumber: string;
    expiryDate?: string;
    qty: number;
    bucketFrom: StockBucket | "EXTERNAL";
    bucketTo: StockBucket | "EXTERNAL";
    ref: string;
    actor: string;
    destinationLocation?: string;
    clientOpId?: string;
    note?: string;
  },
): InventoryMovementRecord {
  const k = balanceKey(params.warehouseCode, params.locationCode, params.sku, params.batchNumber);
  const b = balances.get(k) ?? emptyBuckets();
  const targetKey=params.destinationLocation?balanceKey(params.warehouseCode,params.destinationLocation,params.sku,params.batchNumber):k;
  const target=targetKey===k?b:balances.get(targetKey)??emptyBuckets();
  let balanceFromAfter: number | null = null;
  let balanceToAfter: number | null = null;

  if (params.bucketFrom !== "EXTERNAL" && params.bucketFrom !== params.bucketTo) {
    const nextFrom = b[params.bucketFrom] - params.qty;
    check(
      nextFrom >= 0,
      `Insufficient ${params.bucketFrom} stock at ${params.locationCode} for ${params.sku} / ${params.batchNumber} (have ${b[params.bucketFrom]}, need ${params.qty}). Negative inventory is blocked.`,
    );
    b[params.bucketFrom] = nextFrom;
    balanceFromAfter = nextFrom;
  }
  if (params.bucketTo !== "EXTERNAL" && params.bucketFrom !== params.bucketTo) {
    target[params.bucketTo] += params.qty;
    balanceToAfter = target[params.bucketTo];
  } else if (params.bucketFrom !== "EXTERNAL" && params.bucketFrom === params.bucketTo) {
    check(
      b[params.bucketFrom] >= params.qty,
      `Cannot verify ${params.qty} units in ${params.bucketFrom}: only ${b[params.bucketFrom]} present at ${params.locationCode}.`,
    );
    balanceFromAfter = b[params.bucketFrom];
    balanceToAfter = b[params.bucketTo];
  }
  balances.set(k, b);
  balances.set(targetKey,target);

  return {
    id: `mov_${randomUUID().slice(0, 12)}`,
    seq: nextSeq,
    at: new Date().toISOString(),
    type: params.type,
    warehouseCode: norm(params.warehouseCode),
    locationCode: norm(params.locationCode),
    sku: norm(params.sku),
    batchNumber: norm(params.batchNumber),
    ...(params.expiryDate ? { expiryDate: params.expiryDate } : {}),
    qty: params.qty,
    bucketFrom: params.bucketFrom,
    bucketTo: params.bucketTo,
    balanceFromAfter,
    balanceToAfter,
    ref: params.ref,
    actor: params.actor,
    ...(params.destinationLocation ? {destinationLocation:params.destinationLocation}:{}),
    ...(params.clientOpId ? { clientOpId: params.clientOpId } : {}),
    ...(params.note ? { note: params.note } : {}),
  };
}

export function buildOptimalPicklist(params: {
  warehouseCode: string;
  strategy: "FEFO" | "FIFO";
  sku: string;
  requestedQty: number;
  balances: Map<string, BucketBalances>;
  binMap: Map<string, BinLocationRecord>;
  batchMeta: Map<string, { expiryDate?: string; receivedAt?: string }>;
  recallMap: Map<string, RecallHoldRecord>;
}) {
  const wh = norm(params.warehouseCode);
  const skuKey = norm(params.sku);
  const todayIso = today();
  const candidates: Array<{
    locationCode: string;
    batchNumber: string;
    available: number;
    pickSequence: number;
    expiryDate: string;
    receivedAt: string;
  }> = [];

  for (const [k, bal] of params.balances.entries()) {
    if (bal.available <= 0) continue;
    const [bWh, bLoc, bSku, bBatch] = k.split("|");
    if (bWh !== wh || bSku !== skuKey) continue;
    if (params.recallMap.get(`${bSku}|${bBatch}`)?.active) continue;
    const meta = params.batchMeta.get(`${bSku}|${bBatch}`);
    if (meta?.expiryDate && meta.expiryDate <= todayIso) continue;
    const bin = params.binMap.get(bLoc);
    if (!bin?.active || bin.warehouseCode !== wh || ["QUARANTINE","RETURNS"].includes(bin.zoneType)) continue;
    candidates.push({
      locationCode: bLoc,
      batchNumber: bBatch,
      available: bal.available,
      pickSequence: bin?.pickSequence ?? 999999,
      expiryDate: meta?.expiryDate ?? "9999-12-31",
      receivedAt: meta?.receivedAt ?? "9999-12-31",
    });
  }

  candidates.sort((a, b) => {
    if (params.strategy === "FEFO") {
      const exp = a.expiryDate.localeCompare(b.expiryDate);
      if (exp !== 0) return exp;
    } else {
      const rec = a.receivedAt.localeCompare(b.receivedAt);
      if (rec !== 0) return rec;
    }
    return a.pickSequence - b.pickSequence;
  });

  let remaining = params.requestedQty;
  const picks: Array<{
    step: number;
    locationCode: string;
    pickSequence: number;
    batchNumber: string;
    expiryDate: string;
    pickQty: number;
    qrPayload: string;
  }> = [];
  for (const c of candidates) {
    if (remaining <= 0) break;
    const qty = Math.min(remaining, c.available);
    picks.push({
      step: picks.length + 1,
      locationCode: c.locationCode,
      pickSequence: c.pickSequence,
      batchNumber: c.batchNumber,
      expiryDate: c.expiryDate === "9999-12-31" ? "" : c.expiryDate,
      pickQty: qty,
      qrPayload: makeQrPayload(c.locationCode),
    });
    remaining -= qty;
  }

  // Re-order final route strictly by warehouse pickSequence for minimal walking distance
  const routeOrdered = [...picks]
    .sort((a, b) => a.pickSequence - b.pickSequence)
    .map((p, idx) => ({ ...p, step: idx + 1 }));

  return {
    warehouseCode: wh,
    strategy: params.strategy,
    sku: skuKey,
    requestedQty: params.requestedQty,
    allocatedQty: params.requestedQty - remaining,
    shortfallQty: remaining,
    picks: routeOrdered,
  };
}

export function getBinPhysicalUnits(balances: Map<string, BucketBalances>, locationCode: string): number {
  const loc = norm(locationCode);
  let total = 0;
  for (const [k, bal] of balances.entries()) {
    if (k.split("|")[1] !== loc) continue;
    total += bal.available + bal.reserved + bal.damaged + bal.quarantined + bal.expired + bal.returned;
  }
  return total;
}

export function assertBinCapacity(
  balances: Map<string, BucketBalances>,
  bin: BinLocationRecord,
  incomingUnits: number,
) {
  const used = getBinPhysicalUnits(balances, bin.locationCode);
  check(
    used + incomingUnits <= bin.capacityUnits,
    `Bin ${bin.locationCode} capacity exceeded (used ${used} + ${incomingUnits} > ${bin.capacityUnits} max units).`,
  );
}

export function verifyLedgerIntegrity(
  movements: InventoryMovementRecord[],
  balances: Map<string, BucketBalances>,
) {
  let negativeBucketViolations = 0;
  for (const bal of balances.values()) {
    for (const bucket of STOCK_BUCKETS) {
      if (bal[bucket] < 0) negativeBucketViolations += 1;
    }
  }
  const seenClientOps = new Set<string>();
  let doubleAllocationCount = 0;
  const replay = new Map<string, BucketBalances>();
  const digest = createHash("sha256");
  let inconsistencies = 0;
  for (const [i, m] of movements.entries()) {
    if (m.clientOpId) {
      if (seenClientOps.has(m.clientOpId)) doubleAllocationCount++;
      seenClientOps.add(m.clientOpId);
    }
    digest.update(JSON.stringify(m));
    const key = balanceKey(m.warehouseCode,m.locationCode,m.sku,m.batchNumber);
    const b = replay.get(key) ?? emptyBuckets();
    const targetKey=m.destinationLocation?balanceKey(m.warehouseCode,m.destinationLocation,m.sku,m.batchNumber):key;
    const target=targetKey===key?b:replay.get(targetKey)??emptyBuckets();
    if(m.seq !== i+1 || !Number.isSafeInteger(m.qty) || m.qty < (m.type === "CYCLE_COUNT" ? 0 : 1)) inconsistencies++;
    if(m.bucketFrom !== m.bucketTo){
      if(m.bucketFrom !== "EXTERNAL") b[m.bucketFrom] -= m.qty;
      if(m.bucketTo !== "EXTERNAL") target[m.bucketTo] += m.qty;
    }
    if((m.bucketFrom === "EXTERNAL" ? null : b[m.bucketFrom]) !== m.balanceFromAfter ||
       (m.bucketTo === "EXTERNAL" ? null : target[m.bucketTo]) !== m.balanceToAfter) inconsistencies++;
    if(STOCK_BUCKETS.some(bucket=>b[bucket]<0)) negativeBucketViolations++;
    replay.set(key,b);
    replay.set(targetKey,target);
  }
  for(const key of new Set([...balances.keys(), ...replay.keys()])){
    if(STOCK_BUCKETS.some(bucket=>balances.get(key)?.[bucket] !== replay.get(key)?.[bucket])) inconsistencies++;
  }
  return {
    valid: !negativeBucketViolations && !doubleAllocationCount && !inconsistencies,
    inconsistencies,
    movementsChecked: movements.length,
    negativeBucketViolations,
    doubleAllocationCount,
    digest: digest.digest("hex"),
  };
}

export function buildWorkerProductivity(movements: InventoryMovementRecord[]) {
  const byActor = new Map<
    string,
    {
      actor: string;
      totalActions: number;
      totalUnitsHandled: number;
      receipts: number;
      putaways: number;
      picks: number;
      packs: number;
      dispatches: number;
      adjustments: number;
      transfers: number;
    }
  >();
  for (const m of movements) {
    if(m.type==="TRANSFER_IN"&&m.bucketTo==="EXTERNAL")continue;
    const row = byActor.get(m.actor) ?? {
      actor: m.actor,
      totalActions: 0,
      totalUnitsHandled: 0,
      receipts: 0,
      putaways: 0,
      picks: 0,
      packs: 0,
      dispatches: 0,
      adjustments: 0,
      transfers: 0,
    };
    row.totalActions += 1;
    row.totalUnitsHandled += m.qty;
    if (m.type === "GOODS_RECEIPT") row.receipts += 1;
    else if (m.type === "PUTAWAY") row.putaways += 1;
    else if (m.type === "PICK") row.picks += 1;
    else if (m.type === "PACK_VERIFY") row.packs += 1;
    else if (m.type === "DISPATCH_VERIFY") row.dispatches += 1;
    else if (m.type === "ADJUSTMENT" || m.type === "CYCLE_COUNT") row.adjustments += 1;
    else if (m.type === "TRANSFER_IN" || m.type === "TRANSFER_OUT") row.transfers += 1;
    byActor.set(m.actor, row);
  }
  return [...byActor.values()].sort((a, b) => b.totalActions - a.totalActions);
}

export function resolveScanCode(
  codeRaw: string,
  bins: BinLocationRecord[],
  skus: SkuMaster[],
  batches: InventoryBatchRecord[],
  balances: Map<string, BucketBalances>,
) {
  const code = codeRaw.trim();
  const upper = code.toUpperCase();
  if (upper.startsWith("PSLOC:")) {
    const loc = upper.slice(6).replaceAll(":", "/");
    const bin = bins.find((b) => b.locationCode === loc);
    if (bin) {
      const contents = [...balances.entries()]
        .filter(([k]) => k.split("|")[1] === bin.locationCode)
        .map(([k, bal]) => {
          const [, , sku, batch] = k.split("|");
          return { sku, batch, ...bal };
        });
      return { kind: "BIN" as const, bin, contents };
    }
  }
  const byBinBarcode = bins.find((b) => b.barcode === code || b.locationCode === upper);
  if (byBinBarcode) {
    const contents = [...balances.entries()]
      .filter(([k]) => k.split("|")[1] === byBinBarcode.locationCode)
      .map(([k, bal]) => {
        const [, , sku, batch] = k.split("|");
        return { sku, batch, ...bal };
      });
    return { kind: "BIN" as const, bin: byBinBarcode, contents };
  }
  const sku = skus.find((s) => s.ean13Barcode === code || norm(s.internalSku) === upper);
  if (sku) {
    const stock = [...balances.entries()]
      .filter(([k]) => k.split("|")[2] === norm(sku.internalSku))
      .map(([k, bal]) => {
        const [warehouse, location, , batch] = k.split("|");
        return { warehouse, location, batch, ...bal };
      });
    return { kind: "SKU" as const, sku: { internalSku: sku.internalSku, title: sku.title, ean13Barcode: sku.ean13Barcode, hsnCode: sku.hsnCode }, stock };
  }
  const locations = [...balances].filter(([key])=>key.split("|")[3] === upper).map(([key,b])=>{
    const [warehouse,location,sku,batch] = key.split("|");
    return { warehouse, location, sku, batch, ...b };
  });
  if(locations.length) return {kind:"BATCH" as const, batchNumber:upper,stock:locations};
  const batch = batches.find((b) => norm(b.batchNumber) === upper);
  if (batch) {
    return { kind: "BATCH" as const, batch: { id: batch.id, sku: batch.internalSku, batchNumber: batch.batchNumber, warehouseLocation: batch.warehouseLocation, expiryDate: batch.expiryDate, qtyAvailable: batch.qtyAvailable } };
  }
  return { kind: "NOT_FOUND" as const, code };
}

export function buildWmsExportCsv(
  type: "locations" | "balances" | "ledger" | "transfers",
  data: {
    bins: BinLocationRecord[];
    balanceRows: Array<{ warehouseCode: string; locationCode: string; sku: string; batchNumber: string; expiryDate?:string;hold?:string;pickable?:number } & BucketBalances>;
    movements: InventoryMovementRecord[];
    transfers: WarehouseTransferRecord[];
  },
): { fileName: string; csv: string } {
  const row = toSafeCsvRow;
  if (type === "locations") {
    const header = ["Location Code", "Warehouse", "Zone", "Zone Type", "Rack", "Shelf", "Bin", "Pick Seq", "Capacity", "Barcode", "QR Payload"];
    return {
      fileName: "pulseshelf-wms-locations.csv",
      csv: [row(header), ...data.bins.map((b) => row([b.locationCode, b.warehouseCode, b.zone, b.zoneType, b.rack, b.shelf, b.bin, b.pickSequence, b.capacityUnits, b.barcode, b.qrPayload]))].join("\n"),
    };
  }
  if (type === "ledger") {
    const header = ["Seq", "At", "Type", "Warehouse", "Location", "SKU", "Batch", "Qty", "From", "To", "From After", "To After", "Ref", "Actor", "ClientOpId","Destination","Expiry","Note"];
    return {
      fileName: "pulseshelf-wms-ledger.csv",
      csv: [row(header), ...data.movements.map((m) => row([m.seq, m.at, m.type, m.warehouseCode, m.locationCode, m.sku, m.batchNumber, m.qty, m.bucketFrom, m.bucketTo, m.balanceFromAfter ?? "", m.balanceToAfter ?? "", m.ref, m.actor,m.clientOpId,m.destinationLocation,m.expiryDate,m.note]))].join("\n"),
    };
  }
  if (type === "transfers") {
    const header = ["ID", "From WH", "From Loc", "To WH", "To Loc", "SKU", "Batch", "Qty", "Status", "Ref", "Initiated By", "Initiated At", "Received At"];
    return {
      fileName: "pulseshelf-wms-transfers.csv",
      csv: [row(header), ...data.transfers.map((t) => row([t.id, t.fromWarehouse, t.fromLocation, t.toWarehouse, t.toLocation, t.sku, t.batchNumber, t.qty, t.status, t.ref, t.initiatedBy, t.initiatedAt, t.receivedAt ?? ""]))].join("\n"),
    };
  }
  const header = ["Warehouse", "Location", "SKU", "Batch", "Available", "Reserved", "Damaged", "Quarantined", "In Transit", "Expired", "Returned","Expiry date","Hold","Ready to pick"];
  return {
    fileName: "pulseshelf-wms-balances.csv",
    csv: [row(header), ...data.balanceRows.map((b) => row([b.warehouseCode, b.locationCode, b.sku, b.batchNumber, b.available, b.reserved, b.damaged, b.quarantined, b.inTransit, b.expired, b.returned,b.expiryDate,b.hold,b.pickable]))].join("\n"),
  };
}

import { ForbiddenException } from "@nestjs/common";
import type { z } from "zod";
import { check, norm, today } from "../tax/finance";
import {
  applyMovementToBalances,
  assertBinCapacity,
  balanceKey,
  DEFAULT_BUCKETS_FOR_MOVEMENT,
  emptyBuckets,
  getBinPhysicalUnits,
  type WarehousePermissionRecord,
  type reconstructWmsState,
  type WmsExecuteSchema,
  type InventoryMovementRecord,
} from "./wms-advanced";

export type State = ReturnType<typeof reconstructWmsState>;
type Right = Extract<keyof WarehousePermissionRecord, `can${string}`>;
type Input = z.infer<typeof WmsExecuteSchema>;
type Actor = { email: string; finance: boolean };
type Lot = { internalSku: string; batchNumber: string; expiryDate: string };

export function allow(state: State, actor: Actor, wh: string, right: Right) {
  const perm = state.permissions.find(
    (p) => p.warehouseCode === wh && p.userEmail === actor.email.toLowerCase(),
  );
  if (perm && !perm[right] && (!actor.finance || right === "canApproveAdjustment"))
    throw new ForbiddenException("Warehouse permission denied for " + wh + " (" + right + ").");
}
export function location(state: State, wh: string, loc: string) {
  const bin = state.binMap.get(loc);
  check(
    state.warehouseMap.get(wh)?.active && bin?.active && bin.warehouseCode === wh,
    "Choose an active bin in warehouse " + wh + ".",
  );
  return bin;
}
export function used(state: State, wh: string) {
  let n = 0;
  for (const [key, b] of state.balances)
    if (key.split("|")[0] === wh)
      n += b.available + b.reserved + b.damaged + b.quarantined + b.expired + b.returned;
  return n;
}
export function capacity(state: State, wh: string, loc: string, qty: number) {
  const bin = location(state, wh, loc);
  assertBinCapacity(state.balances, bin, qty);
  check(
    used(state, wh) + qty <= state.warehouseMap.get(wh)!.maxCapacityUnits,
    "Warehouse capacity exceeded at " + wh,
  );
}
export function checkLayout(state: State, wh: string, active: boolean, limit: number, loc?: string) {
  const occupied = loc ? getBinPhysicalUnits(state.balances, loc) : used(state, wh);
  check(limit >= occupied, "Capacity is below current occupancy.");
  if (!active) {
    const busy = [...state.balances].some(
      ([k, b]) => k.split("|")[0] === wh && (!loc || k.split("|")[1] === loc) && b.inTransit > 0,
    );
    const expected = state.transfers.some(
      (t) => t.status === "IN_TRANSIT" && t.toWarehouse === wh && (!loc || t.toLocation === loc),
    );
    check(!occupied && !busy && !expected, "Remove stock and complete all transfers before deactivating.");
  }
}
export function lotExpiry(state: State, lots: Lot[], sku: string, batch: string, date?: string) {
  const dates = new Set(
    [
      ...lots
        .filter((b) => norm(b.internalSku) === sku && norm(b.batchNumber) === batch)
        .map((b) => b.expiryDate),
      ...state.movementsChrono
        .filter((m) => m.sku === sku && m.batchNumber === batch)
        .map((m) => m.expiryDate),
    ].filter((d): d is string => !!d),
  );
  check(!date || !dates.size || [...dates].every((d) => d === date), "Expiry conflicts with this batch.");
  return [...dates].sort()[0] || date;
}
export function saleable(state: State, sku: string, batch: string, expiry?: string) {
  check(!state.recallMap.get(sku + "|" + batch)?.active, "Batch is under recall.");
  check(!expiry || expiry > today(), "Batch has expired.");
}
export function stockCount(
  state: State,
  wh: string,
  loc: string,
  sku: string,
  batch: string,
  bucket: keyof ReturnType<typeof emptyBuckets>,
) {
  location(state, wh, loc);
  check(
    bucket !== "inTransit" && bucket !== "reserved",
    "Use shipment or reservation movements for committed units.",
  );
  return state.balances.get(balanceKey(wh, loc, sku, batch))?.[bucket] ?? 0;
}
export function permission(type: Input["type"]): Right {
  if (["PACK_VERIFY"].includes(type)) return "canPack";
  if (["DISPATCH_VERIFY", "DELIVERY_CONFIRM"].includes(type)) return "canDispatch";
  if (["RESERVE", "PICK", "RELEASE"].includes(type)) return "canPick";
  if (["DAMAGE_MARK", "QUARANTINE_MOVE", "EXPIRY_HOLD"].includes(type)) return "canAdjust";
  return "canReceive";
}
// A document can be picked, packed, and shipped in parts. Each step consumes its own predecessor.
export function pipeline(movements: InventoryMovementRecord[], key: string, ref: string) {
  let reserved = 0,
    picked = 0,
    packed = 0,
    shipped = 0;
  for (const m of movements) {
    if (m.ref !== ref || balanceKey(m.warehouseCode, m.locationCode, m.sku, m.batchNumber) !== key) continue;
    if (m.type === "RESERVE") reserved += m.qty;
    if (m.type === "PICK") {
      reserved -= m.qty;
      picked += m.qty;
    }
    if (m.type === "PACK_VERIFY") {
      picked -= m.qty;
      packed += m.qty;
    }
    if (m.type === "DISPATCH_VERIFY") {
      packed -= m.qty;
      shipped += m.qty;
    }
    if (m.type === "DELIVERY_CONFIRM") shipped -= m.qty;
    if (m.type === "RELEASE") {
      let n = m.qty;
      const unpack = Math.min(n, packed);
      packed -= unpack;
      n -= unpack;
      const unpick = Math.min(n, picked);
      picked -= unpick;
      n -= unpick;
      reserved -= n;
    }
  }
  return { reserved, picked, packed, shipped };
}
export function move(
  state: State,
  actor: Actor,
  skus: Set<string>,
  lots: Lot[],
  input: Input,
  stale = false,
) {
  const { qty, type, ref, clientOpId } = input;
  const wh = norm(input.warehouseCode),
    loc = norm(input.locationCode),
    sku = norm(input.sku),
    batch = norm(input.batchNumber);
  allow(state, actor, wh, permission(type));
  const key = balanceKey(wh, loc, sku, batch);
  const destinationLocation = input.destinationLocation ? norm(input.destinationLocation) : undefined;
  check(!destinationLocation || type === "PUTAWAY", "Destination is only valid for putaway.");
  const prior = clientOpId && state.movementsChrono.find((m) => m.clientOpId === clientOpId);
  if (prior) {
    check(
      prior.type === type &&
        prior.actor === actor.email &&
        prior.ref === ref &&
        prior.qty === qty &&
        prior.destinationLocation === destinationLocation &&
        prior.note === input.note &&
        (!input.expiryDate || prior.expiryDate === input.expiryDate) &&
        balanceKey(prior.warehouseCode, prior.locationCode, prior.sku, prior.batchNumber) === key,
      "Operation ID already belongs to a different movement.",
    );
    return null;
  }
  check(!stale, "Stock version changed. Refresh and review before retrying.");
  const bin = location(state, wh, loc);
  check(skus.has(sku), "Unknown SKU " + sku);
  const expiryDate = lotExpiry(state, lots, sku, batch, input.expiryDate);
  if (type === "GOODS_RECEIPT" || type === "RETURN_IN") capacity(state, wh, loc, qty);
  if (["PUTAWAY", "RESERVE", "PICK", "PACK_VERIFY", "DISPATCH_VERIFY"].includes(type)) {
    saleable(state, sku, batch, expiryDate);
    const dest = destinationLocation ? location(state, wh, destinationLocation) : bin;
    if (dest.locationCode !== loc) assertBinCapacity(state.balances, dest, qty);
    check(!["QUARANTINE", "RETURNS"].includes(dest.zoneType), "Choose a saleable storage bin.");
  }
  const flow = pipeline(state.movementsChrono, key, ref);
  if (type === "PICK") check(flow.reserved >= qty, "Reserve this quantity against the same reference first.");
  if (type === "PACK_VERIFY")
    check(flow.picked >= qty, "Pick this quantity against the same reference first.");
  if (type === "DISPATCH_VERIFY")
    check(flow.packed >= qty, "Pack this quantity against the same reference first.");
  if (type === "DELIVERY_CONFIRM")
    check(flow.shipped >= qty, "Confirm only dispatched units for this reference.");
  if (type === "RELEASE")
    check(
      flow.reserved + flow.picked + flow.packed >= qty,
      "Release only outstanding reservations for this reference.",
    );
  const dir = DEFAULT_BUCKETS_FOR_MOVEMENT[type];
  const held =
    type === "RELEASE" &&
    (state.recallMap.get(sku + "|" + batch)?.active || (expiryDate && expiryDate <= today()));
  const m = applyMovementToBalances(state.balances, state.movementsChrono.length + 1, {
    ...input,
    destinationLocation,
    expiryDate,
    bucketFrom: dir.from,
    bucketTo: held ? "quarantined" : dir.to,
    actor: actor.email,
  });
  state.movementsChrono.push(m);
  return m;
}

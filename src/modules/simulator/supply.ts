import { omsOrderKey, type MarketplaceRule,type OrderMetaRecord } from "./oms-enterprise";
import { allocate } from "../profitability/margins";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { check, norm, today, active, scheduledInvoices, invoiceItems, invoiceCovers, invoiceAllocation } from "../tax/finance";
import { paisa, safe, balance } from "../../common/finance";
import type {
  DatabaseSchema,
  InventoryBatchRecord as Lot,
  PoRecord as PO,
  RateCard,
} from "../../database/database.types";
const ref = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .regex(/^[^\x00-\x1f]+$/);
const tag = ref.transform(norm);
const qty = z.number().int().positive().max(100000000);
const date = z.string().date();
const order = { po: ref, evidence: ref };
const shipment = { asn: ref, evidence: ref };
const stock = { lot: ref, warehouse: tag, qty, evidence: ref };
const scan = z
  .object({
    lot: ref,
    batch: tag,
    ean: z.string().regex(/^\d{13}$/),
    mrp: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/),
    label: z.literal(true),
  })
  .strict();
const factor = z.number().min(0.1).max(5);
export const action = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("planning"),
      sku: tag,
      moq: qty,
      pack: qty,
      analog: tag.optional(),
      scale: factor,
      evidence: ref,
    })
    .strict(),
  z
    .object({ kind: z.literal("route"), city: tag, warehouse: tag.nullable(), evidence: ref })
    .strict(),
  z
    .object({
      kind: z.literal("vendorReceipt"),
      supplier: tag,
      receipt: tag,
      sku: tag,
      warehouse: tag,
      ordered: qty,
      received: qty,
      rejected: qty.or(z.literal(0)),
      due: date,
      arrived: date,
      reason: ref.optional(),
      evidence: ref,
    })
    .strict(),
  z.object({ kind: z.literal("accept"), ...order, due: date }),
  z.object({ kind: z.literal("reject"), ...order }),
  z.object({kind:z.literal("withdraw"),...order}),
  z.object({ kind: z.literal("revise"), ...order, due: date }),
  z.object({
    kind: z.literal("reserve"),
    ...order,
    warehouse: tag,
    qty,
    dispatch: date,
    appointment: date,
  }),
  z.object({kind:z.literal("pick"),...shipment}),
  z.object({kind:z.literal("pack"),...shipment}),
  z.object({ kind: z.literal("cancel"), ...shipment }),
  z.object({ kind: z.literal("inspect"), ...shipment, scans: z.array(scan).min(1) }),
  z.object({ kind: z.literal("approve"), ...shipment }),
  z.object({ kind: z.literal("dispatch"), ...shipment }),
  z.object({ kind: z.literal("deliver"), ...shipment }),
  z.object({
    kind: z.literal("receive"),
    ...shipment,
    grn: ref,
    accepted: z.array(z.number().int().min(0)).optional(),
  }),
  z.object({ kind: z.literal("transfer"), ...stock, to: tag }),
  z.object({ kind: z.literal("increase"), ...stock }),
  z.object({ kind: z.literal("decrease"), ...stock }),
  z.object({ kind: z.literal("damage"), ...stock }),
  z.object({ kind: z.literal("rtv"), ...stock, source: z.enum(["free", "damaged", "quarantine"]) }),
  z.object({ kind: z.literal("disposition"), lot: ref, shipment: ref, evidence: ref }),
  z.object({ kind: z.literal("recall"), lot: ref, evidence: ref }),
  z.object({ kind: z.literal("closeRecall"), lot: ref, evidence: ref }),
  z.object({
    kind: z.literal("plan"),
    sku: tag,
    supplier: ref,
    lead: z.number().int().min(1).max(365),
    season: factor,
    festival: factor,
    promotion: factor,
    until: date,
    evidence: ref,
  }),
  z.object({
    kind: z.literal("demand"),
    sku: tag,
    date,
    qty: z.number().int().min(0).max(100000000),
    evidence: ref,
  }),
]);
type Action = z.infer<typeof action>|{kind:"returnQuarantine";lot:string;warehouse:string;qty:number;evidence:string};
type Of<K extends Action["kind"]> = Extract<Action, { kind: K }>;
type Picked = {
  lot: string;
  batch: string;
  warehouse: string;
  qty: number;
  expiry: string;
  minimum: number;
  remaining: number;
  cost: number | null;
};
type Bin = {
  lot: string;
  warehouse: string;
  free: number;
  held: number;
  damaged: number;
  quarantine: number;
};
type Delivery = {
  asn: string;
  key: string;
  state:
    | "Picked" | "Packed" | "Reserved"
    | "Inspected"
    | "Approved"
    | "Dispatched"
    | "Delivered"
    | "Received"
    | "Cancelled";
  dispatch: string;
  appointment: string;
  qty: number;
  picks: Picked[];
  inspector?: string;
  scans?: Of<"inspect">["scans"];
  delivery?: string;
  accepted?: number[];
  grn?: DatabaseSchema["grnRecords"][number];
  po: PO;
  due: string;
};
export type SupplyEvent = {
  id: string;
  organizationId: string;
  sequence: number;
  actor: string;
  authorId: string;
  createdAt: string;
  payload: {
    input: Action;
    key?: string;
    po?: PO;
    delivery?: Delivery;
    changes: { before: Bin; after: Bin }[];
  };
};
export type Data = Pick<
  DatabaseSchema,
  | "supplyEvents"
  | "inventoryBatches"
  | "poRecords"
  | "grnRecords"
  | "skus"
  | "rateCards"
  | "reconciliations"
  | "payoutRecords"
  | "financeEvents"
> & Partial<Pick<DatabaseSchema, "sorSnapshots">> & {oms?:{wmsHolds?:string[];rules:MarketplaceRule[];meta:OrderMetaRecord[];created:string[]}};
const day = 86400000;
const days = (end: string, start: string) => (Date.parse(end) - Date.parse(start)) / day;
const sum = (nums: number[]) => nums.reduce((a, b) => safe(a + b), 0);
const line = (r: Pick<PO, "platform" | "poNumber" | "internalSku">) =>
  JSON.stringify([r.platform, norm(r.poNumber), norm(r.internalSku)]);
const binKey = (id: string, warehouse: string) => JSON.stringify([id, warehouse]);
export function eanValid(s: string) {
  return (
    /^\d{13}$/.test(s) &&
    !/^0+$/.test(s) &&
    [...s].reduce((v, n, i) => v + Number(n) * (i % 2 ? 3 : 1), 0) % 10 === 0
  );
}
function cardFor(po: Pick<PO, "platform" | "internalSku">, cards: RateCard[], when: string) {
  const matching = cards
    .filter(
      (c) =>
        c.platform === po.platform &&
        (!c.effectiveFrom || c.effectiveFrom.slice(0, 10) <= when) &&
        (!c.effectiveTo || c.effectiveTo.slice(0, 10) >= when),
    )
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  return [
    matching.find((x) => norm(x.categoryOrSku) === norm(po.internalSku)),
    matching.find((x) => norm(x.categoryOrSku) === "DEFAULT"),
  ];
}
export function threshold(
  po: Pick<PO, "platform" | "internalSku">,
  cards: RateCard[],
  when: string,
) {
  const [sku, base] = cardFor(po, cards, when);
  return (
    sku?.minShelfLifePct ??
    base?.minShelfLifePct ??
    { Blinkit: 70, Zepto: 65, Instamart: 65, Minutes: 60, BigBasket: null }[po.platform]
  );
}
export function remaining(l: Lot, at: string) {
  const span = days(l.expiryDate, l.manufacturedDate);
  return span > 0 && l.manufacturedDate <= today()
    ? Math.max(0, Math.floor((days(l.expiryDate, at) * 100) / span))
    : 0;
}
export function project(d: Data) {
  const bins = new Map<string, Bin>(),
    orders = new Map<string, { po: PO; due: string; withdrawn:boolean; rejected: boolean }>(),
    ships = new Map<string, Delivery>(),
    recalls = new Map<string, string>(),
    plans = new Map<string, Of<"plan">>(),
    history = new Map<string, Map<string, number>>();
  const lots = new Map(d.inventoryBatches.map((x) => [x.id, x]));
  for (const l of lots.values()) {
    const warehouse = norm(l.warehouseLocation);
    bins.set(binKey(l.id, warehouse), {
      lot: l.id,
      warehouse,
      free: l.qtyAvailable,
      held: 0,
      damaged: 0,
      quarantine: 0,
    });
  }
  for (const { payload: e } of d.supplyEvents) {
    const a = e.input;
    if (e.po && e.key)
      orders.set(e.key, { po: e.po, due: "due" in a ? a.due : "", withdrawn:a.kind==="withdraw",rejected: a.kind === "reject" });
    if (e.delivery) ships.set(e.delivery.asn, structuredClone(e.delivery));
    for (const { after } of e.changes) bins.set(binKey(after.lot, after.warehouse), { ...after });
    if (a.kind === "recall") recalls.set(a.lot, "Open");
    if (a.kind === "closeRecall") recalls.set(a.lot, "Closed");
    if (a.kind === "plan") plans.set(a.sku, a);
    if (a.kind === "demand") {
      const series = history.get(a.sku) ?? new Map<string, number>();
      series.set(a.date, a.qty);
      history.set(a.sku, series);
    }
  }
  for (const l of lots.values()) {
    if(d.oms?.wmsHolds?.includes(JSON.stringify([norm(l.internalSku),norm(l.batchNumber)])) && !recalls.has(l.id))
      recalls.set(l.id,"WMS hold");
  }
  const products = new Map(d.skus.map((s) => [norm(s.internalSku), s]));
  const imports = new Map<string, PO[]>();
  for (const po of d.poRecords) {
    const k = line(po),
      list = imports.get(k) ?? [];
    list.push(po);
    imports.set(k, list);
  }
  for (const l of lots.values())
    check(
      sum([...bins.values()].filter((x) => x.lot === l.id).map((x) => x.free)) === l.qtyAvailable,
      "Stock ledger mismatch for " + l.batchNumber,
    );
  return { bins, orders, ships, recalls, plans, history, lots, products, imports };
}
const inProgress = (s: Delivery) => ["Reserved", "Picked", "Packed", "Inspected", "Approved"].includes(s.state);
const occupied = (s: Delivery) => (s.state === "Cancelled" ? 0 : (s.grn?.grnAcceptedQty ?? s.qty));
function pendingRecall(id: string, d: Data, shipments: Delivery[]) {
  return shipments
    .filter(
      (s) =>
        !inProgress(s) &&
        s.state !== "Cancelled" &&
        s.picks.some((x) => x.lot === id) &&
        !d.supplyEvents.some(
          ({ payload: { input: a } }) =>
            a.kind === "disposition" && a.lot === id && a.shipment === s.asn,
        ),
    )
    .map((s) => s.asn);
}
export function change(
  d: Data,
  input: Action,
  user: { id: string; email: string; activeOrganizationId: string },
  role: string,
) {
  const { bins, orders, ships, recalls, lots, products } = project(d);
  const original = structuredClone(bins);
  const event: SupplyEvent = {
    id: randomUUID(),
    organizationId: user.activeOrganizationId,
    sequence: d.supplyEvents.length + 1,
    actor: user.email,
    authorId: user.id,
    createdAt: new Date().toISOString(),
    payload: { input, changes: [] },
  };
  const e = event.payload,
    now = today();
  function bin(id: string, wh: string) {
    const key = binKey(id, wh),
      b = bins.get(key) ?? { lot: id, warehouse: wh, free: 0, held: 0, damaged: 0, quarantine: 0 };
    bins.set(key, b);
    return b;
  }
  if ("po" in input) {
    const po = d.poRecords.find((x) => x.id === input.po);
    check(po && Number.isSafeInteger(po.poQty) && po.poQty > 0, "Choose a valid imported PO line");
    const key = line(po),
      prior = orders.get(key),
      linked = [...ships.values()].filter((s) => s.key === key);
    e.key = key;
    const omsKey=omsOrderKey(po.platform,po.poNumber,po.internalSku);
    const meta=d.oms?.meta.find(m=>m.key===omsKey);
    check(!meta?.cancelled,"Order has been cancelled in OMS");
    if (input.kind === "reserve") {
      const rule=d.oms?.rules.find(r=>r.platform===po.platform&&(r.updatedAt||d.oms?.created.includes(po.id)));
      if(rule)check(linked.filter(s=>s.state!=="Cancelled").length<rule.maxSplitShipments,"Marketplace split limit reached");
      if(meta?.appointment) check(input.appointment===new Date(Date.parse(meta.appointment.slotStart)+19800000).toISOString().slice(0,10),"Use the confirmed OMS appointment date (IST)");
      check(
        prior && !prior.withdrawn && !prior.rejected && prior.po.id === po.id,
        "Accept this PO version before reserving",
      );
      check(
        input.dispatch >= now && input.appointment >= input.dispatch,
        "Check dispatch and appointment dates",
      );
      check(
        input.qty + sum(linked.map(occupied)) <= po.poQty,
        "Reservation exceeds remaining order",
      );
      const baseMinimum=threshold(po,d.rateCards,input.appointment);
      const minimum=rule?Math.max(baseMinimum??0,rule.minShelfLifePct):baseMinimum;
      check(minimum != null, "Configure the marketplace shelf-life rule first");
      let left = input.qty;
      const picks: Picked[] = [];
      const eligible = [...lots.values()]
        .filter(
          (l) =>
            norm(l.internalSku) === norm(po.internalSku) &&
            !recalls.has(l.id) &&
            l.expiryDate > input.appointment &&
            remaining(l, input.appointment) >= minimum &&
            l.manufacturedDate <= now,
        )
        .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate) || a.id.localeCompare(b.id));
      for (const l of eligible) {
        const b = bin(l.id, input.warehouse),
          n = Math.min(b.free, left);
        if (!n) continue;
        const product = products.get(norm(l.internalSku));
        picks.push({
          lot: l.id,
          batch: l.batchNumber,
          warehouse: b.warehouse,
          qty: n,
          expiry: l.expiryDate,
          remaining: remaining(l, input.appointment),
          minimum,
          cost: product?.baseCogs ? paisa(product.baseCogs) : null,
        });
        b.free -= n;
        b.held += n;
        left -= n;
        if (!left) break;
      }
      check(!left, "Insufficient eligible stock. Short by " + left + " units");
      e.delivery = {
        asn: "ASN-" + event.id,
        key,
        po,
        due: prior.due,
        state: "Reserved",
        picks,
        dispatch: input.dispatch,
        appointment: input.appointment,
        qty: input.qty,
      };
    } else {
      if(input.kind==="withdraw"){
        check(prior&&!prior.rejected&&!prior.withdrawn&&prior.po.id===po.id,"Choose an accepted PO");
        check(linked.every(s=>s.state==="Cancelled")&&!d.grnRecords.some(g=>line(g)===key)&&!d.payoutRecords.some(p=>line(p)===key)&&!d.reconciliations.some(r=>!r.inactive&&line(r)===key),"Cancel reservations first. Orders with shipment or settlement evidence cannot be withdrawn.");
      }else if (input.kind === "revise") {
        check(prior && !linked.some(inProgress), "Cancel outstanding reservations before revising");
        check(
          po.poQty >= sum(linked.map(occupied)),
          "Revision below fulfilled or in-transit units",
        );
      } else check(!prior, "This line already has a decision. Use revise.");
      e.po = po;
    }
  } else if ("asn" in input) {
    const s = ships.get(input.asn);
    check(s, "Unknown shipment");
    e.delivery = s;
    e.key = s.key;
    const product = products.get(norm(s.po.internalSku));
    const rule=d.oms?.rules.find(r=>r.platform===s.po.platform&&(r.updatedAt||d.oms?.created.includes(s.po.id)));
    function verify(scans: Of<"inspect">["scans"]) {
      check(
        product && scans.length === s!.picks.length,
        "Check SKU master and scan every picked lot",
      );
      const at = s!.appointment > now ? s!.appointment : now,
        minimum = threshold(s!.po, d.rateCards, at) ?? rule?.minShelfLifePct;
      for (const p of s!.picks) {
        const l = lots.get(p.lot),
          v = scans.find((x) => x.lot === p.lot);
        check(
          l && v && v.batch === norm(l.batchNumber) && !recalls.has(p.lot),
          "Wrong or recalled batch",
        );
        check(
          minimum != null && l.expiryDate > at && remaining(l, at) >= Math.max(p.minimum, minimum, rule?.minShelfLifePct ?? 0),
          "Shelf-life gate failed",
        );
        check(eanValid(v.ean) && product.ean13Barcode === v.ean, "Invalid EAN or SKU mismatch");
        check(
          paisa(v.mrp) > 0 &&
            paisa(product.mrp) === paisa(v.mrp) &&
            (l.mrpInr == null || paisa(l.mrpInr) === paisa(v.mrp)),
          "Printed MRP differs from master or lot",
        );
      }
    }
    if(input.kind==="pick"||input.kind==="pack")
      check(!s.picks.some(p=>recalls.has(p.lot)),"Shipment contains a recalled lot.");
    if(input.kind==="pick"){
      check(s.state==="Reserved","Reserve before picking");s.state="Picked";
    }else if(input.kind==="pack"){
      check(s.state==="Picked","Pick before packing");
      if(rule?.requireBarcodeQc){
        const meta=d.oms?.meta.find(m=>m.key===omsOrderKey(s.po.platform,s.po.poNumber,s.po.internalSku));
        for (const batch of new Set(s.picks.map((p) => norm(p.batch)))) {
          const scanned = meta?.barcodeScans.filter(
            (x) => x.asn === s.asn && x.matched && x.batchNumber === batch && x.ean === product?.ean13Barcode,
          ) ?? [];
          const required = s.picks.filter((p) => norm(p.batch) === batch);
          check(
            sum(scanned.map((x) => x.qty)) >= sum(required.map((p) => p.qty)),
            "Verify allocated batch quantities in OMS before packing",
          );
        }
      }
      s.state="Packed";
    }else if (input.kind === "cancel") {
      check(inProgress(s), "Only pending dispatches can be cancelled");
      for (const p of s.picks) {
        const b = bin(p.lot, p.warehouse);
        b.held -= p.qty;
        if (recalls.has(p.lot) && recalls.get(p.lot)!=="WMS hold") b.quarantine += p.qty;
        else b.free += p.qty;
      }
      s.state = "Cancelled";
    } else if (input.kind === "inspect") {
      check(inProgress(s) && s.state !== "Picked" && (!rule || s.state !== "Reserved"), "Pack picked goods before inspection and inspect before dispatch");
      verify(input.scans);
      s.scans = input.scans;
      s.inspector = user.id;
      s.state = "Inspected";
    } else if (input.kind === "approve") {
      check(
        s.state === "Inspected" && s.inspector !== user.id,
        "A different team member must approve QC",
      );
      verify(s.scans!);
      s.state = "Approved";
    } else if (input.kind === "dispatch") {
      check(
        s.state === "Approved" && now >= s.dispatch && now <= s.appointment,
        "Check QC approval and dispatch window",
      );
      verify(s.scans!);
      for (const p of s.picks) bin(p.lot, p.warehouse).held -= p.qty;
      s.state = "Dispatched";
    } else if (input.kind === "deliver") {
      check(s.state === "Dispatched", "Dispatch first");
      s.delivery = now;
      s.state = "Delivered";
    } else {
      check(s.state === "Delivered", "Record delivery before linking a GRN");
      const g = d.grnRecords.find((x) => x.id === input.grn);
      check(
        g &&
          line(g) === s.key &&
          g.invoicedQty === s.qty &&
          g.grnDate.slice(0, 10) >= s.delivery! &&
          g.grnDate.slice(0, 10) <= now &&
          Number.isSafeInteger(g.grnAcceptedQty) &&
          g.grnAcceptedQty >= 0 &&
          g.grnAcceptedQty <= s.qty,
        "Check PO, SKU, quantity and date on GRN",
      );
      check(![...ships.values()].some((x) => x.grn?.id === g.id), "GRN already used");
      s.accepted =
        input.accepted ??
        (g.grnAcceptedQty === s.qty
          ? s.picks.map((p) => p.qty)
          : s.picks.length === 1
            ? [g.grnAcceptedQty]
            : undefined);
      check(
        s.accepted &&
          s.accepted.length === s.picks.length &&
          sum(s.accepted) === g.grnAcceptedQty &&
          s.accepted.every((n, i) => n <= s.picks[i].qty),
        "Enter GRN accepted quantities for each picked batch",
      );
      s.grn = g;
      s.state = "Received";
    }
  } else if ("lot" in input) {
    const l = lots.get(input.lot);
    check(l, "Unknown batch");
    if(input.kind==="returnQuarantine"){const b=bin(l.id,input.warehouse);b.quarantine=safe(b.quarantine+input.qty)}else if (input.kind === "recall") {
      check(!recalls.has(l.id), "Already recalled");
      for (const b of bins.values())
        if (b.lot === l.id) {
          b.quarantine += b.free;
          b.free = 0;
        }
    } else if (input.kind === "disposition") {
      check(
        recalls.get(l.id) === "Open" &&
          pendingRecall(l.id, d, [...ships.values()]).includes(input.shipment),
        "Check affected shipment and recall status",
      );
    } else if (input.kind === "closeRecall") {
      check(
        !pendingRecall(l.id, d, [...ships.values()]).length,
        "Record each affected shipment disposition before closure",
      );
      check(
        role !== "ops" &&
          recalls.get(l.id) === "Open" &&
          ![...bins.values()].some((b) => b.lot === l.id && (b.held || b.quarantine || b.damaged)),
        "Clear all held and affected units before founder or CA closure",
      );
    } else {
      const b = bin(l.id, input.warehouse);
      check(!recalls.has(l.id) || input.kind === "rtv", "Recalled stock is blocked");
      if (input.kind === "rtv") b[input.source] -= input.qty;
      else if (input.kind === "increase") b.free = safe(b.free + input.qty);
      else {
        b.free -= input.qty;
        if (input.kind === "damage") b.damaged += input.qty;
        if (input.kind === "transfer") {
          check(input.to !== input.warehouse, "Choose another warehouse");
          bin(l.id, input.to).free += input.qty;
        }
      }
    }
  } else if (input.kind === "vendorReceipt") {
    check(
      input.rejected <= input.received && input.arrived <= now && (!input.rejected || input.reason),
      "Check receipt date, rejected units and reason",
    );
    check(
      !d.supplyEvents.some(
        ({ payload: { input: a } }) =>
          a.kind === "vendorReceipt" &&
          a.supplier === input.supplier &&
          a.receipt === input.receipt &&
          a.sku === input.sku,
      ),
      "This supplier receipt line is already recorded",
    );
  } else if (input.kind === "planning") {
    check(input.sku !== input.analog, "Choose a different reference SKU");
  } else if (input.kind === "route") {
    check(
      !input.warehouse || [...bins.values()].some((b) => b.warehouse === input.warehouse),
      "Choose a warehouse in the inventory ledger",
    );
  } else if (input.kind === "demand")
    check(input.date <= now, "Future demand is not actual history");
  else check(input.until >= now, "Choose a current or future plan end");
  for (const [id, b] of bins) {
    const before = original.get(id) ?? { ...b, free: 0, held: 0, damaged: 0, quarantine: 0 };
    check(
      [b.free, b.damaged, b.held, b.quarantine].every((n) => Number.isSafeInteger(n) && n >= 0),
      "Stock movement exceeds available units",
    );
    if (JSON.stringify(before) !== JSON.stringify(b)) e.changes.push({ before, after: b });
  }
  for (const id of new Set(e.changes.map((c) => c.after.lot))) {
    const wh = norm(lots.get(id)!.warehouseLocation),
      b = bins.get(binKey(id, wh))!;
    if (!e.changes.some((c) => c.after.lot === id && c.after.warehouse === wh))
      e.changes.push({ before: { ...b }, after: b });
  }
  return { event, bins };
}

export function revision(d: Data) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        d.supplyEvents.length, d.oms,
        ...[d.poRecords, d.inventoryBatches, d.grnRecords, d.rateCards, d.skus].map((a) =>
          [...a].sort((x, y) => x.id.localeCompare(y.id)),
        ),
      ]),
    )
    .digest("hex");
}
export function report(d: Data, finance: boolean) {
  const { bins, orders, ships, recalls, plans, history, lots, products, imports } = project(d);
  const now = today(),
    shipments = [...ships.values()],
    events = structuredClone(d.supplyEvents);
  const batchProfit = new Map<string, number>(),
    revenue = new Map<string, number>(),
    units = new Map<string, number>();
  const books = active(d.financeEvents);
  const allocation = invoiceAllocation(books);
  const invoiceBalances = new Map(scheduledInvoices(d.financeEvents, now).map(x => [x.id, x.balance]));
  const lines = [...new Set([...imports.keys(), ...orders.keys()])].map((key) => {
    const versions = imports.get(key) ?? [],
      decision = orders.get(key),
      po = decision?.po ?? versions[0];
    const linked = shipments.filter((s) => s.key === key && s.state !== "Cancelled");
    const covered = sum(linked.map(occupied)),
      accepted = sum(linked.map((x) => x.grn?.grnAcceptedQty ?? 0)),
      due = decision?.due;
    const fill = po.poQty ? (100 * accepted) / po.poQty : 0;
    const rules = cardFor(po, d.rateCards, due || now);
    const sla = rules[0]?.fillRateSlaPct ?? rules[1]?.fillRateSlaPct ?? 100;
    const paid = d.payoutRecords.filter((x) => line(x) === key);
    const claims = d.reconciliations.filter((x) => !x.inactive && line(x) === key);
    const open = sum(claims.map((x) => balance(x).outstandingPaisa));
    const net = sum(paid.map((x) => paisa(x.netPaidInr)));
    const advice = books.filter(
      (x) =>
        x.payload.kind === "ADVICE" &&
        paid.some((p) => p.id === x.payload.payoutId) &&
        !books.some((y) => y.payload.kind === "RETURN" && y.payload.utr === x.payload.utr),
    );
    const cash = sum(advice.map((x) => x.payload.amount));
    const payoutGap = sum(paid.map(x => paisa(x.expectedNetInr))) - net;
    const resolved = sum(claims.map(x => {
      const b = balance(x);
      return safe(b.recoveredPaisa + b.writtenOffPaisa);
    }));
    const unexplained = payoutGap !== 0 && payoutGap !== resolved;
    const allocationsMatch = paid.every(p =>
      sum(advice.filter(e => e.payload.payoutId === p.id).map(e => e.payload.amount)) === paisa(p.netPaidInr)
    );
    const full = po.poQty > 0 && accepted === po.poQty;
    const state = decision?.withdrawn||d.oms?.meta.some(m=>m.cancelled&&m.key===omsOrderKey(po.platform,po.poNumber,po.internalSku))?"Cancelled":decision?.rejected
      ? "Rejected"
      : !decision
        ? "Received"
        : full
          ? "Fulfilled"
          : accepted
            ? "Partial"
            : linked.some((x) => x.state === "Delivered")
              ? "Awaiting GRN"
              : linked.some((x) => x.state === "Dispatched")
                ? "In transit"
                : covered
                  ? "Reserved"
                  : "Accepted";
    const warnings: string[] = [];
    if (!decision && versions.length > 1) warnings.push("Confirm imported revision");
    if (decision && !versions.some((x) => x.id === po.id)) warnings.push("PO source changed");
    if (linked.some((x) => x.grn && !d.grnRecords.some((g) => g.id === x.grn!.id)))
      warnings.push("GRN source changed");
    if (due && !full && days(due, now) <= 2 && fill < sla)
      warnings.push("Fill below " + sla + "% target near deadline");
    if (linked.some((x) => x.appointment > x.due || (inProgress(x) && x.appointment < now)))
      warnings.push("Late appointment");
    if (linked.some((x) => x.grn?.grnRejectedQty)) warnings.push("GRN rejection");
    if (linked.some((x) => x.picks.some((p) => recalls.has(p.lot))))
      warnings.push("Recall exposure");
    if (finance && unexplained) warnings.push("Review expected and actual payout difference");
    if (full && !paid.length) warnings.push("Missing payout");
    const invoiceRows = books.filter(({ id, payload: r }) =>
      invoiceBalances.has(id) && invoiceCovers(r,po.platform,po.poNumber,po.internalSku)
    );
    const invoiceOpen = sum(invoiceRows.map(r =>
      allocation(r.payload, po.poNumber, invoiceBalances.get(r.id)!)
    ));
    const sharedOpen = invoiceRows.some(r => r.payload.parts && invoiceBalances.get(r.id)! > 0);
    const posted = invoiceRows.length > 0 && linked.every(ship => {
      if(invoiceRows.some(r=>!r.payload.shipment))return true;
      const units=sum(invoiceRows.flatMap(r=>invoiceItems(r.payload)).filter(i=>i.asn===ship.asn).map(i=>i.units));
      return units>0 && units===(po.supplyModel==="SOR"?ship.grn?.grnAcceptedQty:ship.qty);
    });
    const needsInvoice = !posted && linked.some(x =>
      ["Dispatched", "Delivered", "Received"].includes(x.state)
    );
    const matched =
      posted && invoiceOpen === 0 && !sharedOpen && full &&
      paid.length > 0 &&
      !open &&
      !unexplained && allocationsMatch && cash === net &&
      net > 0 &&
      !warnings.some((x) => x.includes("source"));
    if (finance && matched) {
      const picks = linked
        .flatMap((x) => x.picks.map((p, i) => ({ ...p, qty: x.accepted?.[i] ?? p.qty })))
        .filter((p) => p.qty > 0);
      const shares = allocate(
        net,
        picks.map((x) => x.qty),
      );
      picks.forEach((p, i) => {
        units.set(p.lot, safe((units.get(p.lot) ?? 0) + p.qty));
        revenue.set(p.lot, safe((revenue.get(p.lot) ?? 0) + shares[i]));
        if (p.cost != null)
          batchProfit.set(
            p.lot,
            safe((batchProfit.get(p.lot) ?? 0) + shares[i] - safe(p.cost * p.qty)),
          );
      });
    }
    const costed=linked.flatMap(s=>s.picks.map((p,i)=>({qty:s.accepted?.[i]??0,cost:p.cost}))).filter(p=>p.qty>0);
    const grns = d.grnRecords.filter(
      (g) => line(g) === key && !shipments.some((s) => s.grn?.id === g.id),
    );
    return {
      key,
      platform: po.platform,
      sku: po.internalSku,
      po: po.poNumber,
      id: po.id,
      qty: po.poQty,
      due,
      state,
      accepted,
      remaining: po.poQty - covered,
      fill: +fill.toFixed(1),
      otif: !due
        ? null
        : full
          ? linked.every((x) => !x.grn?.grnAcceptedQty || x.delivery! <= due)
          : due < now
            ? false
            : null,
      warnings,
      versions: versions.map((x) => ({ id: x.id, qty: x.poQty, created: x.createdAt })),
      grns,
      minimum: threshold(po, d.rateCards, due || now),
      financial: finance
        ? {
            contribution: matched&&costed.length&&costed.every(p=>p.cost!=null)?safe(net-sum(costed.map(p=>safe(p.qty*p.cost!)))):null,
            orderValue:safe(paisa(po.unitLandingPriceInr)*po.poQty),
            invoiceOpen,
            posted,
            status: matched
              ? "Cash matched"
              : open
                ? "Open discrepancy"
                : needsInvoice
                  ? po.supplyModel === "SOR" ? "Sell-through pending" : "Invoice needed"
                  : invoiceOpen > 0 && paid.length
                    ? "Invoice open"
                    : sharedOpen
                      ? "Shared invoice open"
                      : !paid.length
                        ? "Awaiting payout"
                        : "Review",
            net,
            cash,
            open,
            payouts: paid.map((x) => x.id),
            vouchers: advice.map((x) => x.id),
            claims: claims.map((x) => x.id),
          }
        : null,
    };
  });
  const forecasts = [
    ...new Set([
      ...products.keys(),
      ...history.keys(),
      ...plans.keys(),
      ...lines.map((x) => norm(x.sku)),
      ...[...lots.values()].map((l) => norm(l.internalSku)),
    ]),
  ].map((sku) => {
    const plan = plans.get(sku),
      daily = new Map<string, number>();
    for (const x of lines.filter((x) => norm(x.sku) === sku && x.state !== "Rejected" && x.state!=="Cancelled")) {
      const created = x.versions.find((v) => v.id === x.id)?.created;
      const date = created && new Date(Date.parse(created) + 19800000).toISOString().slice(0, 10);
      if (date) daily.set(date, safe((daily.get(date) ?? 0) + x.qty));
    }
    for (const [date, n] of history.get(sku) ?? []) daily.set(date, n);
    const values = Array.from(
      { length: 28 },
      (_, i) => daily.get(new Date(Date.parse(now) - i * day).toISOString().slice(0, 10)) ?? 0,
    );
    const sampled = [...daily.keys()].some((date) => days(now, date) >= 0 && days(now, date) < 28);
    const mult = plan && plan.until >= now ? plan.season * plan.festival * plan.promotion : 1;
    const avg = sum(values) / 28,
      rate = avg * mult;
    const lead = plan?.lead;
    const sd = Math.sqrt(values.reduce((v, x) => v + (x - avg) ** 2, 0) / 28) * mult;
    const safety = lead && sampled ? Math.ceil(1.65 * sd * Math.sqrt(lead)) : null;
    const reorder = lead && safety != null ? Math.ceil(rate * lead) + safety : null;
    const stock = [...lots.values()].filter(
      (l) =>
        norm(l.internalSku) === sku &&
        l.expiryDate > now &&
        l.manufacturedDate <= now &&
        !recalls.has(l.id),
    );
    const available = sum(stock.map((x) => x.qtyAvailable));
    const target = lead && safety != null ? Math.ceil(rate * (lead + 14)) + safety : null;
    const short = reorder != null && lead ? Math.max(0, Math.ceil(rate * lead) - available) : null;
    const price = products.get(sku)?.mrp;
    return {
      sku,
      plan,
      history: [...daily].sort(),
      rate: sampled ? rate : null,
      available,
      safety,
      reorder,
      suggested:
        target != null && reorder != null
          ? available <= reorder
            ? Math.max(0, target - available)
            : 0
          : null,
      excess: target == null ? null : Math.max(0, available - target),
      short,
      lost: short != null && price && finance ? safe(short * paisa(price)) : null,
    };
  });
  const prior = new Map<string, number>();
  const batches = [...lots.values()]
    .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate) || a.id.localeCompare(b.id))
    .map((l) => {
      const sku = norm(l.internalSku),
        left = days(l.expiryDate, now),
        rate = forecasts.find((x) => x.sku === sku)?.rate;
      const free = l.qtyAvailable,
        atRisk =
          left <= 0
            ? free
            : rate == null
              ? null
              : Math.max(0, free - Math.max(0, Math.floor(rate * left) - (prior.get(sku) ?? 0)));
      if (left > 0) prior.set(sku, (prior.get(sku) ?? 0) + free - (atRisk ?? 0));
      const cost = products.get(sku)?.baseCogs;
      const trace = shipments.filter(
        (s) => s.state !== "Cancelled" && s.picks.some((x) => x.lot === l.id),
      );
      const profit = trace.some((s) => s.picks.some((x) => x.lot === l.id && x.cost == null))
        ? null
        : (batchProfit.get(l.id) ?? null);
      return {
        id: l.id,
        batch: l.batchNumber,
        sku,
        expiry: l.expiryDate,
        days: left,
        eligible: l.manufacturedDate <= now && !recalls.has(l.id),
        atRisk,
        loss: finance && cost && atRisk != null ? safe(atRisk * paisa(cost)) : null,
        recall: recalls.get(l.id),
        pending: recalls.get(l.id) === "Open" ? pendingRecall(l.id, d, shipments) : [],
        bins: [...bins.values()].filter((x) => x.lot === l.id),
        trace: trace.map((x) => x.asn),
        profit,
        net: revenue.get(l.id),
        units: units.get(l.id),
        action: recalls.has(l.id)
          ? "Recall hold"
          : left <= 0
            ? "Block expired stock"
            : left <= 30 && atRisk
              ? "Review markdown or RTV"
              : left <= 30
                ? "Prioritize eligible dispatch"
                : "Monitor",
      };
    });
  function redact(s: Delivery) {
    if (!finance) {
      s.po.unitLandingPriceInr = 0;
      for (const p of s.picks) p.cost = null;
    }
  }
  if (!finance)
    for (const { payload: e } of events) {
      if (e.po) e.po.unitLandingPriceInr = 0;
      if (e.delivery) redact(e.delivery);
    }
  const copies = structuredClone(shipments);
  copies.forEach(redact);
  const scored = lines.filter((l) => l.otif !== null);
  return {
    asOf: now,
    revision: revision(d),
    finance,
    lines,
    shipments: copies,
    batches,
    forecasts,
    events,
    otif: scored.length
      ? +((100 * scored.filter((x) => x.otif).length) / scored.length).toFixed(1)
      : null,
  };
}

import Papa from "papaparse";
import type { DatabaseService } from "../../database/database.service";
import type { User, Organization } from "../../database/database.types";
import { paisa, safe } from "../../common/finance";
import {
  active,
  invoiceItems, invoiceAllocation,
  invoiceCovers,
  append,
  check,
  norm,
  parseRows,
  templates,
  today,
  scheduledInvoices,
} from "../tax/finance";
import { financeSources } from "../tax/finance.controller";
import { project, type Data } from "./supply";
import type { OrderPosting } from "./operations";

export async function postOrder(
  db: DatabaseService,
  d: Data,
  org: Organization,
  user: User,
  role: string,
  a: OrderPosting,
) {
  const events = d.financeEvents;
  check(role === "founder" || role === "ca", "Finance access required");
  check(
    events.every((e, i) => e.sequence === i + 1),
    "Finance journal incomplete",
  );
  check(
    !org.lockedTaxPeriods?.some((p) => p.taxPeriod === a.date.slice(0, 7) && p.status === "LOCKED"),
    "Tax period locked",
  );
  const sources = await financeSources(db, org.id);
  const start = events.length;
  const live = active(events);
  const row = (kind: "SALE" | "BANK" | "ADVICE", cells: string[]) =>
    parseRows(kind, templates[kind] + "\n" + Papa.unparse([cells]))[0];
  if (a.kind === "invoice") {
    const options = billingOptions(d);
    const selected = [a, ...a.extra].map((line) => {
      const opt = options.find((o) => o.asn === line.asn && o.snapshot === line.snapshot);
      check(
        opt,
        "No eligible shipment or sell-through report. Refresh and check existing invoices.",
      );
      check(a.date >= opt.earliest, "Invoice predates dispatch, receipt or sales report");
      const units = line.units ?? opt.available;
      check(
        units <= opt.available && (opt.snapshot || units === opt.available),
        "Quantity exceeds unbilled sales or differs from dispatch",
      );
      check(
        safe(units * opt.unitPrice) === paisa(line.gross),
        "Confirm gross value against units and PO price",
      );
      return { opt, line, units };
    });
    const first = selected[0].opt;
    check(
      selected.every(
        ({ opt }) => opt.platform === first.platform && (!opt.hsn || opt.hsn === a.hsn),
      ),
      "Use one platform and matching HSN per invoice",
    );
    check(
      new Set(selected.map((x) => x.opt.po)).size === selected.length,
      "Choose distinct purchase orders",
    );
    const kind = selected.length > 1 ? "SALE_SPLIT" : "SALE";
    const cells = selected.map(({ opt, line }) => [
      a.date,
      opt.platform,
      a.gstin,
      a.invoice,
      opt.po,
      a.due,
      line.gross,
      line.igst,
      line.cgst,
      line.sgst,
      a.hsn,
    ]);
    const sale = parseRows(kind, templates[kind] + "\n" + Papa.unparse(cells))[0];
    sale.items = selected.map(({ opt, units }) => ({
      asn: opt.asn,
      po: opt.po,
      sku: opt.sku,
      title: opt.title,
      units,
      unitPrice: opt.unitPrice,
      ...(opt.snapshot ? { snapshot: opt.snapshot, batch: opt.batch, sold: opt.sold } : {}),
    }));
    sale.links.push(...sale.items.flatMap((i) => (i.snapshot ? [i.snapshot] : [])));
    sale.shipment = {
      asn: a.asn,
      seller: a.seller,
      sellerAddress: a.sellerAddress,
      sellerGstin: a.sellerGstin,
      buyer: a.buyer,
      buyerAddress: a.buyerAddress,
      place: a.place,
      sku: first.sku,
      title: first.title,
      units: selected[0].units,
      unitPrice: first.unitPrice,
    };
    append(events, sale, sources, user, role);
  } else {
    const invoice = live.find((x) => x.id === a.saleId)?.payload;
    const payout = d.payoutRecords.find((x) => x.id === a.payout);
    check(
      invoice &&
        invoice.kind === "SALE" &&
        payout &&
        invoiceCovers(invoice, payout.platform, payout.poNumber, payout.internalSku),
      "Choose a posted sale and payout on the same order",
    );
    const bank = live.find((x) => x.payload.kind === "BANK" && x.payload.utr === norm(a.utr));
    if (a.mode === "new") {
      check(a.bank, "Bank name required for a new receipt");
      check(!bank, "Receipt already posted. Choose existing UTR.");
      append(
        events,
        row("BANK", [a.date, a.bank, a.utr, a.receipt ?? a.amount, invoice.platform]),
        sources,
        user,
        role,
      );
    } else check(bank, "Bank receipt missing");
    append(
      events,
      row("ADVICE", [
        a.date,
        invoice.platform,
        invoice.gstin,
        invoice.invoice,
        a.utr,
        a.reference,
        a.amount,
        a.tcs,
        a.tds,
        a.payout,
      ]),
      sources,
      user,
      role,
    );
  }
  await db.insertMany("financeEvents", events.slice(start));
  return events.slice(start).map((e) => e.id);
}
export function orderBooks(d: Data) {
  const balances = new Map(
    scheduledInvoices(d.financeEvents, today()).map((x) => [x.id, x.balance]),
  );
  const rows = active(d.financeEvents);
  const returned = new Set(
    rows.filter((x) => x.payload.kind === "RETURN").map((x) => x.payload.utr),
  );
  const allocation = invoiceAllocation(rows);
  const sales = rows.filter((x) => balances.has(x.id));
  return (platform: string, po: string, sku: string) => {
    const covers = (r: { platform: string; po: string }) =>
      norm(r.platform) === norm(platform) && norm(r.po) === norm(po);
    const invoices = sales
      .filter(({ payload: r }) => invoiceCovers(r, platform, po, sku))
      .map(({ id, payload: r }) => {
        const part = r.parts?.find((p) => p.po === norm(po));
        const balance = balances.get(id)!;
        return {
          id,
          items: invoiceItems(r),
          parts: r.parts,
          share: part?.amount,
          allocatable: allocation(r, po, balance),
          invoice: r.invoice,
          gstin: r.gstin,
          due: r.due,
          amount: r.amount,
          date: r.date,
          balance,
          split: !!r.parts,
          kind: r.kind,
          igst: r.igst,
          cgst: r.cgst,
          sgst: r.sgst,
          hsn: r.hsn,
          shipment: r.shipment,
        };
      });
    const payouts = d.payoutRecords
      .filter(
        (p) =>
          covers({ platform: p.platform, po: p.poNumber }) && norm(p.internalSku) === norm(sku),
      )
      .map((p) => {
        const refs = rows
          .filter(
            ({ payload: r }) => r.kind === "ADVICE" && r.payoutId === p.id && !returned.has(r.utr),
          )
          .map(({ payload: r }) => ({ utr: r.utr, amount: r.amount, invoice: r.invoice }));
        const net = paisa(p.netPaidInr);
        return {
          id: p.id,
          date: p.payoutDate,
          expected: paisa(p.expectedNetInr),
          net,
          remaining: refs.reduce((n, r) => safe(n - r.amount), net),
          refs,
        };
      });
    return { invoices, payouts };
  };
}

export function billingOptions(d: Data) {
  const sales = active(d.financeEvents)
    .map((e) => e.payload)
    .filter((r) => r.kind === "SALE" || r.kind === "OPENING");
  const billed = sales.flatMap(invoiceItems);
  const result: Array<{
    asn: string;
    po: string;
    platform: string;
    sku: string;
    title: string;
    hsn?: string;
    available: number;
    earliest: string;
    unitPrice: number;
    snapshot?: string;
    batch?: string;
    sold?: number;
  }> = [];
  for (const ship of project(d).ships.values()) {
    const { asn, po } = ship;
    if (!["Dispatched", "Delivered", "Received"].includes(ship.state)) continue;
    if (
      sales.some((r) => !r.shipment && invoiceCovers(r, po.platform, po.poNumber, po.internalSku))
    )
      continue;
    const sent = d.supplyEvents.find(
      (e) => e.payload.delivery?.asn === asn && e.payload.input.kind === "dispatch",
    );
    if (!sent) continue;
    const earliest = new Date(Date.parse(sent.createdAt) + 19800000).toISOString().slice(0, 10);
    const base = {
      asn,
      platform: po.platform,
      po: norm(po.poNumber),
      sku: po.internalSku,
      title: po.skuTitle,
      hsn: d.skus.find((s) => s.internalSku === po.internalSku)?.hsnCode || undefined,
      unitPrice: paisa(po.unitLandingPriceInr),
      earliest,
    };
    if (base.unitPrice <= 0) continue;
    const used = billed.filter((i) => i.asn === asn);
    if (po.supplyModel === "OUTRIGHT") {
      if (!used.length) result.push({ ...base, available: ship.qty });
      continue;
    }
    const grn = ship.grn;
    if (
      !grn ||
      !d.grnRecords.some((g) => g.id === grn.id && g.grnAcceptedQty === grn.grnAcceptedQty)
    )
      continue;
    const left = grn.grnAcceptedQty - used.reduce((n, i) => n + i.units, 0);
    const reports = (d.sorSnapshots ?? []).filter(
      (r) =>
        r.platform === po.platform &&
        norm(r.poNumber) === base.po &&
        norm(r.internalSku) === norm(base.sku),
    );
    for (const r of reports) {
      if (
        !Number.isSafeInteger(r.soldUnits) ||
        r.soldUnits <= 0 ||
        r.soldUnits + r.rtvUnits > r.openingStock + r.grnIn
      )
        continue;
      if (r.reportDate && (r.reportDate < grn.grnDate.slice(0, 10) || r.reportDate > today()))
        continue;
      if (
        reports.some(
          (v) => v.id !== r.id && (v.batchId === r.batchId || v.reportDate === r.reportDate),
        )
      )
        continue;
      const allocated = billed.filter(
        (i) =>
          i.snapshot === r.id ||
          (i.batch === r.batchId && i.po === base.po && norm(i.sku) === norm(base.sku)),
      );
      const available = Math.min(left, r.soldUnits - allocated.reduce((n, i) => n + i.units, 0));
      if (available > 0)
        result.push({
          ...base,
          available,
          snapshot: r.id,
          batch: r.batchId,
          sold: r.soldUnits,
          earliest: [earliest, grn.grnDate.slice(0, 10), r.reportDate || ""].sort().pop()!,
        });
    }
  }
  return result;
}

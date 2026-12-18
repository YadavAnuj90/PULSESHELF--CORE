import { norm, today } from "../tax/finance";
import { purchases, type OperationsEvent, type watch } from "./operations";
import type { report } from "./supply";
type Supply = ReturnType<typeof report>;
type Alert = ReturnType<typeof watch>;
type History = OperationsEvent[];
export function exceptions(lines: Supply["lines"], history: History, day = today()) {
  return lines
    .flatMap((l) => {
      if (l.state === "Rejected"||l.state==="Cancelled") return [];
      const overdue = l.state !== "Fulfilled" && !!l.due && l.due < day;
      const reasons = [...l.warnings];
      if (overdue) reasons.unshift("Delivery overdue");
      if (l.state === "Received") reasons.push("Awaiting acceptance");
      if (l.state === "Awaiting GRN") reasons.push("Receipt outstanding");
      if (!reasons.length) return [];
      const notes = history
        .flatMap((e) => {
          const a = e.payload;
          return a.kind === "exception" && a.line === l.id
            ? [{ owner: a.owner, due: a.due, note: a.evidence, at: e.createdAt, by: e.actor }]
            : [];
        })
        .reverse();
      const late = !!notes.length && notes[0].due < day;
      const priority = late || overdue || reasons.includes("Recall exposure") ? 1 : 2;
      return [
        {
          id: l.id,
          po: l.po,
          sku: l.sku,
          platform: l.platform,
          due: l.due,
          reasons,
          late,
          priority,
          notes,
        },
      ];
    })
    .sort((a, b) => a.priority - b.priority || (a.due || "9999").localeCompare(b.due || "9999"));
}
export function incidents(history: History) {
  const list = new Map<
    string,
    {
      id: string;
      monitor: string;
      platform: string;
      pin: string;
      sku: string;
      start: string;
      end?: string;
      owner?: string;
      updates: { stage: string; note: string; at: string; by: string }[];
    }
  >();
  const open = new Map<string, string>();
  for (const e of history) {
    const a = e.payload;
    if (a.kind === "stock") {
      const id = open.get(a.monitor);
      const prior = id && list.get(id);
      if (a.status === "IN_STOCK") {
        if (prior) prior.end = a.at;
        open.delete(a.monitor);
      } else if (!prior || prior.id !== a.incident) {
        list.set(a.incident, {
          id: a.incident,
          monitor: a.monitor,
          platform: a.platform,
          pin: a.pin,
          sku: a.sku,
          start: a.at,
          updates: [],
        });
        open.set(a.monitor, a.incident);
      }
    } else if (a.kind === "ack" || a.kind === "progress") {
      const row = list.get(a.incident);
      if (!row || row.monitor !== a.monitor) continue;
      if (a.kind === "ack") row.owner = a.owner;
      row.updates.unshift({
        stage: a.kind === "ack" ? "Assigned" : a.stage,
        note: a.evidence,
        at: e.createdAt,
        by: e.actor,
      });
    }
  }
  return [...list.values()].reverse();
}
export function replenishment(
  alerts: Alert[],
  batches: Supply["batches"],
  history: History,
  day = today(),
) {
  const requests = purchases(history);
  const groups = new Map<string, Alert[]>();
  for (const a of alerts) {
    if (!a.suggested || !["OOS", "LOW_STOCK"].includes(a.status)) continue;
    const sku = norm(a.internalSku);
    const rows = groups.get(sku) || [];
    rows.push(a);
    groups.set(sku, rows);
  }
  return [...groups]
    .map(([sku, rows]) => {
      // Several delivery PINs may map to one dark store. Cover its largest reported gap once.
      const stores = new Map<string, number>();
      for (const a of rows) {
        const key = JSON.stringify([a.platform, norm(a.darkStoreCode)]);
        stores.set(key, Math.max(stores.get(key) || 0, a.suggested!));
      }
      const demand = [...stores.values()].reduce((a, b) => a + b, 0);
      let left = demand;
      const picks = batches
        .filter((b) => b.sku === sku && b.eligible && b.expiry > day)
        .sort((a, b) => a.expiry.localeCompare(b.expiry) || a.batch.localeCompare(b.batch))
        .flatMap((b) =>
          b.bins.flatMap((bin) => {
            const qty = Math.min(left, bin.free);
            if (qty <= 0) return [];
            left -= qty;
            return [{ warehouse: bin.warehouse, batch: b.batch, expiry: b.expiry, qty }];
          }),
        );
      let pending = 0,
        inbound = 0;
      for (const x of requests) {
        if (x.request.kind !== "requisition" || x.request.sku !== sku || x.decision === "reject")
          continue;
        if (x.decision === "approve") inbound += x.remaining;
        else pending += x.remaining;
      }
      return {
        sku,
        stores: stores.size,
        demand,
        picks,
        pending,
        inbound,
        gap: Math.max(0, left - inbound),
        buy: Math.max(0, left - inbound - pending),
      };
    })
    .sort((a, b) => b.buy - a.buy);
}
export function suppliers(history: History, day = today()) {
  const rows = new Map<
    string,
    {
      supplier: string;
      ordered: number;
      received: number;
      overdue: number;
      onTime: number;
      scored: number;
      lines: number;
    }
  >();
  for (const x of purchases(history)) {
    const r = x.request;
    if (r.kind !== "requisition" || x.decision !== "approve") continue;
    const s = rows.get(r.supplier) || {
      supplier: r.supplier,
      ordered: 0,
      received: 0,
      overdue: 0,
      onTime: 0,
      scored: 0,
      lines: 0,
    };
    s.lines++;
    s.ordered += r.qty;
    s.received += x.received;
    if (r.due < day) s.overdue += x.remaining;
    if (r.due < day || !x.remaining) {
      s.scored++;
      const last = history
        .filter((e) => e.payload.kind === "receive" && e.payload.id === x.id)
        .at(-1);
      if (
        !x.remaining &&
        last &&
        new Date(Date.parse(last.createdAt) + 19800000).toISOString().slice(0, 10) <= r.due
      )
        s.onTime++;
    }
    rows.set(r.supplier, s);
  }
  return [...rows.values()]
    .map((s) => ({
      ...s,
      fill: Math.round((1000 * s.received) / s.ordered) / 10,
      otif: s.scored ? Math.round((1000 * s.onTime) / s.scored) / 10 : null,
    }))
    .sort((a, b) => b.overdue - a.overdue);
}
export function quality(
  alerts: Alert[],
  supply: Supply,
  skus: string[],
  connections: { label: string; attention: boolean; retryFrom?: string }[],
) {
  const issues: { area: string; record: string; reason: string; tab: number }[] = [];
  const master = new Set(skus.map(norm));
  for (const a of alerts) {
    const record = [a.platform, a.pinCode, a.internalSku].join(" · ");
    if (!master.has(norm(a.internalSku)))
      issues.push({ area: "SKU", record, reason: "Monitor has no matching SKU", tab: 1 });
    if (a.status === "UNKNOWN")
      issues.push({ area: "PIN", record, reason: "Missing or stale reading", tab: 1 });
    else if (a.dailyRunRate <= 0)
      issues.push({ area: "Demand", record, reason: "Daily demand is missing or zero", tab: 1 });
  }
  for (const l of supply.lines) {
    const record = [l.platform, l.po, l.sku].join(" · ");
    if (!master.has(norm(l.sku)))
      issues.push({ area: "SKU", record, reason: "Order has no matching SKU", tab: 0 });
    for (const reason of l.warnings.filter((w) => /source changed|revision|Missing payout/.test(w)))
      issues.push({ area: "Order", record, reason, tab: 0 });
  }
  for (const b of supply.batches) {
    if (b.days <= 0 && b.bins.some((x) => x.free > 0))
      issues.push({
        area: "Expiry",
        record: b.sku + " · " + b.batch,
        reason: "Expired stock in free units",
        tab: 2,
      });
  }
  for (const c of connections)
    if (c.attention || c.retryFrom)
      issues.push({
        area: "Feed",
        record: c.label,
        reason: c.attention ? "Review connection or report layout" : "Incomplete import window",
        tab: 4,
      });
  return issues;
}

import { BadRequestException, ConflictException } from "@nestjs/common";
import type { DatabaseService } from "../database/database.service";
import type {
  ReconciliationItem as Claim,
  FinancialSnapshot,
  AllocationLedgerEntry as Entry,
} from "../database/database.types";

// Round decimal INR at the boundary. Ties go away from zero, including negative adjustments.
export function paisa(value: number | string): number {
  const raw = String(value).trim();
  const m = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(raw);
  if (!m || raw.length > 80 || Math.abs(Number(m[4] || 0)) > 320)
    throw new BadRequestException("Invalid financial amount");
  const fraction = m[3] || "",
    shift = 2 + Number(m[4] || 0) - fraction.length;
  const digits = BigInt(m[2] + fraction),
    scale = 10n ** BigInt(Math.abs(shift));
  const p = Number(shift >= 0 ? digits * scale : (digits + scale / 2n) / scale);
  return safe(m[1] === "-" ? -p : p);
}
export function safe(value: number) {
  if (!Number.isSafeInteger(value)) throw new BadRequestException("Unsafe paise amount");
  return value;
}
export function sumInr<T>(rows: T[], get: (r: T) => number) {
  return rows.reduce((s, r) => safe(s + paisa(get(r))), 0) / 100;
}
export function variance(expected: number, actual: number) {
  return Math.max(0, safe(paisa(expected) - paisa(actual))) / 100;
}
export function hours(r: Claim, now = Date.now()) {
  const expires = r.slaExpiresAt
    ? Date.parse(r.slaExpiresAt)
    : Date.parse(r.createdAt) + r.deadlineHours * 3600000;
  return Number.isFinite(expires) ? Math.max(0, Math.ceil((expires - now) / 3600000)) : 0;
}
export function ledgerAmounts(entries: Entry[]) {
  let recoveredPaisa = 0,
    writtenOffPaisa = 0;
  for (const e of entries) {
    if (e.entryType === "WRITE_OFF" || e.writeOff)
      writtenOffPaisa = safe(writtenOffPaisa + e.amountPaisa);
    else recoveredPaisa = safe(recoveredPaisa + e.amountPaisa);
  }
  return { recoveredPaisa, writtenOffPaisa };
}
export function balance(r: Claim) {
  const amountPaisa = paisa(r.amountInr);
  const entries = r.allocationLedger ?? [];
  const booked = ledgerAmounts(entries);
  const recoveredPaisa = entries.length
    ? booked.recoveredPaisa
    : paisa(r.recoveredAmountInr ?? (r.status === "RECOVERED" ? r.amountInr : 0));
  const writtenOffPaisa =
    r.status === "AUTO_WRITTEN_OFF" ? amountPaisa - recoveredPaisa : booked.writtenOffPaisa;
  const outstandingPaisa = amountPaisa - recoveredPaisa - writtenOffPaisa;
  if (Math.min(recoveredPaisa, writtenOffPaisa, outstandingPaisa) < 0)
    throw new ConflictException("Inconsistent claim balance. Review ledger before posting.");
  return { amountPaisa, recoveredPaisa, writtenOffPaisa, outstandingPaisa };
}
export function open(r: Claim) {
  return r.inactive ? 0 : balance(r).outstandingPaisa / 100;
}
export function report(rows: Claim[]) {
  let g = 0,
    o = 0,
    r = 0,
    w = 0;
  for (const row of rows) {
    if (row.inactive) continue;
    const b = balance(row);
    g = safe(g + b.amountPaisa);
    o = safe(o + b.outstandingPaisa);
    r = safe(r + b.recoveredPaisa);
    w = safe(w + b.writtenOffPaisa);
  }
  const gross = g / 100,
    outstanding = o / 100,
    recovered = r / 100,
    writtenOff = w / 100;
  return {
    gross,
    outstanding,
    recovered,
    writtenOff,
    rate: gross ? Number(((100 * recovered) / gross).toFixed(1)) : 0,
  };
}
export function view(r: Claim) {
  return {
    ...r,
    deadlineHours: hours(r),
    outstandingInr: open(r),
    financials: {
      ...balance(r),
      expectedPaisa: paisa(r.expectedPayoutInr),
      actualPaisa: paisa(r.actualPayoutInr),
      explanation:
        "Outstanding = claim − recoveries − write-offs. Recovery rate = recoveries / gross claims.",
    },
  };
}
export function snapshot(
  r: Claim,
  actor: string,
  reason: string,
  at = new Date().toISOString(),
): FinancialSnapshot {
  return {
    revision: r.revision ?? 0,
    at,
    actor,
    reason,
    status: r.status,
    ...balance(r),
    expectedPaisa: paisa(r.expectedPayoutInr),
    actualPaisa: paisa(r.actualPayoutInr),
    source: r.batchId,
    issue: r.issueType,
    inactive: !!r.inactive,
  };
}
export function initialized(r: Claim, actor: string) {
  return {
    ...r,
    revision: 1,
    history: [snapshot({ ...r, revision: 1 }, actor, "Created", r.createdAt)],
  };
}
// The version predicate and the ledger, state and history write form one atomic operation.
export async function saveCase(
  db: DatabaseService,
  r: Claim,
  patch: Partial<Claim>,
  actor: string,
  reason: string,
) {
  if (
    patch.allocationLedger &&
    r.allocationLedger?.some(
      (e, i) => JSON.stringify(e) !== JSON.stringify(patch.allocationLedger![i]),
    )
  )
    throw new ConflictException("Existing postings cannot be edited");
  if (r.workflow && !patch.workflow) {
    if (r.workflow.stage === "Sending") throw new ConflictException("Claim delivery in progress");
    if (patch.allocationLedger || patch.evidenceAttachments) {
      const workflow = structuredClone(r.workflow);
      if (["Approved", "Pending"].includes(workflow.stage)) workflow.stage = "Draft";
      patch = { ...patch, workflow };
    }
  }
  const next = { ...r, ...patch, revision: (r.revision ?? 0) + 1 };
  const history = r.history?.length ? r.history : [snapshot(r, "migration", "Opening balance")];
  const persist = () =>
    db.updateOne(
      "reconciliations",
      { id: r.id, organizationId: r.organizationId, revision: r.revision ?? { $exists: false } },
      { ...patch, revision: next.revision, history: [...history, snapshot(next, actor, reason)] },
    );
  const credits = (patch.allocationLedger ?? [])
    .slice(r.allocationLedger?.length ?? 0)
    .filter((e) => e.entryType === "BANK_UTR")
    .map((e) => e.referenceNumber.trim().toUpperCase());
  const updated = credits.length
    ? await db.runTransaction(async () => {
        await db.lockFinance(r.organizationId);
        const events = await db.findMany("financeEvents", { organizationId: r.organizationId });
        const voided = new Set(
          events.filter((e) => e.payload.kind === "REVERSE").map((e) => e.payload.target),
        );
        if (
          events.some(
            (e) =>
              !voided.has(e.id) &&
              ["BANK", "RECOVERY"].includes(e.payload.kind) &&
              credits.includes(e.payload.utr),
          )
        )
          throw new ConflictException("Credit reserved in finance desk");
        return persist();
      })
    : await persist();
  if (!updated) throw new ConflictException("Case changed. Refresh and retry.");
  return view(updated);
}
export function openingEntries(r: Claim): Entry[] {
  const entries = [...(r.allocationLedger ?? [])];
  const booked = ledgerAmounts(entries),
    b = balance(r);
  for (const writeOff of [false, true]) {
    const amountPaisa = writeOff
      ? b.writtenOffPaisa - booked.writtenOffPaisa
      : b.recoveredPaisa - booked.recoveredPaisa;
    if (amountPaisa > 0)
      entries.push({
        id: "opening-" + r.id + "-" + Number(writeOff),
        amountPaisa,
        entryType: writeOff ? "WRITE_OFF" : "PARTIAL_SETTLEMENT",
        referenceNumber: r.recoveryUtrNumber || "Opening balance",
        recordedAt: r.createdAt,
        recordedByEmail: "system",
        recordedByUserId: "migration",
      });
  }
  return entries;
}
export function posting(entries: Entry[], amountInr: number): Partial<Claim> {
  const { recoveredPaisa, writtenOffPaisa } = ledgerAmounts(entries),
    total = recoveredPaisa + writtenOffPaisa;
  if (total > paisa(amountInr) || Math.min(recoveredPaisa, writtenOffPaisa) < 0)
    throw new BadRequestException("Posting exceeds available claim balance");
  return {
    allocationLedger: entries,
    recoveredAmountInr: recoveredPaisa / 100,
    status:
      total === paisa(amountInr)
        ? writtenOffPaisa
          ? "AUTO_WRITTEN_OFF"
          : "RECOVERED"
        : total
          ? "PARTIAL_RECOVERED"
          : "OPEN",
  };
}

type DB = import("../database/database.types").DatabaseSchema;
export function contribution(
  skus: DB["skus"],
  payouts: DB["payoutRecords"],
  grns: DB["grnRecords"],
  sors: DB["sorSnapshots"],
  claims: Claim[],
) {
  const catalog = new Map(skus.map((s) => [s.internalSku, s]));
  const cost = (code: string, units: number) =>
    safe(paisa(catalog.get(code)?.baseCogs ?? 0) * units);
  const received = grns.reduce(
    (s, g) =>
      catalog.get(g.internalSku)?.supplyModel === "SOR"
        ? s
        : safe(s + cost(g.internalSku, g.grnAcceptedQty)),
    0,
  );
  const sold = sors.reduce((s, g) => safe(s + cost(g.internalSku, g.soldUnits)), 0);
  const gross = sumInr(payouts, (p) => p.grossSalesInr);
  const fees = sumInr(payouts, (p) => p.commissionInr),
    ads = sumInr(payouts, (p) => p.adSpendInr);
  const { outstanding, writtenOff } = report(claims);
  const cogs = safe(received + sold) / 100;
  const net =
    safe(
      paisa(gross) -
        paisa(fees) -
        paisa(ads) -
        paisa(outstanding) -
        paisa(writtenOff) -
        paisa(cogs),
    ) / 100;
  const missingCosts = [
    ...new Set(
      [...grns, ...sors, ...payouts]
        .filter((g) => !catalog.has(g.internalSku))
        .map((g) => g.internalSku),
    ),
  ];
  return { gross, fees, ads, cogs, net, outstanding, writtenOff, missingCosts };
}

export interface ClaimFilter {
  platform?: string;
  model?: string;
  status?: string;
  from?: string;
  to?: string;
}
export function claimFilter(filters: ClaimFilter = {}) {
  for (const date of [filters.from, filters.to]) {
    if (
      date &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date)
    )
      throw new BadRequestException("Use YYYY-MM-DD dates");
  }
  if (filters.from && filters.to && filters.from > filters.to)
    throw new BadRequestException("Reversed date range");
  return (r: Claim) => {
    const day = (r.docDate || r.createdAt).slice(0, 10);
    return (
      !r.inactive &&
      (!filters.from || day >= filters.from) &&
      (!filters.to || day <= filters.to) &&
      (["model", "platform", "status"] as const).every(
        (k) => !filters[k] || filters[k] === "ALL" || r[k] === filters[k],
      )
    );
  };
}

// Existing configured reporting rates, rounded by payout, aggregated only in paise.
export function taxBase(grossInr: number, slab: number) {
  const taxable = Math.round(safe(paisa(grossInr) * 100) / (100 + slab));
  return { taxable, tcs: Math.round(taxable / 200), tds: Math.round(taxable / 1000) };
}

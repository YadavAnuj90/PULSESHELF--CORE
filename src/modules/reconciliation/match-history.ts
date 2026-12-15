import { ConflictException } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { DatabaseService } from "../../database/database.service";
import type {
  DatabaseSchema as DB,
  ReconciliationItem as Claim,
  User,
} from "../../database/database.types";
import { initialized, paisa, saveCase } from "../../common/finance";

type Sources = {
  pos: DB["poRecords"];
  grns: DB["grnRecords"];
  dns: DB["debitNotes"];
  cns: DB["creditNotes"];
  payouts: DB["payoutRecords"];
  bankUtrs: DB["bankSettlements"];
  sors: DB["sorSnapshots"];
};
type Line = Pick<Claim, "platform" | "poNumber" | "internalSku">;
const line = (r: Line) => JSON.stringify([r.platform, r.poNumber, r.internalSku]);
const bank = (platform: string, utr?: string) => JSON.stringify([platform, "UTR", utr]);
function key(r: Claim) {
  return r.internalSku === "BANK-UTR-BATCH"
    ? bank(r.platform, r.debitNoteNumber)
    : JSON.stringify([r.model, line(r)]);
}
function protectedCase(r: Claim) {
  return !!(
    r.allocationLedger?.length ||
    r.evidenceAttachments?.length ||
    r.claimTicketId ||
    r.portalTicketId ||
    r.approvedAt ||
    r.cnLifecycleStage ||
    r.notes?.some((n) => !n.actorEmail.startsWith("system@")) ||
    !["OPEN", "DISPUTE_READY", "AUTO_WRITTEN_OFF"].includes(r.status) ||
    (r.status === "AUTO_WRITTEN_OFF" && !r.notes?.some((n) => n.text.startsWith("Auto-written")))
  );
}
export async function mergeMatches(
  db: DatabaseService,
  user: Pick<User,"activeOrganizationId"|"email">,
  generated: Claim[],
  sources: Sources,
) {
  const organizationId = user.activeOrganizationId;
  const references = new Map<string, Set<string>>();
  function add(k: string, batch: string) {
    if (!references.has(k)) references.set(k, new Set());
    references.get(k)!.add(batch);
  }
  for (const row of [
    ...sources.pos,
    ...sources.grns,
    ...sources.dns,
    ...sources.cns,
    ...sources.payouts,
    ...sources.sors,
  ])
    add(line(row), row.batchId);
  for (const row of sources.bankUtrs) add(bank(row.platform, row.utrNumber), row.batchId);
  const desired = new Map<string, Claim>();
  for (const row of generated) {
    const k = key(row);
    const existing = desired.get(k);
    if (
      existing &&
      (paisa(existing.amountInr) !== paisa(row.amountInr) || existing.issueType !== row.issueType)
    )
      throw new ConflictException("Ambiguous repeated source line. Review PO or stock snapshots.");
    const sourceBatches = Array.from(
      references.get(row.internalSku === "BANK-UTR-BATCH" ? k : line(row)) ?? [],
    ).sort();
    desired.set(k, {
      ...row,
      amountInr: paisa(row.amountInr) / 100,
      expectedPayoutInr: paisa(row.expectedPayoutInr) / 100,
      actualPayoutInr: paisa(row.actualPayoutInr) / 100,
      sourceBatches,
      caseKey: k,
    });
  }
  return db.runTransaction(async () => {
    const old = await db.findMany("reconciliations", { organizationId });
    const current = new Map<string, Claim>();
    const raw: Claim[] = [];
    let created = 0,
      revised = 0,
      unchanged = 0,
      archived = 0,
      review = 0;
    const flag = async (r: Claim, reviewReason: string) => {
      review++;
      if (r.reviewReason !== reviewReason)
        await saveCase(db, r, { reviewReason }, user.email, "Review required");
    };
    const retire = async (r: Claim) => {
      if (r.inactive) return;
      if (protectedCase(r)) {
        await flag(r, "Source changed. Review retained case.");
        return;
      }
      await saveCase(db, r, { inactive: true }, user.email, "Superseded by reconciliation");
      archived++;
    };
    for (const r of old) {
      if (r.batchId !== "bch_cross_match" && !r.caseKey) {
        if (!r.inactive) raw.push(r);
        continue;
      }
      const k = r.caseKey ?? key(r);
      if (current.has(k)) {
        await retire(r);
        continue;
      }
      current.set(k, r);
    }
    const bankKeys = new Set(sources.bankUtrs.map((x) => bank(x.platform, x.utrNumber)));
    const offset = new Set<string>();
    const debitTotals = new Map<string, number>(),
      creditTotals = new Map<string, number>();
    for (const dn of sources.dns)
      debitTotals.set(line(dn), (debitTotals.get(line(dn)) ?? 0) + paisa(dn.amountInr));
    for (const cn of sources.cns)
      creditTotals.set(line(cn), (creditTotals.get(line(cn)) ?? 0) + paisa(cn.amountInr));
    for (const [k, total] of debitTotals) if ((creditTotals.get(k) ?? 0) >= total) offset.add(k);
    const debitBatches = new Set(sources.dns.map((d) => d.batchId));
    for (const r of raw) {
      if (debitBatches.has(r.batchId) && offset.has(line(r))) {
        await retire(r);
        continue;
      }
      const utr = bank(r.platform, r.debitNoteNumber);
      const k = bankKeys.has(utr) ? utr : key(r);
      if (!desired.has(k)) continue;
      if (protectedCase(r) && !current.has(k)) current.set(k, r);
      else await retire(r);
    }
    for (const [k, row] of desired) {
      const original = current.get(k);
      if (!original) {
        const id =
          "rec_xb_" +
          createHash("sha256")
            .update(JSON.stringify([organizationId, k]))
            .digest("hex")
            .slice(0, 32);
        await db.insertOne("reconciliations", initialized({ ...row, id }, user.email));
        created++;
        continue;
      }
      current.delete(k);
      const { id, createdAt, deadlineHours, notes, status, batchId, ...details } = row;
      const changed = Object.entries(details).some(
        ([field, value]) =>
          JSON.stringify(original[field as keyof Claim]) !== JSON.stringify(value),
      );
      if (protectedCase(original)) {
        if (
          changed &&
          (!original.caseKey ||
            original.amountInr !== row.amountInr ||
            original.issueType !== row.issueType ||
            original.expectedPayoutInr !== row.expectedPayoutInr ||
            original.actualPayoutInr !== row.actualPayoutInr)
        ) {
          const reviewReason =
            "Recalculated " +
            row.issueType +
            " at INR " +
            row.amountInr +
            ". Posted balance preserved.";
          if (original.reviewReason !== reviewReason || !original.caseKey)
            await saveCase(
              db,
              original,
              { caseKey: k, sourceBatches: row.sourceBatches, reviewReason },
              user.email,
              "Recalculation held for review",
            );
          review++;
        } else unchanged++;
        continue;
      }
      if (!original.inactive && !changed && original.status === status) {
        unchanged++;
        continue;
      }
      await saveCase(
        db,
        original,
        {
          ...details,
          status,
          inactive: false,
          notes: notes ?? original.notes,
          creditNoteNumbers: row.creditNoteNumbers ?? [],
          deadlineHours,
        },
        user.email,
        "Recalculated",
      );
      revised++;
    }
    for (const r of current.values()) await retire(r);
    return { created, revised, unchanged, archived, review };
  });
}

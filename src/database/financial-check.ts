import { readFile, writeFile } from "node:fs/promises";
import mongoose from "mongoose";
import {
  balance,
  ledgerAmounts,
  openingEntries,
  paisa,
  posting,
  snapshot,
} from "../common/finance";
import type { DatabaseSchema, ReconciliationItem as Claim } from "./database.types";
import { ReconciliationModel } from "./mongo.schemas";

// Never invent missing receipts. Only migrate balances which can be explained by existing records.
export function inspectClaims(rows: Claim[]) {
  const seen = new Set<string>(),
    issues: { id: string; reason: string }[] = [],
    repairs: Claim[] = [];
  for (const r of rows) {
    try {
      const key = JSON.stringify([
        r.organizationId,
        r.platform,
        r.caseKey || r.lineItemHash || r.id,
      ]);
      if (!r.inactive && seen.has(key)) throw Error("Duplicate active identity");
      if (!r.inactive) seen.add(key);
      const amount = paisa(r.amountInr),
        entries = r.allocationLedger ?? [];
      if (amount <= 0) throw Error("Non-positive case amount");
      if (
        !Number.isFinite(Date.parse(r.createdAt)) ||
        (r.slaExpiresAt && !Number.isFinite(Date.parse(r.slaExpiresAt)))
      )
        throw Error("Invalid date");
      const ids = new Set<string>(),
        keys = new Set<string>(),
        reversed = new Set<string>();
      for (const e of entries) {
        if (ids.has(e.id) || (e.idempotencyKey && keys.has(e.idempotencyKey)))
          throw Error("Duplicate posting");
        if (!Number.isSafeInteger(e.amountPaisa) || e.amountPaisa === 0)
          throw Error("Invalid posting amount");
        if (e.entryType === "REVERSAL") {
          const target = entries.find((a) => a.id === e.reverses);
          if (
            !target ||
            !ids.has(target.id) ||
            target.reverses ||
            reversed.has(target.id) ||
            target.amountPaisa !== -e.amountPaisa ||
            Boolean(e.writeOff) !== (target.entryType === "WRITE_OFF")
          )
            throw Error("Invalid reversal");
          reversed.add(target.id);
        } else if (e.amountPaisa < 0) throw Error("Negative posting");
        ids.add(e.id);
        if (e.idempotencyKey) keys.add(e.idempotencyKey);
      }
      const b = balance(r);
      const booked = ledgerAmounts(entries);
      if (entries.length && booked.recoveredPaisa + booked.writtenOffPaisa > amount)
        throw Error("Overallocated");
      if (r.status === "RECOVERED" && b.outstandingPaisa > 0)
        throw Error("Unexplained closing balance");
      if (r.status === "PARTIAL_RECOVERED" && !b.recoveredPaisa && !b.writtenOffPaisa)
        throw Error("Missing partial recovery amount");
      if (
        r.recoveredAmountInr !== undefined &&
        b.recoveredPaisa !== paisa(r.recoveredAmountInr) &&
        !(
          entries.length &&
          paisa(r.recoveredAmountInr) === booked.recoveredPaisa + booked.writtenOffPaisa
        )
      )
        throw Error("Unexplained recovery mismatch");
      const ledger = openingEntries(r);
      const patch = ledger.length ? posting(ledger, r.amountInr) : {};
      const last = r.history?.at(-1);
      if (
        last &&
        (last.revision !== r.revision ||
          last.amountPaisa !== amount ||
          last.outstandingPaisa !== b.outstandingPaisa ||
          last.recoveredPaisa !== b.recoveredPaisa ||
          last.writtenOffPaisa !== b.writtenOffPaisa ||
          last.status !== r.status ||
          r.history!.some((v, i, a) => i > 0 && v.revision !== a[i - 1].revision + 1))
      )
        throw Error("History mismatch");
      if (
        !last ||
        ledger.length !== entries.length ||
        (patch.status && patch.status !== r.status) ||
        (patch.recoveredAmountInr !== undefined &&
          patch.recoveredAmountInr !== r.recoveredAmountInr)
      ) {
        const next = { ...r, ...patch, revision: (r.revision ?? 0) + 1 };
        next.history = [
          ...(r.history ?? []),
          snapshot(next, "migration", "Verified opening balance"),
        ];
        repairs.push(next);
      }
    } catch (e) {
      issues.push({ id: r.id, reason: (e as Error).message });
    }
  }
  return { issues, repairs };
}
async function main() {
  const args = process.argv.slice(2),
    json = args.includes("--json"),
    apply = args.includes("--apply");
  if (!args[0] || !args[1] || !["--json", "--mongo"].includes(args[0]))
    throw Error("Use --json <file> [--output <new file>] or --mongo <orgId> [--apply]");
  let data: DatabaseSchema | undefined;
  let rows: Claim[];
  if (json) {
    data = JSON.parse(await readFile(args[1], "utf8")) as DatabaseSchema;
    rows = data.reconciliations;
  } else {
    if (!process.env.MONGODB_URI) throw Error("Set MONGODB_URI explicitly");
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
    rows = (await ReconciliationModel.find(
      { organizationId: args[1] },
      { _id: 0 },
    ).lean()) as unknown as Claim[];
  }
  const { issues, repairs } = inspectClaims(rows);
  console.log(
    JSON.stringify({ checked: rows.length, issues, repairable: repairs.map((r) => r.id) }, null, 2),
  );
  if (issues.length) {
    process.exitCode = 2;
    return;
  }
  if (data && args[2] === "--output" && args[3]) {
    const replacements = new Map(repairs.map((r) => [r.id, r]));
    data.reconciliations = rows.map((r) => replacements.get(r.id) ?? r);
    await writeFile(args[3], JSON.stringify(data, null, 2), { flag: "wx" });
  } else if (!json && apply && repairs.length) {
    await mongoose.connection.transaction(async (session) => {
      for (const r of repairs) {
        const before = rows.find((row) => row.id === r.id)!;
        const result = await ReconciliationModel.updateOne(
          {
            id: r.id,
            organizationId: r.organizationId,
            revision: before.revision ?? { $exists: false },
          },
          {
            $set: {
              status: r.status,
              history: r.history,
              revision: r.revision,
              allocationLedger: r.allocationLedger,
              recoveredAmountInr: r.recoveredAmountInr,
            },
          },
          { session },
        );
        if (result.matchedCount !== 1) throw Error("Concurrent change. Repair rolled back.");
      }
    });
    console.log("Applied", repairs.length);
  }
}
if (require.main === module)
  main()
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());

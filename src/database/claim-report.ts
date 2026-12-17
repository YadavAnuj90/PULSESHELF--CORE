import { ConflictException } from "@nestjs/common";
import type { PipelineStage } from "mongoose";
import { balance, claimFilter, hours, safe } from "../common/finance";

import { ReconciliationModel } from "./mongo.schemas";
import type { DatabaseService } from "./database.service";

type Filters = {
  from?: string;
  to?: string;
  platform?: string;
  status?: string;
  q?: string;
  page: number;
  sort: "amount" | "due" | "date";
  asOf?: string;
};
type Line = ReturnType<typeof balance> & {
  id: string;
  po: string;
  sku: string;
  issue: string;
  status: string;
  platform: string;
  date: string;
  hours: number;
};
const empty = { count: 0, gross: 0, recovered: 0, writtenOff: 0, outstanding: 0, invalid: 0 };
function result(t: typeof empty, rows: Line[], omitted: number) {
  const { count, gross, recovered, writtenOff, outstanding } = t;
  if (
    t.invalid ||
    [gross, recovered, writtenOff, outstanding].some((v) => !Number.isSafeInteger(v) || v < 0) ||
    gross !== recovered + writtenOff + outstanding
  )
    throw new ConflictException(
      "Unbalanced report. Run financial checks before using these totals.",
    );
  return {
    count,
    rows,
    omitted,
    summary: {
      gross: gross / 100,
      recovered: recovered / 100,
      writtenOff: writtenOff / 100,
      outstanding: outstanding / 100,
      rate: gross ? Number(((100 * (recovered / 100)) / (gross / 100)).toFixed(1)) : 0,
    },
  };
}
const day = {
  $substrCP: [
    { $cond: [{ $in: [{ $ifNull: ["$docDate", ""] }, [""]] }, "$createdAt", "$docDate"] },
    0,
    10,
  ],
};
// Use decimal conversion before rounding. MongoDB $round uses ties-to-even.
function cents(path: string) {
  const value = { $multiply: [{ $toDecimal: { $toString: path } }, 100] };
  return { $toLong: { $trunc: { $add: [value, { $cond: [{ $lt: [value, 0] }, -0.5, 0.5] }] } } };
}
const ledger = (off: boolean) => ({
  $sum: {
    $map: {
      input: "$allocationLedger",
      as: "p",
      in: {
        $cond: [
          { $or: [{ $eq: ["$$p.entryType", "WRITE_OFF"] }, "$$p.writeOff"] },
          off ? "$$p.amountPaisa" : 0,
          off ? 0 : "$$p.amountPaisa",
        ],
      },
    },
  },
});
export async function claimReport(
  db: DatabaseService,
  organizationId: string,
  f: Filters,
  now = Date.now(),
) {
  const cutoff = f.asOf ? new Date(f.asOf + "T23:59:59.999+05:30").toISOString() : undefined;
  const clock = cutoff ? Date.parse(cutoff) : now;
  const common = {
    organizationId,
    ...(f.platform && f.platform !== "ALL" ? { platform: f.platform } : {}),
  };
  const status = f.status && f.status !== "ALL" ? { status: f.status } : {};
  const filter = claimFilter({ ...f, status: undefined });
  const skip = (f.page - 1) * 25;
  if (!db.driverInfo.mongoConnected) {
    const rows: Line[] = [];
    const t = { ...empty };
    let omitted = 0;
    for (const c of await db.findMany("reconciliations", common)) {
      if (!filter({ ...c, inactive: false })) continue;
      const snap = cutoff
        ? [...(c.history ?? [])].reverse().find((x) => x.at <= cutoff)
        : undefined;
      if (cutoff && !snap) {
        if (c.createdAt <= cutoff) omitted++;
        continue;
      }
      if (
        (snap?.inactive ?? c.inactive) ||
        (status.status && (snap?.status ?? c.status) !== status.status)
      )
        continue;
      const issue = snap?.issue ?? c.issueType;
      if (
        f.q &&
        ![c.poNumber, c.internalSku, issue, c.id]
          .join(" ")
          .toLowerCase()
          .includes(f.q.toLowerCase())
      )
        continue;
      const { amountPaisa, recoveredPaisa, writtenOffPaisa, outstandingPaisa } = snap ?? balance(c);
      t.gross = safe(t.gross + amountPaisa);
      t.recovered = safe(t.recovered + recoveredPaisa);
      t.writtenOff = safe(t.writtenOff + writtenOffPaisa);
      t.outstanding = safe(t.outstanding + outstandingPaisa);
      t.count++;
      if (
        Math.min(recoveredPaisa, writtenOffPaisa, outstandingPaisa) < 0 ||
        amountPaisa !== recoveredPaisa + writtenOffPaisa + outstandingPaisa
      )
        t.invalid++;
      rows.push({
        id: c.id,
        po: c.poNumber,
        sku: c.internalSku,
        issue,
        status: snap?.status ?? c.status,
        platform: c.platform,
        date: (c.docDate || c.createdAt).slice(0, 10),
        hours: hours(c, clock),
        amountPaisa,
        recoveredPaisa,
        writtenOffPaisa,
        outstandingPaisa,
      });
    }
    rows.sort(
      (a, b) =>
        (f.sort === "amount"
          ? b.outstandingPaisa - a.outstandingPaisa
          : f.sort === "due"
            ? a.hours - b.hours
            : b.date.localeCompare(a.date)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return result(t, rows.slice(skip, skip + 25), omitted);
  }
  const stages: PipelineStage[] = [
    { $match: { ...common, ...(!cutoff ? { inactive: { $ne: true }, ...status } : {}) } },
  ];
  const needsDate = !!(f.from || f.to || f.sort === "date");
  if (needsDate) stages.push({ $set: { date: day } });
  if (f.from || f.to)
    stages.push({
      $match: { date: { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lte: f.to } : {}) } },
    });
  if (cutoff) {
    stages.push(
      {
        $set: {
          snap: {
            $arrayElemAt: [
              { $filter: { input: "$history", as: "h", cond: { $lte: ["$$h.at", cutoff] } } },
              -1,
            ],
          },
        },
      },
      {
        $set: {
          status: "$snap.status",
          issueType: "$snap.issue",
          amountPaisa: "$snap.amountPaisa",
          recoveredPaisa: "$snap.recoveredPaisa",
          writtenOffPaisa: "$snap.writtenOffPaisa",
          outstandingPaisa: "$snap.outstandingPaisa",
        },
      },
    );
  } else {
    const entries = { $gt: [{ $size: { $ifNull: ["$allocationLedger", []] } }, 0] };
    stages.push(
      {
        $set: {
          amountPaisa: cents("$amountInr"),
          recoveredPaisa: {
            $cond: [
              entries,
              ledger(false),
              {
                $cond: [
                  { $ne: [{ $ifNull: ["$recoveredAmountInr", null] }, null] },
                  cents("$recoveredAmountInr"),
                  { $cond: [{ $eq: ["$status", "RECOVERED"] }, cents("$amountInr"), 0] },
                ],
              },
            ],
          },
        },
      },
      {
        $set: {
          writtenOffPaisa: {
            $cond: [
              { $eq: ["$status", "AUTO_WRITTEN_OFF"] },
              { $subtract: ["$amountPaisa", "$recoveredPaisa"] },
              { $cond: [entries, ledger(true), 0] },
            ],
          },
        },
      },
      {
        $set: {
          outstandingPaisa: {
            $subtract: ["$amountPaisa", { $add: ["$recoveredPaisa", "$writtenOffPaisa"] }],
          },
        },
      },
    );
  }
  const match = {
    ...status,
    ...(cutoff ? { "snap.inactive": { $ne: true }, "snap.at": { $exists: true } } : {}),
    ...(f.q
      ? {
          $expr: {
            $gte: [
              {
                $indexOfCP: [
                  {
                    $toLower: {
                      $concat: ["$poNumber", " ", "$internalSku", " ", "$issueType", " ", "$id"],
                    },
                  },
                  f.q.toLowerCase().startsWith("$")
                    ? { $literal: f.q.toLowerCase() }
                    : f.q.toLowerCase(),
                ],
              },
              0,
            ],
          },
        }
      : {}),
  };
  const expires = {
    $ifNull: [
      { $convert: { input: "$slaExpiresAt", to: "date", onError: null } },
      { $add: [{ $toDate: "$createdAt" }, { $multiply: ["$deadlineHours", 3600000] }] },
    ],
  };
  const sort: Record<string, 1 | -1> = {
    [f.sort === "amount" ? "outstandingPaisa" : f.sort === "due" ? "hours" : "date"]:
      f.sort === "due" ? 1 : -1,
    id: 1,
  };
  const sums = {
    _id: null,
    count: { $sum: 1 },
    gross: { $sum: "$amountPaisa" },
    recovered: { $sum: "$recoveredPaisa" },
    writtenOff: { $sum: "$writtenOffPaisa" },
    outstanding: { $sum: "$outstandingPaisa" },
    invalid: {
      $sum: {
        $cond: [
          {
            $or: [
              ...["amountPaisa", "recoveredPaisa", "writtenOffPaisa", "outstandingPaisa"].map(
                (k) => ({ $not: [{ $gte: [{ $ifNull: ["$" + k, -1] }, 0] }] }),
              ),
              {
                $ne: [
                  "$amountPaisa",
                  { $add: ["$recoveredPaisa", "$writtenOffPaisa", "$outstandingPaisa"] },
                ],
              },
            ],
          },
          1,
          0,
        ],
      },
    },
  };
  const due = {
    $max: [0, { $ceil: { $divide: [{ $subtract: [expires, new Date(clock)] }, 3600000] } }],
  };
  if (f.sort === "due") stages.push({ $set: { hours: due } });
  const selected = Object.keys(match).length ? [{ $match: match }] : [];
  // Delay display fields, date formatting and deadline math until after the page is selected.
  stages.push({
    $facet: {
      summary: [...selected, { $group: sums }],
      rows: [
        ...selected,
        { $sort: sort },
        { $skip: skip },
        { $limit: 25 },
        {
          $project: {
            _id: 0,
            id: 1,
            po: "$poNumber",
            sku: "$internalSku",
            issue: "$issueType",
            platform: 1,
            status: 1,
            date: needsDate ? 1 : day,
            hours: f.sort === "due" ? 1 : due,
            amountPaisa: 1,
            recoveredPaisa: 1,
            writtenOffPaisa: 1,
            outstandingPaisa: 1,
          },
        },
      ],
      ...(cutoff
        ? {
            missing: [
              { $match: { "snap.at": { $exists: false }, createdAt: { $lte: cutoff } } },
              { $count: "n" },
            ],
          }
        : {}),
    },
  });
  const [out] = await ReconciliationModel.aggregate(stages)
    .allowDiskUse(true)
    .option({ maxTimeMS: 90000 });
  return result(out.summary[0] ?? empty, out.rows, out.missing?.[0]?.n ?? 0);
}

import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { Organization, User } from "../../database/database.types";
import { DatabaseService } from "../../database/database.service";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { accounts, check, today, type BookEvent } from "../tax/finance";
import { balance, safe } from "../../common/finance";
import { sha256Hex } from "../../common/utils/crypto.util";

const text = z.string().trim().min(1).max(120);
const amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const metrics = [
  "sales",
  "fees",
  "receivables",
  "cash",
  "outstanding",
  "recovered",
  "writtenOff",
] as const;
const metric = z.enum(metrics);
const scope = z.enum(["summary", "audit"]);
const approvers = z.array(text).min(1).max(6);
const unit = { brand: text, region: text, department: text };
export const command = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("entity"), id: text, ...unit, enabled: z.boolean() }),
  z.object({
    kind: z.literal("registration"),
    entity: text,
    gstin: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/),
    ...unit,
  }),
  z.object({
    kind: z.literal("transfer"),
    from: text,
    to: text,
    ref: text,
    amount: amount.positive(),
  }),
  z.object({ kind: z.literal("settle"), target: text, ref: text }),
  z.object({
    kind: z.literal("rule"),
    name: text,
    left: metric,
    op: z.enum(["+", "-", "%"]),
    right: metric,
    compare: z.enum([">", "<", ">="]),
    threshold: amount,
    approvers,
    enabled: z.boolean(),
  }),
  z.object({
    kind: z.literal("decision"),
    target: text,
    version: text,
    approve: z.boolean(),
    note: text,
  }),
  z.object({
    kind: z.literal("report"),
    name: text,
    group: z.enum(["brand", "department", "region", "gstin", "entity"]),
    columns: z.array(metric).min(1).max(7),
    pinned: z.boolean(),
  }),
  z.object({
    kind: z.literal("client"),
    name: text,
    mode: z.enum(["key", "oauth"]),
    scope: z.enum(["summary", "audit", "commerce:submit"]),
    sandbox: z.boolean(),
  }),
  z.object({ kind: z.literal("hook"), name: text, destination: text, scope }),
  z.object({ kind: z.literal("revoke"), target: text }),
  z.object({
    kind: z.literal("partner"),
    name: text,
    service: z.enum(["Accounting", "Implementation", "Integration"]),
    contact: z.string().email().max(160),
    color: z.string().regex(/^#[0-9a-f]{6}$/i),
  }),
  z.object({
    kind: z.literal("assessment"),
    answers: z.array(z.number().int().min(0).max(2)).length(4),
  }),
  z.object({
    kind: z.literal("install"),
    provider: text,
    stage: z.enum(["Requested", "Configuring", "Verified", "Disabled"]),
    reference: text,
  }),
  z.object({
    kind: z.literal("service"),
    tier: z.enum(["Shared", "Dedicated"]),
    region: z.enum(["ap-south-1", "ap-south-2"]),
    availability: z.enum(["99.5", "99.9", "99.95"]),
    rpo: z.number().int().min(1).max(1440),
    rto: z.number().int().min(1).max(1440),
  }),
]);
export type Command = z.infer<typeof command>;
export type Of<K extends Command["kind"]> = Extract<Command, { kind: K }>;
type System =
  | { kind: "token"; client: string; expires: number }
  | { kind: "usage"; client: string; scope: string }
  | { kind: "delivery"; hook: string; digest: string; ok: boolean };
export type PlatformEvent = {
  id: string;
  actor: string;
  sequence: number;
  organizationId: string;
  createdAt: string;
  vault?: string;
  payload: Command | System;
};
export const events = (db: DatabaseService, organizationId: string) =>
  db.findMany("platformEvents", { organizationId }, { sort: { sequence: 1 } });
export function append(
  db: DatabaseService,
  organizationId: string,
  sequence: number,
  actor: string,
  payload: PlatformEvent["payload"],
  vault?: string,
  id = randomUUID() as string,
) {
  const event: PlatformEvent = {
    id,
    organizationId,
    sequence,
    actor,
    createdAt: new Date().toISOString(),
    payload,
    vault,
  };
  return db.insertOne("platformEvents", event);
}
export function records<K extends PlatformEvent["payload"]["kind"]>(all: PlatformEvent[], kind: K) {
  return all.filter(
    (e): e is PlatformEvent & { payload: Extract<PlatformEvent["payload"], { kind: K }> } =>
      e.payload.kind === kind,
  );
}
export function live(all: PlatformEvent[]) {
  const revoked = new Set(records(all, "revoke").map((x) => x.payload.target));
  return all.filter((x) => !revoked.has(x.id));
}
export function permitted(o: Organization, u: User) {
  const rule = o.accessRules?.find((r) => r.userId === u.id);
  return (
    o.memberIds.includes(u.id) &&
    ["ca", "founder"].includes(resolveEffectiveRole(u, o)) &&
    (!rule || ["finance", "reconciliation", "platform"].every((k) => rule.read.includes(k)))
  );
}
export function statement(entries: BookEvent[]) {
  const trial = Object.entries(accounts).map(([code, name]) => ({
    code,
    name,
    debit: 0,
    credit: 0,
  }));
  const lookup = new Map(trial.map((x) => [x.code, x]));
  for (const { payload } of entries) {
    let diff = 0;
    for (const l of payload.lines) {
      const row = lookup.get(l.code);
      check(row, "Unknown journal code");
      row.debit = safe(row.debit + l.debit);
      row.credit = safe(row.credit + l.credit);
      diff = safe(diff + safe(l.debit - l.credit));
    }
    check(diff === 0, "Unbalanced journal in group report");
  }
  const net = (code: string) => {
    const row = lookup.get(code)!;
    return safe(row.debit - row.credit) || 0;
  };
  return {
    trial,
    sales: -net("SALES") || 0,
    fees: net("FEE"),
    receivables: net("AR"),
    cash: net("BANK"),
  };
}
export async function summary(db: DatabaseService, organizationId: string) {
  const f = { organizationId },
    books = await db.findMany("financeEvents", f, { sort: { sequence: 1 } });
  check(
    books.every((e, i) => e.sequence === i + 1),
    "Financial journal has a gap",
  );
  const entries = books.filter((x) => x.payload.date <= today());
  const claims = (await db.findMany("reconciliations", f)).filter((c) => !c.inactive);
  let outstanding = 0,
    recovered = 0,
    writtenOff = 0;
  for (const claim of claims) {
    const b = balance(claim);
    outstanding = safe(outstanding + b.outstandingPaisa);
    recovered = safe(recovered + b.recoveredPaisa);
    writtenOff = safe(writtenOff + b.writtenOffPaisa);
  }
  const { trial, ...totals } = statement(entries);
  return {
    entries,
    trial,
    values: { ...totals, outstanding, recovered, writtenOff },
    revision: sha256Hex(
      JSON.stringify([entries.map((x) => x.id), claims.map((x) => [x.id, x.revision]).sort()]),
    ),
  };
}
export type Values = Awaited<ReturnType<typeof summary>>["values"];
export function evaluate(rule: Of<"rule">, v: Values) {
  const a = v[rule.left],
    b = v[rule.right];
  let result: number | null;
  if (rule.op === "%") {
    if (!b) result = null;
    else {
      const n = BigInt(a) * 10000n,
        d = BigInt(b),
        abs = (x: bigint) => (x < 0n ? -x : x);
      result = safe(Number((abs(n) + abs(d) / 2n) / abs(d)) * (a < 0 !== b < 0 ? -1 : 1));
    }
  } else result = safe(rule.op === "+" ? a + b : a - b);
  return {
    result,
    triggered:
      rule.enabled &&
      result !== null &&
      (rule.compare === ">"
        ? result > rule.threshold
        : rule.compare === "<"
          ? result < rule.threshold
          : result >= rule.threshold),
  };
}
export function workflows(
  all: PlatformEvent[],
  s: Pick<Awaited<ReturnType<typeof summary>>, "values" | "revision">,
) {
  const rules = new Map(records(all, "rule").map((e) => [e.payload.name, e]));
  const decisions = records(all, "decision");
  return [...rules.values()].map(({ id, payload: r }) => {
    const version = sha256Hex(JSON.stringify([id, s.revision, s.values]));
    const trail = decisions.filter((x) => x.payload.target === id && x.payload.version === version);
    const { result, triggered } = evaluate(r, s.values);
    const rejected = trail.some((x) => !x.payload.approve);
    const next = triggered && !rejected ? r.approvers[trail.length] : undefined;
    return {
      id,
      rule: r,
      version,
      result,
      next,
      status: !r.enabled
        ? "Paused"
        : result == null
          ? "Undefined"
          : !triggered
            ? "Clear"
            : rejected
              ? "Rejected"
              : next
                ? "Pending"
                : "Approved",
      trail: trail.map((x) => ({
        actor: x.actor,
        note: x.payload.note,
        approve: x.payload.approve,
        at: x.createdAt,
      })),
    };
  });
}
export const catalog = [
  { name: "Tally", href: "/settings?tab=connectors" },
  { name: "Busy Accounting", href: "/settings?tab=connectors" },
  { name: "Zoho Books", href: "/settings?tab=connectors" },
  ...[
    "Amazon India",
    "Flipkart",
    "Meesho",
    "Myntra",
    "AJIO",
    "Nykaa",
    "JioMart",
    "ONDC",
    "WooCommerce",
    "Razorpay",
    "Cashfree",
    "PayU",
    "Shiprocket",
    "Delhivery",
    "Reliance Retail",
    "DMart",
    "More Retail",
    "Spencer's",
    "Regional supermarket",
    "Distributor",
  ].map((name) => ({ name, href: "/commerce" })),
  { name: "Swiggy Instamart", href: "/imports" },
  { name: "BigBasket", href: "/imports" },
  { name: "ERPNext", href: "/settings" },
  { name: "SAP", href: "/settings" },
  { name: "Shopify", href: "/settings" },
  { name: "Blinkit", href: "/imports" },
  { name: "Zepto", href: "/imports" },
  { name: "Flipkart Minutes", href: "/imports" },
];
export const questions = [
  [
    "Which data belongs in integration tests?",
    "A sandbox fixture",
    "Production credentials",
    "Live invoices",
  ],
  [
    "Where should client secrets stay?",
    "Public repository",
    "Server secret store",
    "Browser script",
  ],
  [
    "How should you handle duplicate webhook IDs?",
    "Post twice",
    "Skip signature checks",
    "Process once",
  ],
  [
    "What permits group reporting?",
    "Matching email domains",
    "Explicit workspace access",
    "Knowing a GSTIN",
  ],
];
export function destinations() {
  return (process.env.PLATFORM_WEBHOOK_URLS || "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => {
      try {
        const u = new URL(x);
        return (
          u.protocol === "https:" &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash &&
          u.href === x
        );
      } catch {
        return false;
      }
    });
}

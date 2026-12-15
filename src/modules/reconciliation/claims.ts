import { z } from "zod";
import { balance, hours, safe } from "../../common/finance";
import type { ReconciliationItem as Case, Organization } from "../../database/database.types";
export const proof = z.enum([
  "PO",
  "Invoice",
  "GRN",
  "Settlement",
  "Debit",
  "Credit",
  "SOR",
  "Agreement",
  "POD_SCAN",
  "QC_PHOTO",
  "PACKING_VIDEO",
  "Bank",
]);
export const routeSchema = z.object({
  email: z.string().email().optional(),
  ticket: z.string().url().startsWith("https://").optional(),
  required: z.array(proof).min(1).max(12).optional(),
});
export function route(c: Case) {
  const config = JSON.parse(process.env.CLAIM_ROUTES || "{}");
  return routeSchema.parse(config[c.organizationId]?.[c.platform] || {});
}
export function requirements(c: Case) {
  const configured = route(c).required;
  if (configured) return [...new Set(configured)];
  if (c.internalSku === "BANK-UTR-BATCH") return ["Bank", "Settlement"];
  if (c.model === "SOR") return ["SOR", "Invoice"];
  const req = ["PO", "Invoice"];
  if (/receipt|shortage|damage|expiry|grn/i.test(c.issueType)) req.push("GRN", "POD_SCAN");
  else if (c.debitNoteNumber) req.push("Debit");
  else req.push("Settlement");
  if (/damage/i.test(c.issueType)) req.push("QC_PHOTO");
  return req;
}
const id = z.string().trim().min(1).max(180);
const reason = z.string().trim().min(3).max(1500);
const settings = {
  owner: id,
  escalateTo: id,
  priority: z.enum(["Normal", "High", "Urgent"]),
  days: z
    .array(z.number().int().min(1).max(180))
    .max(10)
    .refine((a) => a.every((d, i) => i === 0 || d > a[i - 1]), "Reminder days must increase"),
};
export const command = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["create", "assign"]), ...settings }),
  z.object({ kind: z.enum(["comment", "followedUp"]), note: reason }),
  z.object({ kind: z.literal("prepare"), channel: z.enum(["email", "ticket"]), note: reason }),
  z.object({ kind: z.literal("approve") }),
  z.object({ kind: z.literal("submit"), confirm: z.literal(true) }),
  z.object({ kind: z.enum(["reject", "reopen", "accept", "acknowledge"]), note: reason }),
  z.object({
    kind: z.literal("verify"),
    bankId: id,
    note: reason,
    confirm: z.literal(true),
    entryId: id.optional(),
  }),
  z.object({ kind: z.literal("reverse"), entryId: id, note: reason }),
]);
export type Action = z.infer<typeof command>;
export interface Packet {
  version: number;
  createdAt: string;
  maker: string;
  approver?: string;
  approvedAt?: string;
  storageKey: string;
  storageDriver: "local" | "s3";
  sha256: string;
  sizeBytes: number;
  channel: "email" | "ticket";
  destination: string;
  amount: number;
  note: string;
  included: string[];
  fingerprint: string;
}
export interface Send {
  id: string;
  version: number;
  initiated: string;
  userId: string;
  attempts: number;
  next: string;
  state:
    | "Queued"
    | "Sending"
    | "Retry"
    | "Failed"
    | "Unconfirmed"
    | "Submitted"
    | "Delivered"
    | "Bounced";
  receipt?: string;
  error?: string;
  submittedAt?: string;
  deliveredAt?: string;
}
export interface Workflow {
  openedAt: string;
  owner: string;
  escalateTo: string;
  priority: "Normal" | "High" | "Urgent";
  days: number[];
  stage:
    | "Draft"
    | "Pending"
    | "Approved"
    | "Sending"
    | "Submitted"
    | "Failed"
    | "Acknowledged"
    | "Rejected"
    | "Accepted"
    | "Closed";
  timeline: { at: string; actor: string; detail: string; eventId?: string }[];
  packages: Packet[];
  sends: Send[];
  taskOwner?: string;
  nextReminder?: string;
  reminded: number[];
  verified: { entryId: string; bankId: string; amount: number; utr: string; at: string }[];
  acceptedAt?: string;
  closedAt?: string;
}
export function log(w: Workflow, actor: string, detail: string, eventId?: string) {
  w.timeline.push({ actor, detail, at: new Date().toISOString(), ...(eventId ? { eventId } : {}) });
}
export function verified(c: Case) {
  const reversed = new Set(c.allocationLedger?.map((e) => e.reverses));
  const ids = new Set(c.allocationLedger?.filter((e) => !reversed.has(e.id)).map((e) => e.id));
  return (c.workflow?.verified || [])
    .filter((v) => ids.has(v.entryId))
    .reduce((n, v) => safe(n + v.amount), 0);
}
export function remind(w: Workflow) {
  if (!["Submitted", "Acknowledged"].includes(w.stage)) w.taskOwner = "";
  const sent = w.sends.at(-1)?.submittedAt;
  const day = w.days.find((n) => !w.reminded.includes(n));
  w.nextReminder =
    sent && day && ["Submitted", "Acknowledged"].includes(w.stage)
      ? new Date(Date.parse(sent) + day * 86400000).toISOString()
      : "";
}
export function metrics(cases: Case[]) {
  const rows = cases.filter((c) => !!c.workflow && !c.inactive);
  function summary(group: Case[]) {
    let gross = 0,
      outstanding = 0,
      recovered = 0,
      verifiedPaisa = 0,
      submitted = 0,
      accepted = 0,
      expired = 0,
      duration = 0,
      closed = 0;
    for (const c of group) {
      const b = balance(c),
        w = c.workflow!;
      gross = safe(gross + b.amountPaisa);
      outstanding = safe(outstanding + b.outstandingPaisa);
      recovered = safe(recovered + b.recoveredPaisa);
      verifiedPaisa = safe(verifiedPaisa + verified(c));
      if (w.sends.some((s) => s.receipt)) submitted++;
      if (w.acceptedAt) accepted++;
      if (!hours(c) && b.outstandingPaisa) expired++;
      if (w.closedAt) {
        closed++;
        duration += Date.parse(w.closedAt) - Date.parse(w.openedAt);
      }
    }
    return {
      count: group.length,
      gross,
      outstanding,
      recovered,
      verifiedPaisa,
      closed,
      expired,
      submitted,
      accepted,
      recoveryPct: gross ? Number(((100 * recovered) / gross).toFixed(2)) : 0,
      acceptancePct: submitted ? Number(((100 * accepted) / submitted).toFixed(2)) : 0,
      averageHours: closed ? Number((duration / 3600000 / closed).toFixed(1)) : null,
    };
  }
  const group = (key: (c: Case) => string) => {
    const m = new Map<string, Case[]>();
    for (const c of rows) {
      const k = key(c);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(c);
    }
    return [...m].map(([label, g]) => ({ label, ...summary(g) }));
  };
  return {
    ...summary(rows),
    marketplaces: group((c) => c.platform),
    reasons: group((c) => c.issueType),
    team: group((c) => c.workflow!.owner),
  };
}
export function members(org: Organization) {
  return (org.members || [])
    .filter((u) => org.memberIds.includes(u.userId) && u.role !== "agency_buyer")
    .map((u) => ({ id: u.userId, name: u.name }));
}

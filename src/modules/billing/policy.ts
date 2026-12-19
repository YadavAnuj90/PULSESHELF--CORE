import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { createHash } from "node:crypto";
import type {
  Organization as Org,
  SubscriptionInvoice as Inv,
} from "../../database/database.types";
import type { DatabaseService } from "../../database/database.service";
import type { SubscribePlanDto } from "./dto/billing.dto";
import { PLAN_CATALOG } from "./catalog";
import { z } from "zod";
export const day = 86400000;
export const promoSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9_-]{3,40}$/),
    type: z.enum(["percent", "fixed", "referral", "contract"]),
    value: z.number().int().positive().max(10000000),
    plan: z.enum(["growth", "scale", "partner"]),
    cycle: z.enum(["monthly", "annual"]),
    uses: z.number().int().min(1).max(60),
    expires: z.string().date(),
  })
  .refine((p) => p.type !== "percent" || p.value <= 99);
export type Profile = {
  portfolioTrial?: boolean;
  address?: string;
  email?: string;
  state?: string;
  noGrace?: boolean;
  graceDays?: number;
  promo?: z.infer<typeof promoSchema>;
  extra?: Partial<
    Record<
      | "seats"
      | "skus"
      | "orders"
      | "pins"
      | "ai"
      | "storage"
      | "integrations"
      | "records"
      | "automations"
      | "api",
      number
    >
  >;
  next?: { plan: Inv["plan"]; cycle: Inv["billingCycle"] };
  cancelReason?: string;
  reminder?: string;
  activeInvoice?: string;
};
export type Refund = {
  key: string;
  amount: number;
  tax: number;
  reason: string;
  actor: string;
  at: string;
  status: "pending" | "processed" | "failed";
  provider?: string;
};
export type Terms = {
  anchor?: number;
  buyer: string;
  supplier: string;
  registration: string;
  address: string;
  state: string;
  gstin: string;
  start: string;
  end: string;
  previous?: string;
  discount: number;
  credit: number;
  list: number;
  coupon?: string;
  quoteId: string;
  expires: string;
};
export function trialEnd(o: Org) {
  return o.trialEndsAt ?? new Date(Date.parse(o.createdAt) + 14 * day).toISOString();
}
export function access(o: Org, now = Date.now()) {
  const end = o.paidUntil ?? trialEnd(o);
  const endMs = Date.parse(end);
  const left = endMs - now;
  const paid = !!o.paidUntil && o.plan !== "pilot";
  const graceDays = Math.max(0, Math.min(30, o.billingProfile?.graceDays ?? 3));
  const isCancelled = !!(
    o.billingProfile?.cancelReason ||
    o.recurring?.cancelScheduled ||
    ["cancelled", "completed"].includes(o.recurring?.status || "")
  );
  const grace =
    paid && !o.billingProfile?.noGrace && !isCancelled && left <= 0 && left > -graceDays * day;
  const graceEndsAt =
    paid && !isCancelled && !o.billingProfile?.noGrace && graceDays > 0 && Number.isFinite(endMs)
      ? new Date(endMs + graceDays * day).toISOString()
      : null;
  const status = o.suspended
    ? "suspended"
    : grace
      ? "grace"
      : !(left > 0)
        ? isCancelled
          ? "cancelled"
          : "expired"
        : !paid
          ? "trial"
          : o.recurring?.status === "pending" || o.recurring?.status === "halted"
            ? "past_due"
            : o.recurring?.cancelScheduled || o.billingProfile?.cancelReason
              ? "cancelling"
              : "active";
  const graceDaysLeft =
    grace && graceEndsAt ? Math.max(1, Math.ceil((Date.parse(graceEndsAt) - now) / day)) : 0;
  return {
    end,
    status,
    days: Math.max(0, Math.ceil(left / day) || 0),
    graceDays,
    graceEndsAt,
    graceDaysLeft,
    writable: !o.suspended && (left > 0 || !!grace),
    plan: paid ? o.plan : ("pilot" as const),
  };
}
export async function account(db: DatabaseService, org: Org) {
  if (!org.billingParent) return org;
  const owner = await db.findOne("organizations", { id: org.billingParent });
  if (!owner || owner.ownerUserId !== org.ownerUserId || owner.billingParent)
    throw new ForbiddenException("Billing account unavailable");
  return owner;
}
export function limits(o: Org, tier = access(o).plan) {
  const plan = PLAN_CATALOG[tier],
    index = ["pilot", "growth", "scale", "partner"].indexOf(tier);
  const e = o.billingProfile?.extra ?? {};
  return {
    brands: tier === "pilot" && o.billingProfile?.portfolioTrial ? 2 : plan.maxBrands,
    skus: plan.maxSkus + (e.skus || 0),
    seats: [5, 3, 10, Number.MAX_SAFE_INTEGER][index] + (e.seats || 0),
    orders: [500, 10000, 50000, 200000][index] + (e.orders || 0),
    pins: [10, 100, 500, 2000][index] + (e.pins || 0),
    ai: [100, 500, 2500, 10000][index] + (e.ai || 0),
    storage: ([500, 5000, 25000, 100000][index] + (e.storage || 0)) * 1000000,
    integrations: [15, 15, 25, 50][index] + (e.integrations || 0),
    records: [5000, 100000, 500000, 2000000][index] + (e.records || 0),
    automations: [200, 1000, 5000, 20000][index] + (e.automations || 0),
    api: [500, 0, 50000, 250000][index] + (e.api || 0),
  };
}
export function requireBilling(ok: unknown, message: string): asserts ok {
  if (!ok) throw new BadRequestException(message);
}
export async function fit(db: DatabaseService, o: Org, plan: Inv["plan"]) {
  const cap = limits(o, plan);
  const owned = await db.findMany("organizations", { ownerUserId: o.ownerUserId });
  requireBilling(owned.length <= cap.brands, "Too many brand workspaces for this plan");
  for (const org of owned)
    requireBilling(
      org.memberIds.length <= cap.seats &&
        (await db.count("skus", { organizationId: org.id })) <= cap.skus,
      "Reduce seats or SKUs before changing plans",
    );
}
export const paise = (n: number) => Math.round(n * 100);
export const pricing = (base: number) => {
  const tax = Math.round((base * 18) / 100);
  return { baseAmountInr: base / 100, gstAmountInr: tax / 100, totalAmountInr: (base + tax) / 100 };
};
export function nextTerm(start: string, cycle: string, anchor?: number) {
  const offset = 19800000;
  const t = new Date(Date.parse(start) + offset),
    d = anchor ?? t.getUTCDate();
  t.setUTCDate(1);
  t.setUTCMonth(t.getUTCMonth() + (cycle === "annual" ? 12 : 1));
  t.setUTCDate(
    Math.min(d, new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()),
  );
  return new Date(t.getTime() - offset).toISOString();
}
export function snapshot(org: Org, start: string, end: string, gstin = org.gstin || ""): Terms {
  return {
    buyer: org.name,
    supplier: process.env.BILLING_SUPPLIER_NAME || "",
    registration: process.env.BILLING_SUPPLIER_GSTIN || "",
    address: org.billingProfile?.address || "",
    state: org.billingProfile?.state || gstin.slice(0, 2),
    gstin,
    start,
    end,
    previous: org.paidUntil,
    discount: 0,
    credit: 0,
    list: 0,
    quoteId: "",
    expires: new Date(Date.now() + 15 * 60000).toISOString(),
  };
}
export function quote(org: Org, dto: SubscribePlanDto, invoices: Inv[], now = Date.now()) {
  const live = !!org.paidUntil && Date.parse(org.paidUntil) > now;
  const old = invoices.find(
    (i) =>
      i.status === "PAID" &&
      !i.review &&
      (org.billingProfile?.activeInvoice
        ? i.id === org.billingProfile.activeInvoice
        : i.plan === org.plan),
  );
  const plan = PLAN_CATALOG[dto.plan];
  const changing =
    live && (dto.plan !== org.plan || (old && old.billingCycle !== dto.billingCycle));
  const list = (dto.billingCycle === "annual" ? plan.annual * 12 : plan.monthly) * 100;
  const start = live && !changing ? org.paidUntil! : new Date(now).toISOString();
  const t = snapshot(org, start, nextTerm(start, dto.billingCycle), dto.gstin || org.gstin);
  if (live && !changing && old?.terms?.anchor) {
    t.anchor = old.terms.anchor;
    t.end = nextTerm(start, dto.billingCycle, t.anchor);
  }
  t.list = list;
  const quotedAt = changing && dto.quoteId ? Number(dto.quoteId.split(".")[0]) : now;
  if (changing) {
    requireBilling(
      Number.isSafeInteger(quotedAt) && quotedAt <= now && now - quotedAt < 900000,
      "Upgrade quote expired. Refresh to review the new credit.",
    );
    t.expires = new Date(quotedAt + 900000).toISOString();
    requireBilling(
      old && old.terms && Date.parse(old.terms.start) <= now,
      "Check existing paid terms before switching early",
    );
    requireBilling(
      plan.monthly >= PLAN_CATALOG[org.plan].monthly &&
        !(old.billingCycle === "annual" && dto.billingCycle === "monthly"),
      "Schedule a downgrade for the next term",
    );
    const duration = Date.parse(old.terms.end) - Date.parse(old.terms.start);
    requireBilling(
      duration > 0 && !old.refunds?.some((r) => r.status !== "failed"),
      "Review previous payment before changing plan",
    );
    t.credit = Math.floor(
      paise(old.baseAmountInr) *
        Math.max(0, Math.min(1, (Date.parse(old.terms.end) - quotedAt) / duration)),
    );
  }
  if (dto.coupon) {
    const p = org.billingProfile?.promo;
    requireBilling(
      p &&
        p.code === dto.coupon &&
        p.plan === dto.plan &&
        p.cycle === dto.billingCycle &&
        p.expires >= new Date(now + 19800000).toISOString().slice(0, 10),
      "Invalid or expired offer for this workspace and cycle",
    );
    requireBilling(
      invoices.filter((i) => i.terms?.coupon === p.code && i.paidAt).length < p.uses,
      "Offer redemption limit reached",
    );
    t.coupon = p.code;
    t.discount =
      p.type === "percent"
        ? Math.round((list * p.value) / 100)
        : p.type === "contract"
          ? list - p.value * 100
          : p.value * 100;
  }
  const due = list - t.credit - t.discount;
  requireBilling(t.discount >= 0 && due > 0, "The credit or offer exceeds the new plan price");
  t.quoteId =
    (changing ? quotedAt + "." : "") +
    createHash("sha256")
      .update(
        JSON.stringify([
          org.id,
          dto.plan,
          dto.billingCycle,
          t.gstin,
          t.previous,
          t.list,
          t.discount,
          t.credit,
          t.coupon,
        ]),
      )
      .digest("hex");
  return { ...pricing(due), terms: t };
}

export const monthStart = () => new Date(Date.now() + 19800000).toISOString().slice(0, 7);
export function counters(o: Org) {
  const month = monthStart();
  return o.meters?.month === month ? { ...o.meters } : { month, ai: 0, automations: 0, api: 0 };
}
export async function usage(db: DatabaseService, o: Org) {
  const f = { organizationId: o.id };
  const current = {
    ...f,
    createdAt: { $gte: new Date(monthStart() + "-01T00:00:00+05:30").toISOString() },
  };
  const [brands, skus, pins, integrations, orders, records, batches] = await Promise.all([
    db.count("organizations", { ownerUserId: o.ownerUserId }),
    db.count("skus", f),
    db.count("pinCodeMonitors", f),
    db.count("erpConnections", f),
    db.count("poRecords", current),
    db.count("reconciliations", current),
    db.findMany("importBatches", f),
  ]);
  const { ai, api, automations } = counters(o);
  return {
    brands,
    skus,
    seats: o.memberIds.length,
    pins,
    integrations,
    orders,
    records,
    storage: batches.reduce((n, x) => n + x.sizeBytes, 0),
    ai,
    api,
    automations,
  };
}
export async function capacity(
  db: DatabaseService,
  id: string,
  add: Partial<ReturnType<typeof limits>>,
) {
  const org = await db.findOne("organizations", { id });
  requireBilling(org, "Workspace missing");
  const parent = await account(db, org);
  if (org.suspended || !access(parent).writable)
    throw new ForbiddenException("Renew your subscription in Billing");
  const cap = limits(parent);
  const used = await usage(db, org);
  for (const k of Object.keys(add) as (keyof typeof cap)[]) {
    if (add[k] && used[k] + add[k]! > cap[k])
      throw new ForbiddenException(
        "Subscription limit reached for " + k + ". Review usage in Billing.",
      );
  }
}
export async function meter(db: DatabaseService, id: string, key: "ai" | "api" | "automations") {
  return db.runTransaction(async () => {
    await db.lockFinance(id);
    const org = await db.findOne("organizations", { id });
    requireBilling(org, "Workspace missing");
    const parent = await account(db, org);
    const meters = counters(org);
    if (org.suspended || !access(parent).writable || meters[key] >= limits(parent)[key])
      throw new ForbiddenException("Subscription limit reached for " + key);
    meters[key]++;
    await db.updateOne("organizations", { id }, { meters });
  });
}

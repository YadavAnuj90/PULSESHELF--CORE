import { randomUUID } from "node:crypto";
import type { DatabaseService } from "../../database/database.service";
import type { SubscriptionInvoice as Inv, Organization } from "../../database/database.types";
import { paise, requireBilling, day, access, type Refund, promoSchema } from "./policy";
import { gateway } from "./renewals";
import {
  formatSequentialCreditNoteNumber,
  indianFinancialYearShort,
} from "./invoice-pdf.util";
import { ENV } from "../../config/env.config";
import { z } from "zod";

export const offlineInvoiceSchema = z
  .object({
    organizationId: z.string().trim().min(1),
    plan: z.enum(["growth", "scale", "partner"]),
    billingCycle: z.enum(["monthly", "annual"]),
    utrNumber: z.string().trim().min(6).max(64),
    paidAt: z.string().datetime().optional(),
    tdsDeductedInr: z.number().min(0).max(10000000).optional(),
    notes: z.string().trim().max(300).optional(),
    reason: z.string().trim().min(8).max(500),
  })
  .strict();

export const contractSchema = z
  .object({
    reason: z.string().trim().min(8).max(500),
    promo: promoSchema.nullable().optional(),
    trialDays: z.number().int().min(1).max(90).optional(),
    graceDays: z.number().int().min(0).max(30).optional(),
    extra: z
      .object(
        Object.fromEntries(
          [
            "skus",
            "seats",
            "orders",
            "ai",
            "pins",
            "integrations",
            "storage",
            "api",
            "records",
            "automations",
          ].map((k) => [k, z.number().int().min(0).max(10000000)]),
        ),
      )
      .partial()
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.promo !== undefined ||
      v.extra !== undefined ||
      v.trialDays !== undefined ||
      v.graceDays !== undefined,
  );
export const refundSchema = z
  .object({
    reason: z.string().trim().min(8).max(500),
    amountPaisa: z.number().int().positive().optional(),
    requestId: z.string().uuid().optional(),
  })
  .strict();
export const credits = (i: Inv) => (i.refunds || []).filter((r) => r.status === "processed");
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
export async function refund(
  db: DatabaseService,
  inv: Inv,
  actor: string,
  request: z.infer<typeof refundSchema>,
) {
  const { entry, invoice } = await db.runTransaction(async () => {
    await db.lockFinance(inv.organizationId);
    const current = await db.findOne("subscriptionInvoices", { id: inv.id });
    requireBilling(
      current && (current.status === "PAID" || current.status === "REFUNDED"),
      "Only paid invoices can be refunded",
    );
    const previous = current.refunds || [];
    const reused = previous.find((r) => r.key === request.requestId);
    if (reused) {
      requireBilling(
        !request.amountPaisa || reused.amount === request.amountPaisa,
        "Refund request changed",
      );
      return { entry: reused, invoice: current };
    }
    requireBilling(current.status === "PAID", "Invoice already refunded");
    requireBilling(
      current.liveCapture
        ? ENV.nodeEnv === "production" &&
            ENV.razorpayKeyId &&
            ENV.razorpayKeySecret &&
            current.razorpayPaymentId
        : ENV.nodeEnv !== "production",
      "Check payment environment and credentials before refunding",
    );
    requireBilling(
      !previous.some((r) => r.status === "pending"),
      "A refund is pending. Reconcile the existing reference before retrying.",
    );
    const total = paise(current.totalAmountInr),
      done = credits(current),
      remaining = total - sum(done.map((r) => r.amount));
    const amount = request.amountPaisa ?? remaining;
    requireBilling(amount > 0 && amount <= remaining, "Refund exceeds remaining paid amount");
    const tax =
      Math.round(((total - remaining + amount) * paise(current.gstAmountInr)) / total) -
      sum(done.map((r) => r.tax));
    const entry: Refund = {
      key: request.requestId || randomUUID(),
      amount,
      tax,
      reason: request.reason,
      actor,
      status: "pending",
      at: new Date().toISOString(),
    };
    await db.updateOne("subscriptionInvoices", { id: inv.id }, { refunds: [...previous, entry] });
    return { entry, invoice: current };
  });
  if (entry.status !== "pending") return invoice;
  const live = invoice.liveCapture;
  let result: {
    id: string;
    amount: number;
    payment_id?: string;
    status: string;
    currency?: string;
  };
  if (live) {
    requireBilling(
      ENV.nodeEnv === "production" && invoice.razorpayPaymentId,
      "Review live payment credentials",
    );
    result = entry.provider
      ? await gateway("refunds/" + encodeURIComponent(entry.provider))
      : await gateway(
          "payments/" + encodeURIComponent(invoice.razorpayPaymentId) + "/refund",
          { amount: entry.amount, notes: { invoiceId: invoice.id, requestId: entry.key } },
          "POST",
          entry.key,
        );
    requireBilling(
      result.id &&
        result.payment_id === invoice.razorpayPaymentId &&
        result.currency === "INR" &&
        result.amount === entry.amount,
      "Refund confirmation mismatch",
    );
  } else {
    requireBilling(
      ENV.nodeEnv !== "production",
      "Unverified legacy payment requires reconciliation",
    );
    result = { id: "sandbox_" + entry.key, amount: entry.amount, status: "processed" };
  }
  return db.runTransaction(async () => {
    await db.lockFinance(inv.organizationId);
    const current = await db.findOne("subscriptionInvoices", { id: inv.id });
    requireBilling(current, "Invoice missing");
    const r = current.refunds?.find((r) => r.key === entry.key);
    requireBilling(r, "Refund reference missing");
    if (r.status !== "pending") return current;
    r.provider = result.id;
    r.status =
      result.status === "processed"
        ? "processed"
        : result.status === "failed"
          ? "failed"
          : "pending";
    const nowIso = new Date().toISOString();
    let creditNoteNumber = current.creditNoteNumber;
    if (r.status === "processed" && !creditNoteNumber) {
      const fy = indianFinancialYearShort(nowIso);
      const seq = await db.nextSequence(`gst_cn_${fy}`);
      creditNoteNumber = formatSequentialCreditNoteNumber(fy, seq);
    }
    const full = sum(credits(current).map((x) => x.amount)) === paise(current.totalAmountInr);
    const updated = await db.updateOne(
      "subscriptionInvoices",
      { id: inv.id },
      {
        refunds: current.refunds,
        ...(creditNoteNumber ? { creditNoteNumber } : {}),
        ...(full
          ? {
              status: "REFUNDED",
              refundedAt: nowIso,
              refundReason: r.reason,
              refundedByPlatformUserId: r.actor,
            }
          : {}),
      },
    );
    const org = await db.findOne("organizations", { id: inv.organizationId });
    if (full && org?.billingProfile?.activeInvoice === inv.id) {
      const previousEnd = current.terms?.previous;
      const prior =
        previousEnd && current.terms?.start === previousEnd && !current.terms.credit
          ? (
              await db.findMany("subscriptionInvoices", { organizationId: org.id, status: "PAID" })
            ).find((i) => !i.review && i.terms?.end === previousEnd)
          : undefined;
      await db.updateOne(
        "organizations",
        { id: org.id },
        {
          paidUntil: prior?.terms?.end || new Date().toISOString(),
          billingProfile: { ...org.billingProfile, activeInvoice: prior?.id, noGrace: !prior },
        },
      );
    }
    requireBilling(updated, "Cannot record refund");
    return updated;
  });
}
export function metrics(orgs: Organization[], invoices: Inv[], now = Date.now()) {
  const roots = orgs.filter((o) => !o.billingParent && o.workspaceMode !== "SANDBOX");
  const ids = new Set(roots.map((o) => o.id));
  const actual = invoices.filter(
    (i) => ids.has(i.organizationId) && i.liveCapture && i.paidAt && !i.review,
  );
  const paid = actual.filter((i) => i.status === "PAID");
  const active = roots.filter(
    (o) => !!o.paidUntil && Date.parse(o.paidUntil) > now && !o.suspended,
  );
  const byPlan: Record<string, number> = { growth: 0, scale: 0, partner: 0 };
  const previous = new Set<string>(),
    current = new Set<string>();
  const before = now - 30 * day;
  const runRate = (i: Inv) =>
    Math.round(
      (paise(i.baseAmountInr) -
        sum(credits(i).map((r) => r.amount - r.tax)) +
        (i.terms?.credit || 0)) /
        (i.billingCycle === "annual" ? 12 : 1),
    );
  let renewals = 0,
    mrr = 0,
    prior = 0,
    lost = 0;
  for (const org of active) {
    const i = paid.find(
      (i) =>
        i.organizationId === org.id &&
        i.plan === org.plan &&
        (!org.billingProfile?.activeInvoice || i.id === org.billingProfile.activeInvoice),
    );
    if (!i) continue;
    current.add(org.id);
    const n = runRate(i);
    mrr += n;
    byPlan[i.plan] += n / 100;
    if (Date.parse(org.paidUntil!) <= now + 30 * day) renewals++;
  }
  for (const i of actual) {
    if (
      previous.has(i.organizationId) ||
      !i.terms ||
      Date.parse(i.terms.start) > before ||
      Date.parse(i.terms.end) <= before ||
      (i.refundedAt && Date.parse(i.refundedAt) <= before)
    )
      continue;
    previous.add(i.organizationId);
    prior += runRate(i);
    if (!current.has(i.organizationId)) lost += runRate(i);
  }
  const converted = new Set(actual.map((i) => i.organizationId)).size;
  const ratio = (n: number, d: number) => (d ? Math.round((10000 * n) / d) / 100 : 0);
  return {
    mrrInr: mrr / 100,
    arrInr: (mrr * 12) / 100,
    byPlan,
    paying: current.size,
    renewals,
    arpu: current.size ? Math.round(mrr / current.size) / 100 : 0,
    trials: roots.filter((o) => access(o, now).status === "trial").length,
    conversion: ratio(converted, roots.length),
    churn: ratio([...previous].filter((id) => !current.has(id)).length, previous.size),
    revenueChurn: ratio(lost, prior),
    discounts: sum(actual.map((i) => i.terms?.discount || 0)) / 100,
    refunds: sum(actual.flatMap((i) => credits(i).map((r) => r.amount))) / 100,
    pendingRefunds: invoices.filter((i) => i.refunds?.some((r) => r.status === "pending")).length,
    reviewCount: invoices.filter((i) => i.review).length,
    pendingInr:
      sum(
        invoices
          .filter((i) => i.status === "PENDING" && i.terms && Date.parse(i.terms.expires) > now)
          .map((i) => paise(i.totalAmountInr)),
      ) / 100,
  };
}

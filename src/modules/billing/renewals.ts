import { pricing, paise, snapshot, fit } from "./policy";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Organization, User, SubscriptionInvoice } from "../../database/database.types";
import { DatabaseService } from "../../database/database.service";
import { check } from "../tax/finance";
import { ENV } from "../../config/env.config";
import { PLAN_CATALOG } from "./catalog";
import {
  buildImmutableTaxSnapshot,
  formatSequentialInvoiceNumber,
  indianFinancialYearShort,
} from "./invoice-pdf.util";

const offer = z.object({
  id: z.string().regex(/^plan_[a-zA-Z0-9]+$/),
  plan: z.enum(["growth", "scale", "partner"]),
  cycle: z.enum(["monthly", "annual"]),
  contract: z.string().trim().min(2).max(100).optional(),
  organizationId: z.string().min(1).optional(),
  baseInr: z.number().int().positive().max(100000000).optional(),
});
type Offer = z.infer<typeof offer> & { base: number; gst: number; total: number };
export type Recurring = {
  id: string;
  status: string;
  offer: Offer;
  next?: Offer;
  last: number;
  pending?: string;
  cancelScheduled?: boolean;
};
export function offers(org: Organization) {
  let config: unknown;
  try {
    config = JSON.parse(process.env.RAZORPAY_PLANS_JSON || "[]");
  } catch {
    return [];
  }
  const list = z.array(offer).safeParse(config);
  if (!list.success || new Set(list.data.map((x) => x.id)).size !== list.data.length) return [];
  return list.data
    .filter(
      (x) =>
        (!x.organizationId || x.organizationId === org.id) &&
        ((!x.contract && !x.baseInr) || (x.contract && x.organizationId === org.id)),
    )
    .map((x) => {
      const prices = PLAN_CATALOG[x.plan],
        base = x.baseInr ?? (x.cycle === "annual" ? prices.annual * 12 : prices.monthly);
      const gst = pricing(paise(base)).gstAmountInr;
      return { ...x, base, gst, total: pricing(paise(base)).totalAmountInr };
    });
}
export async function gateway(
  path: string,
  body?: object,
  method = body ? "POST" : "GET",
  refundKey?: string,
) {
  check(
    ENV.razorpayKeyId &&
      ENV.razorpayKeySecret &&
      (ENV.nodeEnv !== "production" || ENV.razorpayKeyId.startsWith("rzp_live_")),
    "Configure Razorpay first",
  );
  const operation = method + " " + path.split("/")[0];
  const unavailable = () =>
    new ServiceUnavailableException(
      path === "orders"
        ? "Razorpay checkout is temporarily unavailable. Please try again shortly."
        : "Razorpay could not confirm the transaction. Check its status before retrying.",
    );
  const options = {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(refundKey ? { "X-Refund-Idempotency": refundKey } : {}),
      Authorization:
        "Basic " + Buffer.from(ENV.razorpayKeyId + ":" + ENV.razorpayKeySecret).toString("base64"),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  };
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch("https://api.razorpay.com/v1/" + path, {
        ...options,
        redirect: "error",
      });
      if (!response.ok) {
        console.warn(
          JSON.stringify({ type: "razorpay", operation, status: response.status, attempt }),
        );
        if (
          response.status >= 400 &&
          response.status < 500 &&
          ![408, 429].includes(response.status)
        )
          throw new BadRequestException("Razorpay declined the requested billing change.");
        throw unavailable();
      }
      return await response.json();
    } catch (err) {
      if (err instanceof BadRequestException || err instanceof ServiceUnavailableException)
        throw err;
      const raw =
        err instanceof Error ? (err.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
      const code =
        typeof raw === "string" && /^[A-Z0-9_]{2,60}$/.test(raw)
          ? raw
          : err instanceof SyntaxError
            ? "INVALID_RESPONSE"
            : options.signal.aborted
              ? "TIMEOUT"
              : "NETWORK_ERROR";
      // Only retry before a connection was established. Never replay an ambiguous write.
      const retry =
        attempt === 1 &&
        !options.signal.aborted &&
        [
          "EAI_AGAIN",
          "ECONNREFUSED",
          "ENETUNREACH",
          "EHOSTUNREACH",
          "UND_ERR_CONNECT_TIMEOUT",
        ].includes(code);
      console.warn(JSON.stringify({ type: "razorpay", operation, code, attempt, retry }));
      if (!retry) throw unavailable();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
export function openMandate(org: Organization) {
  return (
    org.recurring &&
    !["cancelled", "completed", "expired", "declined"].includes(org.recurring.status)
  );
}
export async function manageRenewal(db: DatabaseService, user: User, raw: unknown) {
  const parsed = z
    .object({
      action: z.enum(["start", "change", "cancel", "resume"]),
      planId: z.string().optional(),
      confirm: z.literal(true),
    })
    .safeParse(raw);
  check(parsed.success, "Confirm the requested billing action");
  const input = parsed.data;
  check(
    ENV.razorpayWebhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET,
    "Configure signed webhooks first",
  );
  const id = user.activeOrganizationId,
    token = randomUUID();
  if (input.action === "resume") {
    const org = await db.findOne("organizations", { id });
    if (!org || org.billingParent || org.ownerUserId !== user.id)
      throw new ForbiddenException("Workspace owner required");
    const state = org.recurring;
    check(state && state.status === "created" && !state.pending, "No pending authorization");
    const result = await gateway("subscriptions/" + state.id);
    check(
      result.id === state.id &&
        result.plan_id === state.offer.id &&
        /^https:\/\/(?:rzp\.io|(?:[a-z]+\.)?razorpay\.com)\//.test(result.short_url),
      "Authorization link unavailable",
    );
    return { ok: true, url: result.short_url };
  }
  const { old, choice } = await db.runTransaction(async () => {
    await db.lockFinance(id);
    const org = await db.findOne("organizations", { id });
    if (!org || org.billingParent || org.ownerUserId !== user.id)
      throw new ForbiddenException("Only the owner can authorize billing");
    check(org.workspaceMode !== "SANDBOX", "Switch to a live workspace");
    const old = org.recurring;
    if (old?.pending)
      throw new ConflictException("A billing change is awaiting provider confirmation");
    if (input.action === "start")
      check(
        !openMandate(org) && (!org.paidUntil || Date.parse(org.paidUntil) <= Date.now()),
        "A subscription or prepaid term is already open",
      );
    else
      check(
        old && openMandate(org) && !old.cancelScheduled && (!old.next || input.action === "cancel"),
        "No eligible mandate",
      );
    const choice =
      input.action === "cancel" ? old!.offer : offers(org).find((x) => x.id === input.planId);
    check(choice, "Select an available plan");
    if (input.action === "change")
      check(
        old?.status === "active" && old.offer.id !== choice.id,
        "Choose a different plan on an active mandate",
      );
    if (input.action !== "cancel") {
      await fit(db, org, choice.plan);
      const limits = PLAN_CATALOG[choice.plan];
      check(
        (await db.count("skus", { organizationId: id })) <= limits.maxSkus &&
          (await db.count("organizations", { ownerUserId: user.id })) <= limits.maxBrands,
        "Usage exceeds the requested plan",
      );
    }
    const state: Recurring =
      input.action === "start" ? { id: "", status: "creating", last: 0, offer: choice } : old!;
    await db.updateOne("organizations", { id }, { recurring: { ...state, pending: token } });
    return { old, choice };
  });
  let submitted = false;
  try {
    if (input.action !== "cancel") {
      const plan = await gateway("plans/" + choice.id);
      check(
        plan.id === choice.id &&
          plan.period === (choice.cycle === "annual" ? "yearly" : "monthly") &&
          plan.interval === 1 &&
          plan.item?.currency === "INR" &&
          plan.item.amount === paise(choice.total),
        "Razorpay plan price or cycle differs from the approved offer",
      );
    }
    submitted = true;
    const response =
      input.action === "start"
        ? await gateway("subscriptions", {
            plan_id: choice.id,
            total_count: choice.cycle === "annual" ? 5 : 60,
            quantity: 1,
            customer_notify: 0,
            notes: { organizationId: id, reference: token },
          })
        : input.action === "cancel"
          ? await gateway("subscriptions/" + old!.id + "/cancel", {
              cancel_at_cycle_end: old!.status === "active" ? 1 : 0,
            })
          : await gateway(
              "subscriptions/" + old!.id,
              { plan_id: choice.id, schedule_change_at: "cycle_end" },
              "PATCH",
            );
    const start = input.action === "start";
    if (
      !/^sub_[a-zA-Z0-9]+$/.test(response.id) ||
      (!start && old?.id !== response.id) ||
      (start &&
        (response.plan_id !== choice.id ||
          !/^https:\/\/(?:rzp\.io|(?:[a-z]+\.)?razorpay\.com)\//.test(response.short_url)))
    )
      throw new ServiceUnavailableException(
        "Unexpected provider response. Reconcile the mandate before retrying.",
      );
    await db.runTransaction(async () => {
      await db.lockFinance(id);
      const state = (await db.findOne("organizations", { id }))?.recurring;
      if (!state || state.pending !== token) throw new ConflictException("Review billing status");
      const { pending: _pending, ...next } = state;
      if (start) {
        next.id = response.id;
        next.status = "created";
      } else if (input.action === "cancel") {
        next.cancelScheduled = true;
        if (response.status === "cancelled") next.status = "cancelled";
      } else next.next = choice;
      await db.updateOne("organizations", { id }, { recurring: next });
    });
    return { ok: true, url: start ? response.short_url : undefined };
  } catch (e) {
    if (!submitted || e instanceof BadRequestException) {
      await db.runTransaction(async () => {
        await db.lockFinance(id);
        const state = (await db.findOne("organizations", { id }))?.recurring;
        if (state?.pending === token) {
          const { pending: _pending, ...next } = state;
          await db.updateOne(
            "organizations",
            { id },
            { recurring: input.action === "start" ? { ...next, status: "declined" } : next },
          );
        }
      });
    }
    throw e;
  }
}

export async function renewalEvent(db: DatabaseService, raw: unknown) {
  const msg = z
    .object({
      event: z.enum([
        "subscription.charged",
        "subscription.halted",
        "subscription.pending",
        "subscription.cancelled",
        "subscription.completed",
        "subscription.expired",
        "subscription.authenticated",
        "subscription.activated",
        "subscription.resumed",
      ]),
      created_at: z.number().int().positive(),
      payload: z.object({
        subscription: z.object({
          entity: z.object({
            id: z.string().regex(/^sub_[a-zA-Z0-9]+$/),
            plan_id: z.string(),
            current_start: z.number().int().positive().nullable().optional(),
            current_end: z.number().int().nullable().optional(),
            notes: z.object({ organizationId: z.string() }),
          }),
        }),
        payment: z
          .object({
            entity: z.object({
              id: z.string().min(1),
              status: z.literal("captured"),
              amount: z.number().int(),
              currency: z.literal("INR"),
              order_id: z.string().nullable().optional(),
            }),
          })
          .optional(),
      }),
    })
    .safeParse(raw);
  check(msg.success, "Invalid subscription event");
  const { event, created_at: at, payload } = msg.data,
    sub = payload.subscription.entity,
    id = sub.notes.organizationId;
  return db.runTransaction(async () => {
    await db.lockFinance(id);
    const org = await db.findOne("organizations", { id }),
      state = org?.recurring;
    check(org && state && state.id === sub.id, "Unmatched subscription");
    if (state.pending) throw new ConflictException("Retry after the billing change");
    const charged = event === "subscription.charged",
      payment = payload.payment?.entity;
    if (
      charged &&
      payment &&
      (await db.findOne("subscriptionInvoices", {
        organizationId: id,
        razorpayPaymentId: payment.id,
      }))
    )
      return { ok: true, duplicate: true };
    const current =
      state.offer.id === sub.plan_id
        ? state.offer
        : state.next?.id === sub.plan_id
          ? state.next
          : null;
    check(current, "Unexpected plan");
    const terminal = ["cancelled", "completed", "expired"].includes(state.status);
    if (
      !charged &&
      (at < state.last ||
        terminal ||
        (at === state.last &&
          state.status === "active" &&
          ["subscription.pending", "subscription.halted"].includes(event)))
    )
      return { ok: true, ignored: true };
    const next = { ...state, last: Math.max(state.last, at) };
    const patch: Partial<Organization> = { recurring: next };
    if (charged) {
      check(
        payment &&
          payment.amount === paise(current.total) &&
          sub.current_end &&
          sub.current_end > at,
        "Captured payment or renewal period mismatch",
      );
      const issuedAt = new Date(at * 1000).toISOString(),
        until = new Date(sub.current_end * 1000).toISOString();
      const fy = indianFinancialYearShort(issuedAt);
      const seq = await db.nextSequence(`gst_inv_${fy}`);
      const invoiceNumber = formatSequentialInvoiceNumber(fy, seq);
      const terms = {
        ...snapshot(
          org,
          sub.current_start ? new Date(sub.current_start * 1000).toISOString() : issuedAt,
          until,
        ),
        list: paise(current.base),
      };
      const baseInv: SubscriptionInvoice = {
        organizationId: id,
        id: "inv_" + randomUUID(),
        plan: current.plan,
        billingCycle: current.cycle,
        baseAmountInr: current.base,
        gstAmountInr: current.gst,
        totalAmountInr: current.total,
        gstin: org.gstin,
        invoiceNumber,
        paymentMethod: "AUTOPAY",
        status: "PAID",
        liveCapture: ENV.nodeEnv === "production" && ENV.razorpayKeyId.startsWith("rzp_live_"),
        terms,
        issuedAt,
        paidAt: issuedAt,
        razorpayOrderId: payment.order_id ?? sub.id,
        razorpayPaymentId: payment.id,
      };
      const inv: SubscriptionInvoice = {
        ...baseInv,
        taxSnapshot: buildImmutableTaxSnapshot({
          inv: baseInv,
          org,
          supplier: terms.supplier,
          registration: terms.registration,
          supplierAddress: ENV.billingSupplierAddress,
          capturedAt: issuedAt,
        }),
      };
      await db.insertOne("subscriptionInvoices", inv);
      if (!org.paidUntil || until > org.paidUntil) {
        patch.billingProfile = { ...org.billingProfile, noGrace: false, activeInvoice: inv.id };
        patch.plan = current.plan;
        patch.paidUntil = until;
      }
      if (!terminal && at >= state.last) {
        next.status = "active";
        next.offer = current;
        if (state.next?.id === current.id) delete next.next;
      }
    } else {
      const status = event.split(".")[1];
      if (status === "activated" || status === "resumed" || status === "authenticated") {
        if (!org.paidUntil) next.status = "awaiting charge";
      } else next.status = status;
    }
    await db.updateOne("organizations", { id }, patch);
    return { ok: true, status: next.status };
  });
}

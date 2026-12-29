import { usage as readUsage } from "./policy";
import { access, account, limits, fit, paise, quote, requireBilling, nextTerm } from "./policy";
import { z } from "zod";
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import JSZip from "jszip";
import * as crypto from "node:crypto";
import { gateway, manageRenewal, openMandate, renewalEvent } from "./renewals";
import { ENV } from "../../config/env.config";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { sanitizeCsvCell } from "../../common/utils/csv-sanitize.util";
import { DatabaseService } from "../../database/database.service";
import type { SubscriptionInvoice, User } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { EmailService } from "../email/email.service";
import { QueueService } from "../queue/queue.service";
import { credits, type offlineInvoiceSchema } from "./management";
import {
  buildImmutableTaxSnapshot,
  formatSequentialInvoiceNumber,
  indianFinancialYearLabel,
  indianFinancialYearShort,
  renderCreditNotePdf,
  renderTaxInvoicePdf,
  safeInvoiceFileToken,
} from "./invoice-pdf.util";
import type { SubscribePlanDto, VerifyRazorpayPaymentDto } from "./dto/billing.dto";

import { PLAN_CATALOG } from "./catalog";
export { PLAN_CATALOG } from "./catalog";

function stamp(iso: string) {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST";
}
function formatInrPlain(n: number): string {
  return `Rs. ${new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)}`;
}

@Injectable()
export class BillingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    @Optional() private readonly queue?: QueueService,
    @Optional() private readonly controls?: PlatformControlsService,
  ) {}

  renew(user: User, raw: unknown) {
    return manageRenewal(this.db, user, raw);
  }
  get razorpayLiveEnabled(): boolean {
    return Boolean(
      ENV.razorpayKeyId &&
      ENV.razorpayKeySecret &&
      (ENV.nodeEnv !== "production" || ENV.razorpayKeyId.startsWith("rzp_live_")),
    );
  }

  private isProductionEnv(): boolean {
    return (
      String(ENV.nodeEnv ?? "").trim().toLowerCase() === "production" ||
      String(process.env.NODE_ENV ?? "").trim().toLowerCase() === "production"
    );
  }

  get isTestPaymentMode(): boolean {
    return (
      !this.isProductionEnv() &&
      (!ENV.razorpayKeyId || ENV.razorpayKeyId.startsWith("rzp_test_"))
    );
  }

  async getBillingStatus(user: User) {
    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    if (!org) throw new NotFoundException("Workspace not found.");

    const [invoices, ownedOrgsCount, orgSkusCount] = await Promise.all([
      this.db.findMany(
        "subscriptionInvoices",
        { organizationId: org.id },
        { sort: { issuedAt: -1 } },
      ),
      this.db.count("organizations", { ownerUserId: org.ownerUserId }),
      this.db.count("skus", { organizationId: org.id }),
    ]);

    const payer = await account(this.db, org);
    const cap = limits(payer),
      state = access(payer);
    const currentLimits = { maxBrands: cap.brands, maxSkus: cap.skus };
    const owner = org.ownerUserId === user.id && !org.billingParent;
    const usage = await readUsage(this.db, org);
    return {
      ok: true,
      currentPlan: state.plan,
      owner,
      state,
      cap,
      usage,
      linked: !!org.billingParent,
      recurring: payer.recurring?.status,
      profile: owner
        ? {
            email: org.billingProfile?.email,
            address: org.billingProfile?.address,
            state: org.billingProfile?.state,
            next: org.billingProfile?.next,
            cancelling: !!org.billingProfile?.cancelReason,
          }
        : undefined,
      gstin: org.gstin ?? "",
      quotas: {
        maxBrands: currentLimits.maxBrands,
        usedBrands: ownedOrgsCount,
        maxSkus: currentLimits.maxSkus,
        usedSkus: orgSkusCount,
      },
      plans: {
        growth: PLAN_CATALOG.growth,
        scale: PLAN_CATALOG.scale,
        partner: PLAN_CATALOG.partner,
      },
      invoices,
      razorpayConfigured: this.razorpayLiveEnabled,
      isTestMode: this.isTestPaymentMode,
    };
  }

  private async owner(user: User) {
    const org = await this.db.findOne("organizations", { id: user.activeOrganizationId });
    requireBilling(
      org &&
        !org.billingParent &&
        org.ownerUserId === user.id &&
        !org.suspended &&
        org.workspaceMode !== "SANDBOX",
      "Only the billing workspace owner can change the subscription",
    );
    return org;
  }
  async manage(user: User, raw: unknown) {
    const result = z
      .discriminatedUnion("action", [
        z.object({
          action: z.literal("details"),
          email: z.string().email().max(150),
          address: z.string().trim().min(3).max(100),
          state: z.string().regex(/^\d{2}$/),
          gstin: z
            .string()
            .trim()
            .transform((v) => v.toUpperCase())
            .refine(
              (v) =>
                v === "" || /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(v),
              "Invalid 15-character Indian GSTIN",
            )
            .optional(),
        }),
        z.object({ action: z.literal("cancel"), reason: z.string().trim().min(3).max(300) }),
        z.object({ action: z.literal("resume") }),
        z.object({
          action: z.literal("schedule"),
          plan: z.enum(["growth", "scale", "partner"]),
          cycle: z.enum(["annual", "monthly"]),
        }),
      ])
      .safeParse(raw);
    requireBilling(result.success, "Check billing fields");
    const a = result.data;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      const org = await this.owner(user);
      const profile = { ...org.billingProfile };
      let gstinPatch: { gstin?: string } = {};
      if (a.action === "details") {
        Object.assign(profile, { email: a.email, address: a.address, state: a.state });
        if (a.gstin !== undefined) {
          gstinPatch = { gstin: a.gstin };
        }
      } else {
        requireBilling(!openMandate(org), "Use recurring billing controls to manage your mandate");
        requireBilling(
          org.paidUntil && Date.parse(org.paidUntil) > Date.now(),
          "Purchase a term first",
        );
        delete profile.cancelReason;
        delete profile.next;
        if (a.action === "schedule") {
          await fit(this.db, org, a.plan);
          profile.next = { plan: a.plan, cycle: a.cycle };
        }
        if (a.action === "cancel") profile.cancelReason = a.reason;
      }
      await this.db.updateOne(
        "organizations",
        { id: org.id },
        { billingProfile: profile, ...gstinPatch },
      );
      await this.audit.record({
        organizationId: org.id,
        actor: user,
        action: "BILLING_MANAGED",
        resourceType: "organization",
        resourceId: org.id,
        details: a,
      });
      return { ok: true };
    });
  }
  private async price(user: User, dto: SubscribePlanDto) {
    const org = await this.owner(user);
    requireBilling(!openMandate(org), "Manage your existing recurring mandate first");
    await fit(this.db, org, dto.plan);
    const invoices = await this.db.findMany(
      "subscriptionInvoices",
      { organizationId: org.id },
      { sort: { issuedAt: -1 } },
    );
    const price = quote(org, dto, invoices, Date.now());
    return { org, price, invoices };
  }
  async preview(user: User, dto: SubscribePlanDto) {
    return (await this.price(user, dto)).price;
  }
  async createCheckoutOrder(user: User, dto: SubscribePlanDto) {
    if (ENV.nodeEnv === "production" && !this.razorpayLiveEnabled)
      throw new BadRequestException("Live billing is unavailable");
    const { invoice, created } = await this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      const { price, org, invoices } = await this.price(user, dto);
      requireBilling(
        !dto.quoteId || dto.quoteId === price.terms.quoteId,
        "Price changed. Review a fresh quote.",
      );
      if (ENV.nodeEnv === "production")
        requireBilling(
          price.terms.supplier &&
            /^\d{2}[A-Z0-9]{13}$/.test(price.terms.registration) &&
            price.terms.state,
          "Configure seller and customer billing details",
        );
      const previous = invoices.find(
        (i) => i.status === "PENDING" && i.terms && Date.parse(i.terms.expires) > Date.now(),
      );
      if (previous) {
        requireBilling(
          previous.terms?.quoteId === price.terms.quoteId &&
            !previous.razorpayOrderId.startsWith("creating_"),
          "Checkout in progress. Finish the open order or wait for expiry.",
        );
        return { invoice: previous, created: false };
      }
      const draftRef = "DRF-" + randomToken(5).toUpperCase();
      const invoice: SubscriptionInvoice = {
        id: "inv_" + randomToken(10),
        organizationId: org.id,
        plan: dto.plan,
        billingCycle: dto.billingCycle,
        ...price,
        gstin: price.terms.gstin,
        razorpayOrderId: (this.razorpayLiveEnabled ? "creating_" : "order_rzp_") + randomToken(10),
        draftReference: draftRef,
        invoiceNumber: draftRef,
        status: "PENDING",
        issuedAt: new Date().toISOString(),
      };
      await this.db.insertOne("subscriptionInvoices", invoice, { prepend: true });
      await this.audit.record({
        organizationId: org.id,
        actor: user,
        action: "BILLING_CHECKOUT_CREATED",
        resourceType: "subscription_invoice",
        resourceId: invoice.id,
        details: { plan: dto.plan, total: invoice.totalAmountInr },
      });
      return { invoice, created: true };
    });
    const amountPaisa = paise(invoice.totalAmountInr);
    if (created && this.razorpayLiveEnabled) {
      try {
        const result = await gateway("orders", {
          amount: amountPaisa,
          currency: "INR",
          receipt: invoice.invoiceNumber,
          notes: {
            organizationId: invoice.organizationId,
            plan: dto.plan,
            billingCycle: dto.billingCycle,
          },
        });
        requireBilling(
          result.id && result.amount === amountPaisa && result.currency === "INR",
          "Payment order mismatch",
        );
        invoice.razorpayOrderId = result.id;
        await this.db.updateOne(
          "subscriptionInvoices",
          { id: invoice.id },
          { razorpayOrderId: result.id },
        );
      } catch (e) {
        await this.db.updateOne(
          "subscriptionInvoices",
          { id: invoice.id },
          { status: "FAILED", review: "Order creation failed" },
        );
        throw e;
      }
    }
    return {
      ok: true,
      mode: this.razorpayLiveEnabled ? "razorpay" : "sandbox",
      isTestMode: this.isTestPaymentMode,
      razorpayKeyId: ENV.razorpayKeyId || null,
      orderId: invoice.razorpayOrderId,
      amountPaisa,
      currency: "INR",
      invoice,
    };
  }

  async completeTestPayment(user: User, invoiceId: string) {
    if (this.isProductionEnv() || !this.isTestPaymentMode) {
      throw new BadRequestException("Test payment auto-completion is disabled in production.");
    }
    const inv = await this.db.findOne("subscriptionInvoices", {
      id: invoiceId,
      organizationId: user.activeOrganizationId,
    });
    if (!inv) {
      throw new NotFoundException("Invoice not found.");
    }
    if (inv.status === "PAID" || inv.status === "REFUNDED") {
      return { ok: true, alreadyPaid: true, invoice: inv, currentPlan: inv.plan };
    }
    if (inv.status !== "PENDING") {
      throw new BadRequestException(
        `Only PENDING invoices can be auto-completed in test mode (current status: ${inv.status}).`,
      );
    }
    const saved = await this.capture(inv, "pay_test_auto_" + randomToken(6));
    requireBilling(!saved.invoice.review && saved.invoice.status === "PAID", "Review this payment");
    return { ok: true, autoCompleted: true, invoice: saved.invoice, currentPlan: inv.plan };
  }
  private async capture(inv: SubscriptionInvoice, paymentId: string, at = 0) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(inv.organizationId);
      const current = await this.db.findOne("subscriptionInvoices", { id: inv.id });
      const org = await this.db.findOne("organizations", { id: inv.organizationId });
      requireBilling(current && org, "Unknown billing account");
      if (current.status === "PAID" || current.status === "REFUNDED") {
        requireBilling(current.razorpayPaymentId === paymentId, "Invoice has another payment");
        return { invoice: current, duplicate: true };
      }
      requireBilling(
        !(await this.db.findOne("subscriptionInvoices", { razorpayPaymentId: paymentId })),
        "Payment already recorded",
      );
      const now = new Date().toISOString();
      const conflict =
        !!(current.terms && (current.terms.previous !== org.paidUntil || openMandate(org))) ||
        !!(
          !current.terms &&
          at &&
          org.lastWebhookEventCreatedAt &&
          at < org.lastWebhookEventCreatedAt
        );
      const paidAt =
        at && at * 1000 <= Date.now() && at * 1000 >= Date.parse(current.issuedAt) - 1000
          ? new Date(at * 1000).toISOString()
          : now;
      const start =
        current.terms?.previous &&
        current.terms.start === current.terms.previous &&
        current.terms.previous > paidAt
          ? current.terms.previous
          : paidAt;
      const anchor = (start === current.terms?.previous ? current.terms.anchor : undefined) ?? new Date(Date.parse(start) + 19800000).getUTCDate();
      const end = nextTerm(start, current.billingCycle, anchor);
      const liveCapture =
        ENV.nodeEnv === "production" && ENV.razorpayKeyId.startsWith("rzp_live_");
      let finalInvoiceNumber = current.invoiceNumber;
      if (!finalInvoiceNumber.startsWith("PS/")) {
        const fy = indianFinancialYearShort(paidAt);
        const seq = await this.db.nextSequence(`gst_inv_${fy}`);
        finalInvoiceNumber = formatSequentialInvoiceNumber(fy, seq);
      }
      const nextTerms = current.terms ? { ...current.terms, start, end, anchor } : undefined;
      const supplier = nextTerms?.supplier ?? process.env.BILLING_SUPPLIER_NAME ?? ENV.billingSupplierName;
      const registration =
        nextTerms?.registration ?? process.env.BILLING_SUPPLIER_GSTIN ?? ENV.billingSupplierGstin;
      const supplierAddress = process.env.BILLING_SUPPLIER_ADDRESS ?? ENV.billingSupplierAddress;
      const draftForSnap: SubscriptionInvoice = {
        ...current,
        invoiceNumber: finalInvoiceNumber,
        paidAt,
        issuedAt: paidAt,
        terms: nextTerms,
      };
      const taxSnapshot =
        current.taxSnapshot ??
        buildImmutableTaxSnapshot({
          inv: draftForSnap,
          org,
          supplier,
          registration,
          supplierAddress,
          capturedAt: paidAt,
        });
      const paymentMethod = current.paymentMethod ?? (liveCapture ? "RAZORPAY" : "SANDBOX");
      const paid = await this.db.updateOne(
        "subscriptionInvoices",
        { id: current.id },
        {
          status: "PAID",
          paidAt,
          issuedAt: paidAt,
          invoiceNumber: finalInvoiceNumber,
          draftReference: current.draftReference ?? current.invoiceNumber,
          paymentMethod,
          taxSnapshot,
          ...(nextTerms ? { terms: nextTerms } : {}),
          lastEventAt: at,
          razorpayPaymentId: paymentId,
          liveCapture,
          ...(conflict ? { review: "Payment received after another subscription change" } : {}),
        },
      );
      requireBilling(paid, "Payment not recorded");
      if (!conflict) {
        const profile = { ...org.billingProfile, activeInvoice: inv.id };
        delete profile.next;
        delete profile.cancelReason;
        delete profile.noGrace;
        await this.db.updateOne(
          "organizations",
          { id: org.id },
          {
            plan: current.plan,
            paidUntil: end,
            billingProfile: profile,
            ...(current.gstin ? { gstin: current.gstin } : {}),
            lastWebhookEventCreatedAt: Math.max(org.lastWebhookEventCreatedAt || 0, at),
          },
        );
      }
      await this.audit.record({
        organizationId: org.id,
        actor: { id: "provider", email: "billing@system.invalid", role: "system" },
        action: conflict ? "BILLING_REVIEW" : "BILLING_SUBSCRIBED",
        resourceType: "subscription_invoice",
        resourceId: inv.id,
        details: { paymentId },
      });
      return { invoice: paid, org, conflict, duplicate: false };
    }).then((result) => {
      if (!result.duplicate && !result.conflict && result.org) {
        void this.dispatchInvoiceEmailSafe(result.invoice, result.org);
      }
      return { invoice: result.invoice, duplicate: result.duplicate };
    });
  }

  private async dispatchInvoiceEmailSafe(
    inv: SubscriptionInvoice,
    org: { name: string; ownerUserId: string; billingProfile?: { email?: string } },
  ) {
    try {
      const owner = await this.db.findOne("users", { id: org.ownerUserId });
      const recipient = org.billingProfile?.email || owner?.email;
      if (!recipient) return;
      const supplier = inv.taxSnapshot?.supplierName ?? inv.terms?.supplier ?? process.env.BILLING_SUPPLIER_NAME ?? ENV.billingSupplierName;
      const registration =
        inv.taxSnapshot?.supplierGstin ?? inv.terms?.registration ?? process.env.BILLING_SUPPLIER_GSTIN ?? ENV.billingSupplierGstin;
      const supplierAddress =
        inv.taxSnapshot?.supplierAddress ?? process.env.BILLING_SUPPLIER_ADDRESS ?? ENV.billingSupplierAddress;
      const fullOrg = await this.db.findOne("organizations", { id: inv.organizationId });
      const pdf = await renderTaxInvoicePdf({
        inv,
        org: fullOrg,
        supplier,
        registration,
        supplierAddress,
      });
      const safeToken = safeInvoiceFileToken(inv.invoiceNumber);
      await this.email.sendTransactional({
        to: recipient,
        subject: `PulseShelf GST Tax Invoice #${inv.invoiceNumber} (${inv.plan.toUpperCase()})`,
        text: `Thank you for your PulseShelf subscription payment of Rs. ${inv.totalAmountInr.toLocaleString("en-IN")} (incl. 18% GST). Your Rule 46 Tax Invoice #${inv.invoiceNumber} is attached as a PDF.`,
        attachments: [
          {
            filename: `PulseShelf_GST_Invoice_${safeToken}.pdf`,
            content: pdf,
            contentType: "application/pdf",
          },
        ],
      });
    } catch {
      // Non-blocking: receipt email dispatch must never fail payment capture
    }
  }

  verifyPaymentHmac(
    orderId: string,
    paymentId: string,
    signature: string,
    secretOverride?: string,
  ): boolean {
    const secret = secretOverride ?? ENV.razorpayKeySecret ?? ENV.jwtSecret;
    if (!secret) return false;
    const expected = crypto
      .createHmac("sha256", secret)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");
    const a = Buffer.from(signature, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async verifyPaymentAndActivate(user: User, dto: VerifyRazorpayPaymentDto) {
    const inv = await this.db.findOne("subscriptionInvoices", {
      id: dto.invoiceId,
      organizationId: user.activeOrganizationId,
    });
    if (!inv || inv.razorpayOrderId !== dto.razorpayOrderId) {
      throw new NotFoundException("Matching billing order not found.");
    }

    if (ENV.nodeEnv === "production" && !this.razorpayLiveEnabled)
      throw new BadRequestException("Live billing unavailable");
    const secret = ENV.razorpayKeySecret || ENV.jwtSecret;
    if (
      !this.verifyPaymentHmac(
        dto.razorpayOrderId,
        dto.razorpayPaymentId,
        dto.razorpaySignature,
        secret,
      )
    ) {
      throw new UnauthorizedException("Invalid Razorpay payment HMAC signature.");
    }

    if (this.razorpayLiveEnabled) {
      const p = await gateway("payments/" + encodeURIComponent(dto.razorpayPaymentId));
      if (
        p.status !== "captured" ||
        p.id !== dto.razorpayPaymentId ||
        p.order_id !== inv.razorpayOrderId ||
        p.currency !== "INR" ||
        p.amount !== paise(inv.totalAmountInr)
      )
        throw new BadRequestException("Payment capture not confirmed");
    }
    const saved = await this.capture(inv, dto.razorpayPaymentId);
    requireBilling(
      !saved.invoice.review && saved.invoice.status === "PAID",
      "Payment requires review",
    );
    return { ok: true, ...saved, currentPlan: inv.plan };
  }

  verifyWebhookSignature(rawPayload: string, signatureHeader?: string): boolean {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET || ENV.razorpayWebhookSecret;
    if (!secret) return ENV.nodeEnv === "test" && !this.razorpayLiveEnabled;
    if (!signatureHeader) return false;
    const expected = crypto.createHmac("sha256", secret).update(rawPayload).digest("hex");
    const a = Buffer.from(signatureHeader, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async handleRazorpayWebhook(
    payload: Record<string, unknown>,
    signatureHeader?: string,
    eventIdHeader?: string,
    raw?: string,
  ) {
    const rawCanonical = raw ?? JSON.stringify(payload);
    if (!this.verifyWebhookSignature(rawCanonical, signatureHeader)) {
      throw new UnauthorizedException("Invalid x-razorpay-signature header.");
    }

    const resolvedEventId = eventIdHeader?.trim() || sha256Hex(rawCanonical);
    const eventCreatedAt =
      typeof payload.created_at === "number" && Number.isFinite(payload.created_at)
        ? payload.created_at
        : 0;

    const event = String(payload.event ?? "");
    if (
      /^subscription\.(charged|halted|pending|cancelled|completed|expired|authenticated|activated|resumed)$/.test(
        event,
      )
    ) {
      if (!signatureHeader || !(process.env.RAZORPAY_WEBHOOK_SECRET || ENV.razorpayWebhookSecret))
        throw new UnauthorizedException("Signed subscription event required");
      return renewalEvent(this.db, payload);
    }
    if (event !== "payment.captured" && event !== "order.paid" && event !== "payment.failed") {
      return { ok: true, ignored: true, event, eventId: resolvedEventId };
    }

    const entity =
      (
        (payload.payload as Record<string, unknown> | undefined)?.payment as
          | { entity?: { id?: string; order_id?: string } }
          | undefined
      )?.entity ??
      (
        (payload.payload as Record<string, unknown> | undefined)?.order as
          | { entity?: { id?: string } }
          | undefined
      )?.entity;

    const orderId =
      (entity as { order_id?: string; id?: string } | undefined)?.order_id ??
      (entity as { id?: string } | undefined)?.id;
    const paymentId = (entity as { id?: string } | undefined)?.id ?? `pay_wh_${randomToken(4)}`;

    if (!orderId) {
      throw new BadRequestException("Webhook payload missing Razorpay order_id.");
    }

    const inv = await this.db.findOne("subscriptionInvoices", {
      razorpayOrderId: orderId,
    });
    if (!inv) {
      return { ok: true, matched: false, orderId, eventId: resolvedEventId };
    }

    if ((this.razorpayLiveEnabled || ENV.nodeEnv === "production") && event !== "payment.failed") {
      const payment = (
        payload.payload as {
          payment?: {
            entity?: {
              status: string;
              currency: string;
              amount: number;
              id: string;
              order_id: string;
            };
          };
        }
      )?.payment?.entity;
      if (
        !payment?.id ||
        payment.status !== "captured" ||
        payment.currency !== "INR" ||
        payment.order_id !== orderId ||
        payment.amount !== paise(inv.totalAmountInr)
      )
        throw new BadRequestException("Payment capture mismatch");
    }
    if (event === "payment.failed")
      return this.db.runTransaction(async () => {
        await this.db.lockFinance(inv.organizationId);
        const latest = await this.db.findOne("subscriptionInvoices", { id: inv.id });
        if (!latest || latest.status !== "PENDING")
          return { ok: true, duplicate: true, idempotent: true };
        await this.db.updateOne(
          "subscriptionInvoices",
          { id: inv.id },
          { status: "FAILED", lastEventAt: eventCreatedAt },
        );
        await this.audit.record({
          organizationId: inv.organizationId,
          actor: { id: "provider", email: "billing@system.invalid", role: "system" },
          action: "PAYMENT_FAILED",
          resourceType: "subscriptionInvoice",
          resourceId: inv.id,
        });
        return { ok: true, failed: true, invoiceId: inv.id };
      });
    const saved = await this.capture(inv, paymentId, eventCreatedAt);
    return {
      ok: true,
      duplicate: saved.duplicate,
      idempotent: saved.duplicate,
      activated: !saved.invoice.review && saved.invoice.status === "PAID",
      staleIgnored: !!saved.invoice.review,
      invoiceId: inv.id,
      eventId: resolvedEventId,
      plan: inv.plan,
    };
  }
  async subscribe(user: User, dto: SubscribePlanDto) {
    requireBilling(
      ENV.nodeEnv !== "production" && !this.razorpayLiveEnabled,
      "Complete verified checkout",
    );
    const org = await this.owner(user);
    const inv = dto.invoiceId
      ? await this.db.findOne("subscriptionInvoices", { organizationId: org.id, id: dto.invoiceId })
      : (await this.createCheckoutOrder(user, dto)).invoice;
    requireBilling(
      inv &&
        inv.terms &&
        inv.plan === dto.plan &&
        inv.billingCycle === dto.billingCycle &&
        inv.razorpayOrderId.startsWith("order_rzp_") &&
        Date.parse(inv.terms.expires) > Date.now(),
      "Invalid sandbox order",
    );
    const saved = await this.capture(inv, "sandbox_" + inv.id);
    requireBilling(!saved.invoice.review && saved.invoice.status === "PAID", "Review this payment");
    return { ok: true, ...saved, currentPlan: inv.plan };
  }
  private assertSupplierReady(inv: SubscriptionInvoice) {
    const supplier =
      inv.taxSnapshot?.supplierName ??
      inv.terms?.supplier ??
      process.env.BILLING_SUPPLIER_NAME ??
      ENV.billingSupplierName;
    const registration =
      inv.taxSnapshot?.supplierGstin ??
      inv.terms?.registration ??
      process.env.BILLING_SUPPLIER_GSTIN ??
      ENV.billingSupplierGstin;
    const supplierAddress =
      inv.taxSnapshot?.supplierAddress ??
      process.env.BILLING_SUPPLIER_ADDRESS ??
      ENV.billingSupplierAddress;
    if (
      ENV.nodeEnv === "production" &&
      (!supplier || !registration || !/^\d{2}[A-Z0-9]{13}$/.test(registration))
    ) {
      throw new BadRequestException("Configure supplier invoice details");
    }
    return { supplier, registration, supplierAddress };
  }

  async buildInvoicePdf(user: User, invoiceId: string) {
    const [inv, org] = await Promise.all([
      this.db.findOne("subscriptionInvoices", {
        id: invoiceId,
        organizationId: user.activeOrganizationId,
      }),
      this.db.findOne("organizations", { id: user.activeOrganizationId }),
    ]);
    if (!inv) throw new NotFoundException("Tax invoice not found.");
    if (inv.status !== "PAID" && inv.status !== "REFUNDED") {
      throw new BadRequestException("Only paid invoices may be downloaded");
    }
    const { supplier, registration, supplierAddress } = this.assertSupplierReady(inv);
    const buffer = await renderTaxInvoicePdf({ inv, org, supplier, registration, supplierAddress });
    return {
      fileName: `PulseShelf_GST_Invoice_${safeInvoiceFileToken(inv.invoiceNumber)}.pdf`,
      buffer,
    };
  }

  async buildInvoicePdfByIdForAdmin(invoiceId: string) {
    const inv = await this.db.findOne("subscriptionInvoices", { id: invoiceId });
    if (!inv) throw new NotFoundException("Tax invoice not found.");
    if (inv.status !== "PAID" && inv.status !== "REFUNDED") {
      throw new BadRequestException("Only paid or refunded invoices have a GST Tax Invoice PDF.");
    }
    const org = await this.db.findOne("organizations", { id: inv.organizationId });
    const { supplier, registration, supplierAddress } = this.assertSupplierReady(inv);
    const buffer = await renderTaxInvoicePdf({ inv, org, supplier, registration, supplierAddress });
    return {
      fileName: `PulseShelf_GST_Invoice_${safeInvoiceFileToken(inv.invoiceNumber)}.pdf`,
      buffer,
    };
  }

  async buildCreditNotePdf(user: User, invoiceId: string) {
    const [inv, org] = await Promise.all([
      this.db.findOne("subscriptionInvoices", {
        id: invoiceId,
        organizationId: user.activeOrganizationId,
      }),
      this.db.findOne("organizations", { id: user.activeOrganizationId }),
    ]);
    if (!inv) throw new NotFoundException("Tax invoice not found.");
    const processedRefunds = credits(inv);
    if (processedRefunds.length === 0 && inv.status !== "REFUNDED") {
      throw new BadRequestException("No processed refund exists for this invoice.");
    }
    const { supplier, registration, supplierAddress } = this.assertSupplierReady(inv);
    const buffer = await renderCreditNotePdf({ inv, org, supplier, registration, supplierAddress });
    const cnLabel = inv.creditNoteNumber || `CN-${inv.invoiceNumber}`;
    return {
      fileName: `PulseShelf_GST_Credit_Note_${safeInvoiceFileToken(cnLabel)}.pdf`,
      buffer,
    };
  }

  async buildCreditNotePdfByIdForAdmin(invoiceId: string) {
    const inv = await this.db.findOne("subscriptionInvoices", { id: invoiceId });
    if (!inv) throw new NotFoundException("Tax invoice not found.");
    const processedRefunds = credits(inv);
    if (processedRefunds.length === 0 && inv.status !== "REFUNDED") {
      throw new BadRequestException("No processed refund exists for this invoice.");
    }
    const org = await this.db.findOne("organizations", { id: inv.organizationId });
    const { supplier, registration, supplierAddress } = this.assertSupplierReady(inv);
    const buffer = await renderCreditNotePdf({ inv, org, supplier, registration, supplierAddress });
    const cnLabel = inv.creditNoteNumber || `CN-${inv.invoiceNumber}`;
    return {
      fileName: `PulseShelf_GST_Credit_Note_${safeInvoiceFileToken(cnLabel)}.pdf`,
      buffer,
    };
  }

  async buildFinancialYearInvoiceZip(user: User, fy?: string) {
    const org = await this.db.findOne("organizations", { id: user.activeOrganizationId });
    if (!org) throw new NotFoundException("Workspace not found.");
    const invoices = await this.db.findMany(
      "subscriptionInvoices",
      { organizationId: org.id },
      { sort: { issuedAt: -1 } },
    );
    const normalizedFy = fy?.trim();
    const matchAll = !normalizedFy || normalizedFy.toUpperCase() === "ALL";
    const eligible = invoices.filter((inv) => {
      if (inv.status !== "PAID" && inv.status !== "REFUNDED") return false;
      if (matchAll) return true;
      return indianFinancialYearLabel(inv.paidAt ?? inv.issuedAt) === normalizedFy;
    });
    if (eligible.length === 0) {
      throw new BadRequestException(
        matchAll
          ? "No paid or refunded invoices available to export."
          : `No paid or refunded invoices found for FY ${normalizedFy}.`,
      );
    }

    const zip = new JSZip();
    const taxFolder = zip.folder("Tax_Invoices");
    const cnFolder = zip.folder("Credit_Notes");
    const csvRows: string[] = [
      [
        "Doc Type",
        "Document Number",
        "Ref Invoice Number",
        "Date (IST)",
        "Plan",
        "Cycle",
        "Payment Method",
        "Payment / UTR Ref",
        "Buyer GSTIN",
        "Taxable Value (INR)",
        "CGST (INR)",
        "SGST (INR)",
        "IGST (INR)",
        "Total (INR)",
        "Status",
      ]
        .map(sanitizeCsvCell)
        .join(","),
    ];

    for (const inv of eligible) {
      const { supplier, registration, supplierAddress } = this.assertSupplierReady(inv);
      const pdfBuf = await renderTaxInvoicePdf({ inv, org, supplier, registration, supplierAddress });
      const safeInvToken = safeInvoiceFileToken(inv.invoiceNumber);
      taxFolder?.file(`PulseShelf_GST_Invoice_${safeInvToken}.pdf`, pdfBuf);

      const snap = inv.taxSnapshot;
      const buyerGstin = snap?.buyerGstin ?? inv.gstin ?? org.gstin ?? "";
      const buyerState = (snap?.buyerStateCode || inv.terms?.state || buyerGstin.slice(0, 2) || "").slice(0, 2);
      const supplierState = (snap?.supplierStateCode || registration?.slice(0, 2) || "27").slice(0, 2);
      const inter = snap?.isInterState ?? Boolean(buyerState && buyerState !== supplierState);
      const gstPaisa = paise(inv.gstAmountInr);
      const cgst = (snap?.cgstPaisa ?? (inter ? 0 : Math.floor(gstPaisa / 2))) / 100;
      const sgst = (snap?.sgstPaisa ?? (inter ? 0 : gstPaisa - Math.floor(gstPaisa / 2))) / 100;
      const igst = (snap?.igstPaisa ?? (inter ? gstPaisa : 0)) / 100;

      csvRows.push(
        [
          "INV",
          inv.invoiceNumber,
          "",
          (inv.paidAt ?? inv.issuedAt).slice(0, 10),
          inv.plan.toUpperCase(),
          inv.billingCycle.toUpperCase(),
          inv.paymentMethod ?? (inv.liveCapture === false ? "SANDBOX" : "RAZORPAY"),
          inv.utrNumber ?? inv.razorpayPaymentId ?? inv.razorpayOrderId,
          buyerGstin || "UNREGISTERED",
          inv.baseAmountInr.toFixed(2),
          cgst.toFixed(2),
          sgst.toFixed(2),
          igst.toFixed(2),
          inv.totalAmountInr.toFixed(2),
          inv.status,
        ]
          .map(sanitizeCsvCell)
          .join(","),
      );

      const processedRefunds = credits(inv);
      if (processedRefunds.length > 0 || inv.status === "REFUNDED") {
        const cnBuf = await renderCreditNotePdf({ inv, org, supplier, registration, supplierAddress });
        const cnLabel = inv.creditNoteNumber || `CN-${inv.invoiceNumber}`;
        cnFolder?.file(`PulseShelf_GST_Credit_Note_${safeInvoiceFileToken(cnLabel)}.pdf`, cnBuf);

        const totalRefPaisa =
          processedRefunds.length > 0
            ? processedRefunds.reduce((s, r) => s + r.amount, 0)
            : paise(inv.totalAmountInr);
        const gstRefPaisa =
          processedRefunds.length > 0
            ? processedRefunds.reduce((s, r) => s + r.tax, 0)
            : paise(inv.gstAmountInr);
        const baseRefInr = Math.max(0, totalRefPaisa - gstRefPaisa) / 100;
        const cnCgst = (inter ? 0 : Math.floor(gstRefPaisa / 2)) / 100;
        const cnSgst = (inter ? 0 : gstRefPaisa - Math.floor(gstRefPaisa / 2)) / 100;
        const cnIgst = (inter ? gstRefPaisa : 0) / 100;
        csvRows.push(
          [
            "CN",
            cnLabel,
            inv.invoiceNumber,
            (inv.refundedAt ?? processedRefunds.at(-1)?.at ?? inv.issuedAt).slice(0, 10),
            inv.plan.toUpperCase(),
            inv.billingCycle.toUpperCase(),
            inv.paymentMethod ?? (inv.liveCapture === false ? "SANDBOX" : "RAZORPAY"),
            inv.utrNumber ?? inv.razorpayPaymentId ?? inv.razorpayOrderId,
            buyerGstin || "UNREGISTERED",
            (-baseRefInr).toFixed(2),
            (-cnCgst).toFixed(2),
            (-cnSgst).toFixed(2),
            (-cnIgst).toFixed(2),
            (-(totalRefPaisa / 100)).toFixed(2),
            "REFUNDED",
          ]
            .map(sanitizeCsvCell)
            .join(","),
        );
      }
    }

    zip.file("GST_Invoices_Summary.csv", csvRows.join("\n"));
    const buffer = await zip.generateAsync({ type: "nodebuffer" });
    const label = matchAll ? "ALL" : `FY_${safeInvoiceFileToken(normalizedFy)}`;

    await this.audit.record({
      organizationId: org.id,
      actor: user,
      action: "BILLING_INVOICE_ZIP_EXPORTED",
      resourceType: "subscription_invoice",
      details: { fy: matchAll ? "ALL" : normalizedFy, count: eligible.length },
    });

    return {
      fileName: `PulseShelf_GST_Invoices_${label}.zip`,
      buffer,
    };
  }

  async reconcilePendingInvoices(opts?: { minAgeMinutes?: number; expireAfterHours?: number }) {
    const minAgeMs = (opts?.minAgeMinutes ?? 15) * 60_000;
    const expireMs = (opts?.expireAfterHours ?? 24) * 3_600_000;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const pending = await this.db.findMany("subscriptionInvoices", { status: "PENDING" });

    let evaluated = 0;
    let syncedCount = 0;
    let expiredCount = 0;

    for (const inv of pending) {
      const issuedMs = Date.parse(inv.issuedAt);
      const ageMs = Number.isFinite(issuedMs) ? nowMs - issuedMs : 0;
      if (ageMs < minAgeMs) continue;
      evaluated += 1;

      const isRealOrder =
        this.razorpayLiveEnabled &&
        Boolean(inv.razorpayOrderId) &&
        !inv.razorpayOrderId.startsWith("order_rzp_") &&
        !inv.razorpayOrderId.startsWith("creating_");

      if (isRealOrder) {
        try {
          const resp = (await gateway(
            `orders/${encodeURIComponent(inv.razorpayOrderId)}/payments`,
          )) as {
            items?: Array<{ id: string; status: string; currency: string; amount: number }>;
          };
          const captured = resp.items?.find(
            (p) =>
              p.status === "captured" &&
              p.currency === "INR" &&
              p.amount === paise(inv.totalAmountInr),
          );
          if (captured) {
            await this.capture(inv, captured.id);
            syncedCount += 1;
            continue;
          }
        } catch {
          // Non-fatal during automated sweep; retry on next tick or expire at 24h
        }
      }

      if (ageMs >= expireMs) {
        await this.db.updateOne(
          "subscriptionInvoices",
          { id: inv.id },
          {
            status: "EXPIRED",
            expiredAt: nowIso,
            review: "Checkout abandoned (expired after 24h)",
          },
        );
        expiredCount += 1;
      }
    }

    return { ok: true, evaluated, syncedCount, expiredCount };
  }

  async buildGstr1SalesRegisterCsv(opts: {
    month?: string;
    fy?: string;
    includeTest?: boolean;
  }) {
    const [invoices, orgs] = await Promise.all([
      this.db.findMany("subscriptionInvoices", {}, { sort: { issuedAt: 1 } }),
      this.db.findMany("organizations", {}),
    ]);
    const orgMap = new Map(orgs.map((o) => [o.id, o]));
    const includeTest = Boolean(opts.includeTest);
    const monthFilter = opts.month?.trim() || "";
    const fyFilter = opts.fy?.trim() || "";

    const rows: string[] = [
      [
        "Doc Type",
        "Document Number",
        "Original Invoice No",
        "Document Date",
        "Financial Year",
        "Buyer Legal Name",
        "Buyer GSTIN",
        "Place of Supply",
        "SAC Code",
        "GST Rate %",
        "Taxable Value (INR)",
        "CGST (INR)",
        "SGST (INR)",
        "IGST (INR)",
        "Total Invoice Value (INR)",
        "Payment Method",
        "Payment / UTR Ref",
        "TDS u/s 194J (INR)",
        "Supply Type",
        "Capture Mode",
      ]
        .map(sanitizeCsvCell)
        .join(","),
    ];

    let rowCount = 0;
    for (const inv of invoices) {
      if (inv.status !== "PAID" && inv.status !== "REFUNDED") continue;
      if (!includeTest && inv.liveCapture === false) continue;

      const docDateIso = inv.paidAt ?? inv.issuedAt;
      const istMonth = new Date(Date.parse(docDateIso) + 19800000).toISOString().slice(0, 7);
      const fyLabel = indianFinancialYearLabel(docDateIso);
      if (monthFilter && istMonth !== monthFilter) continue;
      if (fyFilter && fyFilter.toUpperCase() !== "ALL" && fyLabel !== fyFilter) continue;

      const org = orgMap.get(inv.organizationId);
      const snap = inv.taxSnapshot;
      const supplierReg = snap?.supplierGstin ?? inv.terms?.registration ?? ENV.billingSupplierGstin;
      const buyerGstin = snap?.buyerGstin ?? inv.gstin ?? org?.gstin ?? "";
      const buyerState = (snap?.buyerStateCode || inv.terms?.state || buyerGstin.slice(0, 2) || "").slice(0, 2);
      const supplierState = (snap?.supplierStateCode || supplierReg?.slice(0, 2) || "27").slice(0, 2);
      const inter = snap?.isInterState ?? Boolean(buyerState && buyerState !== supplierState);
      const gstPaisa = paise(inv.gstAmountInr);
      const cgst = (snap?.cgstPaisa ?? (inter ? 0 : Math.floor(gstPaisa / 2))) / 100;
      const sgst = (snap?.sgstPaisa ?? (inter ? 0 : gstPaisa - Math.floor(gstPaisa / 2))) / 100;
      const igst = (snap?.igstPaisa ?? (inter ? gstPaisa : 0)) / 100;
      const buyerName = snap?.buyerLegalName ?? inv.terms?.buyer ?? org?.name ?? inv.organizationId;
      const supplyType = buyerGstin ? "B2B" : "B2C";
      const captureMode = inv.liveCapture === false ? "SANDBOX" : "LIVE";
      const method = inv.paymentMethod ?? (inv.liveCapture === false ? "SANDBOX" : "RAZORPAY");

      rows.push(
        [
          "INV",
          inv.invoiceNumber,
          "",
          docDateIso.slice(0, 10),
          fyLabel,
          buyerName,
          buyerGstin || "UNREGISTERED",
          buyerState || supplierState,
          "998314",
          "18",
          inv.baseAmountInr.toFixed(2),
          cgst.toFixed(2),
          sgst.toFixed(2),
          igst.toFixed(2),
          inv.totalAmountInr.toFixed(2),
          method,
          inv.utrNumber ?? inv.razorpayPaymentId ?? inv.razorpayOrderId,
          (inv.tdsDeductedInr ?? 0).toFixed(2),
          supplyType,
          captureMode,
        ]
          .map(sanitizeCsvCell)
          .join(","),
      );
      rowCount += 1;

      const processedRefunds = credits(inv);
      if (processedRefunds.length > 0 || inv.status === "REFUNDED") {
        const cnNo = inv.creditNoteNumber || `CN-${inv.invoiceNumber}`;
        const cnDateIso = inv.refundedAt ?? processedRefunds.at(-1)?.at ?? docDateIso;
        const totalRefPaisa =
          processedRefunds.length > 0
            ? processedRefunds.reduce((s, r) => s + r.amount, 0)
            : paise(inv.totalAmountInr);
        const gstRefPaisa =
          processedRefunds.length > 0
            ? processedRefunds.reduce((s, r) => s + r.tax, 0)
            : paise(inv.gstAmountInr);
        const baseRefInr = Math.max(0, totalRefPaisa - gstRefPaisa) / 100;
        const cnCgst = (inter ? 0 : Math.floor(gstRefPaisa / 2)) / 100;
        const cnSgst = (inter ? 0 : gstRefPaisa - Math.floor(gstRefPaisa / 2)) / 100;
        const cnIgst = (inter ? gstRefPaisa : 0) / 100;
        rows.push(
          [
            "CN",
            cnNo,
            inv.invoiceNumber,
            cnDateIso.slice(0, 10),
            indianFinancialYearLabel(cnDateIso),
            buyerName,
            buyerGstin || "UNREGISTERED",
            buyerState || supplierState,
            "998314",
            "18",
            (-baseRefInr).toFixed(2),
            (-cnCgst).toFixed(2),
            (-cnSgst).toFixed(2),
            (-cnIgst).toFixed(2),
            (-(totalRefPaisa / 100)).toFixed(2),
            method,
            inv.utrNumber ?? inv.razorpayPaymentId ?? inv.razorpayOrderId,
            "0.00",
            supplyType,
            captureMode,
          ]
            .map(sanitizeCsvCell)
            .join(","),
        );
        rowCount += 1;
      }
    }

    const suffix = monthFilter || (fyFilter && fyFilter.toUpperCase() !== "ALL" ? `FY_${safeInvoiceFileToken(fyFilter)}` : "ALL");
    return {
      fileName: `PulseShelf_GSTR1_Sales_Register_${suffix}.csv`,
      csv: rows.join("\n"),
      rowCount,
    };
  }

  async recordOfflineSettlement(
    dto: z.infer<typeof offlineInvoiceSchema>,
    _actorId: string,
  ) {
    const cleanUtr = dto.utrNumber.trim().toUpperCase();
    const { invoice, org } = await this.db.runTransaction(async () => {
      await this.db.lockFinance(dto.organizationId);
      const targetOrg = await this.db.findOne("organizations", { id: dto.organizationId });
      requireBilling(
        targetOrg && !targetOrg.billingParent && targetOrg.workspaceMode !== "SANDBOX",
        "Choose a valid root LIVE billing workspace.",
      );
      requireBilling(!targetOrg.suspended, "Unsuspend the organization before recording payment.");

      const duplicate = await this.db.findOne("subscriptionInvoices", { utrNumber: cleanUtr });
      requireBilling(!duplicate, `Bank UTR ${cleanUtr} has already been recorded on invoice ${duplicate?.invoiceNumber}.`);

      const paidAt = dto.paidAt ?? new Date().toISOString();
      const basePaisa =
        (dto.billingCycle === "annual"
          ? PLAN_CATALOG[dto.plan].annual * 12
          : PLAN_CATALOG[dto.plan].monthly) * 100;
      const gstPaisa = Math.round((basePaisa * 18) / 100);
      const totalPaisa = basePaisa + gstPaisa;
      requireBilling(
        dto.tdsDeductedInr === undefined || paise(dto.tdsDeductedInr) < totalPaisa,
        "TDS deduction cannot exceed total invoice value.",
      );

      const start =
        targetOrg.paidUntil &&
        targetOrg.paidUntil > paidAt &&
        targetOrg.plan === dto.plan
          ? targetOrg.paidUntil
          : paidAt;
      const anchor = new Date(Date.parse(start) + 19800000).getUTCDate();
      const end = nextTerm(start, dto.billingCycle, anchor);
      const fy = indianFinancialYearShort(paidAt);
      const seq = await this.db.nextSequence(`gst_inv_${fy}`);
      const invoiceNumber = formatSequentialInvoiceNumber(fy, seq);

      const supplier = process.env.BILLING_SUPPLIER_NAME ?? ENV.billingSupplierName;
      const registration = process.env.BILLING_SUPPLIER_GSTIN ?? ENV.billingSupplierGstin;
      const supplierAddress = process.env.BILLING_SUPPLIER_ADDRESS ?? ENV.billingSupplierAddress;
      const buyerState = (
        targetOrg.billingProfile?.state ||
        targetOrg.gstin?.slice(0, 2) ||
        ""
      ).slice(0, 2);

      const invBase: SubscriptionInvoice = {
        id: "inv_" + randomToken(10),
        organizationId: targetOrg.id,
        plan: dto.plan,
        billingCycle: dto.billingCycle,
        baseAmountInr: basePaisa / 100,
        gstAmountInr: gstPaisa / 100,
        totalAmountInr: totalPaisa / 100,
        gstin: targetOrg.gstin,
        razorpayOrderId: `neft_${cleanUtr}`,
        razorpayPaymentId: `utr_${cleanUtr}`,
        draftReference: `NEFT-${cleanUtr.slice(0, 12)}`,
        invoiceNumber,
        paymentMethod: "NEFT",
        utrNumber: cleanUtr,
        tdsDeductedInr: dto.tdsDeductedInr,
        notes: dto.notes,
        status: "PAID",
        liveCapture: true,
        issuedAt: paidAt,
        paidAt,
        terms: {
          buyer: targetOrg.name,
          supplier,
          registration,
          address: targetOrg.billingProfile?.address || "",
          state: buyerState,
          gstin: targetOrg.gstin || "",
          start,
          end,
          anchor,
          previous: targetOrg.paidUntil,
          discount: 0,
          credit: 0,
          list: basePaisa,
          quoteId: `offline_${cleanUtr}`,
          expires: end,
        },
      };

      const taxSnapshot = buildImmutableTaxSnapshot({
        inv: invBase,
        org: targetOrg,
        supplier,
        registration,
        supplierAddress,
        capturedAt: paidAt,
      });
      const fullInvoice: SubscriptionInvoice = { ...invBase, taxSnapshot };
      await this.db.insertOne("subscriptionInvoices", fullInvoice, { prepend: true });

      const profile = { ...targetOrg.billingProfile, activeInvoice: fullInvoice.id };
      delete profile.next;
      delete profile.cancelReason;
      delete profile.noGrace;
      await this.db.updateOne(
        "organizations",
        { id: targetOrg.id },
        {
          plan: dto.plan,
          paidUntil: end,
          billingProfile: profile,
        },
      );

      return { invoice: fullInvoice, org: targetOrg };
    });

    void this.dispatchInvoiceEmailSafe(invoice, org);
    return invoice;
  }

  async syncPendingInvoice(user: User, invoiceId: string) {
    const inv = await this.db.findOne("subscriptionInvoices", {
      id: invoiceId,
      organizationId: user.activeOrganizationId,
    });
    if (!inv) throw new NotFoundException("Invoice not found.");
    if (inv.status === "PAID" || inv.status === "REFUNDED") {
      return { ok: true, synced: false, alreadyPaid: true, invoice: inv };
    }
    if (inv.status !== "PENDING") {
      return {
        ok: true,
        synced: false,
        status: inv.status,
        message: `Invoice status is ${inv.status} and cannot be synced.`,
      };
    }
    if (
      !this.razorpayLiveEnabled ||
      !inv.razorpayOrderId ||
      inv.razorpayOrderId.startsWith("order_rzp_") ||
      inv.razorpayOrderId.startsWith("creating_")
    ) {
      throw new BadRequestException(
        "Live Razorpay order sync is unavailable for this pending invoice.",
      );
    }

    const resp = (await gateway(
      `orders/${encodeURIComponent(inv.razorpayOrderId)}/payments`,
    )) as {
      items?: Array<{
        id: string;
        status: string;
        currency: string;
        amount: number;
      }>;
    };

    const captured = resp.items?.find(
      (p) =>
        p.status === "captured" &&
        p.currency === "INR" &&
        p.amount === paise(inv.totalAmountInr),
    );
    if (!captured) {
      return {
        ok: true,
        synced: false,
        status: inv.status,
        message: "No captured Razorpay payment found for this order yet.",
      };
    }

    const saved = await this.capture(inv, captured.id);
    return {
      ok: true,
      synced: true,
      invoice: saved.invoice,
      currentPlan: inv.plan,
    };
  }

  async emailInvoiceToCustomer(user: User, invoiceId: string, toEmail?: string) {
    const org = await this.db.findOne("organizations", { id: user.activeOrganizationId });
    const { fileName, buffer } = await this.buildInvoicePdf(user, invoiceId);
    const inv = await this.db.findOne("subscriptionInvoices", {
      id: invoiceId,
      organizationId: user.activeOrganizationId,
    });
    const recipient = toEmail?.trim().toLowerCase() || org?.billingProfile?.email || user.email;
    const sendResult = await this.email.sendTransactional({
      to: recipient,
      subject: `PulseShelf GST Tax Invoice #${inv?.invoiceNumber ?? invoiceId}`,
      text: `Attached is your Rule 46 GST Tax Invoice (${fileName}) for ${org?.name ?? "your workspace"}.`,
      attachments: [
        {
          filename: fileName,
          content: buffer,
          contentType: "application/pdf",
        },
      ],
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "BILLING_INVOICE_EMAILED",
      resourceType: "subscription_invoice",
      resourceId: invoiceId,
      details: { recipient, driver: sendResult.driver, invoiceNumber: inv?.invoiceNumber },
    });

    return {
      ok: true,
      recipient,
      driver: sendResult.driver,
      invoiceNumber: inv?.invoiceNumber ?? invoiceId,
    };
  }

  private timer?: NodeJS.Timeout;
  private running = false;
  onModuleInit() {
    if (process.env.BILLING_NOTICES !== "on" || ENV.nodeEnv === "test") return;
    this.timer = setInterval(
      () => void this.tick().catch(() => console.error("Billing notice sweep failed")),
      15 * 60000,
    );
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
  async tick() {
    if (this.running) return;
    this.running = true;
    const runSweep = async () => {
      await this.reconcilePendingInvoices();
      await this.runBillingDunningSweep();
      const pending = await this.db.findMany("subscriptionInvoices", {
        status: "PAID",
        liveCapture: true,
        notifiedAt: { $exists: false },
      });
      for (const inv of pending) {
        if (
          inv.review ||
          !inv.terms ||
          !inv.paidAt ||
          Date.now() - Date.parse(inv.paidAt) > 7 * 86400000
        )
          continue;
        const org = await this.db.findOne("organizations", { id: inv.organizationId });
        if (!org || org.suspended || org.workspaceMode === "SANDBOX") continue;
        const owner = await this.db.findOne("users", { id: org.ownerUserId });
        if (!owner) continue;
        try {
          const pdf = await this.buildInvoicePdf(
            { ...owner, activeOrganizationId: org.id },
            inv.id,
          );
          const sent = await this.email.sendTransactional({
            to: org.billingProfile?.email || owner.email,
            idempotencyKey: "billing-invoice-" + inv.id,
            subject: "PulseShelf payment receipt " + inv.invoiceNumber,
            text:
              "Payment of " +
              formatInrPlain(inv.totalAmountInr) +
              " received " +
              stamp(inv.paidAt) +
              ". Your service term ends " +
              stamp(inv.terms.end) +
              ".",
            attachments: [
              { filename: pdf.fileName, content: pdf.buffer, contentType: "application/pdf" },
            ],
          });
          if (sent.delivered)
            await this.db.updateOne(
              "subscriptionInvoices",
              { id: inv.id },
              { notifiedAt: new Date().toISOString() },
            );
        } catch {
          console.error("Invoice delivery needs attention", inv.id);
        }
      }
    };
    try {
      if (this.queue) {
        await this.queue.withDistributedLock("billing:tick", 10 * 60_000, runSweep);
      } else {
        await runSweep();
      }
    } finally {
      this.running = false;
    }
  }
  async runBillingDunningSweep(actor?: { id: string; email: string; role: string }) {
    if (this.controls && (await this.controls.isPaused("pauseOutboundAlerts"))) {
      return {
        ok: true,
        paused: true,
        evaluated: 0,
        sentCount: 0,
        skippedDuplicateCount: 0,
        dispatches: [] as Array<{
          orgId: string;
          orgName: string;
          status: string;
          recipient: string;
          driver: string;
        }>,
      };
    }
    const [orgs, users] = await Promise.all([
      this.db.findMany("organizations", {}),
      this.db.findMany("users", {}),
    ]);
    const emailById = new Map(users.map((u) => [u.id, u.email]));
    const now = Date.now();
    const todayUtc = new Date(now + 19800000).toISOString().slice(0, 10);

    let evaluated = 0;
    let sentCount = 0;
    let skippedDuplicateCount = 0;
    const dispatches: Array<{
      orgId: string;
      orgName: string;
      status: string;
      recipient: string;
      driver: string;
    }> = [];

    for (const org of orgs) {
      if (org.billingParent || org.workspaceMode === "SANDBOX" || org.suspended) {
        continue;
      }
      evaluated += 1;
      const st = access(org, now);

      let stage:
        | "RENEWAL_DUE"
        | "TRIAL_ENDING"
        | "GRACE_PERIOD"
        | "PAYMENT_PAST_DUE"
        | "SUBSCRIPTION_EXPIRED"
        | null = null;
      if (st.status === "active" && [1, 3, 7].includes(st.days)) stage = "RENEWAL_DUE";
      else if (st.status === "trial" && st.days <= 3) {
        stage = "TRIAL_ENDING";
      } else if (st.status === "grace") {
        stage = "GRACE_PERIOD";
      } else if (st.status === "past_due") {
        stage = "PAYMENT_PAST_DUE";
      } else if (st.status === "expired") {
        const msSinceEnd = now - Date.parse(st.end);
        if (msSinceEnd >= 0 && msSinceEnd <= 7 * 86_400_000) {
          stage = "SUBSCRIPTION_EXPIRED";
        }
      }

      if (!stage) continue;

      const reminderKey = `${stage}:${todayUtc}`;
      if (org.billingProfile?.reminder === reminderKey) {
        skippedDuplicateCount += 1;
        continue;
      }

      const recipient = org.billingProfile?.email || emailById.get(org.ownerUserId);
      if (!recipient) continue;

      const billingUrl = `${ENV.appPublicUrl}/settings?tab=billing`;
      const subjectMap: Record<typeof stage, string> = {
        RENEWAL_DUE: `[PulseShelf] Subscription ends in ${st.days} day(s)`,
        TRIAL_ENDING: `[PulseShelf] Your 14-day pilot for ${org.name} ends in ${st.days} day(s)`,
        GRACE_PERIOD: `[PulseShelf] Grace Period: ${st.graceDaysLeft} day(s) left for ${org.name}`,
        PAYMENT_PAST_DUE: `[PulseShelf] Payment Past Due for ${org.name} — Update billing`,
        SUBSCRIPTION_EXPIRED: `[PulseShelf] ${org.name} switched to Read-Only mode — Renew plan`,
      };
      const textMap: Record<typeof stage, string> = {
        RENEWAL_DUE:
          "Your paid term ends " +
          stamp(st.end) +
          ". " +
          (org.billingProfile?.next
            ? "Next selection " +
              org.billingProfile.next.plan +
              " (" +
              org.billingProfile.next.cycle +
              "). Payment required for activation. "
            : "") +
          "Review renewal details " +
          billingUrl,
        TRIAL_ENDING: `Your PulseShelf pilot workspace (${org.name}) ends in ${st.days} day(s) on ${stamp(st.end)}. Activate a plan to avoid read-only interruption: ${billingUrl}`,
        GRACE_PERIOD: `Your PulseShelf subscription term ended on ${stamp(st.end)}. You have ${st.graceDaysLeft} day(s) remaining in your ${st.graceDays}-day grace period (until ${st.graceEndsAt ? stamp(st.graceEndsAt) : ""}) before imports and claims switch to read-only. Renew now: ${billingUrl}`,
        PAYMENT_PAST_DUE: `Recurring billing for ${org.name} is past due. Update your Razorpay mandate or complete prepaid checkout: ${billingUrl}`,
        SUBSCRIPTION_EXPIRED: `Your PulseShelf subscription and grace window for ${org.name} have ended. The workspace is currently read-only until renewed: ${billingUrl}`,
      };

      const sendResult = await this.email.sendTransactional({
        to: recipient,
        idempotencyKey: "billing-" + org.id + "-" + reminderKey,
        subject: subjectMap[stage],
        text: textMap[stage],
      });

      if (
        !sendResult.delivered &&
        !(ENV.nodeEnv === "test" && sendResult.driver === "simulated_dev")
      )
        continue;
      const committed = await this.db.runTransaction(async () => {
        await this.db.lockFinance(org.id);
        const current = await this.db.findOne("organizations", { id: org.id });
        if (!current || current.billingProfile?.reminder === reminderKey) return false;
        await this.db.updateOne(
          "organizations",
          { id: org.id },
          { billingProfile: { ...current.billingProfile, reminder: reminderKey } },
        );
        return true;
      });
      if (!committed) {
        skippedDuplicateCount++;
        continue;
      }
      await this.audit.record({
        organizationId: org.id,
        actor: actor ?? { id: "system", email: "billing@system.invalid", role: "system" },
        action: "BILLING_REMINDER_SENT",
        resourceType: "organization",
        resourceId: org.id,
        details: {
          stage,
          status: st.status,
          recipient,
          driver: sendResult.driver,
          graceDaysLeft: st.graceDaysLeft,
        },
      });

      sentCount += 1;
      dispatches.push({
        orgId: org.id,
        orgName: org.name,
        status: stage,
        recipient,
        driver: sendResult.driver,
      });
    }

    return {
      ok: true,
      evaluated,
      sentCount,
      skippedDuplicateCount,
      dispatches,
    };
  }
}

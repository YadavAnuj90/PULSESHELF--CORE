import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import * as crypto from "node:crypto";
import { gateway, manageRenewal, openMandate, renewalEvent } from "./renewals";
import PDFDocument from "pdfkit";
import { ENV } from "../../config/env.config";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { DatabaseService } from "../../database/database.service";
import type { Organization, SubscriptionInvoice, User } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import type { SubscribePlanDto, VerifyRazorpayPaymentDto } from "./dto/billing.dto";

import { PLAN_CATALOG } from "./catalog";
export { PLAN_CATALOG } from "./catalog";

function renewal(cycle: string, existing?: string) {
  const t = new Date(Math.max(Date.now(), Date.parse(existing || "") || 0));
  const day = t.getUTCDate();
  t.setUTCDate(1);
  t.setUTCMonth(t.getUTCMonth() + (cycle === "annual" ? 12 : 1));
  t.setUTCDate(
    Math.min(day, new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()),
  );
  return t.toISOString();
}
function formatInrPlain(n: number): string {
  return `Rs. ${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(n)}`;
}

@Injectable()
export class BillingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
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
      this.db.count("organizations", { ownerUserId: user.id }),
      this.db.count("skus", { organizationId: org.id }),
    ]);

    const currentLimits = PLAN_CATALOG[org.plan] ?? PLAN_CATALOG.pilot;

    return {
      ok: true,
      currentPlan: org.plan,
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
    };
  }

  private computePricing(dto: SubscribePlanDto) {
    const pricing = PLAN_CATALOG[dto.plan];
    const baseAmountInr = dto.billingCycle === "annual" ? pricing.annual * 12 : pricing.monthly;
    const gstAmountInr = Math.round(baseAmountInr * 0.18);
    const totalAmountInr = baseAmountInr + gstAmountInr;
    return { baseAmountInr, gstAmountInr, totalAmountInr };
  }

  async createCheckoutOrder(user: User, dto: SubscribePlanDto) {
    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    if (!org) throw new NotFoundException("Workspace not found.");

    const { baseAmountInr, gstAmountInr, totalAmountInr } = this.computePricing(dto);
    if (openMandate(org))
      throw new BadRequestException("Manage your existing mandate in Customer success");
    const invoiceNumber = "PS" + randomToken(7).toUpperCase();
    const gstinUpper = dto.gstin ? dto.gstin.toUpperCase() : org.gstin;

    if (process.env.NODE_ENV === "production" && !this.razorpayLiveEnabled)
      throw new BadRequestException("Live billing is unavailable");
    let razorpayOrderId = `order_rzp_${randomToken(6)}`;
    let mode: "razorpay" | "sandbox" = "sandbox";

    if (this.razorpayLiveEnabled) {
      const auth = Buffer.from(`${ENV.razorpayKeyId}:${ENV.razorpayKeySecret}`).toString("base64");
      const resp = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: totalAmountInr * 100, // Razorpay requires paisa
          currency: "INR",
          receipt: invoiceNumber,
          notes: {
            organizationId: org.id,
            plan: dto.plan,
            billingCycle: dto.billingCycle,
          },
        }),
      });
      const rzpBody = (await resp.json().catch(() => ({}))) as {
        id?: string;
        error?: { description?: string };
      };
      if (!resp.ok || !rzpBody.id) {
        throw new BadRequestException(
          rzpBody.error?.description ?? "Razorpay order creation failed.",
        );
      }
      razorpayOrderId = rzpBody.id;
      mode = "razorpay";
    }

    const invoice: SubscriptionInvoice = {
      id: `inv_${randomToken(6)}`,
      organizationId: org.id,
      plan: dto.plan,
      billingCycle: dto.billingCycle,
      baseAmountInr,
      gstAmountInr,
      totalAmountInr,
      ...(gstinUpper ? { gstin: gstinUpper } : {}),
      razorpayOrderId,
      invoiceNumber,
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
      details: { plan: dto.plan, mode, razorpayOrderId, totalAmountInr },
    });

    return {
      ok: true,
      mode,
      razorpayKeyId: ENV.razorpayKeyId || null,
      orderId: razorpayOrderId,
      amountPaisa: totalAmountInr * 100,
      currency: "INR",
      invoice,
    };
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
        p.amount !== inv.totalAmountInr * 100
      )
        throw new BadRequestException("Payment capture not confirmed");
    }
    const now = new Date().toISOString();
    const updatedInvoice = await this.db.runTransaction(async () => {
      await this.db.lockFinance(inv.organizationId);
      const current = await this.db.findOne("subscriptionInvoices", { id: inv.id });
      if (current?.status === "PAID") return current;
      const org = await this.db.findOne("organizations", { id: inv.organizationId });
      const saved = await this.db.updateOne(
        "subscriptionInvoices",
        { id: inv.id },
        {
          status: "PAID",
          razorpayPaymentId: dto.razorpayPaymentId,
          liveCapture: ENV.nodeEnv === "production" && ENV.razorpayKeyId.startsWith("rzp_live_"),
          paidAt: now,
        },
      );
      await this.db.updateOne(
        "organizations",
        { id: inv.organizationId },
        {
          plan: inv.plan,
          paidUntil: renewal(inv.billingCycle, org?.paidUntil),
          ...(inv.gstin ? { gstin: inv.gstin } : {}),
        },
      );
      return saved;
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "BILLING_SUBSCRIBED",
      resourceType: "subscription_invoice",
      resourceId: inv.id,
      details: {
        plan: inv.plan,
        razorpayPaymentId: dto.razorpayPaymentId,
        totalAmountInr: inv.totalAmountInr,
      },
    });

    return {
      ok: true,
      invoice: updatedInvoice ?? { ...inv, status: "PAID", paidAt: now },
      currentPlan: inv.plan,
    };
  }

  verifyWebhookSignature(rawPayload: string, signatureHeader?: string): boolean {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET || ENV.razorpayWebhookSecret;
    if (!secret) return ENV.nodeEnv !== "production";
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
        payment.amount !== inv.totalAmountInr * 100
      )
        throw new BadRequestException("Payment capture mismatch");
    }
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(inv.organizationId);
      const latest = await this.db.findOne("subscriptionInvoices", { id: inv.id });
      if (!latest) throw new NotFoundException();
      const org = await this.db.findOne("organizations", { id: inv.organizationId });
      const processedIds = org?.processedWebhookEventIds ?? [];
      if (processedIds.includes(resolvedEventId)) {
        return {
          ok: true,
          duplicate: true,
          idempotent: true,
          eventId: resolvedEventId,
          invoiceId: inv.id,
        };
      }

      // Out-of-order stale event guard: older timestamp cannot overwrite newer ACTIVE state
      if (
        eventCreatedAt > 0 &&
        org?.lastWebhookEventCreatedAt &&
        eventCreatedAt < org.lastWebhookEventCreatedAt
      ) {
        return {
          ok: true,
          staleIgnored: true,
          eventId: resolvedEventId,
          invoiceId: inv.id,
        };
      }

      if (event === "payment.failed" && latest.status !== "PAID") {
        await this.db.updateOne("subscriptionInvoices", { id: inv.id }, { status: "FAILED" });
        await this.db.updateOne(
          "organizations",
          { id: inv.organizationId },
          { processedWebhookEventIds: [...processedIds.slice(-199), resolvedEventId] },
        );
        if (org)
          await this.audit.record({
            organizationId: inv.organizationId,
            actor: { id: "provider", email: "billing@system.invalid", role: "system" },
            action: "PAYMENT_FAILED",
            resourceType: "subscriptionInvoice",
            resourceId: inv.id,
          });
        return { ok: true, failed: true, invoiceId: inv.id };
      }
      if (latest.status === "PAID") {
        await this.db.updateOne(
          "organizations",
          { id: inv.organizationId },
          {
            processedWebhookEventIds: [...processedIds.slice(-199), resolvedEventId],
          },
        );
        return {
          ok: true,
          duplicate: true,
          idempotent: true,
          eventId: resolvedEventId,
          invoiceId: inv.id,
        };
      }

      const now = new Date().toISOString();
      await this.db.runTransaction(async () => {
        await this.db.updateOne(
          "subscriptionInvoices",
          { id: inv.id },
          {
            status: "PAID",
            razorpayPaymentId: paymentId,
            liveCapture: ENV.nodeEnv === "production" && ENV.razorpayKeyId.startsWith("rzp_live_"),
            paidAt: now,
          },
        );
        await this.db.updateOne(
          "organizations",
          { id: inv.organizationId },
          {
            plan: inv.plan,
            paidUntil: renewal(inv.billingCycle, org?.paidUntil),
            ...(inv.gstin ? { gstin: inv.gstin } : {}),
            processedWebhookEventIds: [...processedIds.slice(-199), resolvedEventId],
            ...(eventCreatedAt > 0 ? { lastWebhookEventCreatedAt: eventCreatedAt } : {}),
          },
        );
      });

      return {
        ok: true,
        activated: true,
        duplicate: false,
        eventId: resolvedEventId,
        invoiceId: inv.id,
        plan: inv.plan,
      };
    });
  }

  async subscribe(user: User, dto: SubscribePlanDto) {
    if (ENV.nodeEnv === "production" || this.razorpayLiveEnabled) {
      throw new BadRequestException(
        "Live Razorpay checkout is enabled. Create an order via POST /api/billing/checkout and complete payment verification.",
      );
    }

    const { baseAmountInr, gstAmountInr, totalAmountInr } = this.computePricing(dto);

    const invoice = await this.db.runTransaction(async () => {
      const org = await this.db.findOne("organizations", {
        id: user.activeOrganizationId,
      });
      if (!org) throw new NotFoundException("Workspace not found.");

      const existingCount = await this.db.count("subscriptionInvoices", {
        organizationId: org.id,
      });

      const gstinUpper = dto.gstin ? dto.gstin.toUpperCase() : org.gstin;
      await this.db.updateOne(
        "organizations",
        { id: org.id },
        {
          plan: dto.plan,
          paidUntil: renewal(dto.billingCycle, org.paidUntil),
          ...(gstinUpper ? { gstin: gstinUpper } : {}),
        },
      );

      const now = new Date().toISOString();
      const inv: SubscriptionInvoice = {
        id: `inv_${randomToken(6)}`,
        organizationId: org.id,
        plan: dto.plan,
        billingCycle: dto.billingCycle,
        baseAmountInr,
        gstAmountInr,
        totalAmountInr,
        ...(gstinUpper ? { gstin: gstinUpper } : {}),
        razorpayOrderId: `order_rzp_${randomToken(5)}`,
        invoiceNumber: `PS-GST-2026-${String(existingCount + 101)}`,
        status: "PAID",
        issuedAt: now,
        paidAt: now,
      };
      await this.db.insertOne("subscriptionInvoices", inv, { prepend: true });
      return inv;
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "BILLING_SUBSCRIBED",
      resourceType: "subscription_invoice",
      resourceId: invoice.id,
      details: { plan: dto.plan, billingCycle: dto.billingCycle, totalAmountInr },
    });

    return { ok: true, invoice, currentPlan: dto.plan };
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

    if (inv.status !== "PAID")
      throw new BadRequestException("Only paid invoices may be downloaded");
    const supplier = process.env.BILLING_SUPPLIER_NAME,
      registration = process.env.BILLING_SUPPLIER_GSTIN;
    if (
      ENV.nodeEnv === "production" &&
      (!supplier || !registration || !/^\d{2}[A-Z0-9]{13}$/.test(registration))
    )
      throw new BadRequestException("Configure supplier invoice details");
    const buyerGstin = inv.gstin || org?.gstin || "";
    const isInterState =
      buyerGstin.length >= 2 && buyerGstin.slice(0, 2) !== (registration?.slice(0, 2) ?? "27");
    const cgst = isInterState ? 0 : Math.floor(inv.gstAmountInr / 2);
    const sgst = isInterState ? 0 : inv.gstAmountInr - cgst;
    const igst = isInterState ? inv.gstAmountInr : 0;

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: "A4", margin: 48 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      doc.rect(0, 0, doc.page.width, 86).fill("#0d1522");
      doc
        .fillColor("#4ef0b0")
        .fontSize(10)
        .font("Helvetica-Bold")
        .text("TAX INVOICE (SAC 998314)", 48, 26);
      doc.fillColor("#ffffff").fontSize(18).text(`Invoice #${inv.invoiceNumber}`, 48, 44);
      doc
        .fillColor("#9aa7b8")
        .fontSize(9)
        .font("Helvetica")
        .text(`Issued ${inv.issuedAt.slice(0, 10)} · Status: ${inv.status}`, 48, 66);

      doc
        .fillColor("#111827")
        .font("Helvetica-Bold")
        .fontSize(11)
        .text("Supplier Details", 48, 112);
      doc
        .font("Helvetica")
        .fontSize(9.5)
        .text(supplier || "PulseShelf - test invoice", 48, 128);
      doc.text("GSTIN: " + (registration || "Not configured"), 48, 142);

      doc.font("Helvetica-Bold").fontSize(11).text("Billed To", 48, 174);
      doc
        .font("Helvetica")
        .fontSize(9.5)
        .text(org?.name ?? "Customer Workspace", 48, 190);
      doc.text(`Customer GSTIN: ${buyerGstin || "Unregistered / B2C"}`, 48, 204);
      doc.text(
        `Razorpay Order ID: ${inv.razorpayOrderId}${inv.razorpayPaymentId ? ` · Payment ID: ${inv.razorpayPaymentId}` : ""}`,
        48,
        218,
      );

      doc.moveTo(48, 250).lineTo(547, 250).strokeColor("#e5e7eb").stroke();
      const lineItems = [
        [
          `PulseShelf ${PLAN_CATALOG[inv.plan].label} (${inv.billingCycle.toUpperCase()})`,
          formatInrPlain(inv.baseAmountInr),
        ],
        ...(isInterState
          ? [[`IGST @ 18% (Inter-State Place of Supply)`, formatInrPlain(igst)]]
          : [
              [`CGST @ 9% (Intra-state supply)`, formatInrPlain(cgst)],
              [`SGST @ 9% (Intra-state supply)`, formatInrPlain(sgst)],
            ]),
        [`Total Payable (INR incl. 18% GST)`, formatInrPlain(inv.totalAmountInr)],
      ];

      let y = 266;
      for (const [label, amt] of lineItems) {
        doc.font("Helvetica-Bold").fontSize(10).text(label, 48, y, { width: 340 });
        doc.font("Helvetica-Bold").fontSize(10).text(amt, 400, y, { width: 140, align: "right" });
        y += 24;
      }

      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor("#6b7280")
        .text("Computer-generated invoice. Contact the billing team for corrections.", 48, 740, {
          width: 499,
        });
      doc.end();
    });

    return {
      fileName: `PulseShelf_GST_Invoice_${inv.invoiceNumber}.pdf`,
      buffer,
    };
  }
}

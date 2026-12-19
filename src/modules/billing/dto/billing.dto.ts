import { z } from "zod";

export const SubscribePlanSchema = z.object({
  plan: z.enum(["growth", "scale", "partner"]),
  billingCycle: z.enum(["monthly", "annual"]).default("monthly"),
  gstin: z.string().trim().toUpperCase().regex(/^$|^[0-9]{2}[A-Z0-9]{13}$/).optional().default(""),
  coupon:z.string().trim().toUpperCase().max(40).optional(),
  invoiceId:z.string().max(100).optional(),
  quoteId:z.string().max(128).optional(),
});

export const VerifyRazorpayPaymentSchema = z.object({
  invoiceId: z.string().trim().min(1),
  razorpayOrderId: z.string().trim().min(1),
  razorpayPaymentId: z.string().trim().min(1),
  razorpaySignature: z.string().trim().min(1),
});

export const EmailInvoiceSchema = z
  .object({
    email: z.string().trim().toLowerCase().email("Enter a valid billing email address.").optional(),
  })
  .strict();

export type SubscribePlanDto = z.infer<typeof SubscribePlanSchema>;
export type VerifyRazorpayPaymentDto = z.infer<typeof VerifyRazorpayPaymentSchema>;
export type EmailInvoiceDto = z.infer<typeof EmailInvoiceSchema>;

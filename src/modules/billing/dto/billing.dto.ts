import { z } from "zod";

export const SubscribePlanSchema = z.object({
  plan: z.enum(["growth", "scale", "partner"]),
  billingCycle: z.enum(["monthly", "annual"]).default("monthly"),
  gstin: z.string().trim().optional().default(""),
});

export const VerifyRazorpayPaymentSchema = z.object({
  invoiceId: z.string().trim().min(1),
  razorpayOrderId: z.string().trim().min(1),
  razorpayPaymentId: z.string().trim().min(1),
  razorpaySignature: z.string().trim().min(1),
});

export type SubscribePlanDto = z.infer<typeof SubscribePlanSchema>;
export type VerifyRazorpayPaymentDto = z.infer<typeof VerifyRazorpayPaymentSchema>;

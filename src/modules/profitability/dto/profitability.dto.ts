import { z } from "zod";

export const WhatIfSimulateSchema = z.object({
  internalSku: z.string().trim().optional(),
  sellingPriceInr: z.coerce.number().positive("Selling price must be > 0."),
  gstSlab: z.coerce
    .number()
    .refine((n) => [0, 5, 12, 18, 28].includes(n), {
      message: "Use GST slab 0, 5, 12, 18, or 28.",
    })
    .default(18),
  cogsInr: z.coerce.number().min(0).optional(),
  commissionPct: z.coerce.number().min(0).max(60).default(18),
  handlingFeePerUnitInr: z.coerce.number().min(0).default(0),
  adAcosPct: z.coerce.number().min(0).max(100).default(12),
  promoDiscountPct: z.coerce.number().min(0).max(80).default(0),
  expectedLeakagePct: z.coerce.number().min(0).max(30).default(2),
  monthlyUnits: z.coerce.number().int().min(1).max(1000000).default(1000),
});

export const CreatePromoEventSchema = z.object({
  platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"]),
  eventName: z.string().trim().min(2).max(100),
  internalSku: z.string().trim().min(1),
  startDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  endDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  baselineDailyUnits: z.coerce.number().min(0),
  eventDailyUnits: z.coerce.number().min(0),
  regularSellingPriceInr: z.coerce.number().positive(),
  promoSellingPriceInr: z.coerce.number().positive(),
  platformFundingPct: z.coerce.number().min(0).max(100).default(0),
  additionalAdSpendInr: z.coerce.number().min(0).default(0),
  status: z.enum(["ACTIVE", "COMPLETED", "PAUSED"]).default("ACTIVE"),
});

export type WhatIfSimulateDto = z.infer<typeof WhatIfSimulateSchema>;
export type CreatePromoEventDto = z.infer<typeof CreatePromoEventSchema>;

export const UpsertAdGuardrailSchema = z.object({
  platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"]),
  internalSku: z.string().trim().min(2),
  campaignName: z.string().trim().min(2).max(120),
  minDohThreshold: z.coerce.number().min(0).max(30).default(1.5),
  maxAcosPct: z.coerce.number().min(1).max(100).default(35),
  autoPauseOnOos: z.boolean().default(true),
  dailyBudgetInr: z.coerce.number().min(0).default(1500),
  webhookUrl: z.string().trim().optional(),
});

export const EvaluateAdGuardrailsSchema = z.object({
  liveExecute: z.boolean().optional().default(false),
});

export type UpsertAdGuardrailDto = z.infer<typeof UpsertAdGuardrailSchema>;
export type EvaluateAdGuardrailsDto = z.infer<typeof EvaluateAdGuardrailsSchema>;

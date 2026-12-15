import { z } from "zod";

const gstinRegex = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

export const CreateRateCardSchema = z.object({
  platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"]),
  categoryOrSku: z.string().trim().min(1).default("DEFAULT"),
  commissionPct: z.coerce.number().min(0).max(60),
  handlingFeePerUnitInr: z.coerce.number().min(0).max(1000).default(0),
  creditDays: z.coerce.number().int().min(1).max(120).default(15),
  fillRateSlaPct: z.coerce.number().min(0).max(100).default(90),
  dispatchSlaHours: z.coerce.number().int().min(1).max(240).default(48),
  disputeWindowDays: z.coerce.number().int().min(1).max(90).default(15),
  damageExpiryCapPct: z.coerce.number().min(0).max(50).default(2),
  minShelfLifePct: z.coerce.number().min(10).max(95).default(65),
  brandStateGstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(gstinRegex, "Enter valid 15-char Indian GSTIN.")
    .optional()
    .or(z.literal("")),
  platformStateGstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(gstinRegex, "Enter valid 15-char Indian GSTIN.")
    .optional()
    .or(z.literal("")),
  effectiveFrom: z.string().trim().optional(),
  effectiveTo: z.string().trim().nullable().optional(),
});

export const UpdateRateCardSchema = CreateRateCardSchema.partial();

export type CreateRateCardDto = z.infer<typeof CreateRateCardSchema>;
export type UpdateRateCardDto = z.infer<typeof UpdateRateCardSchema>;

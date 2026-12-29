import { z } from "zod";

export const GROWTH_AD_PLATFORMS = ["Blinkit", "Zepto", "Instamart", "BigBasket"] as const;

export const InboundAdEmailFeedSchema = z.object({
  from: z.string().trim().email(),
  subject: z.string().trim().min(2).max(220),
  fileName: z.string().trim().min(3).max(160),
  contentBase64: z.string().trim().min(4).max(20_000_000),
  defaultPlatform: z.enum(GROWTH_AD_PLATFORMS).optional(),
});
export type InboundAdEmailFeedDto = z.infer<typeof InboundAdEmailFeedSchema>;

export const AdDemoSeedSchema = z.object({
  scenario: z.enum(["full_4_platforms", "oos_bleed_focus"]).default("full_4_platforms"),
});
export type AdDemoSeedDto = z.infer<typeof AdDemoSeedSchema>;

export const AdActionDecisionSchema = z.object({
  status: z.enum(["APPROVED", "APPLIED", "DISMISSED", "OPEN"]),
  note: z.string().trim().max(300).optional(),
  updatedAt: z.string().datetime().optional(),
});
export type AdActionDecisionDto = z.infer<typeof AdActionDecisionSchema>;

export const ManagedAdsConfigUpsertSchema = z.object({
  enabled: z.boolean(),
  feePercentage: z.number().min(0).max(25).default(7.5),
  monthlyAdBudgetInr: z.number().min(0).max(100_000_000).default(200000),
  targetRoas: z.number().min(0.5).max(30).default(4.0),
  accountManager: z.string().trim().min(2).max(100).default("PulseShelf Growth Desk"),
});
export type ManagedAdsConfigUpsertDto = z.infer<typeof ManagedAdsConfigUpsertSchema>;

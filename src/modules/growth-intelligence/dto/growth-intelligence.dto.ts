import { z } from "zod";

export const GROWTH_PLATFORMS = ["Blinkit", "Zepto", "Instamart", "BigBasket", "Minutes"] as const;

export const KeywordWatchlistUpsertSchema = z.object({
  keyword: z.string().trim().min(2).max(100),
  niche: z.enum(["snacks", "beauty", "supplements", "general"]).default("general"),
  targetPlatforms: z
    .array(z.enum(GROWTH_PLATFORMS))
    .min(1)
    .max(5)
    .default(["Blinkit", "Zepto", "Instamart", "BigBasket", "Minutes"]),
  targetCities: z.array(z.string().trim().min(2).max(60)).min(1).max(25),
  targetPinCodes: z
    .array(
      z
        .string()
        .trim()
        .regex(/^[1-9]\d{5}$/, "Enter valid 6-digit Indian PIN codes"),
    )
    .max(50)
    .default([]),
  heroSkus: z.array(z.string().trim().min(1).max(80)).max(25).default([]),
  competitorBrands: z.array(z.string().trim().min(1).max(80)).max(15).default([]),
  fold1Cutoff: z.number().int().min(1).max(12).default(6),
  rankDropThreshold: z.number().int().min(1).max(19).default(3),
  estimatedDailyOrdersAtRank1: z.number().int().min(0).max(10000).default(0),
  heroUnitPriceInr: z.number().min(0).max(100000).default(0),
});
export type KeywordWatchlistUpsertDto = z.infer<typeof KeywordWatchlistUpsertSchema>;

export const PartnerRankRowSchema = z.object({
  platform: z.string().trim().min(2).max(40),
  city: z.string().trim().min(2).max(60),
  pinCode: z
    .string()
    .trim()
    .regex(/^[1-9]\d{5}$/),
  keyword: z.string().trim().min(2).max(100),
  brandName: z.string().trim().min(1).max(80),
  isOwnBrand: z.boolean().default(false),
  skuCode: z.string().trim().min(1).max(80),
  productTitle: z.string().trim().min(2).max(180),
  organicRank: z.number().int().min(1).max(20).nullable().default(null),
  sponsoredRank: z.number().int().min(1).max(20).nullable().default(null),
  slotPosition: z.number().int().min(1).max(40),
  slotType: z.enum(["ORGANIC", "SPONSORED"]).default("ORGANIC"),
  inStock: z.boolean().default(true),
  mrpInr: z.number().min(0).max(500000),
  sellingPriceInr: z.number().min(0).max(500000),
  observedAt: z.string().datetime(),
});

export const PartnerPriceRowSchema = z.object({
  platform: z.string().trim().min(2).max(40),
  city: z.string().trim().min(2).max(60),
  pinCode: z
    .string()
    .trim()
    .regex(/^[1-9]\d{5}$/),
  skuCode: z.string().trim().min(1).max(80),
  brandName: z.string().trim().min(1).max(80),
  isOwnBrand: z.boolean().default(false),
  matchedOwnSku: z.string().trim().max(80).optional(),
  productTitle: z.string().trim().min(2).max(180),
  packSizeValue: z.number().positive().max(100000).default(100),
  packSizeUnit: z.enum(["g", "ml", "unit"]).default("g"),
  mrpInr: z.number().positive().max(500000),
  sellingPriceInr: z.number().positive().max(500000),
  promoTag: z.string().trim().max(60).default(""),
  inStock: z.boolean().default(true),
  observedAt: z.string().datetime(),
});

export const PartnerFeedSyncSchema = z.object({
  partnerName: z.string().trim().min(2).max(80).default("Licensed Q-Comm Data Partner"),
  batchRef: z.string().trim().min(2).max(100).optional(),
  rankObservations: z.array(PartnerRankRowSchema).max(5000).default([]),
  priceObservations: z.array(PartnerPriceRowSchema).max(5000).default([]),
});
export type PartnerFeedSyncDto = z.infer<typeof PartnerFeedSyncSchema>;

export const InboundEmailFeedSchema = z.object({
  from: z.string().trim().email(),
  subject: z.string().trim().min(2).max(200),
  fileName: z.string().trim().min(3).max(160),
  contentBase64: z.string().trim().min(4).max(20_000_000),
  ownBrandName: z.string().trim().min(1).max(80).optional(),
});
export type InboundEmailFeedDto = z.infer<typeof InboundEmailFeedSchema>;

export const DemoSeedSchema = z.object({
  niche: z.enum(["snacks", "beauty", "supplements", "all"]).default("all"),
  ownBrandName: z.string().trim().min(1).max(80).optional(),
});
export type DemoSeedDto = z.infer<typeof DemoSeedSchema>;

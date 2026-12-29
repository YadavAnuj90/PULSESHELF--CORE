import { z } from "zod";

export const SimulateAllocationSchema = z.object({
  stockBySku: z.record(z.string(), z.coerce.number().int().min(0)).default({}),
  enforceShelfLifeGate: z.boolean().default(true),
  dispatchDate: z.string().trim().optional(),
});

export type SimulateAllocationDto = z.infer<typeof SimulateAllocationSchema>;

export const UpsertInventoryBatchSchema = z.object({
  internalSku: z.string().trim().min(1),
  batchNumber: z.string().trim().min(1),
  warehouseLocation: z.string().trim().min(1).default("Main FC"),
  manufacturedDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  expiryDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  qtyAvailable: z.coerce.number().int().min(0),
  cartonCount: z.coerce.number().int().min(1).default(1),
  mrpInr: z.coerce.number().min(0).optional(),
  ean13Verified: z.boolean().optional(),
  fssaiPrinted: z.boolean().optional(),
  mrpStickerVerified: z.boolean().optional(),
});

export const VerifyDockQcSchema = z.object({
  skuId: z.string().trim().optional(),
  batchId: z.string().trim().optional(),
  ean13Barcode: z.string().trim().optional(),
  fssaiLicense: z.string().trim().optional(),
  mrpInr: z.coerce.number().min(0).optional(),
  ean13Verified: z.boolean().optional(),
  fssaiPrinted: z.boolean().optional(),
  mrpStickerVerified: z.boolean().optional(),
});

export type VerifyDockQcDto = z.infer<typeof VerifyDockQcSchema>;

export type UpsertInventoryBatchDto = z.infer<typeof UpsertInventoryBatchSchema>;

export const SyncDarkStoresSchema = z.object({
  rows: z
    .array(
      z.object({
        platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"]),
        city: z.string().trim().min(1),
        darkStoreCode: z.string().trim().min(1),
        internalSku: z.string().trim().min(1),
        skuTitle: z.string().trim().optional(),
        onHandUnits: z.number().int().min(0),
        dailyRunRate: z.coerce.number().min(0),
        safetyStockDays: z.coerce.number().min(1).max(60).default(4),
        dailyAdSpendInr: z.coerce.number().min(0).default(0),
      })
    )
    .min(1),
});

export type SyncDarkStoresDto = z.infer<typeof SyncDarkStoresSchema>;

export const UpsertPinCodeMonitorSchema = z.object({
  platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"]),
  city: z.string().trim().min(2),
  pinCode: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Enter a valid 6-digit Indian PIN code."),
  darkStoreCode: z.string().trim().min(2).optional(),
  internalSku: z.string().trim().min(2),
  skuTitle: z.string().trim().optional(),
  dailyRunRate: z.number().min(0).default(0),
  safetyStockDays: z.coerce.number().min(1).max(60).default(4),
  dailyAdSpendInr: z.coerce.number().min(0).default(0),
});

export const PollPinCodeMonitorsSchema = z.object({
  monitorId:z.string().trim().min(1).optional(),
  liveProbe: z.boolean().optional().default(false),
  overrides: z
    .array(
      z.object({
        monitorId: z.string().trim().min(1),
        status: z.enum(["IN_STOCK", "LOW_STOCK", "OOS"]),
        onHandEstimate: z.coerce.number().int().min(0).optional(),
        etaMinutes: z.coerce.number().int().min(0).max(120).optional(),
      })
    )
    .optional(),
});

export type UpsertPinCodeMonitorDto = z.infer<typeof UpsertPinCodeMonitorSchema>;
export type PollPinCodeMonitorsDto = z.infer<typeof PollPinCodeMonitorsSchema>;

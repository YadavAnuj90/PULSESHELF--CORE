import { z } from "zod";

const PlatformMappingSchema = z.object({
  platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"]),
  platformSkuId: z.string().trim().min(1, "Platform SKU ID is required."),
  platformTitle: z.string().trim().optional(),
});

export const CreateSkuSchema = z.object({
  internalSku: z.string().trim().min(2, "Internal SKU code is required."),
  title: z.string().trim().min(2, "Product title is required."),
  mrp: z.coerce.number().positive("MRP must be greater than 0."),
  baseCogs: z.coerce.number().min(0, "COGS cannot be negative."),
  hsnCode: z.string().trim().min(4, "Enter a valid HSN code (4–8 digits)."),
  gstSlab: z.coerce
    .number()
    .refine((v) => [0, 5, 12, 18, 28].includes(v), {
      message: "GST slab must be 0, 5, 12, 18, or 28.",
    }),
  shelfLifeDays: z.coerce.number().int().min(1).default(180),
  supplyModel: z.enum(["OUTRIGHT", "SOR"]).default("OUTRIGHT"),
  ean13Barcode: z.string().trim().optional(),
  fssaiLicense: z.string().trim().optional(),
  unitsPerCarton: z.coerce.number().int().min(1).optional(),
  platformMappings: z.array(PlatformMappingSchema).optional().default([]),
});

export const UpdateSkuSchema = CreateSkuSchema.partial();

export const BulkImportSkusSchema = z.object({
  fileName: z.string().trim().min(1).default("sku_master_import.csv"),
  csvText: z.string().trim().min(10, "CSV content is empty or too short."),
});

export const ResolveUnmappedSchema = z.object({
  skuId: z.string().trim().min(1, "Select an internal SKU to map."),
});

export type CreateSkuDto = z.infer<typeof CreateSkuSchema>;
export type UpdateSkuDto = z.infer<typeof UpdateSkuSchema>;
export type BulkImportSkusDto = z.infer<typeof BulkImportSkusSchema>;
export type ResolveUnmappedDto = z.infer<typeof ResolveUnmappedSchema>;

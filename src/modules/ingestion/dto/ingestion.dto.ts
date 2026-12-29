import { z } from "zod";

export const UploadPortalFileSchema = z.object({
  platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"]).default("Blinkit"),
  docType: z
    .enum(["PO", "GRN", "DEBIT_NOTE", "CREDIT_NOTE", "PAYOUT", "BANK_UTR", "SOR_STOCK"])
    .default("GRN"),
  fileName: z.string().trim().optional().default("portal_export.csv"),
  content: z.string().optional().default(""),
  sheetName: z.string().optional(),
  autoReconcile: z.enum(["true", "false"]).optional(),
  columnMapping: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
});

export const InboundEmailWebhookSchema = z.object({
  to: z.string().trim().email("Valid @ingest.pulseshelf.in recipient required."),
  from: z.string().trim().min(3),
  subject: z.string().trim().optional().default(""),
  platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"]).optional(),
  docType: z
    .enum(["PO", "GRN", "DEBIT_NOTE", "CREDIT_NOTE", "PAYOUT", "BANK_UTR", "SOR_STOCK"])
    .optional(),
  attachments: z
    .array(
      z.object({
        name: z.string().trim().min(1),
        contentType: z.string().optional().default("text/csv"),
        contentBase64: z.string().min(1),
      }),
    )
    .min(1, "At least one attachment is required."),
});

export type UploadPortalFileDto = z.infer<typeof UploadPortalFileSchema>;
export type InboundEmailWebhookDto = z.infer<typeof InboundEmailWebhookSchema>;

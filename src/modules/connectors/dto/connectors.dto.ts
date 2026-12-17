import { z } from "zod";

export const UpsertConnectorSchema = z.object({
  provider: z.enum([
    "ZOHO_BOOKS",
    "TALLY_PRIME",
    "BUSY",
    "ERP_NEXT_JOURNAL",
    "SAP_JOURNAL",
    "UNICOMMERCE",
    "SHOPIFY",
    "GMAIL_INBOX",
    "OUTLOOK_INBOX",
    "EASYECOM",
    "ERPNEXT",
    "ODOO",
    "SAP",
    "BLINKIT",
    "ZEPTO",
    "INSTAMART",
    "MINUTES",
    "BIGBASKET",
  ]),
  label: z.string().trim().min(2).max(80),
  endpointUrl: z.string().trim().optional(),
  externalOrgId: z.string().trim().optional(),
  secretToken: z.string().trim().min(4, "Provide an API token, OAuth token, or bridge key."),
  refreshToken: z.string().trim().min(8).max(4096).optional(),
  companyName: z.string().trim().optional(),
  senderFilters: z.array(z.string().trim().min(2)).optional(),
  syncIntervalMinutes: z.coerce.number().int().min(15).max(1440).optional(),
});

export const SyncInboxSchema = z.object({
  days: z.number().int().min(1).max(365).optional(),
  livePull: z.boolean().optional().default(false),
  sampleMessages: z
    .array(
      z.object({
        from: z.string().trim().min(3),
        subject: z.string().trim().min(2),
        fileName: z.string().trim().min(3),
        platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"]),
        docType: z.enum(["PO", "GRN", "DEBIT_NOTE", "CREDIT_NOTE", "PAYOUT", "BANK_UTR"]),
        csvContent: z.string().optional(),
      }),
    )
    .optional(),
});

export const PushVouchersSchema = z.object({
  voucherMode: z
    .enum(["SETTLEMENT_JOURNAL", "RECOVERY_REVERSAL"])
    .optional()
    .default("SETTLEMENT_JOURNAL"),
  livePush: z.boolean().optional().default(false),
});

export const SyncOmsCatalogSchema = z.object({
  livePull: z.boolean().optional().default(false),
  catalogRows: z
    .array(
      z.object({
        internalSku: z.string().trim().min(2),
        title: z.string().trim().min(2),
        mrp: z.coerce.number().positive(),
        baseCogs: z.coerce.number().min(0),
        hsnCode: z.string().trim().optional().default("21069099"),
        gstSlab: z.coerce
          .number()
          .refine((n) => [0, 5, 12, 18, 28].includes(n))
          .optional()
          .default(18),
        shelfLifeDays: z.coerce.number().int().min(7).max(1825).optional().default(180),
        supplyModel: z.enum(["OUTRIGHT", "SOR"]).optional().default("OUTRIGHT"),
      }),
    )
    .optional(),
});

export type UpsertConnectorDto = z.infer<typeof UpsertConnectorSchema>;
export type PushVouchersDto = z.infer<typeof PushVouchersSchema>;
export type SyncOmsCatalogDto = z.infer<typeof SyncOmsCatalogSchema>;
export type SyncInboxDto = z.infer<typeof SyncInboxSchema>;

export const OAuthSchema = z.object({
  state: z.string().min(20).max(4096),
  code: z.string().min(1).max(8192),
});
export const RunSchema = z.object({
  windowDays: z.number().int().min(1).max(365).optional(),
  days: z.number().int().min(1).max(365).optional(),
});
export const ScheduleSchema = z.object({
  enabled: z.boolean(),
  verifyOnly: z.boolean().optional(),
  notifyFailures: z.boolean().optional(),
  minutes: z.number().int().min(15).max(1440),
  expectedReports: z
    .array(z.enum(["PO", "GRN", "PAYOUT", "DEBIT_NOTE", "CREDIT_NOTE", "BANK_UTR", "SOR_STOCK"]))
    .max(7)
    .optional(),
});

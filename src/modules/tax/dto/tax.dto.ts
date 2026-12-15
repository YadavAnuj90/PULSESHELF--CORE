import { z } from "zod";

export const INDIAN_GSTIN_RE =
  /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

export const TAX_PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const FilingRowSchema = z
  .object({
    filingType: z.enum(["GSTR_2B", "GSTR_8", "FORM_26AS"]),
    platform: z.enum(["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"]),
    period: z
      .string()
      .trim()
      .regex(TAX_PERIOD_RE, "Use YYYY-MM return period"),
    counterpartyGstin: z.string().trim().toUpperCase().optional().or(z.literal("")),
    documentRef: z.string().trim().optional(),
    taxableBaseInr: z.coerce.number().min(0),
    igstCreditInr: z.coerce.number().min(0).default(0),
    cgstCreditInr: z.coerce.number().min(0).default(0),
    sgstCreditInr: z.coerce.number().min(0).default(0),
    totalTaxCreditInr: z.coerce.number().min(0).optional(),
  })
  .superRefine((row, ctx) => {
    if (
      row.filingType !== "FORM_26AS" &&
      row.counterpartyGstin &&
      row.counterpartyGstin.length > 0 &&
      !INDIAN_GSTIN_RE.test(row.counterpartyGstin)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["counterpartyGstin"],
        message: "Invalid 15-character Indian GSTIN.",
      });
    }
  });

export const UpsertStatutoryFilingsSchema = z
  .object({
    rows: z.array(FilingRowSchema).optional(),
    csvText: z.string().trim().optional(),
    defaultFilingType: z
      .enum(["GSTR_2B", "GSTR_8", "FORM_26AS"])
      .optional(),
  })
  .refine(
    (d) => (d.rows && d.rows.length > 0) || Boolean(d.csvText && d.csvText.length > 0),
    "Provide either rows array or csvText."
  );

export const UnlockTaxPeriodSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Provide a clear audit reason (min 5 chars) to unlock a locked tax period."),
});

export type UpsertStatutoryFilingsDto = z.infer<
  typeof UpsertStatutoryFilingsSchema
>;
export type StatutoryFilingRowDto = z.infer<typeof FilingRowSchema>;
export type UnlockTaxPeriodDto = z.infer<typeof UnlockTaxPeriodSchema>;

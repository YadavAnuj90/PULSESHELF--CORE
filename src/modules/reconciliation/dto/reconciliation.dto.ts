import { z } from "zod";

export const DISPUTE_STATUS_VALUES = [
  "OPEN",
  "DISPUTE_READY",
  "DISPUTE_SUBMITTED",
  "CLAIMS_SUSPENSE",
  "PARTIAL_RECOVERED",
  "RECOVERED",
  "AUTO_WRITTEN_OFF",
] as const;

export const UpdateReconciliationStatusSchema = z.object({
  status: z.enum(DISPUTE_STATUS_VALUES),
  recoveredAmountInr: z.coerce.number().min(0).optional(),
  recoveryUtrNumber: z.string().trim().optional(),
  portalTicketId: z.string().trim().optional(),
  kamEmail: z.string().trim().email().optional().or(z.literal("")),
  note: z.string().trim().optional(),
});

export const EscalateDisputeSchema = z.object({
  kamEmail: z.string().trim().email("Enter a valid counterparty KAM / vendor support email."),
  portalTicketId: z.string().trim().optional(),
  customNote: z.string().trim().optional(),
});

export const DispatchClaimSchema = z.object({
  kamEmail: z.string().trim().email().optional().or(z.literal("")),
  portalTicketId: z.string().trim().optional(),
  customNote: z.string().trim().optional(),
});

export const RunNudgesSchema = z.object({
  minDaysSinceSubmit: z.coerce.number().min(0).max(60).optional().default(3),
  includeUrgent24h: z.boolean().optional().default(true),
});

export const BulkUpdateStatusSchema = z.object({
  ids: z.array(z.string().min(1)).min(1, "Select at least one dispute claim."),
  status: z.enum(DISPUTE_STATUS_VALUES),
  note: z.string().trim().optional(),
});

export const ParseBankStatementSchema = z.object({
  bankFormat: z.enum(["HDFC", "ICICI", "AXIS", "KOTAK", "GENERIC"]).optional().default("HDFC"),
  csvText: z.string().trim().min(10, "Paste or upload at least one bank statement row."),
});

export const UpdateCnLifecycleSchema = z.object({
  cnLifecycleStage: z.enum(["DN_RAISED", "DISPUTE_WON", "CN_PROMISED", "CN_ISSUED", "TIED_GSTR2B"]),
  cnReferenceNumber: z.string().trim().optional(),
  cnExpectedDate: z.string().trim().optional(),
});

export const AppendAllocationSchema = z.object({
  entryType: z.enum(["CREDIT_NOTE", "BANK_UTR", "PARTIAL_SETTLEMENT", "WRITE_OFF"]),
  referenceNumber: z.string().trim().min(2, "Provide a Credit Note, UTR, or settlement reference."),
  amountPaisa: z
    .number()
    .int("amountPaisa must be an integer in paise (no floats).")
    .positive("amountPaisa must be > 0."),
  idempotencyKey: z.string().trim().min(3).max(128).optional(),
  note: z.string().trim().max(300).optional(),
});

export const ApproveDisputeSchema = z.object({
  note: z.string().trim().max(300).optional(),
});

export type UpdateReconciliationStatusDto = z.infer<typeof UpdateReconciliationStatusSchema>;
export type EscalateDisputeDto = z.infer<typeof EscalateDisputeSchema>;
export type DispatchClaimDto = z.infer<typeof DispatchClaimSchema>;
export type RunNudgesDto = z.infer<typeof RunNudgesSchema>;
export type BulkUpdateStatusDto = z.infer<typeof BulkUpdateStatusSchema>;
export type ParseBankStatementDto = z.infer<typeof ParseBankStatementSchema>;
export type UpdateCnLifecycleDto = z.infer<typeof UpdateCnLifecycleSchema>;
export type AppendAllocationDto = z.infer<typeof AppendAllocationSchema>;
export type ApproveDisputeDto = z.infer<typeof ApproveDisputeSchema>;

export const CorrectionSchema = z
  .object({
    reverses: z.string().min(1).optional(),
    amountPaisa: z.number().int().positive().safe().optional(),
    note: z.string().trim().min(3).max(300),
    referenceNumber: z.string().trim().min(2).max(120),
    idempotencyKey: z.string().trim().min(3).max(128),
  })
  .refine(
    (d) => Boolean(d.reverses) !== Boolean(d.amountPaisa),
    "Supply either a reversal target or a positive adjustment",
  );
export type Correction = z.infer<typeof CorrectionSchema>;

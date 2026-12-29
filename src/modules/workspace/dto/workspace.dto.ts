import { z } from "zod";

export const CreateOrganizationSchema = z.object({
  name: z.string().trim().min(2, "Enter a brand name."),
});

export const SwitchWorkspaceSchema = z.object({
  organizationId: z.string().trim().min(1, "Organization ID is required."),
});

export const TallyLedgerConfigSchema = z
  .object({
    salesPrefix: z.string().trim().min(1).optional(),
    commissionLedger: z.string().trim().min(1).optional(),
    adSpendLedger: z.string().trim().min(1).optional(),
    inputGstLedger: z.string().trim().min(1).optional(),
    sec52TcsLedger: z.string().trim().min(1).optional(),
    tds194OLedger: z.string().trim().min(1).optional(),
    claimsSuspenseLedger: z.string().trim().min(1).optional(),
    bankClearingLedger: z.string().trim().min(1).optional(),
  })
  .optional();

export const ToleranceRulesSchema = z
  .object({
    minClaimInr: z.coerce.number().min(0).max(50000).optional(),
    roundingTolerancePct: z.coerce.number().min(0).max(10).optional(),
    autoWriteOffWithinTolerance: z.boolean().optional(),
  })
  .optional();

export const UpdateWorkspaceSettingsSchema = z.object({
  cogsHiddenForAgency: z.boolean().optional(),
  whatsappNumber: z.string().trim().refine(s=>!s||(/^\+?[\d ()-]+$/.test(s)&&/^\d{10,15}$/.test(s.replace(/\D/g,""))),"Enter a WhatsApp number with 10 to 15 digits, or leave it blank for owner email.").optional(),
  mondayBriefEnabled: z.boolean().optional(),
  gstin: z.string().trim().toUpperCase().optional(),
  tallyLedgers: TallyLedgerConfigSchema,
  toleranceRules: ToleranceRulesSchema,
});

export const SandboxActionSchema = z.object({
  action: z.enum(["load", "clear"]),
});

export const PurgeWorkspaceSchema = z.object({
  confirmSlug: z.string().trim().min(1, "Enter workspace slug to confirm permanent purge."),
});

export type CreateOrganizationDto = z.infer<typeof CreateOrganizationSchema>;
export type SwitchWorkspaceDto = z.infer<typeof SwitchWorkspaceSchema>;
export type UpdateWorkspaceSettingsDto = z.infer<
  typeof UpdateWorkspaceSettingsSchema
>;
export type SandboxActionDto = z.infer<typeof SandboxActionSchema>;
export type PurgeWorkspaceDto = z.infer<typeof PurgeWorkspaceSchema>;

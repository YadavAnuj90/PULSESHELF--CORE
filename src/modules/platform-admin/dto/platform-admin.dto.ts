import { z } from "zod";

const ReasonField = z
  .string()
  .trim()
  .min(5, "Audit reason must be at least 5 characters.")
  .max(300, "Audit reason cannot exceed 300 characters.");

const PaidUntilField = z
  .string()
  .trim()
  .refine(
    (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isNaN(Date.parse(v)),
    "paidUntil must be a valid ISO date or YYYY-MM-DD.",
  );

export const UpdatePlatformOrgSchema = z
  .object({
    plan: z.enum(["pilot", "growth", "scale", "partner"]).optional(),
    workspaceMode: z.enum(["LIVE", "SANDBOX"]).optional(),
    paidUntil: PaidUntilField.optional(),
    suspended: z.boolean().optional(),
    reason: ReasonField,
  })
  .strict()
  .refine(
    (d) =>
      d.plan !== undefined ||
      d.workspaceMode !== undefined ||
      d.paidUntil !== undefined ||
      d.suspended !== undefined,
    { message: "Provide at least one organization field to update." },
  );

export const PlatformReasonOnlySchema = z
  .object({
    reason: ReasonField,
  })
  .strict();

export const InvitePlatformStaffSchema = z
  .object({
    email: z.string().trim().toLowerCase().email("Enter a valid operator email."),
    role: z.enum(["super_admin", "support", "billing", "engineer_readonly"]),
    reason: ReasonField,
  })
  .strict();

export const ChangePlatformStaffRoleSchema = z
  .object({
    role: z.enum(["super_admin", "support", "billing", "engineer_readonly"]),
    reason: ReasonField,
  })
  .strict();

export const VerifyAuditChainSchema = z
  .object({
    orgId: z.string().trim().min(1).max(80).default("PLATFORM"),
  })
  .strict();

export const UpdatePlatformControlsSchema = z
  .object({
    pauseSignups: z.boolean().optional(),
    pauseOutboundAlerts: z.boolean().optional(),
    pauseConnectorSyncs: z.boolean().optional(),
    reason: ReasonField,
  })
  .strict()
  .refine(
    (d) =>
      d.pauseSignups !== undefined ||
      d.pauseOutboundAlerts !== undefined ||
      d.pauseConnectorSyncs !== undefined,
    { message: "Provide at least one emergency switch to update." },
  );

export type UpdatePlatformOrgDto = z.infer<typeof UpdatePlatformOrgSchema>;
export type PlatformReasonOnlyDto = z.infer<typeof PlatformReasonOnlySchema>;
export type InvitePlatformStaffDto = z.infer<typeof InvitePlatformStaffSchema>;
export type ChangePlatformStaffRoleDto = z.infer<typeof ChangePlatformStaffRoleSchema>;
export type VerifyAuditChainDto = z.infer<typeof VerifyAuditChainSchema>;
export type UpdatePlatformControlsDto = z.infer<typeof UpdatePlatformControlsSchema>;

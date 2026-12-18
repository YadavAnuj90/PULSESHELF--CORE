import { z } from "zod";

export const UpdateWorkspaceGovernanceSchema = z.object({
  plan: z.enum(["pilot", "growth", "scale", "partner"]).optional(),
  workspaceMode: z.enum(["LIVE", "SANDBOX"]).optional(),
  paidUntil: z
    .string()
    .trim()
    .refine((v) => !v || !Number.isNaN(Date.parse(v)), "Provide valid ISO date string for paidUntil.")
    .optional(),
  suspended: z.boolean().optional(),
  supportDays: z.coerce.number().int().min(0).max(3650).optional(),
  reason: z.string().trim().min(3, "Provide a brief governance reason.").max(300),
});

export const RevokeUserSessionsSchema = z.object({
  reason: z.string().trim().min(3, "Provide a brief security reason.").max(300),
});

export type UpdateWorkspaceGovernanceDto = z.infer<typeof UpdateWorkspaceGovernanceSchema>;
export type RevokeUserSessionsDto = z.infer<typeof RevokeUserSessionsSchema>;

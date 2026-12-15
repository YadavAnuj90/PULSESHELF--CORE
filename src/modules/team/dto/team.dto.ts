import { z } from "zod";

export const CreateInviteSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid work email."),
  role: z.enum(["founder", "ca", "ops", "agency_buyer"]),
});

export const AcceptInviteSchema = z.object({
  token: z.string().trim().min(1, "Invite token is required."),
  name: z.string().trim().optional(),
  password: z.string().min(8).optional(),
});

export const UpdateMemberRoleSchema = z.object({
  role: z.enum(["founder", "ca", "ops", "agency_buyer"]),
});

export type CreateInviteDto = z.infer<typeof CreateInviteSchema>;
export type AcceptInviteDto = z.infer<typeof AcceptInviteSchema>;
export type UpdateMemberRoleDto = z.infer<typeof UpdateMemberRoleSchema>;

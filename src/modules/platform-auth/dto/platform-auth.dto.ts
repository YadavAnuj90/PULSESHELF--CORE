import { z } from "zod";

const StrongPlatformPassword = z
  .string()
  .min(12, "Platform password must be at least 12 characters.")
  .max(128, "Password too long.")
  .regex(/[A-Z]/, "Password must include at least one uppercase letter.")
  .regex(/[a-z]/, "Password must include at least one lowercase letter.")
  .regex(/\d/, "Password must include at least one digit.")
  .regex(/[^A-Za-z0-9]/, "Password must include at least one symbol.");

export const PlatformLoginSchema = z
  .object({
    email: z.string().trim().toLowerCase().email("Enter a valid platform email."),
    password: z.string().min(1, "Password is required.").max(256),
  })
  .strict();

export const PlatformMfaVerifySchema = z
  .object({
    challengeToken: z.string().trim().min(10, "Challenge token is required.").max(2048),
    code: z.string().trim().min(6, "Enter 6-digit TOTP or backup code.").max(32),
  })
  .strict();

export const PlatformMfaEnrollStartSchema = z
  .object({
    challengeToken: z.string().trim().min(10, "Enrollment challenge token is required.").max(2048),
  })
  .strict();

export const PlatformMfaEnrollConfirmSchema = z
  .object({
    challengeToken: z.string().trim().min(10, "Enrollment challenge token is required.").max(2048),
    code: z.string().trim().regex(/^\d{6}$/, "Enter a valid 6-digit authenticator code."),
  })
  .strict();

export const PlatformReauthSchema = z
  .object({
    password: z.string().min(1, "Password is required.").max(256),
    code: z.string().trim().min(6, "Enter a valid 6-digit TOTP or backup code.").max(32),
  })
  .strict();

export const PlatformChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, "Current password is required.").max(256),
    newPassword: StrongPlatformPassword,
  })
  .strict();

export const PlatformAcceptInviteSchema = z
  .object({
    token: z.string().trim().min(16, "Invite token is required.").max(256),
    name: z.string().trim().min(2, "Enter your full name.").max(120),
    password: StrongPlatformPassword,
  })
  .strict();

export type PlatformLoginDto = z.infer<typeof PlatformLoginSchema>;
export type PlatformMfaVerifyDto = z.infer<typeof PlatformMfaVerifySchema>;
export type PlatformMfaEnrollStartDto = z.infer<typeof PlatformMfaEnrollStartSchema>;
export type PlatformMfaEnrollConfirmDto = z.infer<typeof PlatformMfaEnrollConfirmSchema>;
export type PlatformReauthDto = z.infer<typeof PlatformReauthSchema>;
export type PlatformChangePasswordDto = z.infer<typeof PlatformChangePasswordSchema>;
export type PlatformAcceptInviteDto = z.infer<typeof PlatformAcceptInviteSchema>;

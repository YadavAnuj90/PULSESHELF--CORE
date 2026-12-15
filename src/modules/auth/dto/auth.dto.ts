import { z } from "zod";

export const SignupSchema = z.object({
  name: z.string().trim().min(2, "Enter your full name."),
  email: z.string().trim().toLowerCase().email("Enter a valid work email."),
  password: z
    .string()
    .min(8, "Use 8+ characters with at least one letter and one number.")
    .regex(/[A-Za-z]/, "Password must contain at least one letter.")
    .regex(/\d/, "Password must contain at least one number."),
  role: z.enum(["brand", "ca", "agency"], {
    errorMap: () => ({ message: "Choose Brand, CA, or Agency." }),
  }),
  brandName: z.string().trim().optional().default(""),
});

export const LoginSchema = z.object({
  code:z.string().trim().max(64).optional(),
  email: z.string().trim().toLowerCase().email("Enter a valid work email."),
  password: z.string().min(8, "Password must be at least 8 characters."),
});

export const ForgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address."),
});

export const ResetPasswordSchema = z.object({
  token: z.string().trim().min(1, "Reset token is required."),
  password: z
    .string()
    .min(8, "Use 8+ characters with at least one letter and one number.")
    .regex(/[A-Za-z]/, "Password must contain at least one letter.")
    .regex(/\d/, "Password must contain at least one number."),
});

export type SignupDto = z.infer<typeof SignupSchema>;
export type LoginDto = z.infer<typeof LoginSchema>;
export type ForgotPasswordDto = z.infer<typeof ForgotPasswordSchema>;
export type ResetPasswordDto = z.infer<typeof ResetPasswordSchema>;

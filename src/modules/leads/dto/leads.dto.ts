import { z } from "zod";

export const PilotLeadSchema = z.object({
  name: z.string().trim().min(2, "Enter your name."),
  email: z.string().trim().toLowerCase().email("Enter a valid work email."),
  role: z.string().trim().min(1, "Select your role."),
});

export const ContactMessageSchema = z.object({
  name: z.string().trim().min(2, "Enter your name."),
  email: z.string().trim().toLowerCase().email("Enter a valid email."),
  message: z.string().trim().min(10, "Tell us a bit more (10+ characters)."),
});

export type PilotLeadDto = z.infer<typeof PilotLeadSchema>;
export type ContactMessageDto = z.infer<typeof ContactMessageSchema>;

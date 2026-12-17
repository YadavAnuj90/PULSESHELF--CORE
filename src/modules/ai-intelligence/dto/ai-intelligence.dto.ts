import { z } from "zod";

export const PlatformEnum = z.enum(["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"]);

export const CopilotAskSchema = z.object({
  question: z
    .string()
    .trim()
    .min(3, "Ask a financial question (min 3 characters).")
    .max(500, "Question is too long (max 500 characters)."),
  platform: PlatformEnum.optional(),
  month: z
    .string()
    .trim()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM month format.")
    .optional(),
});

export const AnalyzeAgreementSchema = z.object({
  platform: PlatformEnum.default("Blinkit"),
  title: z.string().trim().min(2).max(160).default("Marketplace Vendor Agreement"),
  text: z
    .string()
    .trim()
    .min(20, "Provide commercial agreement text (min 20 characters).")
    .max(250_000),
  annualGmvInr: z.coerce.number().min(0).max(1e12).optional(),
});

export const CompareAgreementsSchema = z.object({
  platform: PlatformEnum.default("Blinkit"),
  baseTitle: z.string().trim().min(2).max(160).default("Current Contract"),
  baseText: z.string().trim().min(20, "Base agreement text required.").max(250_000),
  candidateTitle: z.string().trim().min(2).max(160).default("Proposed Renewal"),
  candidateText: z.string().trim().min(20, "Candidate agreement text required.").max(250_000),
  annualGmvInr: z.coerce.number().min(0).max(1e12).optional(),
});

export const AiEvidenceRefSchema = z.object({
  collection: z.string().trim().min(1).max(80),
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(200),
  platform: z.string().trim().optional(),
  amountPaisa: z.number().int().optional(),
  route: z.string().trim().optional(),
});

export const ProposeActionSchema = z.object({
  actionType: z.enum([
    "DISPATCH_CLAIM",
    "ESCALATE_DISPUTE",
    "PREPARE_EVIDENCE",
    "PAUSE_OOS_ADS",
    "RENEGOTIATE_CLAUSE",
    "REPLENISH_STOCK",
  ]),
  targetId: z.string().trim().min(1).max(160),
  platform: PlatformEnum.optional(),
  title: z.string().trim().min(3).max(200),
  rationale: z.string().trim().min(5).max(1000),
  formula: z.string().trim().min(3).max(500),
  confidencePct: z.coerce.number().min(0).max(100).default(75),
  predictedProbabilityPct: z.coerce.number().min(0).max(100).default(70),
  expectedImpactPaisa: z.number().int().safe().min(0),
  priorityScore: z.coerce.number().min(0).max(100).default(70),
  sourceRefs: z
    .array(AiEvidenceRefSchema)
    .min(1, "At least one grounded source record reference is required."),
});

export const DecideActionSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT"]),
  note: z.string().trim().min(3, "Provide an approval or rejection audit note.").max(500),
});

export const ExecuteActionSchema = z.object({
  kamEmail: z.string().trim().email().optional().or(z.literal("")),
  customNote: z.string().trim().max(500).optional(),
});

export const EvaluateAccuracySchema = z.object({
  decisionId: z.string().trim().min(1),
  actualOutcomePaisa: z.number().int().safe().min(0),
  note: z.string().trim().max(500).optional(),
});

export type CopilotAskDto = z.infer<typeof CopilotAskSchema>;
export type AnalyzeAgreementDto = z.infer<typeof AnalyzeAgreementSchema>;
export type CompareAgreementsDto = z.infer<typeof CompareAgreementsSchema>;
export type ProposeActionDto = z.infer<typeof ProposeActionSchema>;
export type DecideActionDto = z.infer<typeof DecideActionSchema>;
export type ExecuteActionDto = z.infer<typeof ExecuteActionSchema>;
export type EvaluateAccuracyDto = z.infer<typeof EvaluateAccuracySchema>;

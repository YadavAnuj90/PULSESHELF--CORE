import { z } from "zod";

export const AnalyzeScanSchema = z.object({
  fileName: z.string().trim().optional().default("Sample_Blinkit_Zepto_Audit.csv"),
  csvSample: z.string().optional().default(""),
  platform: z.string().trim().optional().default("ALL"),
});

export type AnalyzeScanDto = z.infer<typeof AnalyzeScanSchema>;

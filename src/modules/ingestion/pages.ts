import pdfParse from "pdf-parse";
import { z } from "zod";
import { TerminalIngestionError } from "../../common/utils/file-validation.util";

const page = z.string().trim().min(1).max(1_000_000);
const ocr = z.union([
  z
    .object({
      pages: z
        .array(z.object({ text: page, confidence: z.number().min(0).max(1).optional() }))
        .min(1)
        .max(200),
    })
    .strict(),
  z.object({ text: page }).strict(),
]);
export function ocrPages(data: unknown) {
  const decoded = ocr.safeParse(data);
  if (!decoded.success) throw new TerminalIngestionError("Invalid or incomplete OCR pages");
  return "pages" in decoded.data
    ? decoded.data.pages
    : [{ text: decoded.data.text, confidence: undefined }];
}
export async function pdfPages(buffer: Buffer) {
  const pages: string[] = [];
  const result = await pdfParse(buffer, {
    max: 200,
    pagerender: async (p) => {
      const content = await p.getTextContent({ normalizeWhitespace: true });
      let y: number | undefined;
      let line = "";
      for (const item of content.items) {
        const next = item.transform[5];
        line += (y === undefined ? "" : Math.abs(next - y) < 1 ? " " : "\n") + item.str;
        y = next;
      }
      pages.push(line.trim());
      return line;
    },
  });
  if (result.numpages !== pages.length || pages.some((x) => !x)) return [];
  return pages;
}

import type { QCommPlatform } from "../../../../database/database.types";

export interface PortalDocumentAdapter {
  platform: QCommPlatform;
  adapterVersion: string;
  synonyms: Record<string, string[]>;
  extractPdfLines(fileName: string, rawText: string): Record<string, string>[];
}

export function extractPdfLinesWithPatterns(params: {
  fileName: string;
  rawText: string;
  poPatterns: RegExp[];
  dnPatterns: RegExp[];
  skuCodePattern: RegExp;
  defaultReasonHint: string;
}): Record<string, string>[] {
  const lines = params.rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 3);

  let globalDn = "";
  for (const line of lines) {
    for (const pat of params.dnPatterns) {
      const m = line.match(pat);
      if (m) {
        globalDn = m[0];
        break;
      }
    }
    if (globalDn) break;
  }

  // Strip GSTINs, dates (DD/MM/YYYY), and standalone 8-digit HSNs before extracting INR values
  const extractAmounts = (text: string): number[] => {
    const cleaned = text
      .replace(/\b[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/gi, " ")
      .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, " ")
      .replace(/\bHSN[:\s]*\d{6,8}\b/gi, " ");
    const amtRegex =
      /(?:₹|INR|Rs\.?)\s*([0-9]{1,3}(?:,[0-9]{2,3})+(?:\.[0-9]{1,2})?|[0-9]{2,7}(?:\.[0-9]{1,2})?)|\b([0-9]{1,3}(?:,[0-9]{2,3})+(?:\.[0-9]{1,2})?|[0-9]{3,7}\.[0-9]{2})\b/gi;
    return Array.from(cleaned.matchAll(amtRegex))
      .map((m) => Number((m[1] || m[2] || "").replaceAll(",", "")))
      .filter((n) => Number.isFinite(n) && n > 0 && n <= 10_000_000);
  };

  const rows: Record<string, string>[] = [];
  for (const line of lines) {
    // Skip grand total footer lines if we already captured detail rows
    if (/^(grand\s+total|total\s+payable|subtotal|round\s+off)/i.test(line) && rows.length > 0) {
      continue;
    }

    let poMatch = "";
    for (const pat of params.poPatterns) {
      const m = line.match(pat);
      if (m) {
        poMatch = m[0];
        break;
      }
    }

    let lineDn = "";
    for (const pat of params.dnPatterns) {
      const m = line.match(pat);
      if (m) {
        lineDn = m[0];
        break;
      }
    }

    const skuMatch = line.match(params.skuCodePattern)?.[0] ?? "";
    const qtyMatch = line.match(/\b(\d{1,4})\s*(?:units|pcs|nos|qty)\b/i)?.[1] ?? "";
    const hsnMatch = line.match(/\bHSN[:\s-]*(\d{6,8})\b/i)?.[1] ?? "";
    const gstMatch = line.match(/\b(5|12|18|28)\s*%\s*(?:GST|IGST|CGST|SGST)?\b/i)?.[1] ?? "";
    const amounts = extractAmounts(line);

    const isClaimLine =
      Boolean(poMatch || lineDn || skuMatch) ||
      /rtv|short|shortage|expiry|damage|late|penalty|fill.?rate|margin|promo|visibility|deduction/i.test(
        line,
      );

    if (isClaimLine && amounts.length > 0) {
      const reasonTag = /rtv|return/i.test(line)
        ? "RTV"
        : /expir|shelf/i.test(line)
          ? "EXPIRY"
          : /margin|commission|rate|promo|ad/i.test(line)
            ? "MARGIN_DIFF"
            : /short|pod|missing|damage/i.test(line)
              ? "SHORT_RECEIPT"
              : params.defaultReasonHint;

      rows.push({
        poNumber: poMatch,
        debitNoteNumber: lineDn || globalDn,
        internalSku: skuMatch,
        skuTitle: line.slice(0, 72),
        poQty: qtyMatch,
        varianceInr: String(amounts[amounts.length - 1]),
        reasonCode: reasonTag,
        ...(hsnMatch ? { hsnCode: hsnMatch } : {}),
        ...(gstMatch ? { gstSlabPct: gstMatch } : {}),
      });
    }
  }

  return rows;
}

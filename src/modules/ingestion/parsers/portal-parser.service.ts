import { providerJson } from "../../connectors/providers";
import { paisa, variance } from "../../../common/finance";
import { Injectable } from "@nestjs/common";
import ExcelJS from "exceljs";
import Papa from "papaparse";
import {pdfPages,ocrPages} from "../pages";
import { randomToken } from "../../../common/utils/crypto.util";
import { TerminalIngestionError } from "../../../common/utils/file-validation.util";
import type {
  DebitNoteRecord,
  QCommPlatform,
  RateCard,
  ReconciliationItem,
  SkuMaster,
  SupplyModel,
  UnmappedPlatformItem,
} from "../../../database/database.types";
import { BLINKIT_ADAPTER } from "./adapters/blinkit.adapter";
import { INSTMART_ADAPTER } from "./adapters/instamart.adapter";
import { MINUTES_ADAPTER } from "./adapters/minutes.adapter";
import type { PortalDocumentAdapter } from "./adapters/portal-adapter.interface";
import { ZEPTO_ADAPTER } from "./adapters/zepto.adapter";

export interface ParsedTableResult {
  format: "csv" | "xlsx" | "pdf";
  adapterVersion: string;
  sheetNames: string[];
  selectedSheet: string;
  headers: string[];
  rows: Record<string, string>[];
  rawTextPreview?: string;
}

export interface ParsedReconciliationItem extends ReconciliationItem {
  _metaLinkedDebit?: string;
  _metaCreditRef?: string;
  _metaCreditDays?: number;
  _metaCommissionInr?: number;
  _metaAdSpendInr?: number;
  _metaDebitReason?: DebitNoteRecord["reason"];
}

export const CANONICAL_FIELDS = [
  { key: "poNumber", label: "PO Number", required: true },
  { key: "internalSku", label: "SKU / Item Code", required: false },
  { key: "skuTitle", label: "Product / SKU Title", required: true },
  { key: "poQty", label: "PO Qty", required: false },
  { key: "invoicedQty", label: "Invoiced Qty", required: false },
  { key: "grnAcceptedQty", label: "GRN Accepted Qty", required: false },
  { key: "commissionInr", label: "Platform Commission (INR)", required: false },
  { key: "adSpendInr", label: "Ad / Promo Deduction (INR)", required: false },
  { key: "varianceInr", label: "Variance / Claim (INR)", required: true },
  { key: "expectedPayoutInr", label: "Expected Payout (INR)", required: false },
  { key: "actualPayoutInr", label: "Actual Payout (INR)", required: false },
  { key: "creditNoteNumber", label: "Credit note number", required: false },
  { key: "linkedDebitNoteNumber", label: "Linked debit note number", required: false },
  { key: "debitNoteNumber", label: "Debit Note Ref", required: false },
  { key: "reasonCode", label: "Deduction Reason", required: false },
  { key: "supplyModel", label: "Supply Model (OUTRIGHT/SOR)", required: false },
  { key: "soldUnits", label: "SOR Sold Units", required: false },
  { key: "closingStock", label: "SOR Closing Stock", required: false },
] as const;

const ADAPTER_REGISTRY: Record<QCommPlatform, PortalDocumentAdapter> = {
  Blinkit: BLINKIT_ADAPTER,
  Zepto: ZEPTO_ADAPTER,
  Instamart: INSTMART_ADAPTER,
  Minutes: MINUTES_ADAPTER,
  BigBasket: {
    platform: "BigBasket",
    adapterVersion: "bigbasket_tabular_v1",
    synonyms: {
      ...BLINKIT_ADAPTER.synonyms,
      internalSku: ["bbsku", "bbitemid", "itemcode", "internalsku", "sku"],
      poNumber: ["bbpo", "ponumber", "pono", "purchaseorder"],
    },
    extractPdfLines: () => [],
  },
};

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const cleaned = String(v ?? "").replace(/[₹,\s]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

@Injectable()
export class PortalParserService {
  getAdapter(platform: QCommPlatform = "Blinkit"): PortalDocumentAdapter {
    return ADAPTER_REGISTRY[platform] ?? BLINKIT_ADAPTER;
  }

  async parseRawBuffer(
    fileName: string,
    buffer: Buffer,
    preferredSheet?: string,
    platform: QCommPlatform = "Blinkit",
  ): Promise<ParsedTableResult> {
    const adapter = this.getAdapter(platform);
    const ext = fileName.toLowerCase().split(".").pop() ?? "csv";

    if (ext === "xlsx" || ext === "xls") {
      return this.parseXlsx(buffer, preferredSheet, adapter.adapterVersion);
    }
    if (ext === "pdf") {
      return this.parsePdf(fileName, buffer, adapter);
    }
    return this.parseCsv(buffer, adapter.adapterVersion);
  }

  private parseCsv(buffer: Buffer, adapterVersion: string): ParsedTableResult {
    const text = buffer.toString("utf8").replace(/^\uFEFF/, "");
    const parsed = Papa.parse<Record<string, unknown>>(text, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => h.trim(),
    });

    const headers = (parsed.meta.fields ?? []).filter(Boolean);
    if (
      parsed.errors.some((e) => e.type === "Quotes" || e.code === "TooManyFields") ||
      Object.keys((parsed.meta as { renamedHeaders?: object }).renamedHeaders || {}).length ||
      new Set(headers.map((h) => h.toLowerCase())).size !== headers.length
    )
      throw new TerminalIngestionError("Ambiguous CSV columns. Check headers and quoting.");
    const rows = parsed.data.map((row) => {
      const obj: Record<string, string> = {};
      for (const h of headers) {
        obj[h] = String(row[h] ?? "").trim();
      }
      return obj;
    });

    return {
      format: "csv",
      adapterVersion,
      sheetNames: ["CSV"],
      selectedSheet: "CSV",
      headers,
      rows,
    };
  }

  private async parseXlsx(
    buffer: Buffer,
    preferredSheet?: string,
    adapterVersion = "xlsx_v2.0",
  ): Promise<ParsedTableResult> {
    const workbook = new ExcelJS.Workbook();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await workbook.xlsx.load(buffer as any);

    const sheetNames = workbook.worksheets.map((ws) => ws.name);
    if (sheetNames.length === 0) {
      return {
        format: "xlsx",
        adapterVersion,
        sheetNames: [],
        selectedSheet: "",
        headers: [],
        rows: [],
      };
    }

    if (preferredSheet && preferredSheet !== "*" && !workbook.getWorksheet(preferredSheet))
      throw new TerminalIngestionError("Selected worksheet does not exist");
    const chosen =
      (preferredSheet && workbook.getWorksheet(preferredSheet)) ||
      workbook.worksheets.find((ws) => ws.actualRowCount > 1) ||
      workbook.worksheets[0];

    const headers: string[] = [];
    const rows: Record<string, string>[] = [];

    const sheets =
      preferredSheet === "*" ? workbook.worksheets.filter((s) => s.actualRowCount > 1) : [chosen];
    for (const sheet of sheets) {
      let first = true;
      sheet.eachRow((row) => {
        const values = Array.from((row.values as unknown[]).slice(1), (cell) => {
          if (cell instanceof Date) return cell.toISOString();
          if (
            cell &&
            typeof cell === "object" &&
            ("formula" in cell || "sharedFormula" in cell) &&
            (!("result" in cell) || cell.result == null)
          )
            throw new TerminalIngestionError("Save formula results before importing");

          if (cell && typeof cell === "object" && "result" in cell) {
            return String((cell as { result: unknown }).result ?? "").trim();
          }
          if (cell && typeof cell === "object" && "text" in cell) {
            return String((cell as { text: unknown }).text ?? "").trim();
          }
          return String(cell ?? "").trim();
        });

        if (first) {
          first = false;
          const cols = values.map((v, j) => v || "Column_" + (j + 1));
          if (new Set(cols.map((h) => h.toLowerCase())).size !== cols.length)
            throw new TerminalIngestionError("Duplicate Excel headers");
          if (!headers.length) headers.push(...cols);
          else if (JSON.stringify(headers) !== JSON.stringify(cols))
            throw new TerminalIngestionError("Select individual worksheets when columns differ");
          return;
        }
        if (values.every((v) => v === "")) return;
        const record: Record<string, string> = {};
        headers.forEach((h, idx) => {
          record[h] = values[idx] ?? "";
        });
        rows.push(record);
      });
    }
    return {
      format: "xlsx",
      adapterVersion,
      sheetNames,
      selectedSheet: preferredSheet === "*" ? "*" : chosen.name,
      headers,
      rows,
    };
  }

  private async parsePdf(
    fileName: string,
    buffer: Buffer,
    adapter: PortalDocumentAdapter,
  ): Promise<ParsedTableResult> {
    let pages:string[]=[];
    try {
      pages=await pdfPages(buffer);
    } catch {
      const hasEof = buffer.includes("%%EOF");
      if (!hasEof) {
        throw new TerminalIngestionError(
          `Corrupt or truncated PDF file "${fileName}": missing %%EOF trailer and unreadable PDF stream.`,
        );
      }
    }
    if (!pages.length) {
      const url = process.env.OCR_ENDPOINT,
        token = process.env.OCR_TOKEN;
      if (!url?.startsWith("https://") || !token)
        throw new TerminalIngestionError("No selectable PDF text. Configure OCR or upload CSV.");
      const data = await providerJson(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/pdf", Authorization: "Bearer " + token },
          body: new Uint8Array(buffer),
        },
        false,
      );
      const extracted=ocrPages(data);
      if(extracted.some(p=>(p.confidence??1)<0.9))throw new TerminalIngestionError("Low OCR confidence. Review the original or import a verified CSV.");
      pages=extracted.map(x=>x.text);
    }
    const rawText=pages.join("\n");
    const parsed=pages.map(text=>adapter.extractPdfLines(fileName,text));
    const rows=parsed.flat();
    if(!rows.length||parsed.some(page=>!page.length))
      throw new TerminalIngestionError("No supported PDF lines. Review the source file.");
    const headers = [
      "poNumber",
      "debitNoteNumber",
      "internalSku",
      "skuTitle",
      "poQty",
      "varianceInr",
      "reasonCode",
    ];

    return {
      format: "pdf",
      adapterVersion: adapter.adapterVersion,
      sheetNames: ["PDF_TEXT"],
      selectedSheet: "PDF_TEXT",
      headers,
      rows,
      rawTextPreview: rawText.slice(0, 600),
    };
  }

  private isDomainBlocked(fieldKey: string, header: string): boolean {
    const tokens = new Set(
      header
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean),
    );
    const hasAny = (list: string[]) => list.some((t) => tokens.has(t));

    // Prevent tax/identifier/price/fee headers from ever matching quantity fields
    if (
      fieldKey === "poQty" ||
      fieldKey === "invoicedQty" ||
      fieldKey === "grnAcceptedQty" ||
      fieldKey === "soldUnits" ||
      fieldKey === "closingStock"
    ) {
      if (
        hasAny([
          "gst",
          "tax",
          "hsn",
          "rate",
          "mrp",
          "price",
          "fee",
          "commission",
          "tcs",
          "tds",
          "utr",
          "date",
          "amount",
          "payout",
          "sales",
        ])
      ) {
        return true;
      }
      if (fieldKey === "grnAcceptedQty" && !hasAny(["grn", "accepted", "received", "inward"])) {
        return true;
      }
    }

    // Prevent commission/shipping/tax headers from matching Ad/Promo deductions
    if (fieldKey === "adSpendInr") {
      if (
        hasAny([
          "commission",
          "shipping",
          "freight",
          "delivery",
          "tcs",
          "tds",
          "gst",
          "tax",
          "payout",
          "sales",
          "mrp",
        ])
      ) {
        return true;
      }
      if (
        !hasAny([
          "ad",
          "ads",
          "adspend",
          "marketing",
          "promo",
          "promotion",
          "visibility",
          "sponsor",
          "campaign",
        ])
      ) {
        return true;
      }
    }

    // Prevent ad/promo/shipping/tax headers from matching Platform Commission
    if (fieldKey === "commissionInr") {
      if (
        hasAny([
          "ad",
          "ads",
          "promo",
          "marketing",
          "shipping",
          "freight",
          "tcs",
          "tds",
          "gst",
          "tax",
          "payout",
          "sales",
          "mrp",
        ])
      ) {
        return true;
      }
    }

    // Prevent gross/net payout, tax, or identifier columns from matching Variance/Claim
    if (fieldKey === "varianceInr") {
      if (hasAny(["reason", "type", "description", "number", "id", "quantity", "qty", "code"]))
        return true;
      if (
        hasAny([
          "gross",
          "sales",
          "net",
          "payout",
          "commission",
          "shipping",
          "tcs",
          "tds",
          "gst",
          "mrp",
          "rate",
          "hsn",
          "utr",
          "date",
        ])
      ) {
        return true;
      }
    }

    return false;
  }

  private scoreHeaderMatch(fieldKey: string, header: string, synonyms: string[]): number {
    if (this.isDomainBlocked(fieldKey, header)) return 0;

    const nh = norm(header);
    if (!nh) return 0;

    const normalizedSyns = Array.from(
      new Set([norm(fieldKey), ...synonyms.map((s) => norm(s))].filter(Boolean)),
    );

    if (normalizedSyns.includes(nh)) {
      return 1.0;
    }

    // High-confidence substring match only when the matched synonym is substantial (>= 5 chars)
    for (const syn of normalizedSyns) {
      if (syn.length >= 5 && nh.includes(syn)) {
        return 0.85;
      }
      if (nh.length >= 5 && syn.includes(nh)) {
        // Require at least 60% length coverage to avoid short accidental substrings
        if (nh.length / syn.length >= 0.6) {
          return 0.75;
        }
      }
    }

    return 0;
  }

  suggestColumnMapping(
    headers: string[],
    savedMapping?: Record<string, string>,
    platform: QCommPlatform = "Blinkit",
  ): Record<string, string> {
    const adapter = this.getAdapter(platform);
    const result: Record<string, string> = {};
    const headerSet = new Set(headers);
    const usedHeaders = new Set<string>();

    // 1. Honor explicit saved org mappings first (when header still exists & not domain-blocked)
    for (const field of CANONICAL_FIELDS) {
      const savedHeader = savedMapping?.[field.key];
      if (
        savedHeader &&
        headerSet.has(savedHeader) &&
        !this.isDomainBlocked(field.key, savedHeader)
      ) {
        result[field.key] = savedHeader;
        usedHeaders.add(savedHeader);
      }
    }

    // 2. Score all remaining (field, header) candidates above strict 0.70 confidence threshold
    const candidates: Array<{
      fieldKey: string;
      header: string;
      score: number;
      fieldIdx: number;
    }> = [];

    CANONICAL_FIELDS.forEach((field, fieldIdx) => {
      if (result[field.key]) return;
      const synonyms =
        field.key === "creditNoteNumber"
          ? ["creditnotenumber", "creditnoteno", "cnnumber", "cnno"]
          : field.key === "linkedDebitNoteNumber"
            ? ["linkeddebitnotenumber", "linkeddn", "originaldn"]
            : (adapter.synonyms[field.key] ?? [norm(field.key)]);
      for (const h of headers) {
        if (usedHeaders.has(h)) continue;
        const score = this.scoreHeaderMatch(field.key, h, synonyms);
        if (score >= 0.7) {
          candidates.push({ fieldKey: field.key, header: h, score, fieldIdx });
        }
      }
    });

    // 3. Greedy one-to-one exclusive assignment (highest confidence first)
    candidates.sort((a, b) => b.score - a.score || a.fieldIdx - b.fieldIdx);

    for (const cand of candidates) {
      if (result[cand.fieldKey]) continue;
      if (usedHeaders.has(cand.header)) continue;
      result[cand.fieldKey] = cand.header;
      usedHeaders.add(cand.header);
    }

    return result;
  }

  computeMappingConfidence(mapping: Record<string, string>): number {
    const importantKeys = [
      "poNumber",
      "skuTitle",
      "varianceInr",
      "expectedPayoutInr",
      "internalSku",
      "grnAcceptedQty",
    ];
    const matched = importantKeys.filter((k) => Boolean(mapping[k])).length;
    return Math.round((matched / importantKeys.length) * 100);
  }

  private normalizeDebitReason(raw: string): DebitNoteRecord["reason"] {
    const text = raw.toUpperCase();
    if (/EXPIR|SHELF|GATE/.test(text)) return "EXPIRY";
    if (/MARGIN|COMM|FEE|RATE|AD|PROMO/.test(text)) return "MARGIN_DIFF";
    if (/SHORT|POD|MISSING|DAMAGE/.test(text)) return "SHORT_RECEIPT";
    return "RTV";
  }

  buildReconciliations(params: {
    organizationId: string;
    batchId: string;
    platform: QCommPlatform;
    docType: string;
    parserVersion: string;
    rows: Record<string, string>[];
    mapping: Record<string, string>;
    skus: SkuMaster[];
    existingUnmapped: UnmappedPlatformItem[];
    rateCards?: RateCard[];
  }): {
    reconciliations: ParsedReconciliationItem[];
    newUnmapped: UnmappedPlatformItem[];
  } {
    const now = new Date().toISOString();
    const reconciliations: ParsedReconciliationItem[] = [];
    const newUnmapped: UnmappedPlatformItem[] = [];
    const cards = params.rateCards ?? [];

    const readCol = (row: Record<string, string>, canonical: string): string => {
      const mappedHeader = params.mapping[canonical];
      if (mappedHeader && row[mappedHeader] !== undefined) return row[mappedHeader];
      if (row[canonical] !== undefined) return row[canonical];
      return "";
    };

    const resolveCard = (internalSku?: string): RateCard | undefined => {
      const platCards = cards.filter((c) => c.platform === params.platform);
      if (platCards.length === 0) return undefined;
      if (internalSku) {
        const specific = platCards.find(
          (c) => c.categoryOrSku.toUpperCase() === internalSku.toUpperCase(),
        );
        if (specific) return specific;
      }
      return platCards.find((c) => c.categoryOrSku === "DEFAULT");
    };

    params.rows.forEach((row, idx) => {
      const rawSkuCode = readCol(row, "internalSku").trim();
      const rawTitle = readCol(row, "skuTitle").trim();
      const rawPo = readCol(row, "poNumber").trim();
      const rawDn = readCol(row, "debitNoteNumber").trim();
      const rawReason = readCol(row, "reasonCode").trim();
      const money = (key: string) => {
        const input = readCol(row, key).replace(/[₹,\s]/g, "");
        if (!input) return 0;
        if (!/^[+-]?\d+(?:\.\d+)?$/.test(input))
          throw new TerminalIngestionError("Invalid " + key + " at row " + (idx + 2));
        return paisa(input) / 100;
      };
      if (process.env.NODE_ENV === "production") {
        if (["PO", "GRN"].includes(params.docType) && !rawPo)
          throw new TerminalIngestionError("Missing purchase order at row " + (idx + 2));
        if (
          params.docType === "PO" &&
          !readCol(row, "poQty").trim() &&
          !readCol(row, "expectedPayoutInr").trim()
        )
          throw new TerminalIngestionError(
            "Missing PO quantity or expected payout at row " + (idx + 2),
          );
        if (
          ["DEBIT_NOTE", "CREDIT_NOTE"].includes(params.docType) &&
          !readCol(row, "varianceInr").trim()
        )
          throw new TerminalIngestionError("Missing note amount at row " + (idx + 2));
        if (params.docType === "GRN" && !readCol(row, "grnAcceptedQty").trim())
          throw new TerminalIngestionError("Missing accepted quantity on GRN row " + (idx + 2));
        if (
          ["PAYOUT", "BANK_UTR"].includes(params.docType) &&
          !readCol(row, "actualPayoutInr").trim()
        )
          throw new TerminalIngestionError("Missing actual payment on row " + (idx + 2));
      }
      const rawVariance = money("varianceInr");
      const expected = money("expectedPayoutInr");
      const actual = money("actualPayoutInr");
      const commissionCharged = money("commissionInr");
      const adSpendCharged = money("adSpendInr");

      const matchedSku = params.skus.find(
        (s) =>
          (rawSkuCode && s.internalSku.toLowerCase() === rawSkuCode.toLowerCase()) ||
          (rawSkuCode &&
            s.platformMappings.some(
              (m) =>
                m.platform === params.platform &&
                m.platformSkuId.toLowerCase() === rawSkuCode.toLowerCase(),
            )),
      );

      const rateCard = resolveCard(matchedSku?.internalSku ?? rawSkuCode);

      // Detect commission overcharge against contracted Rate Card on Payout rows
      let rateCardExcessInr = 0;
      let rateCardIssue = "";
      if (rateCard && expected > 0 && commissionCharged > 0) {
        const expectedCommission =
          Math.round((paisa(expected) * rateCard.commissionPct) / 100) / 100;
        const tolerance = Math.round(paisa(expected) * 0.0025) / 100;
        if (commissionCharged > expectedCommission + tolerance) {
          rateCardExcessInr = commissionCharged - expectedCommission;
          const actualPct = ((commissionCharged / expected) * 100).toFixed(1);
          const diffPct = (Number(actualPct) - rateCard.commissionPct).toFixed(1);
          rateCardIssue = `Overcharged Commission (+${diffPct}% vs ${rateCard.commissionPct}% Rate Card)`;
        }
      }

      const paired =
        readCol(row, "expectedPayoutInr").trim() !== "" &&
        readCol(row, "actualPayoutInr").trim() !== "";
      const varianceInr = paired
        ? Math.max(variance(expected, actual), rateCardExcessInr)
        : Math.max(0, rawVariance, rateCardExcessInr);
      if (!rawPo && !rawDn && !rawSkuCode && !varianceInr) return;

      if (
        rawSkuCode &&
        !matchedSku &&
        !params.existingUnmapped.some(
          (u) =>
            u.platform === params.platform &&
            u.platformSkuId.toLowerCase() === rawSkuCode.toLowerCase(),
        ) &&
        !newUnmapped.some(
          (u) =>
            u.platform === params.platform &&
            u.platformSkuId.toLowerCase() === rawSkuCode.toLowerCase(),
        )
      ) {
        newUnmapped.push({
          id: `unm_${randomToken(6)}`,
          organizationId: params.organizationId,
          platform: params.platform,
          platformSkuId: rawSkuCode,
          platformTitle: rawTitle || `Unmapped ${params.platform} Item (${rawSkuCode})`,
          seenInBatchId: params.batchId,
          status: "PENDING",
          createdAt: now,
        });
      }

      const rawModel = readCol(row, "supplyModel").toUpperCase();
      const model: SupplyModel =
        rawModel === "SOR" || params.docType === "SOR_STOCK"
          ? "SOR"
          : (matchedSku?.supplyModel ?? "OUTRIGHT");

      const qty = (key: string, defaultValue = 0) => {
        const raw = readCol(row, key).trim();
        const n = raw ? toNum(raw, NaN) : defaultValue;
        if (!Number.isSafeInteger(n) || n < 0)
          throw new TerminalIngestionError("Invalid " + key + " at row " + (idx + 2));
        return n;
      };
      const poQty = qty("poQty"),
        invoicedQty = qty("invoicedQty", poQty),
        grnAcceptedQty = qty("grnAcceptedQty");
      const finalVariance = paisa(varianceInr) / 100;
      const finalExpected = expected;
      const finalActual = actual;

      const debitReason = this.normalizeDebitReason(`${rawReason} ${rawTitle}`);
      const issueType =
        rateCardIssue ||
        (params.docType === "DEBIT_NOTE"
          ? `${debitReason} Debit Note Deduction${rawDn ? ` (${rawDn})` : ""}`
          : params.docType === "SOR_STOCK"
            ? "SOR Closing Stock Shrinkage / Unpaid Sales"
            : grnAcceptedQty < invoicedQty
              ? `GRN Short-Receipt (${invoicedQty - grnAcceptedQty} units)`
              : "Payout / Margin Variance Flagged");

      const docDate = (
        readCol(row, "docDate") ||
        Object.entries(row).find(([k]) =>
          ["grndate", "payoutdate", "settlementdate", "docdate", "documentdate"].includes(norm(k)),
        )?.[1] ||
        now
      ).slice(0, 10);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(docDate) ||
        !Number.isFinite(Date.parse(docDate)) ||
        new Date(docDate).toISOString().slice(0, 10) !== docDate
      )
        throw new TerminalIngestionError("Invalid ISO document date at row " + (idx + 2));
      const slaExpiresAt = new Date(
        Date.parse(docDate) + (rateCard?.disputeWindowDays ?? 15) * 86400000,
      ).toISOString();
      const slaDeadlineHours = Math.max(
        0,
        Math.ceil((Date.parse(slaExpiresAt) - Date.now()) / 3600000),
      );

      reconciliations.push({
        id: `rec_${randomToken(6)}`,
        organizationId: params.organizationId,
        batchId: params.batchId,
        sourceRowNumber: idx + 2,
        platform: params.platform,
        poNumber: rawPo || rawDn || `UNLINKED-${params.batchId}-${idx + 2}`,
        ...(rawDn ? { debitNoteNumber: rawDn } : {}),
        ...(params.docType === "CREDIT_NOTE"
          ? {
              _metaCreditRef: readCol(row, "creditNoteNumber").trim(),
              _metaLinkedDebit:
                readCol(row, "linkedDebitNoteNumber").trim() ||
                (readCol(row, "creditNoteNumber").trim() ? rawDn : ""),
            }
          : {}),
        sku: matchedSku?.title || rawTitle || rawSkuCode || `Imported Item #${idx + 1}`,
        internalSku: matchedSku?.internalSku ?? (rawSkuCode.toUpperCase() || `UNMAPPED-${idx + 1}`),
        model,
        issueType,
        poQty,
        invoicedQty,
        grnAcceptedQty,
        ...(model === "SOR"
          ? {
              soldUnits: qty("soldUnits"),
              closingStock: qty("closingStock"),
            }
          : {}),
        expectedPayoutInr: finalExpected,
        actualPayoutInr: finalActual,
        amountInr: finalVariance,
        deadlineHours: slaDeadlineHours,
        docDate,
        slaExpiresAt,
        parserVersion: params.parserVersion,
        status: "DISPUTE_READY",
        createdAt: now,
        _metaCreditDays: rateCard?.creditDays ?? 15,
        _metaCommissionInr: commissionCharged,
        _metaAdSpendInr: adSpendCharged,
        _metaDebitReason: debitReason,
      });
    });

    return { reconciliations, newUnmapped };
  }
}

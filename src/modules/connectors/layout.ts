import { sha256Hex } from "../../common/utils/crypto.util";
import { ProviderError } from "./providers";
import type { SourceFile } from "./documents";
import type { IngestionService } from "../ingestion/ingestion.service";
import type { ReportLayout } from "../../database/database.types";

const fields: Record<SourceFile["docType"], string[]> = {
  PO: ["poQty", "expectedPayoutInr"],
  GRN: ["grnAcceptedQty"],
  PAYOUT: ["actualPayoutInr"],
  CREDIT_NOTE: ["creditNoteNumber", "varianceInr"],
  DEBIT_NOTE: ["debitNoteNumber", "varianceInr"],
  BANK_UTR: ["actualPayoutInr"],
  SOR_STOCK: ["soldUnits", "closingStock"],
};

export function inspect(
  file: SourceFile,
  preview: Parameters<NonNullable<Parameters<IngestionService["uploadFile"]>[3]>>[0],
) {
  const { format, headers, adapterVersion, totalRowsDetected, suggestedMapping } = preview;
  const key = [file.platform, file.docType, format].join("/");
  if (
    !totalRowsDetected ||
    !headers.length ||
    headers.length > 256 ||
    headers.some((x) => !x.trim() || x.length > 200) ||
    new Set(headers.map((x) => x.trim().toLowerCase())).size !== headers.length
  )
    throw new ProviderError("Empty report or ambiguous column names. Check the source file.");
  const mapping = Object.fromEntries(
    Object.entries(suggestedMapping)
      .filter(([, value]) => value)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const digest = sha256Hex(JSON.stringify([key, adapterVersion, [...headers].sort(), mapping]));
  const layout: ReportLayout = { key, digest, headers, mapping };
  const checks = ["poNumber", ...fields[file.docType]];
  const missing = checks.filter((x) => !mapping[x]);
  const score = Math.round(100 * (1 - missing.length / checks.length));
  return { layout, score, missing };
}

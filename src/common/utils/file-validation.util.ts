import { BadRequestException } from "@nestjs/common";

export const MAX_INGESTION_FILE_BYTES = 15 * 1024 * 1024; // 15 MB
export const MAX_INGESTION_ROW_COUNT = 50_000;

export class TerminalIngestionError extends Error {
  readonly isTerminal = true;
  readonly errorCategory = "TERMINAL" as const;

  constructor(message: string) {
    super(message);
    this.name = "TerminalIngestionError";
  }
}

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
const XLSX_ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // PK\x03\x04
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export interface ValidatedFilePayload {
  format: "pdf" | "xlsx" | "csv";
  cleanBuffer: Buffer;
}

export function validateUploadedFileBuffer(
  fileName: string,
  buffer: Buffer,
  opts?: { maxBytes?: number }
): ValidatedFilePayload {
  const maxBytes = opts?.maxBytes ?? MAX_INGESTION_FILE_BYTES;

  if (!buffer || buffer.length === 0) {
    throw new BadRequestException("Uploaded file is empty.");
  }

  if (buffer.length > maxBytes) {
    throw new BadRequestException(
      `File exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`
    );
  }

  const ext = (fileName.toLowerCase().split(".").pop() ?? "csv").trim();

  if (ext === "pdf") {
    if (
      buffer.length < PDF_MAGIC.length ||
      !buffer.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)
    ) {
      throw new BadRequestException(
        "Invalid PDF file: magic bytes do not match %PDF- header."
      );
    }
    return { format: "pdf", cleanBuffer: buffer };
  }

  if (ext === "xlsx" || ext === "xls") {
    if (
      buffer.length < XLSX_ZIP_MAGIC.length ||
      !buffer.subarray(0, XLSX_ZIP_MAGIC.length).equals(XLSX_ZIP_MAGIC)
    ) {
      throw new BadRequestException(
        "Invalid XLSX file: magic bytes do not match ZIP/OOXML header (PK\\x03\\x04)."
      );
    }
    return { format: "xlsx", cleanBuffer: buffer };
  }

  // Default: CSV validation — reject binary NUL bytes and strip UTF-8 BOM
  if (buffer.includes(0x00)) {
    throw new BadRequestException(
      "Invalid CSV file: binary NUL bytes detected. Upload a valid UTF-8 text CSV."
    );
  }

  const cleanBuffer =
    buffer.length >= UTF8_BOM.length &&
    buffer.subarray(0, UTF8_BOM.length).equals(UTF8_BOM)
      ? buffer.subarray(UTF8_BOM.length)
      : buffer;

  return { format: "csv", cleanBuffer };
}

export function assertRowCountWithinBounds(
  rowCount: number,
  maxRows = MAX_INGESTION_ROW_COUNT
): void {
  if (rowCount > maxRows) {
    throw new BadRequestException(
      `File contains ${rowCount.toLocaleString("en-IN")} rows, exceeding the maximum allowed limit of ${maxRows.toLocaleString("en-IN")} rows per batch.`
    );
  }
}

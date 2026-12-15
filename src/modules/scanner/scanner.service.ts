import Papa from "papaparse";
import { BadRequestException } from "@nestjs/common";
import { paisa, variance, sumInr } from "../../common/finance";
import { Injectable } from "@nestjs/common";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { validateUploadedFileBuffer } from "../../common/utils/file-validation.util";
import { DatabaseService, DEFAULT_EXCEPTIONS } from "../../database/database.service";
import type { LeakException, User } from "../../database/database.types";
import type { AnalyzeScanDto } from "./dto/scanner.dto";

@Injectable()
export class ScannerService {
  constructor(private readonly db: DatabaseService) {}

  private extractExceptionsFromCsvText(fileName: string, csvText: string, selected: string) {
    const parsed = Papa.parse<Record<string, string>>(csvText, {
      header: true,
      skipEmptyLines: "greedy",
      transformHeader: (h) =>
        h
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]/g, ""),
    });
    if (
      parsed.errors.length ||
      !parsed.data.length ||
      (parsed.meta.renamedHeaders && Object.keys(parsed.meta.renamedHeaders).length)
    )
      throw new BadRequestException("Invalid or ambiguous payout CSV");
    const seen = new Map<string, string>(),
      results: LeakException[] = [];
    const parse = (value: string) => {
      const n = value?.trim().replace(/^₹\s*/, "");
      if (
        !n ||
        !/^([0-9]+|[0-9]{1,3}(,[0-9]{2})*,[0-9]{3}|[0-9]{1,3}(,[0-9]{3})+)(\.\d{1,2})?$/.test(n)
      )
        throw new BadRequestException("Expected and actual INR must be valid amounts");
      return paisa(n.replace(/,/g, "")) / 100;
    };
    for (const [idx, row] of parsed.data.entries()) {
      const poNumber = (row.ponumber || row.po || row.invoice || row.invoicenumber)?.trim();
      const sku = (row.internalsku || row.sku || row.skutitle || "").trim();
      const platform = (["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"] as const).find((p) =>
        (row.platform || row.marketplace || (selected === "ALL" ? fileName : selected))
          .toLowerCase()
          .includes(p.toLowerCase()),
      );
      if (!poNumber || !platform)
        throw new BadRequestException("Provide PO number and marketplace on row " + (idx + 2));
      const expected = parse(
        row.expectedpayoutinr ?? row.expectedpayout ?? row.expectednet ?? row.expected,
      );
      const actual = parse(row.actualpayoutinr ?? row.actualpayout ?? row.netpaid ?? row.actual);
      const key = JSON.stringify([platform, poNumber, sku, row.reference || row.utr || row.lineid]),
        pair = JSON.stringify([expected, actual]);
      if (seen.has(key)) {
        if (seen.get(key) !== pair)
          throw new BadRequestException(
            "Duplicate PO and SKU with different amounts. Add a unique reference column.",
          );
        continue;
      }
      seen.set(key, pair);
      const amountInr = variance(expected, actual);
      if (amountInr > 0)
        results.push({
          id: "csv_" + (idx + 2),
          platform,
          poNumber,
          sku: sku || "Unspecified SKU",
          model: row.supplymodel === "SOR" ? "SOR" : "OUTRIGHT",
          issueType: "Expected " + expected.toFixed(2) + " less paid " + actual.toFixed(2) + " INR",
          amountInr,
          deadlineHours: 0,
          parserVersion: "payout_pair_v1",
          status: "OPEN",
        });
    }
    return results;
  }

  async analyze(dto: AnalyzeScanDto, user?: User) {
    let cleanCsvSample = dto.csvSample;
    if (dto.csvSample) {
      const validated = validateUploadedFileBuffer(
        dto.fileName || "scan.csv",
        Buffer.from(dto.csvSample, "utf8"),
      );
      cleanCsvSample = validated.cleanBuffer.toString("utf8");
    }

    const hashInput = cleanCsvSample || `${dto.fileName}:${Date.now()}`;
    const sha256 = sha256Hex(hashInput);
    const batchId = `bch_${randomToken(5)}`;

    const parsedFromCsv = cleanCsvSample
      ? this.extractExceptionsFromCsvText(dto.fileName, cleanCsvSample, dto.platform)
      : null;
    const exceptions = parsedFromCsv ?? DEFAULT_EXCEPTIONS;

    const filtered =
      dto.platform === "ALL"
        ? exceptions
        : exceptions.filter((e) => e.platform.toLowerCase() === dto.platform.toLowerCase());

    const totalRecoverableInr = sumInr(filtered, (e) => e.amountInr);

    if (!parsedFromCsv)
      return {
        ok: true,
        scan: {
          batchId,
          fileName: dto.fileName,
          sha256,
          parsedFromUpload: false,
          totalRecoverableInr,
          exceptions: filtered,
          createdAt: new Date().toISOString(),
        },
      };
    const scan = await this.db.insertOne(
      "scans",
      {
        id: `scn_${randomToken(6)}`,
        batchId,
        organizationId: user?.activeOrganizationId ?? null,
        fileName: dto.fileName,
        sha256,
        platformFilter: dto.platform,
        totalRecoverableInr,
        exceptions: filtered,
        createdAt: new Date().toISOString(),
      },
      { prepend: true },
    );

    return {
      ok: true,
      scan: {
        batchId: scan.batchId,
        fileName: scan.fileName,
        sha256: scan.sha256,
        parsedFromUpload: Boolean(parsedFromCsv),
        totalRecoverableInr: scan.totalRecoverableInr,
        exceptions: scan.exceptions,
        createdAt: scan.createdAt,
      },
    };
  }
}

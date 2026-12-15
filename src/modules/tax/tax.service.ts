import {locks} from "./finance";
import { taxBase, paisa, open, report, hours, balance, sumInr } from "../../common/finance";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import ExcelJS from "exceljs";
import Papa from "papaparse";
import { randomToken } from "../../common/utils/crypto.util";
import { sanitizeCsvCell, toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import { DatabaseService } from "../../database/database.service";
import type {
  QCommPlatform,
  StatutoryFilingRecord,
  TaxPeriodLockRecord,
  User,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import {
  INDIAN_GSTIN_RE,
  TAX_PERIOD_RE,
  type StatutoryFilingRowDto,
  type UpsertStatutoryFilingsDto,
} from "./dto/tax.dto";

export type StatutoryMatchClassification =
  | "MATCHED"
  | "ROUNDING_TOLERANCE"
  | "TAX_HEAD_MISMATCH"
  | "AMOUNT_MISMATCH"
  | "MISSING_IN_PORTAL"
  | "MISSING_IN_BOOKS";

export function classifyStatutoryMatchPaisa(params: {
  expectedIgstPaisa: number;
  expectedCgstPaisa: number;
  expectedSgstPaisa: number;
  filedIgstPaisa: number;
  filedCgstPaisa: number;
  filedSgstPaisa: number;
  tolerancePaisa?: number;
}): {
  classification: StatutoryMatchClassification;
  variancePaisa: number;
  igstDeltaPaisa: number;
  cgstDeltaPaisa: number;
  sgstDeltaPaisa: number;
  claimableCreditPaisa: number;
} {
  const tolerancePaisa = params.tolerancePaisa ?? 200; // ₹2 default rounding tolerance
  const totalExpectedPaisa =
    params.expectedIgstPaisa + params.expectedCgstPaisa + params.expectedSgstPaisa;
  const totalFiledPaisa = params.filedIgstPaisa + params.filedCgstPaisa + params.filedSgstPaisa;
  const variancePaisa = totalExpectedPaisa - totalFiledPaisa;
  const absDiff = Math.abs(variancePaisa);
  const igstDeltaPaisa = params.expectedIgstPaisa - params.filedIgstPaisa;
  const cgstDeltaPaisa = params.expectedCgstPaisa - params.filedCgstPaisa;
  const sgstDeltaPaisa = params.expectedSgstPaisa - params.filedSgstPaisa;

  if (totalFiledPaisa === 0 && totalExpectedPaisa > 0) {
    return {
      classification: "MISSING_IN_PORTAL",
      variancePaisa,
      igstDeltaPaisa,
      cgstDeltaPaisa,
      sgstDeltaPaisa,
      claimableCreditPaisa: 0,
    };
  }
  if (totalExpectedPaisa === 0 && totalFiledPaisa > 0) {
    return {
      classification: "MISSING_IN_BOOKS",
      variancePaisa,
      igstDeltaPaisa,
      cgstDeltaPaisa,
      sgstDeltaPaisa,
      claimableCreditPaisa: 0,
    };
  }

  const expectedInter =
    params.expectedIgstPaisa > 0 &&
    params.expectedCgstPaisa === 0 &&
    params.expectedSgstPaisa === 0;
  const filedIntra =
    params.filedIgstPaisa === 0 && (params.filedCgstPaisa > 0 || params.filedSgstPaisa > 0);
  const expectedIntra =
    params.expectedIgstPaisa === 0 &&
    (params.expectedCgstPaisa > 0 || params.expectedSgstPaisa > 0);
  const filedInter =
    params.filedIgstPaisa > 0 && params.filedCgstPaisa === 0 && params.filedSgstPaisa === 0;

  if ((expectedInter && filedIntra) || (expectedIntra && filedInter)) {
    return {
      classification: "TAX_HEAD_MISMATCH",
      variancePaisa,
      igstDeltaPaisa,
      cgstDeltaPaisa,
      sgstDeltaPaisa,
      claimableCreditPaisa: 0,
    };
  }

  if (absDiff === 0 && igstDeltaPaisa === 0 && cgstDeltaPaisa === 0 && sgstDeltaPaisa === 0) {
    return {
      classification: "MATCHED",
      variancePaisa: 0,
      igstDeltaPaisa: 0,
      cgstDeltaPaisa: 0,
      sgstDeltaPaisa: 0,
      claimableCreditPaisa: totalFiledPaisa,
    };
  }

  if (absDiff <= tolerancePaisa) {
    return {
      classification: "ROUNDING_TOLERANCE",
      variancePaisa,
      igstDeltaPaisa,
      cgstDeltaPaisa,
      sgstDeltaPaisa,
      claimableCreditPaisa: totalFiledPaisa,
    };
  }

  return {
    classification: "AMOUNT_MISMATCH",
    variancePaisa,
    igstDeltaPaisa,
    cgstDeltaPaisa,
    sgstDeltaPaisa,
    claimableCreditPaisa: Math.min(totalExpectedPaisa, totalFiledPaisa),
  };
}

function deriveIndianFinancialYear(period: string): string {
  const [yrStr, moStr] = period.split("-");
  const yr = Number(yrStr);
  const mo = Number(moStr);
  if (!Number.isFinite(yr) || !Number.isFinite(mo)) return "FY_UNKNOWN";
  return mo >= 4 ? `FY${yr}-${yr + 1}` : `FY${yr - 1}-${yr}`;
}

function buildGstr2bInvoiceKey(
  supplierGstin: string | undefined,
  documentRef: string | undefined,
  period: string,
): string | undefined {
  const ref = (documentRef ?? "").trim().toUpperCase().replace(/\s+/g, "");
  if (!ref) return undefined;
  const gstin = (supplierGstin ?? "NO_GSTIN").trim().toUpperCase();
  return `${gstin}|${ref}|${deriveIndianFinancialYear(period)}`;
}

export type StatutoryMatchStatus =
  | "MATCHED"
  | "ROUNDING_TOLERANCE"
  | "TAX_HEAD_MISMATCH"
  | "ITC_SHORTFALL_CLAIMABLE"
  | "TCS_MISSING_IN_GSTR8"
  | "TDS_MISSING_IN_26AS"
  | "PORTAL_HIGHER_THAN_BOOKS";

export interface StatutoryComparisonRow {
  platform: QCommPlatform;
  filingType: "GSTR_2B" | "GSTR_8" | "FORM_26AS";
  label: string;
  bookBaseInr: number;
  expectedInr: number;
  filedInr: number;
  varianceInr: number;
  variancePaisa?: number;
  matchClassification?: StatutoryMatchClassification;
  igstDeltaPaisa?: number;
  cgstDeltaPaisa?: number;
  sgstDeltaPaisa?: number;
  status: StatutoryMatchStatus;
  recommendation: string;
}

const PLATFORMS: QCommPlatform[] = ["Blinkit", "Zepto", "Instamart", "Minutes","BigBasket"];

@Injectable()
export class TaxService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async computeStatutorySummaryForOrg(orgId: string) {
    const [org, payouts, skus, filings] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("statutoryFilings", { organizationId: orgId }),
    ]);

    const skuSlabByCode = new Map(skus.map((s) => [s.internalSku, s.gstSlab]));
    const matrix: StatutoryComparisonRow[] = [];

    for (const platform of PLATFORMS) {
      const platPayouts = payouts.filter((p) => p.platform === platform);
      const platFilings = filings.filter((f) => f.platform === platform);
      if (platPayouts.length === 0 && platFilings.length === 0) continue;

      let taxable = 0,
        tcs = 0,
        tds = 0;
      for (const p of platPayouts) {
        const row = taxBase(p.grossSalesInr, skuSlabByCode.get(p.internalSku) ?? 18);
        taxable += row.taxable;
        tcs += row.tcs;
        tds += row.tds;
      }
      const taxableSalesInr = taxable / 100;
      const feeBaseInr = sumInr(platPayouts, (p) => p.commissionInr + p.adSpendInr);
      const specs: Array<{
        filingType: "GSTR_2B" | "GSTR_8" | "FORM_26AS";
        label: string;
        bookBaseInr: number;
        expectedInr: number;
      }> = [
        {
          filingType: "GSTR_2B",
          label: "18% Input GST ITC (Comm & Ads)",
          bookBaseInr: feeBaseInr,
          expectedInr: Math.round((paisa(feeBaseInr) * 18) / 100) / 100,
        },
        {
          filingType: "GSTR_8",
          label: "0.5% Sec 52 GST TCS Cash Ledger",
          bookBaseInr: taxableSalesInr,
          expectedInr: tcs / 100,
        },
        {
          filingType: "FORM_26AS",
          label: "0.1% Sec 194-O E-Com TDS",
          bookBaseInr: taxableSalesInr,
          expectedInr: tds / 100,
        },
      ];

      for (const spec of specs) {
        const matchedFilings = platFilings.filter(
          (f) => f.filingType === spec.filingType && !f.duplicateItcBlocked,
        );
        const filedInr = matchedFilings.reduce((s, f) => s + f.totalTaxCreditInr, 0);
        if (spec.expectedInr === 0 && filedInr === 0) continue;

        const expectedPaisa = paisa(spec.expectedInr);
        const filedIgstPaisa = matchedFilings.reduce(
          (s, f) => s + (f.igstCreditPaisa ?? paisa(f.igstCreditInr ?? 0)),
          0,
        );
        const filedCgstPaisa = matchedFilings.reduce(
          (s, f) => s + (f.cgstCreditPaisa ?? paisa(f.cgstCreditInr ?? 0)),
          0,
        );
        const filedSgstPaisa = matchedFilings.reduce(
          (s, f) => s + (f.sgstCreditPaisa ?? paisa(f.sgstCreditInr ?? 0)),
          0,
        );
        const filedTotalPaisa = matchedFilings.reduce(
          (s, f) => s + (f.totalTaxCreditPaisa ?? paisa(f.totalTaxCreditInr)),
          0,
        );
        const hasExplicitHeads = filedIgstPaisa + filedCgstPaisa + filedSgstPaisa > 0;
        const counterpartyGstinForHead = matchedFilings.find(
          (f) => f.counterpartyGstin && f.counterpartyGstin.length >= 2,
        )?.counterpartyGstin;
        const canVerifyTaxHead = Boolean(
          hasExplicitHeads && org?.gstin && org.gstin.length >= 2 && counterpartyGstinForHead,
        );
        const expectedIsInterState = canVerifyTaxHead
          ? counterpartyGstinForHead!.slice(0, 2) !== org!.gstin!.slice(0, 2)
          : false;
        const expectedIgstPaisa = expectedIsInterState ? expectedPaisa : 0;
        const expectedCgstPaisa = expectedIsInterState ? 0 : Math.floor(expectedPaisa / 2);
        const expectedSgstPaisa = expectedIsInterState ? 0 : expectedPaisa - expectedCgstPaisa;

        const paiseMatch = classifyStatutoryMatchPaisa({
          expectedIgstPaisa: canVerifyTaxHead ? expectedIgstPaisa : expectedPaisa,
          expectedCgstPaisa: canVerifyTaxHead ? expectedCgstPaisa : 0,
          expectedSgstPaisa: canVerifyTaxHead ? expectedSgstPaisa : 0,
          filedIgstPaisa: canVerifyTaxHead ? filedIgstPaisa : filedTotalPaisa,
          filedCgstPaisa: canVerifyTaxHead ? filedCgstPaisa : 0,
          filedSgstPaisa: canVerifyTaxHead ? filedSgstPaisa : 0,
          tolerancePaisa: 200,
        });

        const varianceInr = paiseMatch.variancePaisa / 100;
        let status: StatutoryMatchStatus = "MATCHED";
        let recommendation = "Books reconcile cleanly within ₹2 GST rounding tolerance.";

        if (paiseMatch.classification === "TAX_HEAD_MISMATCH") {
          status = "TAX_HEAD_MISMATCH";
          recommendation = `Tax head mismatch on ${platform} ${spec.filingType}: books vs. portal disagree on IGST vs. CGST+SGST. Excluded from auto-claimable ITC.`;
        } else if (paiseMatch.classification === "ROUNDING_TOLERANCE") {
          status = "MATCHED";
          recommendation = `Reconciled within ₹2 rounding tolerance (${Math.abs(paiseMatch.variancePaisa)} paise).`;
        } else if (varianceInr > 10) {
          status =
            spec.filingType === "GSTR_2B"
              ? "ITC_SHORTFALL_CLAIMABLE"
              : spec.filingType === "GSTR_8"
                ? "TCS_MISSING_IN_GSTR8"
                : "TDS_MISSING_IN_26AS";
          recommendation =
            spec.filingType === "GSTR_2B"
              ? `Request missing ${platform} fee tax invoice (₹${varianceInr.toLocaleString("en-IN")} unclaimed 18% ITC).`
              : spec.filingType === "GSTR_8"
                ? `Flag ${platform} GSTR-8 TCS credit shortfall of ₹${varianceInr.toLocaleString("en-IN")} before GST return filing.`
                : `Chase ${platform} Form 16A / 26AS 194-O TDS revision for ₹${varianceInr.toLocaleString("en-IN")}.`;
        } else if (varianceInr < -10) {
          status = "PORTAL_HIGHER_THAN_BOOKS";
          recommendation = `Portal shows ₹${Math.abs(varianceInr).toLocaleString("en-IN")} higher than booked payouts; verify unrecorded invoices.`;
        }

        matrix.push({
          platform,
          filingType: spec.filingType,
          label: spec.label,
          bookBaseInr: spec.bookBaseInr,
          expectedInr: spec.expectedInr,
          filedInr: paiseMatch.classification === "TAX_HEAD_MISMATCH" ? 0 : filedInr,
          varianceInr,
          variancePaisa: paiseMatch.variancePaisa,
          matchClassification: paiseMatch.classification,
          igstDeltaPaisa: paiseMatch.igstDeltaPaisa,
          cgstDeltaPaisa: paiseMatch.cgstDeltaPaisa,
          sgstDeltaPaisa: paiseMatch.sgstDeltaPaisa,
          status,
          recommendation,
        });
      }
    }

    const sumType = (ft: "GSTR_2B" | "GSTR_8" | "FORM_26AS") => {
      const rows = matrix.filter((r) => r.filingType === ft);
      const expected = sumInr(rows, (r) => r.expectedInr);
      const filed = sumInr(rows, (r) => r.filedInr);
      return { expected, filed, gap: (paisa(expected) - paisa(filed)) / 100 };
    };

    const gstr2b = sumType("GSTR_2B");
    const gstr8 = sumType("GSTR_8");
    const tds26as = sumType("FORM_26AS");
    const totalUnclaimedStatutoryCashInr = sumInr(matrix, (r) => Math.max(0, r.varianceInr));
    const matchedCount = matrix.filter((m) => m.status === "MATCHED").length;
    const complianceScorePct =
      matrix.length > 0 ? Math.round((matchedCount / matrix.length) * 100) : 100;

    return {
      org,
      summary: {
        totalExpectedItcInr: gstr2b.expected,
        totalFiledItcInr: gstr2b.filed,
        itcGapInr: gstr2b.gap,
        totalExpectedTcsInr: gstr8.expected,
        totalFiledTcsInr: gstr8.filed,
        tcsGapInr: gstr8.gap,
        totalExpectedTdsInr: tds26as.expected,
        totalFiledTdsInr: tds26as.filed,
        tdsGapInr: tds26as.gap,
        totalUnclaimedStatutoryCashInr,
        complianceScorePct,
      },
      platformMatrix: matrix,
      filings: filings.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    };
  }

  async reconcile(user: User) {
    const res = await this.computeStatutorySummaryForOrg(user.activeOrganizationId);
    return {
      ok: true,
      summary: res.summary,
      platformMatrix: res.platformMatrix,
      filings: res.filings,
    };
  }

  private parseCsvRows(
    csvText: string,
    defaultFilingType?: "GSTR_2B" | "GSTR_8" | "FORM_26AS",
  ): StatutoryFilingRowDto[] {
    const parsed = Papa.parse<Record<string, string>>(csvText.trim(), {
      header: true,
      skipEmptyLines: true,
    });
    if (!parsed.data || parsed.data.length === 0) {
      throw new BadRequestException("CSV contained zero statutory filing rows.");
    }

    const toNum = (v: unknown) => {
      const n = Number(String(v ?? "0").replace(/[₹,\s]/g, ""));
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };

    const normalizePlatform = (raw: string): QCommPlatform => {
      const s = raw.toLowerCase();
      if(s.includes("bigbasket"))return "BigBasket";
      if (s.includes("zepto")) return "Zepto";
      if (s.includes("insta") || s.includes("swiggy")) return "Instamart";
      if (s.includes("min") || s.includes("flip")) return "Minutes";
      return "Blinkit";
    };

    const normalizeType = (raw: string): "GSTR_2B" | "GSTR_8" | "FORM_26AS" => {
      const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (s.includes("8")) return "GSTR_8";
      if (s.includes("26")) return "FORM_26AS";
      return defaultFilingType ?? "GSTR_2B";
    };

    return parsed.data.map((r) => {
      const igst = toNum(r.igstCreditInr ?? r.igst ?? r.IGST);
      const cgst = toNum(r.cgstCreditInr ?? r.cgst ?? r.CGST);
      const sgst = toNum(r.sgstCreditInr ?? r.sgst ?? r.SGST);
      const explicitTotal = toNum(
        r.totalTaxCreditInr ?? r.totalTax ?? r.taxCreditInr ?? r.tdsAmount,
      );
      return {
        filingType: normalizeType(
          String(r.filingType ?? r.returnType ?? defaultFilingType ?? "GSTR_2B"),
        ),
        platform: normalizePlatform(String(r.platform ?? r.channel ?? "Blinkit")),
        period: String(r.period ?? new Date().toISOString().slice(0, 7)).trim(),
        counterpartyGstin: r.counterpartyGstin ?? r.gstin ?? undefined,
        documentRef: r.documentRef ?? r.invoiceRef ?? undefined,
        taxableBaseInr: toNum(r.taxableBaseInr ?? r.taxableValue ?? r.taxable),
        igstCreditInr: igst,
        cgstCreditInr: cgst,
        sgstCreditInr: sgst,
        totalTaxCreditInr: explicitTotal > 0 ? explicitTotal : igst + cgst + sgst,
      };
    });
  }

  private async assertPeriodNotLocked(organizationId: string, period: string) {
    const closed=locks(await this.db.findMany("financeEvents",{organizationId},{sort:{sequence:1}}))
    if(closed&&period<=closed.date.slice(0,7))throw new ConflictException("Finance books closed for this tax period");
    const org = await this.db.findOne("organizations", { id: organizationId });
    const lock = org?.lockedTaxPeriods?.find(
      (p) => p.taxPeriod === period && p.status === "LOCKED",
    );
    if (lock) {
      throw new ConflictException(
        `Tax period ${period} is LOCKED (locked at ${lock.lockedAt}). Unlock by a founder before modifying filings.`,
      );
    }
  }

  async listTaxPeriods(user: User) {
    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    if (!org) throw new NotFoundException("Workspace not found.");
    return {
      ok: true,
      periods: org.lockedTaxPeriods ?? [],
    };
  }

  async lockTaxPeriod(user: User, taxPeriod: string) {
    if (!TAX_PERIOD_RE.test(taxPeriod)) {
      throw new BadRequestException(`Invalid taxPeriod "${taxPeriod}". Expected YYYY-MM.`);
    }
    const orgId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: orgId });
    if (!org) throw new NotFoundException("Workspace not found.");

    const now = new Date().toISOString();
    const existing = org.lockedTaxPeriods ?? [];
    const nextRecord: TaxPeriodLockRecord = {
      taxPeriod,
      status: "LOCKED",
      lockedByUserId: user.id,
      lockedByEmail: user.email,
      lockedAt: now,
    };
    const nextList = [...existing.filter((p) => p.taxPeriod !== taxPeriod), nextRecord];

    await this.db.updateOne("organizations", { id: orgId }, { lockedTaxPeriods: nextList });

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "TAX_PERIOD_LOCKED",
      resourceType: "tax_period",
      resourceId: taxPeriod,
      details: { taxPeriod, lockedAt: now },
    });

    return { ok: true, period: nextRecord };
  }

  async unlockTaxPeriod(user: User, taxPeriod: string, reason: string) {
    if (!TAX_PERIOD_RE.test(taxPeriod)) {
      throw new BadRequestException(`Invalid taxPeriod "${taxPeriod}". Expected YYYY-MM.`);
    }
    const orgId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: orgId });
    if (!org) throw new NotFoundException("Workspace not found.");

    const existing = org.lockedTaxPeriods ?? [];
    const prev = existing.find((p) => p.taxPeriod === taxPeriod);
    if (!prev || prev.status !== "LOCKED") {
      throw new NotFoundException(`Tax period ${taxPeriod} is not currently locked.`);
    }

    const now = new Date().toISOString();
    const nextRecord: TaxPeriodLockRecord = {
      ...prev,
      status: "UNLOCKED",
      unlockedByUserId: user.id,
      unlockedByEmail: user.email,
      unlockedAt: now,
      unlockReason: reason,
    };
    const nextList = [...existing.filter((p) => p.taxPeriod !== taxPeriod), nextRecord];

    await this.db.updateOne("organizations", { id: orgId }, { lockedTaxPeriods: nextList });

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "TAX_PERIOD_UNLOCKED",
      resourceType: "tax_period",
      resourceId: taxPeriod,
      details: { taxPeriod, reason, unlockedAt: now },
    });

    return { ok: true, period: nextRecord };
  }

  async upsertFilings(user: User, dto: UpsertStatutoryFilingsDto) {
    const orgId = user.activeOrganizationId;
    const rows: StatutoryFilingRowDto[] =
      dto.rows && dto.rows.length > 0
        ? dto.rows
        : this.parseCsvRows(dto.csvText ?? "", dto.defaultFilingType);

    // Validate Indian GSTIN (for GST returns GSTR_2B/GSTR_8) & statutory period lock before mutating anything
    for (const row of rows) {
      if (row.counterpartyGstin && row.counterpartyGstin.trim()) {
        const g = row.counterpartyGstin.trim().toUpperCase();
        if (row.filingType !== "FORM_26AS" && !INDIAN_GSTIN_RE.test(g)) {
          throw new BadRequestException(
            `Malformed Indian GSTIN "${row.counterpartyGstin}" in period ${row.period}.`,
          );
        }
        row.counterpartyGstin = g;
      }
      await this.assertPeriodNotLocked(orgId, row.period);
    }

    const allExistingFilings = await this.db.findMany("statutoryFilings", {
      organizationId: orgId,
    });

    const now = new Date().toISOString();
    let savedCount = 0;
    let duplicateItcBlockedCount = 0;

    for (const row of rows) {
      const igstPaisa = Math.round((row.igstCreditInr ?? 0) * 100);
      const cgstPaisa = Math.round((row.cgstCreditInr ?? 0) * 100);
      const sgstPaisa = Math.round((row.sgstCreditInr ?? 0) * 100);
      const totalPaisa =
        row.totalTaxCreditInr !== undefined
          ? paisa(row.totalTaxCreditInr)
          : igstPaisa + cgstPaisa + sgstPaisa;

      const invoiceKey =
        row.filingType === "GSTR_2B"
          ? buildGstr2bInvoiceKey(row.counterpartyGstin, row.documentRef, row.period)
          : undefined;

      const priorDuplicate = invoiceKey
        ? allExistingFilings.find(
            (f) =>
              f.filingType === "GSTR_2B" &&
              f.invoiceKey === invoiceKey &&
              f.period !== row.period &&
              !f.duplicateItcBlocked,
          )
        : undefined;

      const isDuplicateItc = Boolean(priorDuplicate);
      if (isDuplicateItc) duplicateItcBlockedCount++;

      const existing = await this.db.findOne("statutoryFilings", {
        organizationId: orgId,
        filingType: row.filingType,
        platform: row.platform,
        period: row.period,
      });

      const doc: StatutoryFilingRecord = {
        id: existing?.id ?? `tax_${randomToken(6)}`,
        organizationId: orgId,
        filingType: row.filingType,
        platform: row.platform,
        period: row.period,
        ...(row.counterpartyGstin ? { counterpartyGstin: row.counterpartyGstin } : {}),
        ...(row.documentRef ? { documentRef: row.documentRef } : {}),
        ...(invoiceKey ? { invoiceKey } : {}),
        ...(isDuplicateItc
          ? {
              duplicateItcBlocked: true,
              duplicateOfPeriod: priorDuplicate?.period,
            }
          : {}),
        taxableBaseInr: paisa(row.taxableBaseInr) / 100,
        igstCreditInr: isDuplicateItc ? 0 : igstPaisa / 100,
        cgstCreditInr: isDuplicateItc ? 0 : cgstPaisa / 100,
        sgstCreditInr: isDuplicateItc ? 0 : sgstPaisa / 100,
        totalTaxCreditInr: isDuplicateItc ? 0 : totalPaisa / 100,
        igstCreditPaisa: isDuplicateItc ? 0 : igstPaisa,
        cgstCreditPaisa: isDuplicateItc ? 0 : cgstPaisa,
        sgstCreditPaisa: isDuplicateItc ? 0 : sgstPaisa,
        totalTaxCreditPaisa: isDuplicateItc ? 0 : totalPaisa,
        createdAt: existing?.createdAt ?? now,
      };

      await this.db.upsertOne(
        "statutoryFilings",
        {
          organizationId: orgId,
          filingType: row.filingType,
          platform: row.platform,
          period: row.period,
        },
        doc,
      );
      allExistingFilings.push(doc);
      savedCount++;
    }

    const reconciled = await this.computeStatutorySummaryForOrg(orgId);

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "STATUTORY_FILING_UPLOADED",
      resourceType: "statutory_filing",
      details: {
        savedCount,
        duplicateItcBlockedCount,
        totalUnclaimedStatutoryCashInr: reconciled.summary.totalUnclaimedStatutoryCashInr,
      },
    });

    return {
      ok: true,
      savedCount,
      duplicateItcBlockedCount,
      summary: reconciled.summary,
      platformMatrix: reconciled.platformMatrix,
      filings: reconciled.filings,
    };
  }

  async deleteFiling(user: User, id: string) {
    const existing = await this.db.findOne("statutoryFilings", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (!existing) {
      throw new NotFoundException("Statutory filing record not found.");
    }
    await this.assertPeriodNotLocked(user.activeOrganizationId, existing.period);

    await this.db.deleteMany("statutoryFilings", {
      id,
      organizationId: user.activeOrganizationId,
    });
    return { ok: true };
  }

  async exportWorkingPaperCsv(user: User) {
    const res = await this.computeStatutorySummaryForOrg(user.activeOrganizationId);
    const lines = [
      [
        "Platform",
        "Return Type",
        "Statutory Head",
        "Book Taxable/Fee Base (INR)",
        "PulseShelf Expected Credit (INR)",
        "Portal Filed Credit (INR)",
        "Variance / Gap (INR)",
        "Reconciliation Status",
        "CA Action Recommendation",
      ],
      ...res.platformMatrix.map((m) => [
        m.platform,
        m.filingType,
        m.label,
        String(m.bookBaseInr),
        String(m.expectedInr),
        String(m.filedInr),
        String(m.varianceInr),
        m.status,
        m.recommendation,
      ]),
    ];

    const csv = lines.map((r) => toSafeCsvRow(r)).join("\n");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "TAX_WORKING_PAPER_EXPORTED",
      resourceType: "statutory_filing",
      details: {
        rowsExported: res.platformMatrix.length,
        unclaimedCashInr: res.summary.totalUnclaimedStatutoryCashInr,
      },
    });

    return {
      fileName: `PulseShelf_CA_Statutory_Match_${res.org?.slug ?? "brand"}.csv`,
      csv,
    };
  }

  async exportAuditWorkbookXlsx(user: User) {
    const orgId = user.activeOrganizationId;
    const [stat, recs, payouts, skus] = await Promise.all([
      this.computeStatutorySummaryForOrg(orgId),
      this.db.findMany("reconciliations", { organizationId: orgId }),
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
    ]);
    const slabs = new Map(skus.map(s=>[s.internalSku,s.gstSlab]));

    const wb = new ExcelJS.Workbook();
    wb.creator = "PulseShelf FinOps OS";
    wb.created = new Date();

    const styleHeaderRow = (sheet: ExcelJS.Worksheet) => {
      const row = sheet.getRow(1);
      row.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
      row.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF0B0F14" },
      };
      row.alignment = { vertical: "middle", horizontal: "left" };
      row.height = 24;
      sheet.views = [{ state: "frozen", ySplit: 1 }];
    };

    const inrFmt = '"₹"#,##0.00';

    // Sheet 1: Executive Summary
    const s1 = wb.addWorksheet("Executive Summary");
    s1.columns = [
      { header: "Metric / Head", key: "metric", width: 42 },
      { header: "Value", key: "value", width: 28 },
      { header: "Audit Notes", key: "notes", width: 48 },
    ];
    styleHeaderRow(s1);

    const openRecs = recs.filter((r) => open(r) > 0);
    const recoveredRecs = recs.filter((r) => !r.inactive && balance(r).recoveredPaisa > 0);
    const grossSalesInr = sumInr(payouts, (p) => p.grossSalesInr);
    const { outstanding: totalOpenInr, recovered: totalRecoveredInr, writtenOff } = report(recs);

    const summaryRows = [
      ["Organization", stat.org?.name ?? "Workspace", `GSTIN: ${stat.org?.gstin ?? "Not Set"}`],
      [
        "Workspace Mode",
        stat.org?.workspaceMode ?? "LIVE",
        `Generated: ${new Date().toISOString().slice(0, 10)}`,
      ],
      ["Gross Q-Comm Sales (INR)", grossSalesInr, `${payouts.length} payout records`],
      ["Open Discrepancy / Leakage (INR)", totalOpenInr, `${openRecs.length} open claims`],
      ["Write-offs (INR)", writtenOff, "Excluded from recoveries"],
      ["Recovered (INR)", totalRecoveredInr, `${recoveredRecs.length} settled claims`],
      [
        "Expected GSTR-2B ITC (INR)",
        stat.summary.totalExpectedItcInr,
        `Filed: ₹${stat.summary.totalFiledItcInr.toLocaleString("en-IN")}`,
      ],
      [
        "Expected Sec 52 GST TCS (INR)",
        stat.summary.totalExpectedTcsInr,
        `Filed: ₹${stat.summary.totalFiledTcsInr.toLocaleString("en-IN")}`,
      ],
      [
        "Expected Sec 194-O TDS (INR)",
        stat.summary.totalExpectedTdsInr,
        `Filed: ₹${stat.summary.totalFiledTdsInr.toLocaleString("en-IN")}`,
      ],
      [
        "Total Unclaimed Statutory Cash (INR)",
        stat.summary.totalUnclaimedStatutoryCashInr,
        "Actionable ITC + TCS + 26AS shortfall",
      ],
    ];
    summaryRows.forEach((r) => {
      const safeVal = typeof r[1] === "string" ? sanitizeCsvCell(r[1]) : r[1];
      const added = s1.addRow({
        metric: sanitizeCsvCell(r[0]),
        value: safeVal,
        notes: sanitizeCsvCell(r[2]),
      });
      if (typeof r[1] === "number") {
        added.getCell("value").numFmt = inrFmt;
      }
    });

    // Sheet 2: GSTR-2B / 8 / 26AS Tie-Out
    const s2 = wb.addWorksheet("GSTR-2B-8-26AS Tie-Out");
    s2.columns = [
      { header: "Platform", key: "platform", width: 15 },
      { header: "Return Type", key: "filingType", width: 14 },
      { header: "Statutory Head", key: "label", width: 34 },
      { header: "Book Base (INR)", key: "bookBaseInr", width: 18 },
      { header: "Expected (INR)", key: "expectedInr", width: 18 },
      { header: "Portal Filed (INR)", key: "filedInr", width: 18 },
      { header: "Variance (INR)", key: "varianceInr", width: 18 },
      { header: "Status", key: "status", width: 26 },
      { header: "CA Recommendation", key: "recommendation", width: 48 },
    ];
    styleHeaderRow(s2);
    for (const m of stat.platformMatrix) {
      const row = s2.addRow({
        ...m,
        platform: sanitizeCsvCell(m.platform),
        filingType: sanitizeCsvCell(m.filingType),
        label: sanitizeCsvCell(m.label),
        status: sanitizeCsvCell(m.status),
        recommendation: sanitizeCsvCell(m.recommendation),
      });
      ["bookBaseInr", "expectedInr", "filedInr", "varianceInr"].forEach((k) => {
        row.getCell(k).numFmt = inrFmt;
      });
    }

    // Sheet 3: Outright & SOR Exceptions
    const s3 = wb.addWorksheet("Outright & SOR Exceptions");
    s3.columns = [
      { header: "PO / Ref", key: "poNumber", width: 18 },
      { header: "Platform", key: "platform", width: 14 },
      { header: "Track", key: "track", width: 12 },
      { header: "Internal SKU", key: "internalSku", width: 18 },
      { header: "Issue Type", key: "issueType", width: 32 },
      { header: "Amount (INR)", key: "amountInr", width: 16 },
      { header: "Status", key: "status", width: 20 },
      { header: "Claim Ticket", key: "claimTicketId", width: 18 },
      { header: "Outstanding INR", key: "outstanding", width: 18 },
      { header: "Recovered INR", key: "recovered", width: 18 },
      { header: "Written off INR", key: "writtenOff", width: 18 },
      { header: "SLA Hours Left", key: "deadlineHours", width: 15 },
    ];
    styleHeaderRow(s3);
    for (const r of recs.filter((r) => !r.inactive)) {
      const row = s3.addRow({
        poNumber: sanitizeCsvCell(r.poNumber),
        platform: sanitizeCsvCell(r.platform),
        track: sanitizeCsvCell(r.model),
        internalSku: sanitizeCsvCell(r.internalSku),
        issueType: sanitizeCsvCell(r.issueType),
        amountInr: r.amountInr,
        outstanding: open(r),
        recovered: balance(r).recoveredPaisa / 100,
        writtenOff: balance(r).writtenOffPaisa / 100,
        status: sanitizeCsvCell(r.status),
        claimTicketId: sanitizeCsvCell(r.claimTicketId ?? ""),
        deadlineHours: hours(r),
      });
      row.getCell("amountInr").numFmt = inrFmt;
    }

    // Sheet 4: Sec 52 TCS & 194-O Ledger
    const s4 = wb.addWorksheet("Sec 52 TCS & 194-O Ledger");
    s4.columns = [
      { header: "Platform", key: "platform", width: 16 },
      { header: "Internal SKU", key: "internalSku", width: 18 },
      { header: "Gross Sales (INR)", key: "grossSalesInr", width: 18 },
      { header: "Commission (INR)", key: "commissionInr", width: 18 },
      { header: "Ad Spend (INR)", key: "adSpendInr", width: 16 },
      { header: "Est. 0.5% TCS (INR)", key: "tcsInr", width: 18 },
      { header: "Est. 0.1% TDS (INR)", key: "tdsInr", width: 18 },
    ];
    styleHeaderRow(s4);
    for (const p of payouts) {
      const estimate = taxBase(p.grossSalesInr, slabs.get(p.internalSku) ?? 18);
      const row = s4.addRow({
        platform: p.platform,
        internalSku: p.internalSku,
        grossSalesInr: p.grossSalesInr,
        commissionInr: p.commissionInr,
        adSpendInr: p.adSpendInr,
        tcsInr: estimate.tcs / 100,
        tdsInr: estimate.tds / 100,
      });
      ["grossSalesInr", "commissionInr", "adSpendInr", "tcsInr", "tdsInr"].forEach((k) => {
        row.getCell(k).numFmt = inrFmt;
      });
    }

    // Sheet 5: Claims Suspense Aging
    const s5 = wb.addWorksheet("Claims Suspense Aging");
    s5.columns = [
      { header: "Aging Bucket", key: "bucket", width: 22 },
      { header: "Open Claims Count", key: "count", width: 20 },
      { header: "Amount at Risk (INR)", key: "amountInr", width: 22 },
    ];
    styleHeaderRow(s5);
    const nowMs = Date.now();
    const buckets = [
      { label: "0–7 Days", min: 0, max: 7 },
      { label: "8–15 Days", min: 8, max: 15 },
      { label: "16–30 Days", min: 16, max: 30 },
      { label: "30+ Days", min: 31, max: 99999 },
    ];
    for (const b of buckets) {
      const inBucket = openRecs.filter((r) => {
        const ageDays = Math.max(
          0,
          Math.floor((nowMs - new Date(r.docDate || r.createdAt).getTime()) / 86_400_000),
        );
        return ageDays >= b.min && ageDays <= b.max;
      });
      const row = s5.addRow({
        bucket: b.label,
        count: inBucket.length,
        amountInr: report(inBucket).outstanding,
      });
      row.getCell("amountInr").numFmt = inrFmt;
    }

    const arrayBuffer = await wb.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer);

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "TAX_AUDIT_WORKBOOK_XLSX_EXPORTED",
      resourceType: "statutory_filing",
      details: {
        sheets: 5,
        byteLength: buffer.length,
        openClaims: openRecs.length,
      },
    });

    return {
      fileName: `PulseShelf_CA_Audit_Workbook_${stat.org?.slug ?? "brand"}.xlsx`,
      buffer,
    };
  }
}

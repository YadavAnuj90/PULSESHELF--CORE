import { drawPulseShelfLogo } from "../../common/brand/logo";
import {confirmed} from "./market";
import { report, open, hours, view, sumInr, contribution, paisa } from "../../common/finance";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import PDFDocument from "pdfkit";
import { randomToken } from "../../common/utils/crypto.util";
import { canRoleViewCogs, resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type {
  AdExecutionLogRecord,
  AdGuardrailRuleRecord,
  PromoEventRecord,
  User,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { TaxService } from "../tax/tax.service";
import type {
  CreatePromoEventDto,
  EvaluateAdGuardrailsDto,
  UpsertAdGuardrailDto,
  WhatIfSimulateDto,
} from "./dto/profitability.dto";

function inrStr(n: number): string {
  return `Rs. ${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(n)}`;
}

@Injectable()
export class ProfitabilityService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly tax: TaxService,
  ) {}

  async getSkuPnl(user: User) {
    const orgId = user.activeOrganizationId;
    const [org, skus, recs, payouts, grns, sors] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("reconciliations", { organizationId: orgId }),
      this.db.findMany("payoutRecords", { organizationId: orgId }),
      this.db.findMany("grnRecords", { organizationId: orgId }),
      this.db.findMany("sorSnapshots", { organizationId: orgId }),
    ]);

    const effectiveRole = resolveEffectiveRole(user, org);
    const canViewCogs = canRoleViewCogs(effectiveRole, org);

    const rows = skus.map((sku) => {
      const skuPayouts = payouts.filter((p) => p.internalSku === sku.internalSku);
      const skuGrns = grns.filter((g) => g.internalSku === sku.internalSku);
      const skuSors = sors.filter((s) => s.internalSku === sku.internalSku);

      const unitsSold =
        (sku.supplyModel === "SOR" ? 0 : skuGrns.reduce((n, g) => n + g.grnAcceptedQty, 0)) +
        skuSors.reduce((n, x) => n + x.soldUnits, 0);
      const {
        gross: grossSalesInr,
        fees: commissionFeesInr,
        ads: adSpendInr,
        outstanding: leakageInr,
        cogs: cogsInr,
        net: netMarginInr,
        writtenOff: writtenOffInr,
      } = contribution(
        [sku],
        skuPayouts,
        skuGrns,
        skuSors,
        recs.filter((r) => r.internalSku === sku.internalSku),
      );
      const preAdMarginInr = (paisa(netMarginInr) + paisa(adSpendInr)) / 100;
      const netMarginPct =
        grossSalesInr > 0 ? Number(((netMarginInr / grossSalesInr) * 100).toFixed(1)) : 0;

      const actualAcosPct =
        grossSalesInr > 0 ? Number(((adSpendInr / grossSalesInr) * 100).toFixed(1)) : 0;
      const breakevenAcosPct =
        grossSalesInr > 0
          ? Math.max(0, Number(((preAdMarginInr / grossSalesInr) * 100).toFixed(1)))
          : 0;
      const minTargetRoas =
        breakevenAcosPct > 0 ? Number((100 / breakevenAcosPct).toFixed(2)) : null;

      let acosStatus: "PROFITABLE" | "THIN_BUFFER" | "BURNING_MARGIN" | "COGS_MASKED" =
        "COGS_MASKED";
      if (canViewCogs) {
        if (netMarginInr < 0 || (adSpendInr > 0 && actualAcosPct > breakevenAcosPct)) {
          acosStatus = "BURNING_MARGIN";
        } else if (
          (adSpendInr > 0 && breakevenAcosPct - actualAcosPct <= 5) ||
          (grossSalesInr > 0 && netMarginPct < 8)
        ) {
          acosStatus = "THIN_BUFFER";
        } else {
          acosStatus = "PROFITABLE";
        }
      }

      return {
        id: sku.id,
        internalSku: sku.internalSku,
        title: sku.title,
        supplyModel: sku.supplyModel,
        platforms: sku.platformMappings.map((m) => m.platform),
        unitsSold,
        grossSalesInr,
        commissionFeesInr,
        adSpendInr,
        leakageInr,
        writtenOffInr,
        cogsInr: canViewCogs ? cogsInr : null,
        preAdMarginInr: canViewCogs ? preAdMarginInr : null,
        netMarginInr: canViewCogs ? netMarginInr : null,
        netMarginPct: canViewCogs ? netMarginPct : null,
        roas: adSpendInr > 0 ? Number((grossSalesInr / adSpendInr).toFixed(2)) : 0,
        actualAcosPct,
        breakevenAcosPct: canViewCogs ? breakevenAcosPct : null,
        minTargetRoas: canViewCogs ? minTargetRoas : null,
        acosStatus,
      };
    });

    const {
      gross: totalGrossSalesInr,
      fees: totalCommissionFeesInr,
      ads: totalAdSpendInr,
      outstanding: totalLeakageInr,
      cogs,
      net,
      missingCosts,
      writtenOff: totalWrittenOffInr,
    } = contribution(skus, payouts, grns, sors, recs);
    const totalNetMarginInr = canViewCogs ? net : null,
      totalCogsInr = canViewCogs ? cogs : null;
    return {
      ok: true,
      effectiveRole,
      canViewCogs,
      summary: {
        totalGrossSalesInr,
        totalCommissionFeesInr,
        totalAdSpendInr,
        totalLeakageInr,
        totalWrittenOffInr,
        missingCosts,
        totalCogsInr,
        totalNetMarginInr,
        avgNetMarginPct:
          canViewCogs && totalGrossSalesInr > 0 && totalNetMarginInr !== null
            ? Number(((totalNetMarginInr / totalGrossSalesInr) * 100).toFixed(1))
            : null,
        blendedRoas:
          totalAdSpendInr > 0 ? Number((totalGrossSalesInr / totalAdSpendInr).toFixed(2)) : 0,
        blendedAcosPct:
          totalGrossSalesInr > 0
            ? Number(((totalAdSpendInr / totalGrossSalesInr) * 100).toFixed(1))
            : 0,
        burningAdSkusCount: canViewCogs
          ? rows.filter((r) => r.acosStatus === "BURNING_MARGIN").length
          : 0,
      },
      rows,
    };
  }

  async buildBoardPnlPdf(user: User) {
    const orgId = user.activeOrganizationId;
    const [org, pnl, taxRes, recs, darkStores] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.getSkuPnl(user),
      this.tax.computeStatutorySummaryForOrg(orgId),
      this.db.findMany("reconciliations", { organizationId: orgId }),
      this.db.findMany("darkStoreStocks", { organizationId: orgId }),
    ]);

    const recoveredCashInr = report(recs).recovered;
    let dailyAdBleedInr = 0;
    for (const ds of darkStores) {
      const doh = ds.dailyRunRate > 0 ? ds.onHandUnits / ds.dailyRunRate : 99;
      if (ds.onHandUnits <= 0) dailyAdBleedInr += Math.round(ds.dailyAdSpendInr);
      else if (doh < ds.safetyStockDays) dailyAdBleedInr += Math.round(ds.dailyAdSpendInr * 0.5);
    }

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: "A4", margin: 42 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      // Executive Navy Header
      doc.rect(0, 0, doc.page.width, 88).fill("#0B1F4B");
      drawPulseShelfLogo(doc, 42, 14, 88);
      doc
        .fillColor("#34D399")
        .font("Helvetica-Bold")
        .fontSize(9.5)
        .text("EXECUTIVE CFO & BOARD P&L PACK", 140, 22);
      doc
        .fillColor("#FFFFFF")
        .fontSize(17)
        .text(`${org?.name ?? "PulseShelf Brand"} — Quick-Commerce Financial Close`, 42, 39);
      doc
        .fillColor("#93C5FD")
        .font("Helvetica")
        .fontSize(9)
        .text(
          `GSTIN: ${org?.gstin ?? "Unregistered"} · Period Close: ${new Date().toISOString().slice(0, 10)} · RBAC Checked`,
          42,
          64,
        );

      let y = 106;
      doc
        .fillColor("#0B1F4B")
        .font("Helvetica-Bold")
        .fontSize(10.5)
        .text("1. EXECUTIVE CONTRIBUTION & RECOVERY SUMMARY", 42, y);
      y += 16;

      const cards = [
        {
          k: "Gross Q-Comm Sales",
          v: inrStr(pnl.summary.totalGrossSalesInr),
        },
        {
          k: "True Net Contribution",
          v:
            pnl.summary.totalNetMarginInr !== null
              ? `${inrStr(pnl.summary.totalNetMarginInr)} (${pnl.summary.avgNetMarginPct}%)`
              : "Restricted",
        },
        {
          k: "Blended ACOS / ROAS",
          v: `${pnl.summary.blendedAcosPct}% ACOS (${pnl.summary.blendedRoas}x)`,
        },
        {
          k: "Open vs Recovered Leakage",
          v: `${inrStr(pnl.summary.totalLeakageInr)} / ${inrStr(recoveredCashInr)}`,
        },
      ];

      cards.forEach((c, idx) => {
        const bx = 42 + (idx % 2) * 260;
        const by = y + Math.floor(idx / 2) * 48;
        doc.rect(bx, by, 248, 40).fill("#F5F7FB").stroke("#CBD5E1");
        doc
          .fillColor("#475569")
          .font("Helvetica")
          .fontSize(8)
          .text(c.k, bx + 10, by + 7);
        doc
          .fillColor("#0B1F4B")
          .font("Helvetica-Bold")
          .fontSize(11)
          .text(c.v, bx + 10, by + 20);
      });

      y += 108;
      doc
        .fillColor("#0B1F4B")
        .font("Helvetica-Bold")
        .fontSize(10.5)
        .text("2. SKU WATERFALL & BREAKEVEN ACOS GUARDRAILS", 42, y);
      y += 16;

      doc.rect(42, y, doc.page.width - 84, 21).fill("#0B1F4B");
      doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(8);
      doc.text("SKU", 48, y + 7);
      doc.text("Gross Sales", 160, y + 7);
      doc.text("Ads / ACOS", 232, y + 7);
      doc.text("Max ACOS", 306, y + 7);
      doc.text("Leakage", 372, y + 7);
      doc.text("Net Margin", 435, y + 7);
      doc.text("Guardrail", 502, y + 7);
      y += 21;

      if (pnl.rows.length === 0) {
        doc.rect(42, y, doc.page.width - 84, 24).stroke("#CBD5E1");
        doc
          .fillColor("#64748B")
          .font("Helvetica")
          .fontSize(8.5)
          .text("No SKU settlement rows loaded yet for this period.", 50, y + 8);
        y += 28;
      } else {
        for (const r of pnl.rows.slice(0, 10)) {
          doc.rect(42, y, doc.page.width - 84, 21).stroke("#E2E8F0");
          doc.fillColor("#0B1F4B").font("Helvetica").fontSize(8);
          doc.text(r.internalSku, 48, y + 7, { width: 108 });
          doc.text(inrStr(r.grossSalesInr), 160, y + 7, { width: 68 });
          doc.text(`${r.actualAcosPct}%`, 232, y + 7, { width: 68 });
          doc.text(r.breakevenAcosPct !== null ? `${r.breakevenAcosPct}%` : "Hidden", 306, y + 7);
          doc.text(inrStr(r.leakageInr), 372, y + 7);
          doc.text(r.netMarginInr !== null ? inrStr(r.netMarginInr) : "Hidden", 435, y + 7);
          doc
            .fillColor(
              r.acosStatus === "BURNING_MARGIN"
                ? "#E11D48"
                : r.acosStatus === "THIN_BUFFER"
                  ? "#D97706"
                  : "#008571",
            )
            .font("Helvetica-Bold")
            .text(r.acosStatus.replace("_", " "), 502, y + 7);
          y += 21;
        }
      }

      y += 18;
      doc
        .fillColor("#0B1F4B")
        .font("Helvetica-Bold")
        .fontSize(10.5)
        .text("3. STATUTORY TAX COMPLIANCE & AD-WASTE CONTROL", 42, y);
      y += 16;

      doc
        .rect(42, y, doc.page.width - 84, 62)
        .fill("#F5F7FB")
        .stroke("#CBD5E1");
      doc.fillColor("#0B1F4B").font("Helvetica").fontSize(8.5);
      doc.text(
        `GSTR-2B (18% Input GST ITC): Expected ${inrStr(taxRes.summary.totalExpectedItcInr)} · Portal Filed ${inrStr(taxRes.summary.totalFiledItcInr)} · Claimable Gap ${inrStr(taxRes.summary.itcGapInr)}`,
        52,
        y + 10,
      );
      doc.text(
        `GSTR-8 (Sec 52 TCS 0.5%) & 26AS (Sec 194-O 0.1%): TCS Gap ${inrStr(taxRes.summary.tcsGapInr)} · TDS Gap ${inrStr(taxRes.summary.tdsGapInr)} · Match Score ${taxRes.summary.complianceScorePct}%`,
        52,
        y + 26,
      );
      doc.text(
        `Dark-Store Ad-Waste Breaker: Daily Bleed Flagged ${inrStr(dailyAdBleedInr)}/day (${inrStr(dailyAdBleedInr * 30)}/mo protected once paused)`,
        52,
        y + 42,
      );

      doc.end();
    });

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "BOARD_PNL_PDF_EXPORTED",
      resourceType: "profitability",
      details: {
        skuCount: pnl.rows.length,
        grossSalesInr: pnl.summary.totalGrossSalesInr,
        burningAdSkusCount: pnl.summary.burningAdSkusCount,
      },
    });

    return {
      fileName: `PulseShelf_CFO_Board_PnL_${org?.slug ?? "brand"}.pdf`,
      buffer,
    };
  }

  async simulateWhatIf(user: User, dto: WhatIfSimulateDto) {
    const orgId = user.activeOrganizationId;
    const [org, matchedSku] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      dto.internalSku
        ? this.db.findOne("skus", {
            organizationId: orgId,
            internalSku: dto.internalSku.trim().toUpperCase(),
          })
        : Promise.resolve(null),
    ]);

    const effectiveRole = resolveEffectiveRole(user, org);
    const canViewCogs = canRoleViewCogs(effectiveRole, org);

    // Protect stored SKU COGS from ops / agency seats unless user passes custom hypothetical COGS
    const resolvedCogsInr =
      dto.cogsInr !== undefined
        ? dto.cogsInr
        : canViewCogs && matchedSku
          ? matchedSku.baseCogs
          : null;

    const computeScenario = (discountPct: number, acosPct: number) => {
      const effectiveSellingPriceInr = Number(
        (dto.sellingPriceInr * (1 - discountPct / 100)).toFixed(2),
      );
      const commissionCostInr = Number(
        (effectiveSellingPriceInr * (dto.commissionPct / 100)).toFixed(2),
      );
      const handlingCostInr = Number(dto.handlingFeePerUnitInr.toFixed(2));
      const leakageCostInr = Number(
        (effectiveSellingPriceInr * (dto.expectedLeakagePct / 100)).toFixed(2),
      );
      const adSpendPerUnitInr = Number((effectiveSellingPriceInr * (acosPct / 100)).toFixed(2));
      const cogsVal = resolvedCogsInr ?? 0;
      const preAdMarginPerUnitInr =
        resolvedCogsInr !== null
          ? Number(
              (
                effectiveSellingPriceInr -
                commissionCostInr -
                handlingCostInr -
                leakageCostInr -
                cogsVal
              ).toFixed(2),
            )
          : null;
      const netProfitPerUnitInr =
        preAdMarginPerUnitInr !== null
          ? Number((preAdMarginPerUnitInr - adSpendPerUnitInr).toFixed(2))
          : null;
      const netMarginPct =
        netProfitPerUnitInr !== null && effectiveSellingPriceInr > 0
          ? Number(((netProfitPerUnitInr / effectiveSellingPriceInr) * 100).toFixed(1))
          : null;
      const breakevenAcosPct =
        preAdMarginPerUnitInr !== null && effectiveSellingPriceInr > 0
          ? Math.max(
              0,
              Number(((preAdMarginPerUnitInr / effectiveSellingPriceInr) * 100).toFixed(1)),
            )
          : null;
      const minTargetRoas =
        breakevenAcosPct !== null && breakevenAcosPct > 0
          ? Number((100 / breakevenAcosPct).toFixed(2))
          : null;

      return {
        effectiveSellingPriceInr,
        taxableRevenueInr: Number((effectiveSellingPriceInr / (1 + dto.gstSlab / 100)).toFixed(2)),
        gstOutputInr: Number(
          (effectiveSellingPriceInr - effectiveSellingPriceInr / (1 + dto.gstSlab / 100)).toFixed(
            2,
          ),
        ),
        commissionCostInr,
        handlingCostInr,
        leakageCostInr,
        adSpendPerUnitInr,
        cogsInr: resolvedCogsInr,
        preAdMarginPerUnitInr,
        netProfitPerUnitInr,
        netMarginPct,
        breakevenAcosPct,
        minTargetRoas,
        monthlyGrossInr: Math.round(effectiveSellingPriceInr * dto.monthlyUnits),
        monthlyNetContributionInr:
          netProfitPerUnitInr !== null ? Math.round(netProfitPerUnitInr * dto.monthlyUnits) : null,
      };
    };

    const base = computeScenario(dto.promoDiscountPct, dto.adAcosPct);
    const verdict: "SCALE_WINNER" | "THIN_MARGIN" | "LOSS_MAKING" | "COGS_MASKED" =
      base.netMarginPct === null
        ? "COGS_MASKED"
        : base.netMarginPct >= 15
          ? "SCALE_WINNER"
          : base.netMarginPct >= 0
            ? "THIN_MARGIN"
            : "LOSS_MAKING";

    const discountAxis = [0, 5, 10, 15];
    const acosAxis = [5, 10, 15, 20, 25];
    const sensitivityGrid = discountAxis.map((disc) => ({
      promoDiscountPct: disc,
      cells: acosAxis.map((acos) => {
        const s = computeScenario(disc, acos);
        return {
          adAcosPct: acos,
          netProfitPerUnitInr: s.netProfitPerUnitInr,
          netMarginPct: s.netMarginPct,
          monthlyNetContributionInr: s.monthlyNetContributionInr,
        };
      }),
    }));

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "WHAT_IF_SIMULATED",
      resourceType: "profitability_simulator",
      details: {
        internalSku: matchedSku?.internalSku ?? "CUSTOM",
        sellingPriceInr: dto.sellingPriceInr,
        commissionPct: dto.commissionPct,
        adAcosPct: dto.adAcosPct,
        promoDiscountPct: dto.promoDiscountPct,
        verdict,
      },
    });

    return {
      ok: true,
      canViewCogs,
      skuReference: matchedSku?.internalSku ?? null,
      verdict,
      unitEconomics: base,
      sensitivityGrid,
    };
  }

  async getPromoEvents(user: User) {
    const orgId = user.activeOrganizationId;
    const [org, events, skus, cards] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("promoEvents", { organizationId: orgId }, { sort: { createdAt: -1 } }),
      this.db.findMany("skus", { organizationId: orgId }),
      this.db.findMany("rateCards", { organizationId: orgId }),
    ]);

    const canViewCogs = canRoleViewCogs(resolveEffectiveRole(user, org), org);
    const skuMap = new Map(skus.map((s) => [s.internalSku.toUpperCase(), s]));

    const enriched = events.map((ev) => {
      const startMs = new Date(`${ev.startDate}T00:00:00Z`).getTime();
      const endMs = new Date(`${ev.endDate}T00:00:00Z`).getTime();
      const durationDays = Math.max(1, Math.round((endMs - startMs) / 86400_000) + 1);

      const baselineUnits = Math.round(ev.baselineDailyUnits * durationDays);
      const eventUnits = Math.round(ev.eventDailyUnits * durationDays);
      const incrementalUnits = Math.max(0, eventUnits - baselineUnits);
      const liftPct =
        ev.baselineDailyUnits > 0
          ? Number(
              (
                ((ev.eventDailyUnits - ev.baselineDailyUnits) / ev.baselineDailyUnits) *
                100
              ).toFixed(1),
            )
          : 0;

      const discountPerUnit = Math.max(0, ev.regularSellingPriceInr - ev.promoSellingPriceInr);
      const brandShareRatio = Math.max(0, Math.min(1, 1 - ev.platformFundingPct / 100));
      const brandSubsidyTotalInr =
        Math.round(paisa(discountPerUnit) * brandShareRatio * eventUnits) / 100;
      const totalBrandCoopBurnInr =
        (paisa(brandSubsidyTotalInr) + paisa(ev.additionalAdSpendInr)) / 100;
      const grossPromoSalesInr = (paisa(ev.promoSellingPriceInr) * eventUnits) / 100;

      const sku = skuMap.get(ev.internalSku.toUpperCase());
      const card =
        cards.find(
          (c) =>
            c.platform === ev.platform &&
            c.categoryOrSku.toUpperCase() === ev.internalSku.toUpperCase(),
        ) ?? cards.find((c) => c.platform === ev.platform && c.categoryOrSku === "DEFAULT");
      const commPct = card?.commissionPct ?? 18;

      let netPromoContributionInr: number | null = null;
      let promoRoiPct: number | null = null;
      let verdict: "ROI_POSITIVE" | "SUBSIDY_BLEED" | "COGS_MASKED" = "COGS_MASKED";

      if (canViewCogs && sku) {
        const commission = Math.round((paisa(grossPromoSalesInr) * commPct) / 100);
        const funded = paisa(discountPerUnit) * eventUnits - paisa(brandSubsidyTotalInr);
        // Promo sales already reflect the discount. Only add the marketplace-funded portion.
        netPromoContributionInr =
          (paisa(grossPromoSalesInr) +
            funded -
            commission -
            paisa(sku.baseCogs) * eventUnits -
            paisa(ev.additionalAdSpendInr)) /
          100;
        promoRoiPct =
          totalBrandCoopBurnInr > 0
            ? Number(((netPromoContributionInr * 100) / totalBrandCoopBurnInr).toFixed(1))
            : null;
        verdict = netPromoContributionInr >= 0 ? "ROI_POSITIVE" : "SUBSIDY_BLEED";
      }

      return {
        ...ev,
        commissionEstimated: !card,
        skuTitle: sku?.title ?? ev.internalSku,
        durationDays,
        baselineUnits,
        eventUnits,
        incrementalUnits,
        liftPct,
        grossPromoSalesInr,
        brandSubsidyTotalInr,
        totalBrandCoopBurnInr,
        netPromoContributionInr,
        promoRoiPct,
        verdict,
      };
    });

    const totalBrandBurnInr = enriched.reduce((s, e) => s + e.totalBrandCoopBurnInr, 0);
    const totalIncrementalUnits = enriched.reduce((s, e) => s + e.incrementalUnits, 0);
    const totalNetPromoProfitInr = canViewCogs
      ? enriched.reduce((s, e) => s + (e.netPromoContributionInr ?? 0), 0)
      : null;

    return {
      ok: true,
      canViewCogs,
      summary: {
        totalEvents: enriched.length,
        totalBrandBurnInr,
        totalIncrementalUnits,
        totalNetPromoProfitInr,
        bleedingPromosCount: canViewCogs
          ? enriched.filter((e) => e.verdict === "SUBSIDY_BLEED").length
          : 0,
      },
      promos: enriched,
    };
  }

  async createPromoEvent(user: User, dto: CreatePromoEventDto) {
    const startMs = new Date(`${dto.startDate}T00:00:00Z`).getTime();
    const endMs = new Date(`${dto.endDate}T00:00:00Z`).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      throw new BadRequestException("End date must be on or after start date.");
    }

    const record: PromoEventRecord = {
      id: `prm_${randomToken(6)}`,
      organizationId: user.activeOrganizationId,
      platform: dto.platform,
      eventName: dto.eventName,
      internalSku: dto.internalSku.trim().toUpperCase(),
      startDate: dto.startDate,
      endDate: dto.endDate,
      baselineDailyUnits: dto.baselineDailyUnits,
      eventDailyUnits: dto.eventDailyUnits,
      regularSellingPriceInr: dto.regularSellingPriceInr,
      promoSellingPriceInr: dto.promoSellingPriceInr,
      platformFundingPct: dto.platformFundingPct,
      additionalAdSpendInr: dto.additionalAdSpendInr,
      status: dto.status,
      createdAt: new Date().toISOString(),
    };

    await this.db.insertOne("promoEvents", record, { prepend: true });
    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "PROMO_EVENT_SAVED",
      resourceType: "promo_event",
      resourceId: record.id,
      details: {
        platform: record.platform,
        eventName: record.eventName,
        internalSku: record.internalSku,
      },
    });

    return this.getPromoEvents(user);
  }

  async deletePromoEvent(user: User, id: string) {
    const deleted = await this.db.deleteMany("promoEvents", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (deleted === 0) throw new NotFoundException("Promo event not found.");
    return { ok: true };
  }

  async getAdGuardrails(user: User) {
    const orgId = user.activeOrganizationId;
    const [rules, logs] = await Promise.all([
      this.db.findMany("adGuardrailRules", { organizationId: orgId }, { sort: { createdAt: -1 } }),
      this.db.findMany(
        "adExecutionLogs",
        { organizationId: orgId },
        { sort: { createdAt: -1 }, limit: 30 },
      ),
    ]);

    const verified=confirmed(await this.db.findMany("marketEvents",{organizationId:orgId},{sort:{sequence:1}}))
    const recommendations=rules.filter(r=>r.status==="PAUSE_RECOMMENDED")
    return {
      ok: true,
      summary: {
        totalRules: rules.length,
        activeRules: rules.filter((r) => r.status === "ACTIVE").length,
        pausedCampaigns:verified.paused,
        recommendedPauses:recommendations.length,
        dailySavingsInr:verified.daily,
        monthlySavingsInr:verified.monthly,
        cumulativeSavedInr:verified.total,
      },
      rules:rules.map(r=>({...r,status:r.status==="PAUSED_BY_GUARDRAIL"?"PAUSE_RECOMMENDED":r.status,totalSavedInr:0})),
      executionLogs: logs,
    };
  }

  async upsertAdGuardrail(user: User, dto: UpsertAdGuardrailDto) {
    const orgId = user.activeOrganizationId;
    const now = new Date().toISOString();
    const code = dto.internalSku.trim().toUpperCase();

    const existing = await this.db.findOne("adGuardrailRules", {
      organizationId: orgId,
      platform: dto.platform,
      internalSku: code,
      campaignName: dto.campaignName.trim(),
    });

    const record: AdGuardrailRuleRecord = {
      id: existing?.id ?? `adg_${randomToken(6)}`,
      organizationId: orgId,
      platform: dto.platform,
      internalSku: code,
      campaignName: dto.campaignName.trim(),
      minDohThreshold: dto.minDohThreshold,
      maxAcosPct: dto.maxAcosPct,
      autoPauseOnOos: dto.autoPauseOnOos,
      dailyBudgetInr: dto.dailyBudgetInr,
      ...(dto.webhookUrl?.trim() ? { webhookUrl: dto.webhookUrl.trim() } : {}),
      enabled: true,
      status: existing?.status ?? "ACTIVE",
      ...(existing?.lastReason ? { lastReason: existing.lastReason } : {}),
      ...(existing?.lastTriggeredAt ? { lastTriggeredAt: existing.lastTriggeredAt } : {}),
      totalSavedInr: existing?.totalSavedInr ?? 0,
      createdAt: existing?.createdAt ?? now,
    };

    await this.db.upsertOne(
      "adGuardrailRules",
      {
        organizationId: orgId,
        platform: dto.platform,
        internalSku: code,
        campaignName: dto.campaignName.trim(),
      },
      record,
    );

    const refreshed = await this.getAdGuardrails(user);
    return { ...refreshed, rule: record };
  }

  async deleteAdGuardrail(user: User, id: string) {
    const deleted = await this.db.deleteMany("adGuardrailRules", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (deleted === 0) throw new NotFoundException("Ad guardrail rule not found.");
    return { ok: true, deletedId: id };
  }

  async evaluateAdGuardrails(user: User, dto: EvaluateAdGuardrailsDto) {
    const orgId = user.activeOrganizationId;
    const [rules, darkStores, payouts] = await Promise.all([
      this.db.findMany("adGuardrailRules", { organizationId: orgId }),
      this.db.findMany("darkStoreStocks", { organizationId: orgId }),
      this.db.findMany("payoutRecords", { organizationId: orgId }),
    ]);

    const now = new Date().toISOString();
    if(dto.liveExecute)throw new BadRequestException("Request confirmed provider actions in Market intelligence")
    let pauseRecommendations = 0;
    let clearedRecommendations = 0;
    const actions: AdExecutionLogRecord[] = [];

    for (const rule of rules) {
      if (!rule.enabled) continue;

      const matchingStores = darkStores.filter(
        (d) =>
          Date.now()-Date.parse(d.lastSyncedAt)<=86400000&&d.platform === rule.platform &&
          d.internalSku.toUpperCase() === rule.internalSku.toUpperCase(),
      );
      const oosStore = matchingStores.find((d) => d.onHandUnits <= 0);
      const lowDohStore = matchingStores.find((d) => {
        const doh = d.dailyRunRate > 0 ? d.onHandUnits / d.dailyRunRate : 999;
        return doh < rule.minDohThreshold;
      });

      const skuPayouts = payouts.filter(
        (p) =>
          p.platform === rule.platform &&
          p.internalSku.toUpperCase() === rule.internalSku.toUpperCase(),
      );
      const grossSales = skuPayouts.reduce((s, p) => s + p.grossSalesInr, 0);
      const adSpend = skuPayouts.reduce((s, p) => s + p.adSpendInr, 0);
      const actualAcosPct = grossSales > 0 ? (adSpend / grossSales) * 100 : 0;

      let pauseReason: string | null = null;
      if (rule.autoPauseOnOos && oosStore) {
        pauseReason = `OOS detected at ${oosStore.city} (${oosStore.darkStoreCode}) — review empty-shelf ad spend`;
      } else if (lowDohStore) {
        const doh =
          lowDohStore.dailyRunRate > 0
            ? (lowDohStore.onHandUnits / lowDohStore.dailyRunRate).toFixed(1)
            : "0.0";
        pauseReason = `Low DOH (${doh}d < ${rule.minDohThreshold}d threshold) at ${lowDohStore.darkStoreCode}`;
      } else if (actualAcosPct > rule.maxAcosPct) {
        pauseReason = `ACOS ${actualAcosPct.toFixed(1)}% exceeded ${rule.maxAcosPct}% guardrail`;
      }

      if (pauseReason) {
        const driver="BULK_SHEET_READY" as const
        await this.db.updateOne(
          "adGuardrailRules",
          { id: rule.id, organizationId: orgId },
          {
            status: "PAUSE_RECOMMENDED",
            lastReason: pauseReason,
            lastTriggeredAt: now,
            totalSavedInr: 0,
          },
        );

        const log: AdExecutionLogRecord = {
          id: `adx_${randomToken(6)}`,
          organizationId: orgId,
          ruleId: rule.id,
          platform: rule.platform,
          internalSku: rule.internalSku,
          campaignName: rule.campaignName,
          action: "PAUSE",
          reason: pauseReason,
          estimatedDailySavingsInr: rule.dailyBudgetInr,
          driver,
          createdAt: now,
        };
        await this.db.insertOne("adExecutionLogs", log, { prepend: true });
        actions.push(log);
        pauseRecommendations++;
      } else if (rule.status !== "ACTIVE") {
        await this.db.updateOne(
          "adGuardrailRules",
          { id: rule.id, organizationId: orgId },
          {
            status: "ACTIVE",
            lastReason: "Recommendation cleared",
            lastTriggeredAt: now,
          },
        );
        const log: AdExecutionLogRecord = {
          id: `adx_${randomToken(6)}`,
          organizationId: orgId,
          ruleId: rule.id,
          platform: rule.platform,
          internalSku: rule.internalSku,
          campaignName: rule.campaignName,
          action: "RESUME",
          reason: "Dark-store DOH & ACOS restored inside guardrail",
          estimatedDailySavingsInr: 0,
          driver: "BULK_SHEET_READY",
          createdAt: now,
        };
        await this.db.insertOne("adExecutionLogs", log, { prepend: true });
        actions.push(log);
        clearedRecommendations++;
      }
    }

    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "AD_GUARDRAIL_EVALUATED",
      resourceType: "ad_guardrail",
      details: {
        evaluatedCount: rules.length,
        pauseRecommendations,
        clearedRecommendations,
      },
    });

    const refreshed = await this.getAdGuardrails(user);
    return {
      ...refreshed,
      evaluatedCount: rules.length,
      pausedCount:0,resumedCount:0,pauseRecommendations,clearedRecommendations,
      actions,
    };
  }

  async buildAdPauseSheetCsv(user: User) {
    const data = await this.getAdGuardrails(user);
    const headers = [
      "Platform",
      "Campaign Name",
      "Internal SKU",
      "Recommended Action",
      "Status",
      "Reason",
      "Daily Budget (INR)",
      "Budget at risk (INR)",
    ];
    const rows = data.rules.map((r) => [
      r.platform,
      r.campaignName,
      r.internalSku,
      r.status === "PAUSE_RECOMMENDED" ? "PAUSE" : "KEEP_ACTIVE",
      r.status,
      r.lastReason ?? "Within guardrail",
      String(r.dailyBudgetInr),
      String(r.status === "PAUSE_RECOMMENDED" ? r.dailyBudgetInr : 0),
    ]);
    const csv = [headers, ...rows]
      .map((line) => line.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(","))
      .join("\n");
    return {
      fileName: `PulseShelf_Ad_Pause_Action_Sheet_${new Date().toISOString().slice(0, 10)}.csv`,
      csv,
    };
  }
}

import { drawPulseShelfLogo } from "../../common/brand/logo";
import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  Param,
  UseGuards,
  ConflictException,
  Res,
} from "@nestjs/common";
import { randomUUID } from "crypto";
import type { Response } from "express";
import PDFDocument from "pdfkit";
import { ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import type { User } from "../../database/database.types";
import { DatabaseService } from "../../database/database.service";
import { check, today } from "../tax/finance";
import { report, command, validate, month, scenarios, simulate, type MarginEvent } from "./margins";
const revision = z.number().int().nonnegative();
const write = z.object({ revision, financeRevision: revision, command }).strict();
@ApiTags("Margins")
@ApiAuthSecurity()
@Controller("margins")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class MarginsController {
  constructor(private readonly db: DatabaseService) {}
  private async context(u: User) {
    const filter = { organizationId: u.activeOrganizationId },
      org = await this.db.findOne("organizations", { id: filter.organizationId });
    check(org && org.workspaceMode !== "SANDBOX", "Profit intelligence requires a live workspace");
    const history = await this.db.findMany("marginEvents", filter, { sort: { sequence: 1 } });
    const books = await this.db.findMany("financeEvents", filter, { sort: { sequence: 1 } });
    check(
      history.every((e, i) => e.sequence === i + 1) && books.every((e, i) => e.sequence === i + 1),
      "Incomplete journal sequence",
    );
    return { history, books };
  }
  @Get()
  @ApiOperation({ summary: "Get reproducible monthly CM1/CM2/CM3 contribution P&L report with calculation fingerprint" })
  @ApiQuery({ name: "month", required: false, description: "Month in YYYY-MM format", example: "2026-10" })
  @ApiOkResponse({ description: "Monthly management P&L report." })
  async read(@CurrentUser() u: User, @Query("month") m = today().slice(0, 7)) {
    check(month.safeParse(m).success, "Use a YYYY-MM month");
    const { history, books } = await this.context(u);
    return report(books, history, m);
  }
  @Post()
  @ApiOperation({ summary: "Append optimistic-locked margin event (split/rate/expense/fee/budget/void/review)" })
  @ApiZodBody(write)
  @ApiOkResponse({ description: "Margin event appended." })
  @ApiValidationError()
  async post(@CurrentUser() u: User, @Body() raw: unknown) {
    const data = write.safeParse(raw);
    if (!data.success)
      check(
        false,
        "Check " + data.error.issues[0].path.join(".") + " · " + data.error.issues[0].message,
      );
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(u.activeOrganizationId);
      const { history, books } = await this.context(u);
      if (data.data.revision !== history.length || data.data.financeRevision !== books.length)
        throw new ConflictException("Inputs changed. Reload before posting.");
      const payload = data.data.command;
      validate(payload, history, books, u.id);
      const event: MarginEvent = {
        organizationId: u.activeOrganizationId,
        id: randomUUID(),
        sequence: history.length + 1,
        financeRevision: books.length,
        authorId: u.id,
        actor: u.email,
        createdAt: new Date().toISOString(),
        payload,
      };
      await this.db.insertOne("marginEvents", event);
      return event;
    });
  }
  @Get("reviews/:id")
  @ApiOperation({ summary: "Reproduce historical board report snapshot by review event ID" })
  @ApiParam({ name: "id", description: "Review margin event ID" })
  @ApiOkResponse({ description: "Reproduced monthly management report." })
  async reviewed(@CurrentUser() u: User, @Param("id") id: string) {
    const { books, history } = await this.context(u);
    const review = history.find((e) => e.id === id);
    check(review && review.payload.kind === "review", "Unknown sign-off");
    const result = report(
      books.slice(0, review.financeRevision),
      history.slice(0, review.sequence),
      review.payload.month,
    );
    check(result.review?.id === id, "Review could not be reproduced");
    return result;
  }
  @Post("scenarios")
  @ApiOperation({ summary: "Model base/best/worst unit-economics scenarios" })
  @ApiZodBody(scenarios)
  @ApiOkResponse({ description: "Simulated base/best/worst outputs." })
  @ApiValidationError()
  model(@Body() raw: unknown) {
    const data = scenarios.safeParse(raw);
    if (!data.success)
      check(
        false,
        "Check " +
          data.error.issues[0].path.join(".") +
          " · positive units, decimal INR and percentages from 0 to 100 required",
      );
    return Object.fromEntries(Object.entries(data.data).map(([name, s]) => [name, simulate(s)]));
  }
  @Get("board.pdf")
  @ApiOperation({ summary: "Download reproducible landscape monthly management board PDF" })
  @ApiQuery({ name: "month", required: true, description: "Month in YYYY-MM format", example: "2026-10" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "Landscape PDF report." })
  async pdf(@CurrentUser() u: User, @Query("month") m: string, @Res() res: Response) {
    const d = await this.read(u, m);
    check(d.total, "Complete the month's source data before exporting");
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 40 });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", 'attachment; filename="management-' + d.month + '.pdf"');
    doc.pipe(res);
    const fmt = (v: number | null | undefined) =>
      v == null
        ? "-"
        : (v / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    function heading(title: string) {
      doc.rect(0, 0, 842, 100).fill("#103b37");
      drawPulseShelfLogo(doc, 42, 17, 88);
      doc
        .fillColor("#bdebdc")
        .fontSize(11)
        .text(
          "MONTHLY MANAGEMENT    /    " +
            d.month +
            "    /    INR    /    " +
            (d.review ? "REVIEWED" : "DRAFT"),
          140,
          25,
        );
      doc.font("Helvetica-Bold").fontSize(23).fillColor("white").text(title, 42, 48);
      doc
        .font("Helvetica")
        .fillColor("#475569")
        .fontSize(9)
        .text(
          "Finance revision " +
            d.financeRevision +
            "    /    Cost revision " +
            d.revision +
            "    /    " +
            d.digest,
          42,
          534,
        );
    }
    function row(y: number, values: string[], header = false) {
      doc.rect(42, y, 752, 25).fill(header ? "#cdeae2" : "#f1f5f9");
      values.forEach((v, i) =>
        doc
          .font(header ? "Helvetica-Bold" : "Helvetica")
          .fillColor("#163d39")
          .fontSize(11)
          .text(v, 52 + i * 187, y + 7, {
            width: 170,
            lineBreak: false,
            ellipsis: true,
            align: i ? "right" : "left",
          }),
      );
    }
    heading("Contribution and plan");
    doc.fontSize(13).text(d.summary, 42, 119, { width: 740 });
    row(165, ["Stage", "Actual", "Budget", "Variance"], true);
    (["revenue", "realization", "gross", "cm1", "cm2", "cm3", "contribution"] as const).forEach(
      (k, i) =>
        row(194 + 30 * i, [
          k,
          fmt(d.total![k]),
          fmt(d.budget?.[k]),
          fmt(d.budget ? d.total![k] - d.budget[k] : null),
        ]),
    );
    doc
      .fontSize(11)
      .text(
        "Management basis excluding GST. Review the linked source register before relying on draft results.",
        42,
        460,
      );
    doc.addPage();
    heading("Cost drivers");
    row(120, ["Expense", "Actual", "Budget", "Profit impact"], true);
    d.costs.forEach((k, i) =>
      row(150 + i * 30, [
        k,
        fmt(d.total![k]),
        fmt(d.budget?.[k]),
        fmt(d.budget ? d.budget[k] - d.total![k] : null),
      ]),
    );
    doc.addPage();
    heading("Marketplace performance and six-month trend");
    row(115, ["Lowest contributions", "Revenue", "Gross margin", "Contribution"], true);
    d.groups.platform
      ?.slice(0, 6)
      .forEach((x, i) =>
        row(142 + 27 * i, [x.label, fmt(x.revenue), fmt(x.gross), fmt(x.contribution)]),
      );
    row(312, ["Month", "Revenue", "Contribution", "Plan"], true);
    d.trends
      .filter((x) => x.month <= d.month)
      .slice(-6)
      .forEach((x, i) =>
        row(339 + 27 * i, [
          x.month,
          fmt(x.total?.revenue),
          fmt(x.total?.contribution),
          fmt(x.budget?.contribution),
        ]),
      );
    doc.end();
  }
}

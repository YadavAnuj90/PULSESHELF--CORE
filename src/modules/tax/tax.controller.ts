import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import {
  type UnlockTaxPeriodDto,
  UnlockTaxPeriodSchema,
  type UpsertStatutoryFilingsDto,
  UpsertStatutoryFilingsSchema,
} from "./dto/tax.dto";
import { TaxService } from "./tax.service";

@ApiTags("Tax & Statutory")
@ApiAuthSecurity()
@Controller("tax")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class TaxController {
  constructor(private readonly taxService: TaxService) {}

  @Get("reconcile")
  @ApiOperation({ summary: "Reconcile books vs. GSTR-2B (18% ITC), GSTR-8 (Sec 52 TCS), and Form 26AS (194-O TDS) in integer paise" })
  @ApiOkResponse({ description: "Match statuses including TAX_HEAD_MISMATCH, ROUNDING_TOLERANCE, and DUPLICATE_ITC_BLOCKED." })
  reconcile(@CurrentUser() user: User) {
    return this.taxService.reconcile(user);
  }

  @Post("filings")
  @ApiOperation({ summary: "Upload GSTR-2B, GSTR-8, or Form 26AS portal rows (GSTIN & period-lock validated)" })
  @ApiZodBody(UpsertStatutoryFilingsSchema)
  @ApiOkResponse({ description: "Filings saved or rejected with 409 Conflict if period locked." })
  @ApiValidationError()
  upsertFilings(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(UpsertStatutoryFilingsSchema))
    dto: UpsertStatutoryFilingsDto
  ) {
    return this.taxService.upsertFilings(user, dto);
  }

  @Delete("filings/:id")
  @ApiOperation({ summary: "Delete a statutory filing row (blocked with 409 if tax period is locked)" })
  @ApiParam({ name: "id", description: "Filing ID" })
  @ApiOkResponse({ description: "Filing removed." })
  deleteFiling(@CurrentUser() user: User, @Param("id") id: string) {
    return this.taxService.deleteFiling(user, id);
  }

  @Get("periods")
  @ApiOperation({ summary: "List statutory tax periods and LOCKED / OPEN audit states" })
  @ApiOkResponse({ description: "Tax period lock states." })
  listPeriods(@CurrentUser() user: User) {
    return this.taxService.listTaxPeriods(user);
  }

  @Post("periods/:taxPeriod/lock")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Lock a YYYY-MM tax period against mutations (Founder / CA only)" })
  @ApiParam({ name: "taxPeriod", description: "Tax period in YYYY-MM format", example: "2026-10" })
  @ApiOkResponse({ description: "Period locked and logged to AuditLog." })
  lockPeriod(
    @CurrentUser() user: User,
    @Param("taxPeriod") taxPeriod: string
  ) {
    return this.taxService.lockTaxPeriod(user, taxPeriod);
  }

  @Post("periods/:taxPeriod/unlock")
  @HttpCode(HttpStatus.OK)
  @Roles("founder")
  @ApiOperation({ summary: "Unlock a LOCKED tax period with mandatory audit reason (Founder only)" })
  @ApiParam({ name: "taxPeriod", description: "Tax period in YYYY-MM format", example: "2026-10" })
  @ApiZodBody(UnlockTaxPeriodSchema)
  @ApiOkResponse({ description: "Period unlocked and logged." })
  @ApiValidationError()
  unlockPeriod(
    @CurrentUser() user: User,
    @Param("taxPeriod") taxPeriod: string,
    @Body(new ZodValidationPipe(UnlockTaxPeriodSchema)) dto: UnlockTaxPeriodDto
  ) {
    return this.taxService.unlockTaxPeriod(user, taxPeriod, dto.reason);
  }

  @Get("export/working-paper")
  @ApiOperation({ summary: "Download formula-safe CA statutory working paper CSV" })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async exportWorkingPaper(@CurrentUser() user: User, @Res() res: Response) {
    const { fileName, csv } = await this.taxService.exportWorkingPaperCsv(user);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Get("export/audit-workbook.xlsx")
  @ApiOperation({ summary: "Download 5-sheet Excel CA Audit Workbook (formula-injection protected)" })
  @ApiProduces("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
  @ApiOkResponse({ description: "XLSX workbook stream." })
  async exportAuditWorkbookXlsx(@CurrentUser() user: User, @Res() res: Response) {
    const { fileName, buffer } = await this.taxService.exportAuditWorkbookXlsx(
      user
    );
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }
}

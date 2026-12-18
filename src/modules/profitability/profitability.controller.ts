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
  type CreatePromoEventDto,
  CreatePromoEventSchema,
  type EvaluateAdGuardrailsDto,
  EvaluateAdGuardrailsSchema,
  type UpsertAdGuardrailDto,
  UpsertAdGuardrailSchema,
  type WhatIfSimulateDto,
  WhatIfSimulateSchema,
} from "./dto/profitability.dto";
import { ProfitabilityService } from "./profitability.service";

@ApiTags("Profitability")
@ApiAuthSecurity()
@Controller("profitability")
@UseGuards(JwtAuthGuard, RolesGuard)
export class ProfitabilityController {
  constructor(private readonly profitabilityService: ProfitabilityService) {}

  @Get()
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Compute True SKU P&L waterfall (COGS and Net Contribution stripped for ops/agency_buyer)" })
  @ApiOkResponse({ description: "SKU contribution waterfall and blended ACOS." })
  getPnl(@CurrentUser() user: User) {
    return this.profitabilityService.getSkuPnl(user);
  }

  @Post("what-if")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Simulate price, GST slab, commission, ACOS, and leakage impact on unit contribution" })
  @ApiZodBody(WhatIfSimulateSchema)
  @ApiOkResponse({ description: "Projected unit economics and breakeven ACOS." })
  @ApiValidationError()
  simulateWhatIf(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(WhatIfSimulateSchema)) dto: WhatIfSimulateDto
  ) {
    return this.profitabilityService.simulateWhatIf(user, dto);
  }

  @Get("promos")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List marketplace festival promo co-op events and ROI attribution" })
  @ApiOkResponse({ description: "Promo events list." })
  listPromos(@CurrentUser() user: User) {
    return this.profitabilityService.getPromoEvents(user);
  }

  @Post("promos")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Create marketplace promo co-op ROI event" })
  @ApiZodBody(CreatePromoEventSchema)
  @ApiOkResponse({ description: "Promo event recorded." })
  @ApiValidationError()
  createPromo(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(CreatePromoEventSchema)) dto: CreatePromoEventDto
  ) {
    return this.profitabilityService.createPromoEvent(user, dto);
  }

  @Delete("promos/:id")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Delete promo event" })
  @ApiParam({ name: "id", description: "Promo event ID" })
  @ApiOkResponse({ description: "Promo event deleted." })
  deletePromo(@CurrentUser() user: User, @Param("id") id: string) {
    return this.profitabilityService.deletePromoEvent(user, id);
  }

  @Get("ad-guardrails")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List dark-store DOH and ACOS ad-pause guardrails" })
  @ApiOkResponse({ description: "Configured ad guardrails." })
  getAdGuardrails(@CurrentUser() user: User) {
    return this.profitabilityService.getAdGuardrails(user);
  }

  @Post("ad-guardrails")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Create or update SKU campaign ad-pause guardrail" })
  @ApiZodBody(UpsertAdGuardrailSchema)
  @ApiOkResponse({ description: "Ad guardrail saved." })
  @ApiValidationError()
  upsertAdGuardrail(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(UpsertAdGuardrailSchema)) dto: UpsertAdGuardrailDto
  ) {
    return this.profitabilityService.upsertAdGuardrail(user, dto);
  }

  @Delete("ad-guardrails/:id")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Delete ad-pause guardrail" })
  @ApiParam({ name: "id", description: "Ad guardrail ID" })
  @ApiOkResponse({ description: "Ad guardrail deleted." })
  deleteAdGuardrail(@CurrentUser() user: User, @Param("id") id: string) {
    return this.profitabilityService.deleteAdGuardrail(user, id);
  }

  @Post("ad-guardrails/evaluate")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Evaluate OOS/low-DOH dark stores against ad guardrails and optionally fire pause webhooks" })
  @ApiZodBody(EvaluateAdGuardrailsSchema)
  @ApiOkResponse({ description: "Triggered pause alerts and saved daily ad waste." })
  @ApiValidationError()
  evaluateAdGuardrails(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(EvaluateAdGuardrailsSchema))
    dto: EvaluateAdGuardrailsDto
  ) {
    return this.profitabilityService.evaluateAdGuardrails(user, dto);
  }

  @Get("ad-guardrails/pause-sheet.csv")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Download campaign ad-pause sheet CSV" })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async downloadAdPauseSheet(@CurrentUser() user: User, @Res() res: Response) {
    const { fileName, csv } =
      await this.profitabilityService.buildAdPauseSheetCsv(user);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Get("board-pdf")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Download CFO Board P&L PDF report (Founder / CA only)" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "PDF board report." })
  async downloadBoardPdf(@CurrentUser() user: User, @Res() res: Response) {
    const { fileName, buffer } =
      await this.profitabilityService.buildBoardPnlPdf(user);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }
}

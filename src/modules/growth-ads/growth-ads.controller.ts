import { BudgetCommandSchema, type BudgetCommand } from "./ad-budget";
import type { AdFilters } from "./ad-insights";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import {
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiQuery,
  ApiTags,
} from "@nestjs/swagger";
import type { Response } from "express";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import {
  ApiAuthSecurity,
  ApiValidationError,
  ApiZodBody,
} from "../../common/swagger/zod-openapi.util";
import { MAX_INGESTION_FILE_BYTES } from "../../common/utils/file-validation.util";
import type { GrowthAdPlatform, User } from "../../database/database.types";
import {
  type AdActionDecisionDto,
  AdActionDecisionSchema,
  type AdDemoSeedDto,
  AdDemoSeedSchema,
  GROWTH_AD_PLATFORMS,
  type InboundAdEmailFeedDto,
  InboundAdEmailFeedSchema,
  type ManagedAdsConfigUpsertDto,
  ManagedAdsConfigUpsertSchema,
} from "./dto/growth-ads.dto";
import { GrowthAdsService } from "./growth-ads.service";
import { normalizeAdPlatform } from "./parsers/growth-ad-report.parser";

@ApiTags("Growth Ads & ROAS Optimizer")
@ApiAuthSecurity()
@Controller("growth/ads")
@UseGuards(JwtAuthGuard, RolesGuard)
export class GrowthAdsController {
  constructor(private readonly ads: GrowthAdsService) {}

  @Post("budget")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Propose, approve, record or measure a budget-neutral transfer" })
  @ApiZodBody(BudgetCommandSchema)
  @ApiOkResponse({ description: "Budget plan ID and revision." })
  @ApiValidationError()
  budget(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(BudgetCommandSchema)) dto: BudgetCommand,
  ) {
    return this.ads.budgetDecision(user, dto);
  }

  @Get("performance.csv")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Export filtered performance and stock risk by target" })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "Filtered ad targets in rupees." })
  async performance(@CurrentUser() user: User, @Res() res: Response, @Query() filters: AdFilters) {
    const csv = await this.ads.performanceCsv(user, filters);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="PulseShelf_Ad_Targets.csv"');
    res.send(csv);
  }

  @Get()
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary:
      "Load Unified Ad ROAS Command Center KPIs, 4-platform channel mix, Rule-based Action Queue, and Keyword/SKU ROAS table",
  })
  @ApiQuery({ name: "platform", required: false, enum: GROWTH_AD_PLATFORMS })
  @ApiQuery({ name: "campaign", required: false })
  @ApiQuery({ name: "group", required: false })
  @ApiQuery({ name: "keyword", required: false })
  @ApiQuery({ name: "city", required: false })
  @ApiQuery({ name: "sku", required: false })
  @ApiQuery({ name: "dateFrom", required: false })
  @ApiQuery({ name: "dateTo", required: false })
  @ApiOkResponse({ description: "COGS-safe Ad ROAS Command Center payload in integer paise." })
  getDashboard(
    @CurrentUser() user: User,
    @Query("platform") platform?: string,
    @Query("campaign") campaign?: string,
    @Query("group") group?: string,
    @Query("keyword") keyword?: string,
    @Query("city") city?: string,
    @Query("sku") sku?: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
  ) {
    return this.ads.getCommandCenterDashboard(user, {
      platform,
      city,
      sku,
      dateFrom,
      dateTo,
      campaign,
      group,
      keyword,
    });
  }

  @Post("ingest/upload")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: MAX_INGESTION_FILE_BYTES },
    }),
  )
  @ApiConsumes("multipart/form-data")
  @ApiOperation({
    summary:
      "Upload Blinkit Brand Ads, Zepto Ads, Swiggy Instamart Ads, or BigBasket Ads CSV/XLSX report with SHA-256 idempotency",
  })
  @ApiBody({
    schema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", format: "binary" },
        defaultPlatform: {
          type: "string",
          enum: [...GROWTH_AD_PLATFORMS],
          description: "Optional platform hint when CSV omits a platform column",
        },
      },
    },
  })
  @ApiOkResponse({
    description: "Normalized ad report ingestion summary with deduplication counts.",
  })
  async uploadAdReport(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body("defaultPlatform") defaultPlatformRaw?: string,
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException("Attach a CSV or XLSX ad report under field 'file'.");
    }
    const defaultPlatform: GrowthAdPlatform | undefined = defaultPlatformRaw?.trim()
      ? normalizeAdPlatform(defaultPlatformRaw)
      : undefined;
    return this.ads.ingestAdReportUpload(
      user,
      file.originalname || "ad-report.csv",
      file.buffer,
      defaultPlatform,
    );
  }

  @Post("ingest/email-feed")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Ingest quick-commerce ad campaign report from inbound @ingest / OAuth email attachment",
  })
  @ApiZodBody(InboundAdEmailFeedSchema)
  @ApiOkResponse({ description: "Inbound email ad report normalized and deduplicated." })
  @ApiValidationError()
  ingestEmailFeed(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(InboundAdEmailFeedSchema)) dto: InboundAdEmailFeedDto,
  ) {
    return this.ads.ingestAdEmailFeed(user, dto);
  }

  @Post("ingest/demo-seed")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Seed deterministic 14-day ad performance data across Blinkit, Zepto, Instamart, and BigBasket",
  })
  @ApiZodBody(AdDemoSeedSchema)
  @ApiOkResponse({ description: "Deterministic 4-platform demo ad dataset loaded idempotently." })
  @ApiValidationError()
  seedDemo(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(AdDemoSeedSchema)) dto: AdDemoSeedDto,
  ) {
    return this.ads.seedAdDemo(user, dto);
  }

  @Post("optimize")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Re-evaluate ad ROAS recommendations across OOS bleed, breakeven ACOS, shelf rank, and cannibalization rules",
  })
  @ApiOkResponse({ description: "Updated explainable ad action recommendations." })
  recomputeOptimizer(@CurrentUser() user: User) {
    return this.ads.recomputeActionQueue(user);
  }

  @Post("actions/:id/decision")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Approve, mark applied, or dismiss an ad ROAS action card with human audit attribution",
  })
  @ApiParam({ name: "id", description: "Ad optimization action ID" })
  @ApiZodBody(AdActionDecisionSchema)
  @ApiOkResponse({ description: "Updated action card and platform console execution checklist." })
  @ApiValidationError()
  decideAction(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(AdActionDecisionSchema)) dto: AdActionDecisionDto,
  ) {
    return this.ads.decideAction(user, id, dto);
  }

  @Get("actions/export")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary:
      "Export 1-click Ad Console Action Sheet (CSV) formatted for Blinkit, Zepto, Instamart, and BigBasket ad portals",
  })
  @ApiQuery({ name: "platform", required: false, enum: GROWTH_AD_PLATFORMS })
  @ApiQuery({ name: "status", required: false, enum: ["OPEN", "APPROVED", "APPLIED", "DISMISSED"] })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "Formula-injection-safe Ad Console Action Sheet CSV." })
  async exportActionSheet(
    @CurrentUser() user: User,
    @Res() res: Response,
    @Query("platform") platform?: string,
    @Query("status") status?: string,
    @Query() filters?: AdFilters,
  ) {
    const { fileName, csv } = await this.ads.exportActionSheetCsv(user, {
      ...filters,
      platform,
      status,
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Get("managed-config")
  @Roles("founder", "ca", "agency")
  @ApiOperation({
    summary: "Read optional 5-10% Managed Ad-Spend workspace configuration",
  })
  @ApiOkResponse({ description: "Managed ad-spend configuration." })
  getManagedConfig(@CurrentUser() user: User) {
    return this.ads.getManagedConfig(user);
  }

  @Put("managed-config")
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Configure optional 5-10% Managed Ad-Spend fee tier, monthly ad budget, target ROAS, and account manager",
  })
  @ApiZodBody(ManagedAdsConfigUpsertSchema)
  @ApiOkResponse({ description: "Updated managed ad-spend configuration." })
  @ApiValidationError()
  updateManagedConfig(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(ManagedAdsConfigUpsertSchema)) dto: ManagedAdsConfigUpsertDto,
  ) {
    return this.ads.updateManagedConfig(user, dto);
  }

  @Get("managed-summary")
  @Roles("founder", "ca", "agency")
  @ApiOperation({
    summary:
      "Compute monthly Managed Ad-Spend Summary (Authorized Spend, Blended ROAS, Attributed Sales, Management Fee)",
  })
  @ApiQuery({ name: "month", required: false, description: "Target month in YYYY-MM format" })
  @ApiOkResponse({
    description: "Monthly managed ad-spend performance and fee calculation in integer paise.",
  })
  getManagedSummary(@CurrentUser() user: User, @Query("month") month?: string) {
    return this.ads.getManagedMonthlySummary(user, month);
  }

  @Get("managed-report.csv")
  @Roles("founder", "ca", "agency")
  @ApiOperation({
    summary: "Download monthly Managed Ad-Spend client performance report as formula-safe CSV",
  })
  @ApiQuery({ name: "month", required: false, description: "Target month in YYYY-MM format" })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "Monthly client performance CSV stream." })
  async downloadManagedCsv(
    @CurrentUser() user: User,
    @Res() res: Response,
    @Query("month") month?: string,
  ) {
    const { fileName, csv } = await this.ads.exportManagedClientCsv(user, month);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Get("managed-report.pdf")
  @Roles("founder", "ca", "agency")
  @ApiOperation({
    summary: "Download monthly Managed Ad-Spend executive client performance statement as PDF",
  })
  @ApiQuery({ name: "month", required: false, description: "Target month in YYYY-MM format" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "Monthly client performance PDF statement." })
  async downloadManagedPdf(
    @CurrentUser() user: User,
    @Res() res: Response,
    @Query("month") month?: string,
  ) {
    const { fileName, buffer } = await this.ads.exportManagedClientPdf(user, month);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }
}

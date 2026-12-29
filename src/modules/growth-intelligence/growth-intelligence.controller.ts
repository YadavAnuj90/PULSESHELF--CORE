import { commandSchema, type Command, type Query as DeskQuery } from "./command";
import { PriceCommandSchema, type PriceCommand } from "./price-decisions";
import { ShelfCommandSchema, type ShelfCommand } from "./shelf-actions";
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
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
import type { User } from "../../database/database.types";
import {
  type DemoSeedDto,
  DemoSeedSchema,
  type InboundEmailFeedDto,
  InboundEmailFeedSchema,
  type KeywordWatchlistUpsertDto,
  KeywordWatchlistUpsertSchema,
  type PartnerFeedSyncDto,
  PartnerFeedSyncSchema,
} from "./dto/growth-intelligence.dto";
import { GrowthIntelligenceService } from "./growth-intelligence.service";

@ApiTags("Growth Intelligence")
@ApiAuthSecurity()
@Controller("growth")
@UseGuards(JwtAuthGuard, RolesGuard)
export class GrowthIntelligenceController {
  constructor(private readonly growth: GrowthIntelligenceService) {}

  @Get("command")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Growth dashboard and daily action history" })
  command(@CurrentUser() user: User, @Query() query: DeskQuery) {
    return this.growth.desk(user, query);
  }

  @Get("search")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Find accessible SKUs, orders and locations" })
  search(@CurrentUser() user: User, @Query("q") q: string) {
    return this.growth.search(user, q);
  }

  @Post("command")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Update brand setup, personal views or daily tasks" })
  @ApiZodBody(commandSchema)
  saveCommand(@CurrentUser() user: User, @Body(new ZodValidationPipe(commandSchema)) cmd: Command) {
    return this.growth.saveDesk(user, cmd);
  }

  @Get("overview")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary: "Growth priorities, coverage and report freshness for the active brand",
  })
  overview(@CurrentUser() user: User) {
    return this.growth.overview(user);
  }

  @Get("keywords")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary: "List tracked hero keywords, target cities/PINs, and named competitors",
  })
  @ApiOkResponse({ description: "Tracked keyword watchlist records." })
  listKeywords(@CurrentUser() user: User) {
    return this.growth.listKeywords(user);
  }

  @Post("keywords")
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Create or update a hero keyword watchlist entry with city/PIN targets and Fold-1 rules",
  })
  @ApiZodBody(KeywordWatchlistUpsertSchema)
  @ApiOkResponse({ description: "Upserted keyword watchlist record." })
  @ApiValidationError()
  upsertKeyword(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(KeywordWatchlistUpsertSchema)) dto: KeywordWatchlistUpsertDto,
  ) {
    return this.growth.upsertKeyword(user, dto);
  }

  @Delete("keywords/:id")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Delete a tracked keyword from the growth watchlist" })
  @ApiParam({ name: "id", description: "Keyword watchlist ID" })
  @ApiOkResponse({ description: "Deleted confirmation." })
  deleteKeyword(@CurrentUser() user: User, @Param("id") id: string) {
    return this.growth.deleteKeyword(user, id);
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
      "Upload authorized seller-portal CSV/XLSX export for Share of Shelf & Competitor Price ingestion",
  })
  @ApiBody({
    schema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", format: "binary" },
        ownBrandName: {
          type: "string",
          description: "Optional brand name override for own-SKU tagging",
        },
      },
    },
  })
  @ApiOkResponse({ description: "Ingestion counts with SHA-256 duplicate suppression stats." })
  async uploadExport(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body("ownBrandName") ownBrandName?: string,
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException("Attach a CSV or XLSX file under field 'file'.");
    }
    return this.growth.ingestPortalUpload(
      user,
      file.originalname || "growth.csv",
      file.buffer,
      ownBrandName,
    );
  }

  @Post("ingest/email-feed")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Ingest normalized growth observation attachment from inbound @ingest / OAuth email sync",
  })
  @ApiZodBody(InboundEmailFeedSchema)
  @ApiOkResponse({ description: "Inbound email attachment normalized and deduplicated." })
  @ApiValidationError()
  ingestEmailFeed(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(InboundEmailFeedSchema)) dto: InboundEmailFeedDto,
  ) {
    return this.growth.ingestEmailFeed(user, dto);
  }

  @Post("ingest/partner-feed")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Sync compliant licensed data-partner JSON feed for dark-store ranks and competitor prices",
  })
  @ApiZodBody(PartnerFeedSyncSchema)
  @ApiOkResponse({ description: "Partner observations normalized and deduplicated." })
  @ApiValidationError()
  ingestPartnerFeed(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(PartnerFeedSyncSchema)) dto: PartnerFeedSyncDto,
  ) {
    return this.growth.ingestPartnerFeed(user, dto);
  }

  @Post("ingest/demo-seed")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Load deterministic Niche Demo/Sandbox feed (snacks, beauty, supplements) across 5 platforms",
  })
  @ApiZodBody(DemoSeedSchema)
  @ApiOkResponse({ description: "Deterministic multi-day demo observations seeded idempotently." })
  @ApiValidationError()
  seedDemo(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(DemoSeedSchema)) dto: DemoSeedDto,
  ) {
    return this.growth.seedNicheDemo(user, dto);
  }

  @Post("search-rank/actions")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Assign, apply, measure or dismiss a search visibility action" })
  @ApiZodBody(ShelfCommandSchema)
  @ApiOkResponse({ description: "Saved action revision." })
  @ApiValidationError()
  changeShelfAction(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(ShelfCommandSchema)) cmd: ShelfCommand,
  ) {
    return this.growth.changeShelfAction(user, cmd);
  }

  @Get("search-rank")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary:
      "Compute Share of Shelf %, Organic vs. Sponsored rank trendline, 7d/14d/30d deltas, and Rank-Drop alerts",
  })
  @ApiQuery({ name: "platform", required: false })
  @ApiQuery({ name: "city", required: false })
  @ApiQuery({ name: "keyword", required: false })
  @ApiQuery({ name: "pin", required: false })
  @ApiQuery({ name: "category", required: false })
  @ApiOkResponse({ description: "Share of Shelf and Search Rank executive dashboard payload." })
  getSearchRank(
    @CurrentUser() user: User,
    @Query("platform") platform?: string,
    @Query("city") city?: string,
    @Query("keyword") keyword?: string,
    @Query("pin") pin?: string,
    @Query("category") category?: string,
  ) {
    return this.growth.getSearchRankDashboard(user, { platform, city, keyword, pin, category });
  }

  @Post("pricing/decisions")
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary: "Map competitor packs, save price rules, model margins or verify a price test",
  })
  @ApiZodBody(PriceCommandSchema)
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: "Pricing simulation or saved decision revision." })
  @ApiValidationError()
  priceDecision(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(PriceCommandSchema)) dto: PriceCommand,
  ) {
    return this.growth.priceCommand(user, dto);
  }

  @Get("pricing")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary:
      "Compute integer-paise competitor price parity, per-100g/ml unit parity, discount timeline, and undercut/dispersion alerts",
  })
  @ApiQuery({ name: "platform", required: false })
  @ApiQuery({ name: "city", required: false })
  @ApiQuery({ name: "sku", required: false })
  @ApiQuery({ name: "brand", required: false })
  @ApiQuery({ name: "pin", required: false })
  @ApiQuery({ name: "undercutPct", required: false })
  @ApiQuery({ name: "maxDiscountPct", required: false })
  @ApiQuery({ name: "dispersionPct", required: false })
  @ApiOkResponse({ description: "Competitor price & discount monitor payload in integer paise." })
  getPricing(
    @CurrentUser() user: User,
    @Query("platform") platform?: string,
    @Query("city") city?: string,
    @Query("sku") sku?: string,
    @Query("brand") brand?: string,
    @Query("pin") pin?: string,
    @Query("undercutPct") undercutPct?: string,
    @Query("maxDiscountPct") maxDiscountPct?: string,
    @Query("dispersionPct") dispersionPct?: string,
  ) {
    return this.growth.getPricingDashboard(user, {
      platform,
      city,
      sku,
      pin,
      brand,
      ...priceThresholds(undercutPct, maxDiscountPct, dispersionPct),
    });
  }

  @Get("export")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary: "Export Share-of-Shelf ranks or Competitor Price parity matrix as sanitized CSV",
  })
  @ApiQuery({ name: "type", required: false, enum: ["search-rank", "pricing"] })
  @ApiQuery({ name: "platform", required: false })
  @ApiQuery({ name: "city", required: false })
  @ApiQuery({ name: "keyword", required: false })
  @ApiQuery({ name: "pin", required: false })
  @ApiQuery({ name: "category", required: false })
  @ApiQuery({ name: "sku", required: false })
  @ApiQuery({ name: "brand", required: false })
  @ApiQuery({ name: "undercutPct", required: false })
  @ApiQuery({ name: "maxDiscountPct", required: false })
  @ApiQuery({ name: "dispersionPct", required: false })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "Formula-injection-safe CSV stream." })
  async exportCsv(
    @CurrentUser() user: User,
    @Res() res: Response,
    @Query("type") type?: string,
    @Query("platform") platform?: string,
    @Query("city") city?: string,
    @Query("keyword") keyword?: string,
    @Query("pin") pin?: string,
    @Query("category") category?: string,
    @Query("sku") sku?: string,
    @Query("brand") brand?: string,
    @Query("undercutPct") undercutPct?: string,
    @Query("maxDiscountPct") maxDiscountPct?: string,
    @Query("dispersionPct") dispersionPct?: string,
  ) {
    const resolved = type === "pricing" ? "pricing" : "search-rank";
    const { fileName, csv } = await this.growth.exportCsv(user, resolved, {
      platform,
      city,
      keyword,
      pin,
      category,
      sku,
      brand,
      ...priceThresholds(undercutPct, maxDiscountPct, dispersionPct),
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }
}

function priceThresholds(undercut?: string, cap?: string, spread?: string) {
  const parse = (raw: string | undefined, defaultValue: number) => {
    if (!raw) return defaultValue;
    if (typeof raw !== "string" || !/^\d{1,2}$/.test(raw) || Number(raw) < 1 || Number(raw) > 90)
      throw new BadRequestException("Pricing thresholds must be whole percentages from 1 to 90.");
    return Number(raw);
  };
  return {
    undercutThresholdPct: parse(undercut, 8),
    maxAuthorizedDiscountPct: parse(cap, 20),
    dispersionThresholdPct: parse(spread, 5),
  };
}

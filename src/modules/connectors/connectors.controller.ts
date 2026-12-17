import { AutomationService } from "./automation.service";
import { OAuthSchema, RunSchema, ScheduleSchema } from "./dto/connectors.dto";
import type { z } from "zod";
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from "@nestjs/swagger";
import {
  ApiAuthSecurity,
  ApiValidationError,
  ApiZodBody,
} from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import {
  type PushVouchersDto,
  PushVouchersSchema,
  type SyncInboxDto,
  SyncInboxSchema,
  type SyncOmsCatalogDto,
  SyncOmsCatalogSchema,
  type UpsertConnectorDto,
  UpsertConnectorSchema,
} from "./dto/connectors.dto";
import { ConnectorsService } from "./connectors.service";

@ApiTags("Connectors")
@ApiAuthSecurity()
@Controller("connectors")
@UseGuards(JwtAuthGuard, RolesGuard)
export class ConnectorsController {
  constructor(
    private automation: AutomationService,
    private readonly connectorsService: ConnectorsService,
  ) {}

  @Get()
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary: "List configured ERP, marketplace, and inbox OAuth connectors (secrets masked)",
  })
  @ApiOkResponse({ description: "Configured connectors." })
  list(@CurrentUser() user: User) {
    return this.connectorsService.list(user);
  }

  @Get("health")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Get connector circuit-breaker and last sync health diagnostics" })
  @ApiOkResponse({ description: "Connector health summary." })
  health(@CurrentUser() user: User) {
    return this.connectorsService.getDiagnostics(user);
  }

  @Post(":id/test")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Test connectivity and circuit-breaker status for a connector" })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiOkResponse({ description: "Connectivity check result." })
  testConnection(@CurrentUser() user: User, @Param("id") id: string) {
    return this.connectorsService.testConnection(user, id);
  }

  @Get("oauth/url")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Generate OAuth authorization URL for Gmail or Outlook inbox sync" })
  @ApiQuery({ name: "provider", required: false, enum: ["GMAIL_INBOX", "OUTLOOK_INBOX"] })
  @ApiOkResponse({ description: "Authorization redirect URL and signed state." })
  getOAuthUrl(@CurrentUser() user: User, @Query("provider") provider?: string) {
    const normalized: "GMAIL_INBOX" | "OUTLOOK_INBOX" =
      provider === "OUTLOOK_INBOX" ? "OUTLOOK_INBOX" : "GMAIL_INBOX";
    return this.connectorsService.getInboxOAuthUrl(user, normalized);
  }

  @Post("oauth/exchange")
  @HttpCode(200)
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Complete OAuth code exchange and vault encrypted refresh token" })
  @ApiZodBody(OAuthSchema)
  @ApiOkResponse({ description: "OAuth connection persisted." })
  @ApiValidationError()
  oauth(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(OAuthSchema)) dto: z.infer<typeof OAuthSchema>,
  ) {
    return this.connectorsService.completeOAuth(user, dto.state, dto.code);
  }
  @Post(":id/layout/:digest")
  @Roles("founder", "ca")
  @HttpCode(200)
  @ApiOperation({ summary: "Approve the reviewed column mapping for a held report" })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiParam({ name: "digest", description: "Pending report layout SHA-256" })
  approveLayout(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Param("digest") digest: string,
  ) {
    return this.automation.approveLayout(user, id, digest);
  }
  @Post(":id/run")
  @HttpCode(200)
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Trigger live connector sync run (single-flight OAuth token refresh)" })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiZodBody(RunSchema)
  @ApiOkResponse({ description: "Sync run summary." })
  @ApiValidationError()
  run(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(RunSchema)) dto: z.infer<typeof RunSchema>,
  ) {
    return this.automation.run(user, id, dto.days, false, dto.windowDays);
  }
  @Post(":id/schedule")
  @HttpCode(200)
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Configure periodic connector pull schedule" })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiZodBody(ScheduleSchema)
  @ApiOkResponse({ description: "Schedule saved." })
  @ApiValidationError()
  schedule(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ScheduleSchema)) dto: z.infer<typeof ScheduleSchema>,
  ) {
    return this.automation.schedule(user, id, dto);
  }
  @Post()
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Create or update encrypted ERP, inbox, or marketplace connector" })
  @ApiZodBody(UpsertConnectorSchema)
  @ApiOkResponse({ description: "Connector saved with keyVersion-1 AES-256-GCM encryption." })
  @ApiValidationError()
  upsert(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(UpsertConnectorSchema)) dto: UpsertConnectorDto,
  ) {
    return this.connectorsService.upsert(user, dto);
  }

  @Delete(":id")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Delete connector and vaulted OAuth credentials" })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiOkResponse({ description: "Connector removed." })
  remove(@CurrentUser() user: User, @Param("id") id: string) {
    return this.connectorsService.remove(user, id);
  }

  @Post(":id/verify/:logId")
  @HttpCode(200)
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Compare a posted voucher against the external accounting ledger" })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiParam({ name: "logId", description: "Posting receipt ID" })
  verifyReceipt(@CurrentUser() user: User, @Param("id") id: string, @Param("logId") logId: string) {
    return this.connectorsService.verifyReceipt(user, id, logId);
  }
  @Post(":id/push-vouchers")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({
    summary: "Push balanced settlement or recovery reversal journals to Zoho Books / TallyPrime",
  })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiZodBody(PushVouchersSchema)
  @ApiOkResponse({ description: "Voucher push summary." })
  @ApiValidationError()
  pushVouchers(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(PushVouchersSchema)) dto: PushVouchersDto,
  ) {
    return this.connectorsService.pushVouchers(user, id, dto);
  }

  @Post(":id/sync-catalog")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Sync OMS/ERP SKU catalog into PulseShelf SKU Master" })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiZodBody(SyncOmsCatalogSchema)
  @ApiOkResponse({ description: "Catalog sync counts." })
  @ApiValidationError()
  syncCatalog(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SyncOmsCatalogSchema)) dto: SyncOmsCatalogDto,
  ) {
    if (dto.livePull) return this.automation.run(user, id);
    return this.connectorsService.syncOmsCatalog(user, id, dto);
  }

  @Post(":id/sync-inbox")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary: "Pull or ingest PO/GRN/Debit Note attachments from Gmail/Outlook connector",
  })
  @ApiParam({ name: "id", description: "Connector ID" })
  @ApiZodBody(SyncInboxSchema)
  @ApiOkResponse({ description: "Inbox sync batch results." })
  @ApiValidationError()
  syncInbox(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SyncInboxSchema)) dto: SyncInboxDto,
  ) {
    if (dto.livePull) return this.automation.run(user, id, dto.days);
    return this.connectorsService.syncInbox(user, id, dto);
  }
}

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { ENV } from "../../config/env.config";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import {
  type CreateOrganizationDto,
  CreateOrganizationSchema,
  type PurgeWorkspaceDto,
  PurgeWorkspaceSchema,
  type SandboxActionDto,
  SandboxActionSchema,
  type SwitchWorkspaceDto,
  SwitchWorkspaceSchema,
  type UpdateWorkspaceSettingsDto,
  UpdateWorkspaceSettingsSchema,
} from "./dto/workspace.dto";
import { WorkspaceService } from "./workspace.service";

@ApiTags("Workspace")
@ApiAuthSecurity()
@Controller("workspace")
@UseGuards(JwtAuthGuard, RolesGuard)
export class WorkspaceController {
  constructor(private readonly workspaceService: WorkspaceService) {}

  private setSessionCookie(res: Response, token: string) {
    res.cookie(ENV.cookieName, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: ENV.nodeEnv === "production",
      maxAge: ENV.tokenTtlSeconds * 1000,
      path: "/",
    });
  }

  @Get("overview")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Workspace KPI overview, channel breakdown, onboarding progress, and SLA alerts" })
  @ApiQuery({ name: "from", required: false, description: "Filter start date (YYYY-MM-DD)" })
  @ApiQuery({ name: "to", required: false, description: "Filter end date (YYYY-MM-DD)" })
  @ApiQuery({ name: "platform", required: false, enum: ["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"] })
  @ApiQuery({ name: "status", required: false })
  @ApiOkResponse({ description: "Workspace command center metrics (COGS masked for ops/agency_buyer)." })
  overview(
    @CurrentUser() user: User,
    @Query() filters: import("../../common/finance").ClaimFilter,
  ) {
    return this.workspaceService.getOverview(user, filters);
  }

  @Get("portfolio")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "1-to-20 Multi-Brand Portfolio HQ rollup across all member organizations" })
  @ApiQuery({ name: "from", required: false, description: "Filter start date (YYYY-MM-DD)" })
  @ApiQuery({ name: "to", required: false, description: "Filter end date (YYYY-MM-DD)" })
  @ApiQuery({ name: "platform", required: false, enum: ["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"] })
  @ApiOkResponse({ description: "Consolidated portfolio telemetry across organizations." })
  portfolio(
    @CurrentUser() user: User,
    @Query() filters: import("../../common/finance").ClaimFilter,
  ) {
    return this.workspaceService.getPortfolio(user, filters);
  }

  @Get("portfolio/:orgId/executive-pdf")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Download white-label client executive leakage PDF report" })
  @ApiParam({ name: "orgId", description: "Target client organization ID" })
  @ApiQuery({ name: "agencyName", required: false, description: "Optional agency branding header" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "Binary PDF report stream." })
  async downloadClientExecutivePdf(
    @CurrentUser() user: User,
    @Param("orgId") orgId: string,
    @Query("agencyName") agencyName: string | undefined,
    @Res() res: Response,
  ) {
    const { fileName, buffer } = await this.workspaceService.buildClientExecutivePdf(
      user,
      orgId,
      agencyName,
    );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  @Get("export")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "DPDP full tenant JSON data export (Founder / CA only)" })
  @ApiProduces("application/json")
  @ApiOkResponse({ description: "Complete organization JSON archive." })
  async exportData(@CurrentUser() user: User, @Res() res: Response) {
    const { fileName, payload } = await this.workspaceService.exportWorkspaceData(user);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(JSON.stringify(payload, null, 2));
  }

  @Post("organizations")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Create an additional client brand workspace (up to plan limit) and switch to it" })
  @ApiZodBody(CreateOrganizationSchema)
  @ApiOkResponse({ description: "Brand workspace created and active session cookie updated." })
  @ApiValidationError()
  async createOrganization(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(CreateOrganizationSchema)) dto: CreateOrganizationDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.workspaceService.createOrganization(user, dto);
    this.setSessionCookie(res, result.token);
    return { ok: true, ...result };
  }

  @Post("switch")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Switch active organization context and issue refreshed session cookie" })
  @ApiZodBody(SwitchWorkspaceSchema)
  @ApiOkResponse({ description: "Switched active organization." })
  @ApiValidationError()
  async switchWorkspace(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SwitchWorkspaceSchema)) dto: SwitchWorkspaceDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.workspaceService.switchWorkspace(user, dto);
    this.setSessionCookie(res, result.token);
    return { ok: true, ...result };
  }

  @Patch("settings")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Update GSTIN, Tally ledger mappings, rounding tolerance rules, WhatsApp, and COGS masking settings" })
  @ApiZodBody(UpdateWorkspaceSettingsSchema)
  @ApiOkResponse({ description: "Updated organization settings." })
  @ApiValidationError()
  updateSettings(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(UpdateWorkspaceSettingsSchema))
    dto: UpdateWorkspaceSettingsDto,
  ) {
    return this.workspaceService.updateSettings(user, dto);
  }

  @Post("sandbox")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "agency")
  @ApiOperation({ summary: "Load or clear representative SANDBOX demo dataset (blocked in NODE_ENV=production)" })
  @ApiZodBody(SandboxActionSchema)
  @ApiOkResponse({ description: "Sandbox state updated." })
  @ApiValidationError()
  toggleSandbox(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SandboxActionSchema)) dto: SandboxActionDto,
  ) {
    return this.workspaceService.toggleSandbox(user, dto);
  }

  @Delete("purge")
  @Roles("founder")
  @ApiOperation({ summary: "Permanently purge workspace across MongoDB, R2/S3 vault, and BullMQ (Founder only, slug confirmation required)" })
  @ApiZodBody(PurgeWorkspaceSchema)
  @ApiOkResponse({ description: "Workspace purged and cryptographic purgeReceipt returned." })
  @ApiValidationError()
  async purgeWorkspace(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(PurgeWorkspaceSchema)) dto: PurgeWorkspaceDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.workspaceService.purgeWorkspace(user, dto);
    this.setSessionCookie(res, result.token);
    return result;
  }
}

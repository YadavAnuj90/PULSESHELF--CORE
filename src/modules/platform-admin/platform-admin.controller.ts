import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from "@nestjs/swagger";
import {
  CurrentPlatformSession,
  CurrentPlatformUser,
} from "../../common/decorators/current-user.decorator";
import { PlatformRoles } from "../../common/decorators/platform-roles.decorator";
import { PlatformAuthGuard } from "../../common/guards/platform-auth.guard";
import { PlatformCsrfGuard } from "../../common/guards/platform-csrf.guard";
import { PlatformIpGuard } from "../../common/guards/platform-ip.guard";
import { PlatformRolesGuard } from "../../common/guards/platform-roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import {
  ApiAuthSecurity,
  ApiValidationError,
  ApiZodBody,
} from "../../common/swagger/zod-openapi.util";
import type { PlatformSession, PlatformUser } from "../../database/database.types";
import {
  type ChangePlatformStaffRoleDto,
  ChangePlatformStaffRoleSchema,
  type InvitePlatformStaffDto,
  InvitePlatformStaffSchema,
  type PlatformReasonOnlyDto,
  PlatformReasonOnlySchema,
  type UpdatePlatformOrgDto,
  UpdatePlatformOrgSchema,
  type VerifyAuditChainDto,
  VerifyAuditChainSchema,
} from "./dto/platform-admin.dto";
import { PlatformAdminService } from "./platform-admin.service";

@ApiTags("Platform Admin")
@Controller("platform")
@UseGuards(PlatformIpGuard, PlatformCsrfGuard, PlatformAuthGuard, PlatformRolesGuard)
export class PlatformAdminController {
  constructor(private readonly platformAdmin: PlatformAdminService) {}

  private extractMeta(req: Request) {
    return {
      ip: req.ip || req.socket?.remoteAddress || "unknown",
      userAgent: String(req.headers["user-agent"] || "unknown"),
    };
  }

  @Get("overview")
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Fetch aggregate L0 platform KPIs, tenant distribution, health, and telemetry",
  })
  @ApiOkResponse({ description: "Aggregate-only platform overview metrics." })
  overview(@CurrentPlatformUser() actor: PlatformUser) {
    return this.platformAdmin.getOverview(actor);
  }

  @Get("organizations")
  @PlatformRoles("super_admin", "support", "billing")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "List paginated customer organizations (metadata only, zero financials)" })
  @ApiQuery({ name: "q", required: false })
  @ApiQuery({ name: "plan", required: false })
  @ApiQuery({ name: "mode", required: false })
  @ApiQuery({ name: "status", required: false })
  @ApiQuery({ name: "page", required: false })
  @ApiQuery({ name: "pageSize", required: false })
  @ApiOkResponse({ description: "Paginated organization metadata list." })
  listOrganizations(
    @Query("q") q?: string,
    @Query("plan") plan?: string,
    @Query("mode") mode?: string,
    @Query("status") status?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.platformAdmin.listOrganizations({
      q,
      plan,
      mode,
      status,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Get("organizations/:id")
  @PlatformRoles("super_admin", "support", "billing")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Fetch organization governance metadata and aggregate counts" })
  @ApiParam({ name: "id", description: "Organization ID" })
  @ApiOkResponse({ description: "Sanitized organization metadata and counts." })
  getOrganization(@Param("id") id: string) {
    return this.platformAdmin.getOrganizationDetail(id);
  }

  @Patch("organizations/:id")
  @PlatformRoles("super_admin", "billing")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Update organization plan, paidUntil, mode, or suspension (reauth + reason required)",
  })
  @ApiParam({ name: "id", description: "Organization ID" })
  @ApiZodBody(UpdatePlatformOrgSchema)
  @ApiOkResponse({ description: "Organization updated and audited." })
  @ApiValidationError()
  updateOrganization(
    @CurrentPlatformUser() actor: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdatePlatformOrgSchema)) dto: UpdatePlatformOrgDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.updateOrganization(
      actor,
      session,
      reauthHeader,
      id,
      dto,
      this.extractMeta(req),
    );
  }

  @Get("users")
  @PlatformRoles("super_admin", "support")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Search customer users with membership summary (hashes stripped)" })
  @ApiQuery({ name: "q", required: false })
  @ApiQuery({ name: "page", required: false })
  @ApiQuery({ name: "pageSize", required: false })
  @ApiOkResponse({ description: "Paginated sanitized customer user directory." })
  listUsers(
    @Query("q") q?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.platformAdmin.listCustomerUsers({
      q,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Post("users/:id/revoke-sessions")
  @HttpCode(HttpStatus.OK)
  @PlatformRoles("super_admin", "support")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Revoke all active sessions for a customer user (reauth + reason required)",
  })
  @ApiParam({ name: "id", description: "Customer user ID" })
  @ApiZodBody(PlatformReasonOnlySchema)
  @ApiOkResponse({ description: "Customer user tokenVersion incremented and audited." })
  @ApiValidationError()
  revokeCustomerSessions(
    @CurrentPlatformUser() actor: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(PlatformReasonOnlySchema)) dto: PlatformReasonOnlyDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.revokeCustomerUserSessions(
      actor,
      session,
      reauthHeader,
      id,
      dto,
      this.extractMeta(req),
    );
  }

  @Get("staff")
  @PlatformRoles("super_admin")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "List L0 platform staff and pending invites (super_admin only)" })
  @ApiOkResponse({ description: "Sanitized platform operators and pending invite metadata." })
  listStaff() {
    return this.platformAdmin.listStaff();
  }

  @Post("staff/invite")
  @HttpCode(HttpStatus.OK)
  @PlatformRoles("super_admin")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Invite a new L0 platform operator (24h single-use link, reauth + reason required)",
  })
  @ApiZodBody(InvitePlatformStaffSchema)
  @ApiOkResponse({ description: "Single-use invite generated and audited." })
  @ApiValidationError()
  inviteStaff(
    @CurrentPlatformUser() actor: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Body(new ZodValidationPipe(InvitePlatformStaffSchema)) dto: InvitePlatformStaffDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.inviteStaff(
      actor,
      session,
      reauthHeader,
      dto,
      this.extractMeta(req),
    );
  }

  @Patch("staff/:id/role")
  @PlatformRoles("super_admin")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Change L0 platform staff role with Last-Super-Admin guard (reauth + reason required)",
  })
  @ApiParam({ name: "id", description: "Platform user ID" })
  @ApiZodBody(ChangePlatformStaffRoleSchema)
  @ApiOkResponse({ description: "Platform operator role updated." })
  @ApiValidationError()
  changeStaffRole(
    @CurrentPlatformUser() actor: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ChangePlatformStaffRoleSchema))
    dto: ChangePlatformStaffRoleDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.changeStaffRole(
      actor,
      session,
      reauthHeader,
      id,
      dto,
      this.extractMeta(req),
    );
  }

  @Post("staff/:id/deactivate")
  @HttpCode(HttpStatus.OK)
  @PlatformRoles("super_admin")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Deactivate L0 platform operator with Last-Super-Admin guard (reauth + reason required)",
  })
  @ApiParam({ name: "id", description: "Platform user ID" })
  @ApiZodBody(PlatformReasonOnlySchema)
  @ApiOkResponse({ description: "Platform operator disabled and sessions revoked." })
  @ApiValidationError()
  deactivateStaff(
    @CurrentPlatformUser() actor: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(PlatformReasonOnlySchema)) dto: PlatformReasonOnlyDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.deactivateStaff(
      actor,
      session,
      reauthHeader,
      id,
      dto,
      this.extractMeta(req),
    );
  }

  @Post("staff/:id/activate")
  @HttpCode(HttpStatus.OK)
  @PlatformRoles("super_admin")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Reactivate disabled L0 platform operator (reauth + reason required)" })
  @ApiParam({ name: "id", description: "Platform user ID" })
  @ApiZodBody(PlatformReasonOnlySchema)
  @ApiOkResponse({ description: "Platform operator activated." })
  @ApiValidationError()
  activateStaff(
    @CurrentPlatformUser() actor: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(PlatformReasonOnlySchema)) dto: PlatformReasonOnlyDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.activateStaff(
      actor,
      session,
      reauthHeader,
      id,
      dto,
      this.extractMeta(req),
    );
  }

  @Post("staff/:id/reset-mfa")
  @HttpCode(HttpStatus.OK)
  @PlatformRoles("super_admin")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Reset MFA and revoke active sessions for a platform operator (reauth + reason required)",
  })
  @ApiParam({ name: "id", description: "Platform user ID" })
  @ApiZodBody(PlatformReasonOnlySchema)
  @ApiOkResponse({ description: "Platform operator MFA cleared and forced re-enrolment enabled." })
  @ApiValidationError()
  resetStaffMfa(
    @CurrentPlatformUser() actor: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(PlatformReasonOnlySchema)) dto: PlatformReasonOnlyDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.resetStaffMfa(
      actor,
      session,
      reauthHeader,
      id,
      dto,
      this.extractMeta(req),
    );
  }

  @Get("billing")
  @PlatformRoles("super_admin", "billing")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Fetch aggregate SaaS MRR/ARR, subscriptions, and GST invoice ledger" })
  @ApiOkResponse({ description: "Platform billing metrics and GST invoices." })
  billing() {
    return this.platformAdmin.getBillingSummary();
  }

  @Post("billing/invoices/:id/refund")
  @HttpCode(HttpStatus.OK)
  @PlatformRoles("super_admin", "billing")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Mark a PAID SaaS GST invoice as REFUNDED (reauth + reason required)" })
  @ApiParam({ name: "id", description: "Subscription invoice ID" })
  @ApiZodBody(PlatformReasonOnlySchema)
  @ApiOkResponse({ description: "Subscription invoice refunded and audited." })
  @ApiValidationError()
  refundInvoice(
    @CurrentPlatformUser() actor: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(PlatformReasonOnlySchema)) dto: PlatformReasonOnlyDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.refundInvoice(
      actor,
      session,
      reauthHeader,
      id,
      dto,
      this.extractMeta(req),
    );
  }

  @Get("support")
  @PlatformRoles("super_admin", "support")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Fetch pilot leads, contact inquiries, aggregate scan stats, and error category summaries",
  })
  @ApiOkResponse({ description: "Support desk summary (counts & error categories only)." })
  support() {
    return this.platformAdmin.getSupportDashboard();
  }

  @Get("system")
  @PlatformRoles("super_admin", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Fetch redacted infrastructure readiness, queue stats, and failure counts",
  })
  @ApiOkResponse({ description: "System health and failure counts without PII or financials." })
  system() {
    return this.platformAdmin.getSystemDashboard();
  }

  @Get("audit")
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Query global audit logs with actorType, orgId, action, and date filters" })
  @ApiQuery({ name: "actorType", required: false })
  @ApiQuery({ name: "orgId", required: false })
  @ApiQuery({ name: "action", required: false })
  @ApiQuery({ name: "from", required: false })
  @ApiQuery({ name: "to", required: false })
  @ApiQuery({ name: "limit", required: false })
  @ApiOkResponse({ description: "Filtered audit log entries (redacted for engineer_readonly)." })
  auditLogs(
    @CurrentPlatformUser() actor: PlatformUser,
    @Query("actorType") actorType?: string,
    @Query("orgId") orgId?: string,
    @Query("action") action?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("limit") limit?: string,
  ) {
    return this.platformAdmin.queryAuditLogs(actor, {
      actorType,
      orgId,
      action,
      from,
      to,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get("audit/export")
  @PlatformRoles("super_admin")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Download formula-safe global audit trail CSV (super_admin only)" })
  @ApiQuery({ name: "actorType", required: false })
  @ApiQuery({ name: "orgId", required: false })
  @ApiQuery({ name: "action", required: false })
  @ApiQuery({ name: "from", required: false })
  @ApiQuery({ name: "to", required: false })
  @ApiOkResponse({ description: "CSV export attachment." })
  async exportAudit(
    @CurrentPlatformUser() actor: PlatformUser,
    @Req() req: Request,
    @Res() res: Response,
    @Query("actorType") actorType?: string,
    @Query("orgId") orgId?: string,
    @Query("action") action?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const out = await this.platformAdmin.exportAuditCsv(
      actor,
      { actorType, orgId, action, from, to },
      this.extractMeta(req),
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${out.fileName}"`);
    res.send(out.csv);
  }

  @Post("audit/verify")
  @HttpCode(HttpStatus.OK)
  @PlatformRoles("super_admin")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Verify SHA-256 tamper-evident hash chain for PLATFORM or an orgId" })
  @ApiZodBody(VerifyAuditChainSchema)
  @ApiOkResponse({ description: "Hash-chain verification result." })
  @ApiValidationError()
  verifyAudit(
    @CurrentPlatformUser() actor: PlatformUser,
    @Body(new ZodValidationPipe(VerifyAuditChainSchema)) dto: VerifyAuditChainDto,
    @Req() req: Request,
  ) {
    return this.platformAdmin.verifyAuditChain(actor, dto, this.extractMeta(req));
  }
}

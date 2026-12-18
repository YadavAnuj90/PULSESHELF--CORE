import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import {
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from "@nestjs/swagger";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../../common/guards/superadmin.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import {
  ApiAuthSecurity,
  ApiValidationError,
  ApiZodBody,
} from "../../common/swagger/zod-openapi.util";
import type { User } from "../../database/database.types";
import {
  type RevokeUserSessionsDto,
  RevokeUserSessionsSchema,
  type UpdateWorkspaceGovernanceDto,
  UpdateWorkspaceGovernanceSchema,
} from "./dto/superadmin.dto";
import { SuperAdminService } from "./superadmin.service";

@ApiTags("SuperAdmin")
@ApiAuthSecurity()
@Controller("superadmin")
@UseGuards(JwtAuthGuard, SuperAdminGuard)
export class SuperAdminController {
  constructor(private readonly superadmin: SuperAdminService) {}

  @Get("overview")
  @ApiOperation({
    summary:
      "Platform-wide SuperAdmin overview: infra readiness, MRR/ARR, tenant counts, failures, and recent audit activity",
  })
  @ApiOkResponse({ description: "Global platform overview metrics." })
  overview() {
    return this.superadmin.getOverview();
  }

  @Get("workspaces")
  @ApiOperation({
    summary: "List all customer tenant workspaces with plan, SKU/batch/claim counts, and suspension state",
  })
  @ApiQuery({ name: "q", required: false, type: String })
  @ApiQuery({ name: "plan", required: false, type: String })
  @ApiQuery({ name: "mode", required: false, type: String })
  @ApiOkResponse({ description: "Filtered tenant workspace directory." })
  workspaces(
    @Query("q") q?: string,
    @Query("plan") plan?: string,
    @Query("mode") mode?: string,
  ) {
    return this.superadmin.listWorkspaces({ q, plan, mode });
  }

  @Patch("workspaces/:id")
  @ApiOperation({
    summary: "Update tenant plan, LIVE/SANDBOX mode, paidUntil validity, or workspace suspension status",
  })
  @ApiParam({ name: "id", description: "Target organization ID" })
  @ApiZodBody(UpdateWorkspaceGovernanceSchema)
  @ApiOkResponse({ description: "Updated organization governance state." })
  @ApiValidationError()
  updateWorkspace(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateWorkspaceGovernanceSchema))
    dto: UpdateWorkspaceGovernanceDto,
  ) {
    return this.superadmin.updateWorkspaceGovernance(user, id, dto);
  }

  @Get("users")
  @ApiOperation({
    summary: "List all platform users across workspaces with MFA status and tokenVersion",
  })
  @ApiQuery({ name: "q", required: false, type: String })
  @ApiOkResponse({ description: "Sanitized global user directory." })
  users(@Query("q") q?: string) {
    return this.superadmin.listUsers(q);
  }

  @Post("users/:id/revoke-sessions")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Emergency kill-switch: increment target user tokenVersion to invalidate all active JWTs immediately",
  })
  @ApiParam({ name: "id", description: "Target user ID" })
  @ApiZodBody(RevokeUserSessionsSchema)
  @ApiOkResponse({ description: "All sessions revoked for user." })
  @ApiValidationError()
  revokeSessions(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(RevokeUserSessionsSchema))
    dto: RevokeUserSessionsDto,
  ) {
    return this.superadmin.revokeUserSessions(user, id, dto);
  }

  @Get("jobs-and-health")
  @ApiOperation({
    summary: "Cross-tenant import batch failures, async queue jobs, and ERP/OAuth connector diagnostics",
  })
  @ApiOkResponse({ description: "Ingestion, job queue, and connector diagnostics." })
  pipelineHealth() {
    return this.superadmin.getPipelineAndConnectors();
  }

  @Get("leads-and-billing")
  @ApiOperation({
    summary: "Growth funnel telemetry: pilot demo leads, contact inquiries, public scans, and GST billing invoices",
  })
  @ApiOkResponse({ description: "Leads, scans, and subscription invoices." })
  leadsAndBilling() {
    return this.superadmin.getLeadsAndBilling();
  }

  @Get("audit-logs")
  @ApiOperation({
    summary: "Query immutable cross-tenant platform audit trail",
  })
  @ApiQuery({ name: "action", required: false, type: String })
  @ApiQuery({ name: "organizationId", required: false, type: String })
  @ApiQuery({ name: "limit", required: false, type: Number })
  @ApiOkResponse({ description: "Hash-chained audit log events across organizations." })
  auditLogs(
    @Query("action") action?: string,
    @Query("organizationId") organizationId?: string,
    @Query("limit") limit?: number,
  ) {
    return this.superadmin.listGlobalAuditLogs({ action, organizationId, limit });
  }
}

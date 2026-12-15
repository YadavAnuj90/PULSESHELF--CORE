import { Controller, Get, Query, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import type { User } from "../../database/database.types";
import { AuditService } from "./audit.service";

@ApiTags("Audit Logs")
@ApiAuthSecurity()
@Controller("audit-logs")
@UseGuards(JwtAuthGuard, RolesGuard)
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Query append-only hash-chained organization audit logs (Founder / CA only)" })
  @ApiQuery({ name: "action", required: false })
  @ApiQuery({ name: "resourceType", required: false })
  @ApiQuery({ name: "actorEmail", required: false })
  @ApiQuery({ name: "q", required: false, description: "Free-text search across action/payload" })
  @ApiQuery({ name: "limit", required: false, type: Number, example: 50 })
  @ApiOkResponse({ description: "Hash-chained audit log entries." })
  async list(
    @CurrentUser() user: User,
    @Query("action") action?: string,
    @Query("resourceType") resourceType?: string,
    @Query("actorEmail") actorEmail?: string,
    @Query("q") q?: string,
    @Query("limit") limit?: string
  ) {
    const res = await this.audit.listForOrg(user.activeOrganizationId, {
      action,
      resourceType,
      actorEmail,
      q,
      limit: limit ? Number(limit) : 50,
    });
    return { ok: true, ...res };
  }

  @Get("export")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Download formula-sanitized audit log CSV export" })
  @ApiQuery({ name: "action", required: false })
  @ApiQuery({ name: "resourceType", required: false })
  @ApiQuery({ name: "q", required: false })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV download stream." })
  async exportCsv(
    @CurrentUser() user: User,
    @Query("action") action: string | undefined,
    @Query("resourceType") resourceType: string | undefined,
    @Query("q") q: string | undefined,
    @Res() res: Response
  ) {
    const { fileName, csv } = await this.audit.exportCsv(
      user.activeOrganizationId,
      { action, resourceType, q }
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }
}

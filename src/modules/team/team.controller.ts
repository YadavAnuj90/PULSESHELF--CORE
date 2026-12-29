import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { ENV } from "../../config/env.config";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import {
  JwtAuthGuard,
  OptionalJwtAuthGuard,
} from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import {
  type AcceptInviteDto,
  AcceptInviteSchema,
  type CreateInviteDto,
  CreateInviteSchema,
  type UpdateMemberRoleDto,
  UpdateMemberRoleSchema,
} from "./dto/team.dto";
import { TeamService } from "./team.service";

@ApiTags("Team")
@Controller("team")
export class TeamController {
  constructor(private readonly teamService: TeamService) {}

  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "List active team members and pending invitations for the current workspace (Founder / CA only)" })
  @ApiOkResponse({ description: "Members and pending invites list (tokens redacted)." })
  list(@CurrentUser() user: User) {
    return this.teamService.listTeam(user);
  }

  @Post("invite")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Invite a team member (founder, ca, ops, or agency_buyer) — Founder only" })
  @ApiZodBody(CreateInviteSchema)
  @ApiOkResponse({ description: "Invitation created and email dispatched." })
  @ApiValidationError()
  createInvite(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(CreateInviteSchema)) dto: CreateInviteDto
  ) {
    return this.teamService.createInvite(user, dto);
  }

  @Get("invites/:token")
  @ApiOperation({ summary: "Inspect public invitation details (organization name and assigned role) before accepting" })
  @ApiParam({ name: "token", description: "Invite token from email link" })
  @ApiOkResponse({ description: "Invitation metadata." })
  getInvite(@Param("token") token: string) {
    return this.teamService.getInviteByToken(token);
  }

  @Post("accept")
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: "Accept workspace invite (sets session cookie for new or existing user)" })
  @ApiZodBody(AcceptInviteSchema)
  @ApiOkResponse({ description: "Invite accepted and user joined workspace." })
  @ApiValidationError()
  async acceptInvite(
    @Body(new ZodValidationPipe(AcceptInviteSchema)) dto: AcceptInviteDto,
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() user?: User
  ) {
    const result = await this.teamService.acceptInvite(dto, user);
    res.cookie(ENV.cookieName, result.token, {
      httpOnly: true,
      sameSite: "lax",
      secure: ENV.nodeEnv === "production",
      maxAge: ENV.tokenTtlSeconds * 1000,
      path: "/",
    });
    return result;
  }

  @Patch("members/:userId/role")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Change member role (Founder only; enforces Last-Founder Guard and logs diff to AuditLog)" })
  @ApiParam({ name: "userId", description: "Target member user ID" })
  @ApiZodBody(UpdateMemberRoleSchema)
  @ApiOkResponse({ description: "Member role updated; stale JWT role overridden immediately on next request." })
  @ApiValidationError()
  updateRole(
    @CurrentUser() user: User,
    @Param("userId") userId: string,
    @Body(new ZodValidationPipe(UpdateMemberRoleSchema)) dto: UpdateMemberRoleDto
  ) {
    return this.teamService.updateMemberRole(user, userId, dto);
  }

  @Delete("members/:userId")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Immediately revoke member access from organization (Founder only; enforces Last-Founder Guard)" })
  @ApiParam({ name: "userId", description: "Target member user ID" })
  @ApiOkResponse({ description: "Member removed and access revoked immediately." })
  revokeMember(@CurrentUser() user: User, @Param("userId") userId: string) {
    return this.teamService.revokeMember(user, userId);
  }
}

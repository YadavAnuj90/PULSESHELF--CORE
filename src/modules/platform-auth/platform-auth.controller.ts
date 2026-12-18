import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import {
  CurrentPlatformSession,
  CurrentPlatformUser,
} from "../../common/decorators/current-user.decorator";
import {
  PlatformRoles,
  SkipPlatformCsrfCookie,
} from "../../common/decorators/platform-roles.decorator";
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
import {
  ENV,
  getPlatformCsrfCookieName,
  getPlatformSessionCookieName,
} from "../../config/env.config";
import { randomToken } from "../../common/utils/crypto.util";
import type { PlatformSession, PlatformUser } from "../../database/database.types";
import {
  type PlatformAcceptInviteDto,
  PlatformAcceptInviteSchema,
  type PlatformChangePasswordDto,
  PlatformChangePasswordSchema,
  type PlatformLoginDto,
  PlatformLoginSchema,
  type PlatformMfaEnrollConfirmDto,
  PlatformMfaEnrollConfirmSchema,
  type PlatformMfaEnrollStartDto,
  PlatformMfaEnrollStartSchema,
  type PlatformMfaVerifyDto,
  PlatformMfaVerifySchema,
  type PlatformReauthDto,
  PlatformReauthSchema,
} from "./dto/platform-auth.dto";
import { PlatformAuthService } from "./platform-auth.service";

@ApiTags("Platform Auth")
@Controller("platform/auth")
@UseGuards(PlatformIpGuard, PlatformCsrfGuard)
export class PlatformAuthController {
  constructor(private readonly platformAuth: PlatformAuthService) {}

  private extractMeta(req: Request) {
    return {
      ip: req.ip || req.socket?.remoteAddress || "unknown",
      userAgent: String(req.headers["user-agent"] || "unknown"),
    };
  }

  private setPlatformCookies(res: Response, sessionToken: string, csrfToken: string) {
    const secure = ENV.cookieSecure;
    res.cookie(getPlatformSessionCookieName(secure), sessionToken, {
      httpOnly: true,
      secure,
      sameSite: "strict",
      path: "/",
      maxAge: ENV.platformSessionMaxMs,
      // Explicitly omit Domain attribute so cookie stays strictly host-only (__Host- compatible)
    });
    res.cookie(getPlatformCsrfCookieName(secure), csrfToken, {
      httpOnly: false,
      secure,
      sameSite: "strict",
      path: "/",
      maxAge: ENV.platformSessionMaxMs,
    });
  }

  private clearPlatformCookies(res: Response) {
    const secure = ENV.cookieSecure;
    res.clearCookie(getPlatformSessionCookieName(secure), {
      httpOnly: true,
      secure,
      sameSite: "strict",
      path: "/",
    });
    res.clearCookie(getPlatformCsrfCookieName(secure), {
      httpOnly: false,
      secure,
      sameSite: "strict",
      path: "/",
    });
  }

  @Post("login")
  @HttpCode(HttpStatus.OK)
  @SkipPlatformCsrfCookie()
  @ApiOperation({
    summary:
      "Platform password step — validates Argon2id password and returns single-use MFA challenge (never issues session)",
  })
  @ApiZodBody(PlatformLoginSchema)
  @ApiOkResponse({ description: "MFA verification or mandatory enrolment challenge issued." })
  @ApiValidationError()
  login(
    @Body(new ZodValidationPipe(PlatformLoginSchema)) dto: PlatformLoginDto,
    @Req() req: Request,
  ) {
    return this.platformAuth.login(dto, this.extractMeta(req));
  }

  @Post("mfa/enroll/start")
  @HttpCode(HttpStatus.OK)
  @SkipPlatformCsrfCookie()
  @ApiOperation({ summary: "Start forced first-login TOTP authenticator enrolment" })
  @ApiZodBody(PlatformMfaEnrollStartSchema)
  @ApiOkResponse({ description: "TOTP secret and otpauth URI generated." })
  @ApiValidationError()
  enrollStart(
    @Body(new ZodValidationPipe(PlatformMfaEnrollStartSchema))
    dto: PlatformMfaEnrollStartDto,
  ) {
    return this.platformAuth.enrollMfaStart(dto);
  }

  @Post("mfa/enroll/confirm")
  @HttpCode(HttpStatus.OK)
  @SkipPlatformCsrfCookie()
  @ApiOperation({
    summary: "Confirm TOTP enrolment, issue 10 single-use backup codes, and create host-only platform session cookie",
  })
  @ApiZodBody(PlatformMfaEnrollConfirmSchema)
  @ApiOkResponse({ description: "MFA enrolled and session cookies set." })
  @ApiValidationError()
  async enrollConfirm(
    @Body(new ZodValidationPipe(PlatformMfaEnrollConfirmSchema))
    dto: PlatformMfaEnrollConfirmDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.platformAuth.enrollMfaConfirm(dto, this.extractMeta(req));
    this.setPlatformCookies(res, out.sessionToken, out.csrfToken);
    return {
      ok: true,
      user: out.user,
      backupCodes: out.backupCodes,
      csrfToken: out.csrfToken,
    };
  }

  @Post("mfa/verify")
  @HttpCode(HttpStatus.OK)
  @SkipPlatformCsrfCookie()
  @ApiOperation({
    summary: "Verify TOTP or single-use backup code and issue host-only platform session cookie",
  })
  @ApiZodBody(PlatformMfaVerifySchema)
  @ApiOkResponse({ description: "Platform session established in httpOnly host-only cookie." })
  @ApiValidationError()
  async verifyMfa(
    @Body(new ZodValidationPipe(PlatformMfaVerifySchema)) dto: PlatformMfaVerifyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.platformAuth.verifyMfa(dto, this.extractMeta(req));
    this.setPlatformCookies(res, out.sessionToken, out.csrfToken);
    return {
      ok: true,
      user: out.user,
      backupCodeUsed: out.backupCodeUsed,
      csrfToken: out.csrfToken,
    };
  }

  @Post("invite/accept")
  @HttpCode(HttpStatus.OK)
  @SkipPlatformCsrfCookie()
  @ApiOperation({
    summary: "Accept single-use hashed platform staff invite and begin mandatory MFA enrolment",
  })
  @ApiZodBody(PlatformAcceptInviteSchema)
  @ApiOkResponse({ description: "Invite accepted; mandatory MFA enrolment challenge returned." })
  @ApiValidationError()
  acceptInvite(
    @Body(new ZodValidationPipe(PlatformAcceptInviteSchema))
    dto: PlatformAcceptInviteDto,
    @Req() req: Request,
  ) {
    return this.platformAuth.acceptInvite(dto, this.extractMeta(req));
  }

  @Post("logout")
  @HttpCode(HttpStatus.OK)
  @UseGuards(PlatformAuthGuard, PlatformRolesGuard)
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Revoke active platform session and clear cookies (CSRF protected)" })
  @ApiOkResponse({ description: "Platform session revoked." })
  async logout(
    @CurrentPlatformUser() user: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.platformAuth.logout(user, session, this.extractMeta(req));
    this.clearPlatformCookies(res);
    return out;
  }

  @Get("me")
  @UseGuards(PlatformAuthGuard, PlatformRolesGuard)
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Fetch live sanitized platform user and active session metadata" })
  @ApiOkResponse({ description: "Authenticated platform operator profile." })
  me(
    @CurrentPlatformUser() user: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
  ) {
    return this.platformAuth.getMe(user, session);
  }

  @Get("sessions")
  @UseGuards(PlatformAuthGuard, PlatformRolesGuard)
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "List non-revoked active platform sessions for current operator" })
  @ApiOkResponse({ description: "Active platform sessions." })
  sessions(@CurrentPlatformUser() user: PlatformUser) {
    return this.platformAuth.listSessions(user);
  }

  @Delete("sessions/:id")
  @UseGuards(PlatformAuthGuard, PlatformRolesGuard)
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Revoke a specific platform session (CSRF protected)" })
  @ApiParam({ name: "id", description: "Platform session ID" })
  @ApiOkResponse({ description: "Platform session revoked." })
  revokeSession(
    @CurrentPlatformUser() user: PlatformUser,
    @Param("id") id: string,
    @Req() req: Request,
  ) {
    return this.platformAuth.revokeSession(user, id, this.extractMeta(req));
  }

  @Post("reauth")
  @HttpCode(HttpStatus.OK)
  @UseGuards(PlatformAuthGuard, PlatformRolesGuard)
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Step-up password + MFA verification issuing 5-minute reauth token" })
  @ApiZodBody(PlatformReauthSchema)
  @ApiOkResponse({ description: "5-minute reauth token issued." })
  @ApiValidationError()
  reauth(
    @CurrentPlatformUser() user: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Body(new ZodValidationPipe(PlatformReauthSchema)) dto: PlatformReauthDto,
    @Req() req: Request,
  ) {
    return this.platformAuth.reauth(user, session, dto, this.extractMeta(req));
  }

  @Post("password/change")
  @HttpCode(HttpStatus.OK)
  @UseGuards(PlatformAuthGuard, PlatformRolesGuard)
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Change platform password (requires 5m reauth token; revokes other sessions)" })
  @ApiZodBody(PlatformChangePasswordSchema)
  @ApiOkResponse({ description: "Password changed and other sessions revoked." })
  @ApiValidationError()
  async changePassword(
    @CurrentPlatformUser() user: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Body(new ZodValidationPipe(PlatformChangePasswordSchema))
    dto: PlatformChangePasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.platformAuth.changePassword(
      user,
      session,
      reauthHeader,
      dto,
      this.extractMeta(req),
    );
    const csrfCookie = String(
      (req.cookies as Record<string, string> | undefined)?.[
        getPlatformCsrfCookieName(ENV.cookieSecure)
      ] ?? randomToken(24),
    );
    this.setPlatformCookies(res, out.sessionToken, csrfCookie);
    return { ok: true };
  }

  @Post("backup-codes/regenerate")
  @HttpCode(HttpStatus.OK)
  @UseGuards(PlatformAuthGuard, PlatformRolesGuard)
  @PlatformRoles("super_admin", "support", "billing", "engineer_readonly")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Regenerate 10 single-use backup codes (requires 5m reauth token)" })
  @ApiOkResponse({ description: "New backup codes shown once." })
  regenerateBackupCodes(
    @CurrentPlatformUser() user: PlatformUser,
    @CurrentPlatformSession() session: PlatformSession,
    @Headers("x-platform-reauth") reauthHeader: string | undefined,
    @Req() req: Request,
  ) {
    return this.platformAuth.regenerateBackupCodes(
      user,
      session,
      reauthHeader,
      this.extractMeta(req),
    );
  }
}

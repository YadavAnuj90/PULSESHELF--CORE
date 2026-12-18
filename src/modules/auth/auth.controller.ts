import { Body, Controller, Get, HttpCode, HttpStatus, Post, Res, UseGuards } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { ssoUser } from "./identity";
import { DatabaseService } from "../../database/database.service";
import { Req } from "@nestjs/common";
import type { Request, Response } from "express";
import { ENV } from "../../config/env.config";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { verifyJwt, sha256Hex } from "../../common/utils/crypto.util";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard, extractToken } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import { AuthService } from "./auth.service";
import {
  type ForgotPasswordDto,
  ForgotPasswordSchema,
  type LoginDto,
  LoginSchema,
  type ResetPasswordDto,
  ResetPasswordSchema,
  type SignupDto,
  SignupSchema,
} from "./dto/auth.dto";

const SsoFinishSchema = z.object({
  code: z.string().trim().max(64).optional(),
});

@ApiTags("Auth")
@Controller("auth")
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private db: DatabaseService,
  ) {}

  private setSessionCookie(res: Response, token: string) {
    res.cookie(ENV.cookieName, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: ENV.nodeEnv === "production",
      maxAge: ENV.tokenTtlSeconds * 1000,
      path: "/",
    });
  }

  @Post("signup")
  @ApiOperation({ summary: "Create user account and initial brand/CA/agency workspace" })
  @ApiZodBody(SignupSchema, { description: "New user registration and initial workspace payload" })
  @ApiOkResponse({ description: "Account created; HTTP-only session cookie set and JWT returned." })
  @ApiValidationError()
  async signup(
    @Body(new ZodValidationPipe(SignupSchema)) dto: SignupDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.signup(dto);
    this.setSessionCookie(res, result.token);
    return { ok: true, ...result };
  }

  @Post("login")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Authenticate with work email, password, and optional MFA recovery/TOTP code" })
  @ApiZodBody(LoginSchema)
  @ApiOkResponse({ description: "Authenticated; HTTP-only session cookie set and JWT returned." })
  @ApiValidationError()
  async login(
    @Body(new ZodValidationPipe(LoginSchema)) dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.login(dto);
    this.setSessionCookie(res, result.token);
    return { ok: true, ...result };
  }

  @Post("sso/finish")
  @ApiOperation({ summary: "Complete company OIDC SSO login using ps_sso cookie and optional MFA code" })
  @ApiZodBody(SsoFinishSchema, { required: false })
  @ApiOkResponse({ description: "SSO login completed; session cookie issued." })
  async finish(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() raw: { code?: string },
  ) {
    const user = await ssoUser(this.db, req.cookies.ps_sso);
    res.clearCookie("ps_sso", { path: "/" });
    const result = await this.authService.issue(
      user,
      typeof raw?.code === "string" ? raw.code : "",
    );
    this.setSessionCookie(res, result.token);
    return { ok: true, ...result };
  }

  @Post("logout")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Revoke active JWT and clear session cookie" })
  @ApiOkResponse({ description: "Logged out and token added to revocation list." })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = extractToken(req);
    const session = token && verifyJwt(token);
    if (token && session)
      await this.db.runTransaction(async () => {
        const user = await this.db.findOne("users", { id: session.sub });
        if (!user || (user.tokenVersion ?? 1) !== (session.tokenVersion ?? 1)) return;
        const hash = sha256Hex(token);
        const revoked = (user.revoked ?? []).filter(
          (x) => x.exp * 1000 >= Date.now() - 1000 && x.hash !== hash,
        );
        revoked.push({ hash, exp: session.exp });
        await this.db.updateOne(
          "users",
          { id: user.id },
          revoked.length > 100
            ? { revoked: [], tokenVersion: (user.tokenVersion ?? 1) + 1 }
            : { revoked },
        );
      });

    res.clearCookie(ENV.cookieName, { path: "/" });
    return { ok: true };
  }

  @Get("me")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops", "agency")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Fetch active user, resolved workspace, live DB role, and permissions[]" })
  @ApiOkResponse({ description: "Authenticated user & active organization profile." })
  me(@CurrentUser() user: User) {
    return this.authService.getMe(user);
  }

  @Post("forgot-password")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Request a password reset email token" })
  @ApiZodBody(ForgotPasswordSchema)
  @ApiOkResponse({ description: "Reset instructions dispatched if email exists." })
  @ApiValidationError()
  forgotPassword(@Body(new ZodValidationPipe(ForgotPasswordSchema)) dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Post("reset-password")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Reset password with token and increment tokenVersion to revoke old sessions" })
  @ApiZodBody(ResetPasswordSchema)
  @ApiOkResponse({ description: "Password updated and prior JWT sessions invalidated." })
  @ApiValidationError()
  resetPassword(@Body(new ZodValidationPipe(ResetPasswordSchema)) dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }
}

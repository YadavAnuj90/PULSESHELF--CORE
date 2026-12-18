import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import { TOTP, Secret } from "otpauth";
import { Issuer, generators } from "openid-client";
import { z } from "zod";
import type { Request, Response } from "express";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { ENV } from "../../config/env.config";
import { verifyPassword, sha256Hex } from "../../common/utils/crypto.util";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import type { User } from "../../database/database.types";
import { DatabaseService } from "../../database/database.service";
import { AuditService } from "../audit/audit.service";

const legacyKey = (secret: string) =>
  createHash("sha256").update("identity-v1/" + secret).digest();

const v2Key = (identityKey: string, keyId: string) =>
  createHash("sha256").update(`identity-v2/${keyId}/${identityKey}`).digest();

export function isLegacyIdentityCiphertext(value: string): boolean {
  return Boolean(value) && !value.startsWith("id-v2:");
}

export function sealIdentityV2(
  s: string,
  id: string,
  identityKey = ENV.identityKey,
  keyId = ENV.identityKeyId,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", v2Key(identityKey, keyId), iv);
  cipher.setAAD(Buffer.from(id));
  const payload = Buffer.concat([iv, cipher.update(s), cipher.final(), cipher.getAuthTag()]).toString(
    "base64url",
  );
  return `id-v2:${keyId}:${payload}`;
}

export function openIdentityV2(
  s: string,
  id: string,
  identityKey = ENV.identityKey,
): string {
  const parts = s.split(":");
  if (parts.length !== 3 || parts[0] !== "id-v2") {
    throw new UnauthorizedException("Invalid or expired identity challenge");
  }
  const [, keyId, body] = parts;
  const b = Buffer.from(body, "base64url");
  const c = createDecipheriv("aes-256-gcm", v2Key(identityKey, keyId), b.subarray(0, 12));
  c.setAAD(Buffer.from(id));
  c.setAuthTag(b.subarray(-16));
  return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString();
}

export function sealLegacyIdentityV1(s: string, id: string, legacySecret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", legacyKey(legacySecret), iv);
  cipher.setAAD(Buffer.from(id));
  return Buffer.concat([iv, cipher.update(s), cipher.final(), cipher.getAuthTag()]).toString(
    "base64url",
  );
}

export function openLegacyIdentityV1(s: string, id: string, legacySecret: string): string {
  const b = Buffer.from(s, "base64url");
  const c = createDecipheriv("aes-256-gcm", legacyKey(legacySecret), b.subarray(0, 12));
  c.setAAD(Buffer.from(id));
  c.setAuthTag(b.subarray(-16));
  return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString();
}

export function seal(s: string, id: string) {
  return sealIdentityV2(s, id, ENV.identityKey, ENV.identityKeyId);
}

export function open(s: string, id: string) {
  if (s.startsWith("id-v2:")) {
    try {
      return openIdentityV2(s, id, ENV.identityKey);
    } catch {
      throw new UnauthorizedException("Invalid or expired identity challenge");
    }
  }

  // Dual-read legacy v1 unprefixed base64url (never falls back to JWT_SECRET in production)
  const candidates = [
    process.env.LEGACY_IDENTITY_KEY,
    ENV.legacyJwtSecret,
    ...(ENV.nodeEnv !== "production" ? [process.env.IDENTITY_KEY, ENV.jwtSecret] : []),
  ].filter((v): v is string => Boolean(v));

  for (const candidate of candidates) {
    try {
      return openLegacyIdentityV1(s, id, candidate);
    } catch {
      // try next dual-read candidate
    }
  }
  throw new UnauthorizedException("Invalid or expired identity challenge");
}
export function consumeFactor(u: User, code = ""): Partial<User> {
  if (!u.factor) return {};
  const hash = sha256Hex(code);
  if (u.recovery?.includes(hash)) return { recovery: u.recovery.filter((h) => h !== hash) };
  const now = Date.now();
  const delta = new TOTP({ secret: open(u.factor, u.id) }).validate({
    token: code,
    window: 1,
    timestamp: now,
  });
  if (delta === null || Math.floor(now / 30000) + delta <= (u.factorStep ?? 0))
    throw new UnauthorizedException("Enter a fresh authenticator or recovery code.");
  return { factorStep: Math.floor(now / 30000) + delta };
}
const secure = ENV.nodeEnv === "production";
const cookie = { httpOnly: true, secure, sameSite: "lax" as const, path: "/", maxAge: 300000 };
const redirect = () => process.env.OIDC_REDIRECT_URI!;
async function client() {
  const issuer = process.env.OIDC_ISSUER;
  if (
    !issuer?.startsWith("https://") ||
    !process.env.OIDC_CLIENT_ID ||
    !process.env.OIDC_CLIENT_SECRET ||
    !redirect()?.startsWith("https://") ||
    !process.env.OIDC_SUBJECTS
  )
    throw new BadRequestException("Enterprise SSO is not configured.");
  const provider = await Issuer.discover(issuer);
  if (provider.issuer !== issuer) throw new UnauthorizedException();
  return new provider.Client({
    client_id: process.env.OIDC_CLIENT_ID,
    client_secret: process.env.OIDC_CLIENT_SECRET,
    redirect_uris: [redirect()],
    response_types: ["code"],
  });
}
const SecurityCommandSchema = z.object({
  kind: z.enum(["start", "enable", "disable", "revoke"]),
  password: z.string().max(512),
  code: z.string().max(64).optional(),
});

@ApiTags("Auth")
@Controller("auth")
export class IdentityController {
  constructor(
    private db: DatabaseService,
    private audit: AuditService,
  ) {}
  @Get("security")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops", "agency")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Get TOTP 2FA status, remaining recovery codes, last login, and tokenVersion" })
  @ApiOkResponse({ description: "Account security posture." })
  security(@CurrentUser() u: User) {
    return {
      enabled: !!u.factor,
      recovery: u.recovery?.length ?? 0,
      lastLogin: u.lastLoginAt,
      version: u.tokenVersion ?? 1,
    };
  }
  @Post("security")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops", "agency")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Start/enable/disable TOTP 2FA or revoke all sessions (password required)" })
  @ApiZodBody(SecurityCommandSchema)
  @ApiOkResponse({ description: "2FA state updated or sessions revoked." })
  @ApiValidationError()
  async change(@CurrentUser() u: User, @Body() raw: unknown) {
    const data = SecurityCommandSchema.safeParse(raw);
    if (!data.success) throw new BadRequestException("Invalid security request");
    const { password, kind, code } = data.data;
    return this.db.runTransaction(async () => {
      const user = await this.db.findOne("users", { id: u.id });
      if (
        !user ||
        user.tokenVersion !== u.tokenVersion ||
        !verifyPassword(password, user.passwordHash)
      )
        throw new UnauthorizedException("Confirm your password");
      if (kind === "start") {
        if (user.factor) throw new BadRequestException("Already enabled");
        const secret = new Secret({ size: 20 }).base32;
        await this.db.updateOne(
          "users",
          { id: u.id },
          { pendingFactor: seal(secret, u.id), factorUntil: Date.now() + 300000 },
        );
        return { secret };
      }
      const patch: Partial<User> = {
        tokenVersion: (user.tokenVersion ?? 1) + 1,
        pendingFactor: "",
        factorUntil: 0,
      };
      let recovery: string[] = [];
      if (kind === "enable") {
        if (user.factor || !user.pendingFactor || (user.factorUntil ?? 0) < Date.now())
          throw new BadRequestException("Restart enrollment");
        recovery = Array.from({ length: 8 }, () => randomBytes(12).toString("hex"));
        Object.assign(
          patch,
          consumeFactor({ ...user, factor: user.pendingFactor, recovery: [], factorStep: 0 }, code),
          { factor: user.pendingFactor, recovery: recovery.map((c) => sha256Hex(c)) },
        );
      }
      if (kind === "disable") {
        consumeFactor(user, code);
        Object.assign(patch, { factor: "", factorStep: 0, recovery: [] });
      }
      await this.db.updateOne("users", { id: u.id }, patch);
      await this.audit.record({
        organizationId: u.activeOrganizationId,
        actor: u,
        action: "SESSION_CHANGED",
        resourceType: "identity",
        details: { kind },
      });
      return { recovery, revoked: true };
    });
  }
  @Post("sso/start")
  @ApiOperation({ summary: "Initiate company OIDC PKCE authorization redirect URL" })
  @ApiOkResponse({ description: "OIDC authorization URL." })
  async begin(@Res({ passthrough: true }) res: Response) {
    const c = await client(),
      state = generators.state(),
      nonce = generators.nonce(),
      verifier = generators.codeVerifier();
    res.cookie(
      "ps_oidc",
      seal(JSON.stringify({ state, nonce, verifier, until: Date.now() + 300000 }), "oidc"),
      cookie,
    );
    return {
      url: c.authorizationUrl({
        scope: "openid email",
        response_type: "code",
        redirect_uri: redirect(),
        state,
        nonce,
        code_challenge: generators.codeChallenge(verifier),
        code_challenge_method: "S256",
      }),
    };
  }
  @Get("sso/callback")
  @ApiOperation({ summary: "OIDC identity provider callback endpoint (sets ps_sso cookie and redirects to /login?sso=complete)" })
  @ApiOkResponse({ description: "Redirects to frontend login SSO completion screen." })
  async callback(@Req() req: Request, @Res() res: Response) {
    res.clearCookie("ps_oidc", { path: "/" });
    const { state, nonce, verifier, until } = JSON.parse(open(req.cookies.ps_oidc, "oidc"));
    if (until < Date.now()) throw new UnauthorizedException();
    const c = await client();
    const tokens = await c.callback(redirect(), c.callbackParams(req), {
      state,
      nonce,
      code_verifier: verifier,
      response_type: "code",
    });
    const claims = tokens.claims(),
      email = claims.email?.toLowerCase();
    const subjects = JSON.parse(process.env.OIDC_SUBJECTS!);
    if (!email || claims.email_verified !== true || subjects[email] !== claims.sub)
      throw new UnauthorizedException("Unassigned identity");
    const user = await this.db.findOne("users", { email });
    if (!user) throw new UnauthorizedException();
    const challenge = randomBytes(32).toString("hex");
    await this.db.updateOne("users", { id: user.id }, { ssoNonce: sha256Hex(challenge) });
    res.cookie(
      "ps_sso",
      seal(
        JSON.stringify({
          id: user.id,
          challenge,
          until: Date.now() + 300000,
          version: user.tokenVersion ?? 1,
        }),
        "finish",
      ),
      cookie,
    );
    res.redirect(ENV.appPublicUrl + "/login?sso=complete");
  }
}
export async function ssoUser(db: DatabaseService, value: string) {
  const { id, challenge, until, version } = JSON.parse(open(value, "finish"));
  if (until < Date.now()) throw new UnauthorizedException();
  return db.runTransaction(async () => {
    const u = await db.findOne("users", { id });
    if (!u || u.ssoNonce !== sha256Hex(challenge) || (u.tokenVersion ?? 1) !== version)
      throw new UnauthorizedException();
    await db.updateOne("users", { id }, { ssoNonce: "" });
    return u;
  });
}

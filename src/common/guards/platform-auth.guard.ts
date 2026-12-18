import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request } from "express";
import { ENV, getPlatformSessionCookieName } from "../../config/env.config";
import { DatabaseService } from "../../database/database.service";
import type { PlatformSession, PlatformUser } from "../../database/database.types";
import { type PlatformJwtClaims, verifyPlatformJwt } from "../utils/crypto.util";

export interface PlatformAuthenticatedRequest extends Request {
  platformUser?: PlatformUser;
  platformSession?: PlatformSession;
  platformClaims?: PlatformJwtClaims;
}

@Injectable()
export class PlatformAuthGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<PlatformAuthenticatedRequest>();
    const cookieName = getPlatformSessionCookieName(ENV.cookieSecure);
    const token = (req.cookies as Record<string, string> | undefined)?.[cookieName];

    if (!token) {
      throw new UnauthorizedException("Platform authentication required.");
    }

    const claims = verifyPlatformJwt(token);
    if (!claims || claims.aud !== "platform" || claims.kind !== "session") {
      throw new UnauthorizedException("Invalid or wrong-audience platform session token.");
    }

    const [session, user] = await Promise.all([
      this.db.findOne("platformSessions", { id: claims.sid }),
      this.db.findOne("platformUsers", { id: claims.sub }),
    ]);

    if (!session || session.userId !== claims.sub || session.revokedAt) {
      throw new UnauthorizedException("Platform session revoked or invalid.");
    }

    const nowMs = Date.now();
    if (nowMs >= Date.parse(session.absoluteExpiresAt)) {
      await this.db.updateOne(
        "platformSessions",
        { id: session.id },
        { revokedAt: new Date(nowMs).toISOString() },
      );
      throw new UnauthorizedException("Platform session reached 8-hour maximum lifetime.");
    }

    if (nowMs - Date.parse(session.lastSeenAt) > ENV.platformSessionIdleMs) {
      await this.db.updateOne(
        "platformSessions",
        { id: session.id },
        { revokedAt: new Date(nowMs).toISOString() },
      );
      throw new UnauthorizedException("Platform session expired due to inactivity.");
    }

    if (!user || user.status !== "ACTIVE") {
      throw new ForbiddenException("Platform user account is not active.");
    }

    if ((user.tokenVersion ?? 1) !== claims.tokenVersion) {
      throw new UnauthorizedException("Platform credentials updated; please sign in again.");
    }

    if (!user.mfaEnabled || !user.mfaSecretEnc) {
      throw new ForbiddenException("Mandatory MFA enrolment required before platform access.");
    }

    const updatedSession =
      (await this.db.updateOne(
        "platformSessions",
        { id: session.id },
        { lastSeenAt: new Date(nowMs).toISOString() },
      )) ?? session;

    req.platformClaims = claims;
    req.platformUser = user;
    req.platformSession = updatedSession;
    return true;
  }
}

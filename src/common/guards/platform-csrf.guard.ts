import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { ENV, getPlatformCsrfCookieName } from "../../config/env.config";
import { SKIP_PLATFORM_CSRF_COOKIE_KEY } from "../decorators/platform-roles.decorator";
import { constantTimeEqual } from "../utils/crypto.util";

function extractRequestOrigin(req: Request): string | null {
  const originHeader = req.headers.origin;
  if (typeof originHeader === "string" && originHeader.trim()) {
    return originHeader.trim();
  }
  const refererHeader = req.headers.referer;
  if (typeof refererHeader === "string" && refererHeader.trim()) {
    try {
      return new URL(refererHeader.trim()).origin;
    } catch {
      return null;
    }
  }
  return null;
}

@Injectable()
export class PlatformCsrfGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const method = (req.method || "GET").toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return true;
    }

    // Strict Origin check on ALL state-changing platform requests, including login & MFA bootstrap
    const reqOrigin = extractRequestOrigin(req);
    if (!reqOrigin || reqOrigin === "null") {
      throw new ForbiddenException("Untrusted or missing Origin header for platform action.");
    }

    const allowedOrigins = ENV.platformCorsOrigins;
    if (!allowedOrigins.includes(reqOrigin)) {
      throw new ForbiddenException("Origin not permitted for platform portal.");
    }

    const hostHeader = String(req.headers.host || "").trim().toLowerCase();
    if (hostHeader) {
      try {
        const parsedOrigin = new URL(reqOrigin);
        // Allow localhost dev proxy mismatches when host matches one of configured origins
        const expectedHost = parsedOrigin.host.toLowerCase();
        const originMatchesHost = expectedHost === hostHeader;
        const hostInAllowlist = allowedOrigins.some((o) => {
          try {
            return new URL(o).host.toLowerCase() === hostHeader;
          } catch {
            return false;
          }
        });
        if (!originMatchesHost && !hostInAllowlist && ENV.nodeEnv === "production") {
          throw new ForbiddenException("Host and Origin mismatch for platform request.");
        }
      } catch (err) {
        if (err instanceof ForbiddenException) throw err;
        throw new ForbiddenException("Malformed Origin header.");
      }
    }

    // Double-submit CSRF cookie vs header check for session-authenticated mutations
    const skipCookieCheck = this.reflector.getAllAndOverride<boolean>(
      SKIP_PLATFORM_CSRF_COOKIE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (skipCookieCheck) {
      return true;
    }

    const csrfCookieName = getPlatformCsrfCookieName(ENV.cookieSecure);
    const cookieToken = String(
      (req.cookies as Record<string, string> | undefined)?.[csrfCookieName] ?? "",
    ).trim();
    const headerToken = String(req.headers["x-csrf-token"] ?? "").trim();

    if (!cookieToken || !headerToken || !constantTimeEqual(cookieToken, headerToken)) {
      throw new ForbiddenException("Invalid or missing platform CSRF token.");
    }

    return true;
  }
}

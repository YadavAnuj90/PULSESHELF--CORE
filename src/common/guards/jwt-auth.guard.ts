import {account,meter,access as billingAccess} from "../../modules/billing/policy";
import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request } from "express";
import { ENV } from "../../config/env.config";
import { DatabaseService } from "../../database/database.service";
import type {
  EffectiveRole,
  Organization,
  SessionPayload,
  User,
} from "../../database/database.types";
import { sha256Hex, verifyJwt } from "../utils/crypto.util";
import { canRoleViewCogs, resolveEffectiveRole } from "../utils/rbac.util";

export interface AuthenticatedRequest extends Request {
  user?: User;
  session?: SessionPayload;
  organization?: Organization;
  effectiveRole?: EffectiveRole;
  canViewCogs?: boolean;
}

export function extractTokenWithSource(req: Request): { token: string | null; source: "bearer" | "cookie" | null } {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer) return { token: bearer, source: "bearer" };
  }
  const cookieToken = (req.cookies as Record<string, string> | undefined)?.[ENV.cookieName];
  if (cookieToken) return { token: cookieToken, source: "cookie" };
  return { token: null, source: null };
}

export function extractToken(req: Request): string | null {
  return extractTokenWithSource(req).token;
}

function getAllowedCustomerOrigins(req: Request): Set<string> {
  const allowed = new Set<string>();
  for (const origin of ENV.corsOrigins) {
    try {
      allowed.add(new URL(origin).origin);
    } catch {
      allowed.add(origin);
    }
  }
  if (ENV.appPublicUrl) {
    try {
      allowed.add(new URL(ENV.appPublicUrl).origin);
    } catch {
      // ignore malformed env
    }
  }
  const host = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
  if (host) {
    allowed.add(`http://${host}`);
    allowed.add(`https://${host}`);
  }
  return allowed;
}

function assertTrustedCookieWriteOrigin(req: Request): void {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) return;
  const allowed = getAllowedCustomerOrigins(req);
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (originHeader) {
    if (!allowed.has(originHeader)) {
      throw new ForbiddenException("Untrusted origin for cookie-authenticated request.");
    }
    return;
  }
  const refererHeader = typeof req.headers.referer === "string" ? req.headers.referer.trim() : "";
  if (refererHeader) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      if (!allowed.has(refOrigin)) {
        throw new ForbiddenException("Untrusted referer for cookie-authenticated request.");
      }
    } catch {
      throw new ForbiddenException("Untrusted referer for cookie-authenticated request.");
    }
  }
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const { token, source } = extractTokenWithSource(req);
    if (!token) {
      throw new UnauthorizedException("Authentication required. Please log in.");
    }

    if (source === "cookie") {
      assertTrustedCookieWriteOrigin(req);
    }

    const session = verifyJwt(token);
    if (!session) {
      throw new UnauthorizedException("Session expired or invalid.");
    }

    const user = await this.db.findOne("users", { id: session.sub });
    if (!user) {
      throw new UnauthorizedException("User account no longer exists.");
    }

    const expectedTokenVersion = user.tokenVersion ?? 1;
    const sessionTokenVersion = session.tokenVersion ?? 1;
    if (
      sessionTokenVersion !== expectedTokenVersion ||
      user.revoked?.some((x) => x.hash === sha256Hex(token))
    ) {
      throw new UnauthorizedException("Session has been revoked. Please log in again.");
    }

    const targetOrgId = user.activeOrganizationId || session.orgId;
    const org = await this.db.findOne("organizations", { id: targetOrgId });
    if (
      !org ||
      !org.memberIds.includes(user.id) ||
      (process.env.NODE_ENV === "production" && org.workspaceMode === "SANDBOX")
    ) {
      throw new ForbiddenException("Workspace access denied for this organization.");
    }

    const billing=await account(this.db,org);
    const effectiveRole = resolveEffectiveRole(user, org);
    const rawArea = Reflect.getMetadata("path", context.getClass()) as string;
    const area = rawArea === "enterprise/group" ? "platform" : rawArea;
    const route = Reflect.getMetadata("path", context.getHandler()) as string;
    if (
      (org.suspended||billing.suspended) &&
      !(area === "auth" && (route === "me" || route === "logout")) &&
      !(area === "workspace" && route === "switch")
    ) {
      throw new ForbiddenException("Workspace suspended by platform administrator.");
    }
    const access = org.accessRules?.find((rule) => rule.userId === user.id);
    const exempt =
      area === "auth" ||
      (area === "workspace" && route === "switch") ||
      (area === "enterprise" && route === "account");
    const writes = !["GET", "HEAD"].includes(req.method);
    const posting = area === "connectors" && (route.includes("push-vouchers") || route.includes("marketplace"));
    if (posting && access && !access.approve)
      throw new ForbiddenException("Reviewer access required to post external journals.");
    if (
      process.env.FINANCE_REQUIRE_MFA === "on" &&
      writes &&
      !user.factor &&
      (posting || area==="commerce" || area==="benchmarks" || area==="platform" || area==="revenue" || area==="success" || area==="billing" || (area==="ai" && /^(accuracy|automation)\//.test(route)) ||
        ["operations","claims", "finance", "tax", "margins", "reconciliation"].includes(area) ||
        (area === "enterprise" && route.includes("review")))
    )
      throw new ForbiddenException(
        "Enable an authenticator under Control room → Security before making financial changes.",
      );
    if (access && !exempt) {
      const key = area === "workspace" ? area + "/" + route : area;
      if (!access.read.includes(key) || (writes && !access.write.includes(key)))
        throw new ForbiddenException("This department profile does not allow that operation.");
      if (
        writes &&
        !access.approve &&
        ["commerce","benchmarks","platform","revenue","ai","claims", "actions", "finance", "margins", "market", "supply", "investigations"].includes(
          area,
        )
      )
        throw new ForbiddenException("Reviewer privileges required for changes in this module.");
    }
    if (
      !billingAccess(billing).writable &&
      writes &&
      !exempt &&
      !(area==="benchmarks" && req.body?.kind==="withdraw") &&
      area!=="billing" && !(area==="enterprise"&&route==="account")
    )
      throw new ForbiddenException("Subscription ended. Renew in billing to resume changes.");
    if(writes&&area==="ai"&&/ask|copilot|predict|analy|extract/.test(route))await meter(this.db,org.id,"ai");
    req.session = session;
    req.user = user;
    req.organization = org;
    req.effectiveRole = effectiveRole;
    req.canViewCogs = canRoleViewCogs(effectiveRole, org);
    return true;
  }
}

@Injectable()
export class OptionalJwtAuthGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractToken(req);
    if (!token) return true;

    const session = verifyJwt(token);
    if (!session) return true;

    const user = await this.db.findOne("users", { id: session.sub });
    if (
      user &&
      !user.revoked?.some((x) => x.hash === sha256Hex(token)) &&
      (user.tokenVersion ?? 1) === (session.tokenVersion ?? 1)
    ) {
      req.session = session;
      req.user = user;
      const org = await this.db.findOne("organizations", {
        id: user.activeOrganizationId || session.orgId,
      });
      if (org && org.memberIds.includes(user.id)) {
        try {
          const effectiveRole = resolveEffectiveRole(user, org);
          req.organization = org;
          req.effectiveRole = effectiveRole;
          req.canViewCogs = canRoleViewCogs(effectiveRole, org);
        } catch {
          req.canViewCogs = false;
        }
      }
    }
    return true;
  }
}

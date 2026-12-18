import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { PlatformRole } from "../../database/database.types";
import { PLATFORM_ROLES_KEY } from "../decorators/platform-roles.decorator";
import type { PlatformAuthenticatedRequest } from "./platform-auth.guard";

@Injectable()
export class PlatformRolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const allowed = this.reflector.getAllAndOverride<PlatformRole[]>(
      PLATFORM_ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!allowed || allowed.length === 0) {
      throw new ForbiddenException("No platform role policy declared for this route.");
    }

    const req = context.switchToHttp().getRequest<PlatformAuthenticatedRequest>();
    const userRole = req.platformUser?.role;
    if (!userRole || !allowed.includes(userRole)) {
      throw new ForbiddenException(
        `Platform role '${userRole ?? "unknown"}' is not permitted to access this resource.`,
      );
    }
    return true;
  }
}

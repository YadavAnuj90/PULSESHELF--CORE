import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { EffectiveRole } from "../../database/database.types";
import { ROLES_KEY } from "../decorators/roles.decorator";
import type { AuthenticatedRequest } from "./jwt-auth.guard";

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<EffectiveRole[]>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()]
    );
    if (!requiredRoles || requiredRoles.length === 0) {
      throw new ForbiddenException("No role policy declared for this route.");
    }

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const role = req.effectiveRole;
    if (!role || !requiredRoles.includes(role)) {
      throw new ForbiddenException(
        `Role '${role ?? "unknown"}' is not permitted to perform this action.`
      );
    }
    return true;
  }
}

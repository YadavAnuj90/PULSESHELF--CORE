import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { resolveIsSuperAdmin } from "../utils/rbac.util";
import type { AuthenticatedRequest } from "./jwt-auth.guard";

@Injectable()
export class SuperAdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!resolveIsSuperAdmin(req.user)) {
      throw new ForbiddenException("Platform SuperAdmin clearance required.");
    }
    return true;
  }
}

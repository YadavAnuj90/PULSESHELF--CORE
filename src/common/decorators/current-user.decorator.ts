import { createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { PlatformSession, PlatformUser, User } from "../../database/database.types";
import type { AuthenticatedRequest } from "../guards/jwt-auth.guard";
import type { PlatformAuthenticatedRequest } from "../guards/platform-auth.guard";

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): User | undefined => {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    return req.user;
  }
);

export const CurrentPlatformUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): PlatformUser | undefined => {
    const req = ctx.switchToHttp().getRequest<PlatformAuthenticatedRequest>();
    return req.platformUser;
  }
);

export const CurrentPlatformSession = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): PlatformSession | undefined => {
    const req = ctx.switchToHttp().getRequest<PlatformAuthenticatedRequest>();
    return req.platformSession;
  }
);

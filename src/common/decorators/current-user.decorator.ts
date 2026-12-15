import { createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { User } from "../../database/database.types";
import type { AuthenticatedRequest } from "../guards/jwt-auth.guard";

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): User | undefined => {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    return req.user;
  }
);

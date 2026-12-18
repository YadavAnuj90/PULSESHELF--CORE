import { SetMetadata } from "@nestjs/common";
import type { PlatformRole } from "../../database/database.types";

export const PLATFORM_ROLES_KEY = "platform_roles";
export const PlatformRoles = (...roles: PlatformRole[]) =>
  SetMetadata(PLATFORM_ROLES_KEY, roles);

export const SKIP_PLATFORM_CSRF_COOKIE_KEY = "skip_platform_csrf_cookie";
export const SkipPlatformCsrfCookie = () =>
  SetMetadata(SKIP_PLATFORM_CSRF_COOKIE_KEY, true);

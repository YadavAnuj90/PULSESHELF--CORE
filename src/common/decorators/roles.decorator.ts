import { SetMetadata } from "@nestjs/common";
import type { EffectiveRole } from "../../database/database.types";

export const ROLES_KEY = "pulseshelf_roles";
export const Roles = (...roles: EffectiveRole[]) => SetMetadata(ROLES_KEY, roles);

import { ForbiddenException } from "@nestjs/common";
import type {
  EffectiveRole,
  Organization,
  User,
} from "../../database/database.types";

const FOUNDER_ALIASES = new Set(["founder", "brand", "owner"]);
const CA_ALIASES = new Set(["ca", "finance"]);
const OPS_ALIASES = new Set(["ops", "operations"]);
const AGENCY_ALIASES = new Set(["agency", "agency_buyer"]);

const ALL_VALID_ROLES = new Set([
  ...FOUNDER_ALIASES,
  ...CA_ALIASES,
  ...OPS_ALIASES,
  ...AGENCY_ALIASES,
]);

export function resolveEffectiveRole(
  user: User,
  org?: Organization | null
): EffectiveRole {
  const member = org?.members?.find((m) => m.userId === user.id);
  const userRoleNorm = String(user.role ?? "").trim().toLowerCase();
  const memberRoleNorm = String(member?.role ?? "").trim().toLowerCase();

  // Explicitly present unrecognized member role must fail closed (never fall back to agency)
  if (memberRoleNorm && !ALL_VALID_ROLES.has(memberRoleNorm)) {
    throw new ForbiddenException("Unrecognized workspace role. Contact your workspace owner.");
  }

  // When an organization membership entry exists, resolve strictly from that company's membership.
  // Never let global user.role override per-company membership in either direction.
  if (org && memberRoleNorm) {
    if (FOUNDER_ALIASES.has(memberRoleNorm)) return "founder";
    if (CA_ALIASES.has(memberRoleNorm)) return "ca";
    if (OPS_ALIASES.has(memberRoleNorm)) return "ops";
    if (AGENCY_ALIASES.has(memberRoleNorm)) return "agency";
    throw new ForbiddenException("Unrecognized workspace role. Contact your workspace owner.");
  }

  // Legacy orgs (no member entry) or no org: validate global user.role and fail closed if unknown
  if (userRoleNorm && !ALL_VALID_ROLES.has(userRoleNorm)) {
    throw new ForbiddenException("Unrecognized workspace role. Contact your workspace owner.");
  }

  if (org) {
    // Restricted legacy user roles take precedence when no explicit org.members entry exists
    if (OPS_ALIASES.has(userRoleNorm)) return "ops";
    if (userRoleNorm === "agency_buyer") return "agency";
    if (org.ownerUserId === user.id) return "founder";
  }

  if (FOUNDER_ALIASES.has(userRoleNorm)) return "founder";
  if (CA_ALIASES.has(userRoleNorm)) return "ca";
  if (OPS_ALIASES.has(userRoleNorm)) return "ops";
  if (AGENCY_ALIASES.has(userRoleNorm)) return "agency";

  throw new ForbiddenException("Unrecognized workspace role. Contact your workspace owner.");
}

export function canRoleViewCogs(
  effectiveRole: EffectiveRole,
  org?: Organization | null
): boolean {
  if (effectiveRole === "founder" || effectiveRole === "ca") return true;
  if (effectiveRole === "agency") {
    return !(org?.cogsHiddenForAgency ?? true);
  }
  // ops never sees COGS
  return false;
}

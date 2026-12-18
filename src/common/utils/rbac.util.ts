import type {
  EffectiveRole,
  Organization,
  User,
} from "../../database/database.types";

export function resolveEffectiveRole(
  user: User,
  org?: Organization | null
): EffectiveRole {
  const member = org?.members?.find((m) => m.userId === user.id);
  const userRoleNorm = String(user.role ?? "").trim().toLowerCase();
  const memberRoleNorm = String(member?.role ?? "").trim().toLowerCase();
  const roleSource = memberRoleNorm || userRoleNorm;

  // Explicit restricted user roles take precedence even if ownerUserId matches
  if (userRoleNorm === "ops" || (memberRoleNorm === "ops" && org?.ownerUserId !== user.id)) {
    return "ops";
  }
  if (
    userRoleNorm === "agency_buyer" ||
    (memberRoleNorm === "agency_buyer" && org?.ownerUserId !== user.id)
  ) {
    return "agency";
  }

  if (
    org?.ownerUserId === user.id ||
    roleSource === "founder" ||
    roleSource === "brand"
  ) {
    return "founder";
  }
  if (roleSource === "ca" || roleSource === "finance") return "ca";
  return "agency";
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

export function resolveIsSuperAdmin(user?: Pick<User, "email" | "isSuperAdmin"> | null): boolean {
  if (!user) return false;
  if (user.isSuperAdmin === true) return true;
  const allowlist = (process.env.SUPERADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowlist.length === 0) return false;
  return allowlist.includes(String(user.email ?? "").trim().toLowerCase());
}

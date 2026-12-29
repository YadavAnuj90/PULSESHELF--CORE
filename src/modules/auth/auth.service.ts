import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { consumeFactor } from "./identity";
import { ENV } from "../../config/env.config";
import {
  hashPassword,
  randomToken,
  sha256Hex,
  signJwt,
  verifyPassword,
} from "../../common/utils/crypto.util";
import { canRoleViewCogs, resolveEffectiveRole } from "../../common/utils/rbac.util";
import { slugify } from "../../common/utils/slug.util";
import { DatabaseService } from "../../database/database.service";
import type { Organization, User } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { access as billingAccess, account as billingAccount } from "../billing/policy";
import { EmailService } from "../email/email.service";
import type { ForgotPasswordDto, LoginDto, ResetPasswordDto, SignupDto } from "./dto/auth.dto";

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly controls: PlatformControlsService,
  ) {}

  sanitizeUser(u: User) {
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      activeOrganizationId: u.activeOrganizationId,
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt,
    };
  }

  async signup(dto: SignupDto) {
    if (await this.controls.isPaused("pauseSignups")) {
      throw new ServiceUnavailableException(
        "New account signups are temporarily paused by platform administration.",
      );
    }
    const existing = await this.db.findOne("users", { email: dto.email });
    if (existing) {
      throw new ConflictException({
        message: "An account with this email already exists.",
        fieldErrors: { email: "Email is already registered. Try logging in." },
      });
    }

    const created = await this.db.runTransaction(async () => {
      const doubleCheck = await this.db.findOne("users", { email: dto.email });
      if (doubleCheck) {
        throw new ConflictException({
          message: "An account with this email already exists.",
          fieldErrors: { email: "Email is already registered. Try logging in." },
        });
      }

      const userId = `usr_${randomToken(8)}`;
      const orgId = `org_${randomToken(8)}`;
      const emailDomain = dto.email.split("@")[1]?.split(".")[0] ?? "";
      const firstName = dto.name.split(" ")[0];
      const orgName =
        dto.brandName ||
        (dto.role === "brand"
          ? `${
              emailDomain && !["gmail", "yahoo", "outlook"].includes(emailDomain)
                ? emailDomain.toUpperCase()
                : firstName
            } D2C`
          : `${firstName} Partner Hub`);

      const baseSlug = slugify(orgName);
      const existingSlug = await this.db.findOne("organizations", { slug: baseSlug });
      const uniqueSlug = existingSlug ? `${baseSlug}-${randomToken(2)}` : baseSlug;

      const now = new Date().toISOString();
      const org: Organization = {
        id: orgId,
        name: orgName,
        slug: uniqueSlug,
        ingestEmail: `${uniqueSlug}@ingest.pulseshelf.in`,
        ownerUserId: userId,
        memberIds: [userId],
        members: [
          {
            userId,
            name: dto.name,
            email: dto.email,
            role: "founder",
            joinedAt: now,
          },
        ],
        channels: ["Blinkit", "Zepto"],
        plan: "pilot",
        trialEndsAt: new Date(Date.parse(now)+14*86400000).toISOString(),
        billingProfile: { portfolioTrial: dto.role !== "brand" },
        workspaceMode: "LIVE",
        cogsHiddenForAgency: true,
        mondayBriefEnabled: true,
        createdAt: now,
      };

      const user: User = {
        id: userId,
        name: dto.name,
        email: dto.email,
        role: dto.role,
        passwordHash: hashPassword(dto.password),
        activeOrganizationId: orgId,
        createdAt: now,
        lastLoginAt: now,
      };

      await this.db.insertOne("organizations", org);
      await this.db.insertOne("users", user);
      return { user, org };
    });

    await this.audit.record({
      organizationId: created.org.id,
      actor: created.user,
      action: "AUTH_SIGNUP",
      resourceType: "organization",
      resourceId: created.org.id,
      details: { workspaceMode: "LIVE", role: created.user.role },
    });

    const token = signJwt({
      sub: created.user.id,
      email: created.user.email,
      role: created.user.role,
      orgId: created.org.id,
      tokenVersion: created.user.tokenVersion ?? 1,
    });

    return {
      user: this.sanitizeUser(created.user),
      activeOrganization: created.org,
      organizations: [created.org],
      token,
    };
  }

  async login(dto: LoginDto) {
    const user = await this.db.findOne("users", { email: dto.email });
    if (!user || !verifyPassword(dto.password, user.passwordHash)) {
      throw new UnauthorizedException("Invalid email or password.");
    }

    return this.issue(user, dto.code);
  }
  async issue(user: User, code?: string) {
    const orgs = await this.db.findMany("organizations", { memberIds: user.id });
    const activeOrg = orgs.find((o) => o.id === user.activeOrganizationId) ?? orgs[0] ?? null;

    const now = new Date().toISOString();
    const updatedUser = await this.db.runTransaction(async () => {
      const current = await this.db.findOne("users", { id: user.id });
      if (
        !current ||
        current.passwordHash !== user.passwordHash ||
        current.tokenVersion !== user.tokenVersion
      )
        throw new UnauthorizedException("Account changed. Sign in again.");
      const patch = consumeFactor(current, code);
      return (
        (await this.db.updateOne(
          "users",
          { id: user.id },
          {
            ...patch,
            lastLoginAt: now,
            ...(activeOrg ? { activeOrganizationId: activeOrg.id } : {}),
          },
        )) ?? { ...user, lastLoginAt: now }
      );
    });

    if (activeOrg) {
      await this.audit.record({
        organizationId: activeOrg.id,
        actor: updatedUser,
        action: "AUTH_LOGIN",
        resourceType: "user",
        resourceId: updatedUser.id,
      });
    }

    const token = signJwt({
      sub: updatedUser.id,
      email: updatedUser.email,
      role: updatedUser.role,
      orgId: activeOrg?.id ?? "",
      tokenVersion: updatedUser.tokenVersion ?? 1,
    });

    return {
      user: this.sanitizeUser(updatedUser),
      activeOrganization: activeOrg,
      organizations: orgs,
      token,
    };
  }

  async getMe(user: User) {
    const organizations = await this.db.findMany("organizations", {
      memberIds: user.id,
    });
    const activeOrganization =
      organizations.find((o) => o.id === user.activeOrganizationId) ?? organizations[0] ?? null;

    const effectiveRole = resolveEffectiveRole(user, activeOrganization);
    const canViewCogs = canRoleViewCogs(effectiveRole, activeOrganization);
    let billing: ReturnType<typeof billingAccess> | null = null;
    if (activeOrganization) {
      const payer = await billingAccount(this.db, activeOrganization);
      billing = billingAccess(payer);
    }

    const visible = (o: NonNullable<typeof activeOrganization>) => {
      const {billingProfile:_profile,meters:_meters,...safe} = o;
      return safe;
    };
    return {
      ok: true,
      user: this.sanitizeUser(user),
      activeOrganization:activeOrganization?visible(activeOrganization):null,
      organizations:organizations.map(visible),
      billing,
      rbac: {
        effectiveRole,
        canViewCogs,
        canExportTally: effectiveRole === "founder" || effectiveRole === "ca",
      },
    };
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const user = await this.db.findOne("users", { email: dto.email });
    let devResetToken: string | undefined;
    let emailDelivered = false;

    if (user) {
      const rawToken = randomToken(16);
      devResetToken = rawToken;
      await this.db.insertOne("resetTokens", {
        id: `rst_${randomToken(6)}`,
        userId: user.id,
        tokenHash: sha256Hex(rawToken),
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        createdAt: new Date().toISOString(),
      });

      const resetUrl = `${ENV.appPublicUrl}/forgot-password?token=${rawToken}`;
      const res = await this.email.sendTransactional({
        to: user.email,
        subject: "Reset your PulseShelf password",
        text: `Reset your PulseShelf password using this 15-minute link:\n${resetUrl}\n\nReset code: ${rawToken}`,
      });
      emailDelivered = res.delivered;
    }

    return {
      ok: true,
      message: "If an account exists for that email, a reset link has been generated.",
      ...(!emailDelivered && ENV.nodeEnv !== "production" && devResetToken
        ? { devResetToken }
        : {}),
    };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const tokenHash = sha256Hex(dto.token);
    const record = await this.db.findOne("resetTokens", { tokenHash });

    if (!record || record.usedAt || new Date(record.expiresAt).getTime() <= Date.now()) {
      throw new BadRequestException("Invalid or expired reset token.");
    }

    const user = await this.db.findOne("users", { id: record.userId });
    if (!user) {
      throw new NotFoundException("User account not found.");
    }

    await this.db.runTransaction(async () => {
      await this.db.updateOne(
        "users",
        { id: user.id },
        {
          passwordHash: hashPassword(dto.password),
          tokenVersion: (user.tokenVersion ?? 1) + 1,
        },
      );
      await this.db.updateOne(
        "resetTokens",
        { id: record.id },
        { usedAt: new Date().toISOString() },
      );
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "PASSWORD_RESET",
      resourceType: "user",
      resourceId: user.id,
    });

    return { ok: true, message: "Password updated. You can now log in." };
  }
}

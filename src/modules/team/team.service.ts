import {limits,account,access as billingAccess} from "../billing/policy";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ENV } from "../../config/env.config";
import {
  hashPassword,
  randomToken,
  sha256Hex,
  signJwt,
} from "../../common/utils/crypto.util";
import { DatabaseService } from "../../database/database.service";
import type {
  OrgMember,
  TeamInvite,
  User,
  UserRole,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { EmailService } from "../email/email.service";
import type {
  AcceptInviteDto,
  CreateInviteDto,
  UpdateMemberRoleDto,
} from "./dto/team.dto";

@Injectable()
export class TeamService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly email: EmailService
  ) {}

  private mapInviteRoleToUserRole(
    role: "founder" | "ca" | "ops" | "agency_buyer"
  ): UserRole {
    if (role === "ca") return "ca";
    if (role === "ops") return "ops";
    if (role === "agency_buyer") return "agency_buyer";
    return "brand";
  }

  async listTeam(user: User) {
    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    if (!org) throw new NotFoundException("Workspace not found.");

    const memberUsers = await this.db.findMany("users", {
      id: { $in: org.memberIds },
    });

    const members: OrgMember[] =
      org.members && org.members.length > 0
        ? org.members
        : org.memberIds
            .map((uid) => {
              const u = memberUsers.find((x) => x.id === uid);
              if (!u) return null;
              return {
                userId: u.id,
                name: u.name,
                email: u.email,
                role:
                  u.role === "ca"
                    ? "ca"
                    : u.role === "ops"
                      ? "ops"
                      : u.role === "agency" || u.role === "agency_buyer"
                        ? "agency_buyer"
                        : "founder",
                joinedAt: u.createdAt,
              } satisfies OrgMember;
            })
            .filter((x): x is OrgMember => Boolean(x));

    const invites = (
      await this.db.findMany(
        "teamInvites",
        { organizationId: org.id, status: "PENDING" },
        { sort: { createdAt: -1 } }
      )
    ).map(({ token: _omitToken, tokenHash: _omitHash, ...safe }) => safe);

    return { ok: true, members, invites };
  }

  async createInvite(user: User, dto: CreateInviteDto) {
    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    if (!org) throw new NotFoundException("Workspace not found.");

    const rawToken = randomToken(24);
    const invite: TeamInvite = {
      id: `inv_${randomToken(6)}`,
      organizationId: org.id,
      organizationName: org.name,
      email: dto.email,
      role: dto.role,
      tokenHash: sha256Hex(rawToken),
      invitedByUserId: user.id,
      status: "PENDING",
      expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
      createdAt: new Date().toISOString(),
    };

    await this.db.insertOne("teamInvites", invite, { prepend: true });

    const inviteUrl = `${ENV.appPublicUrl}/invite/${rawToken}`;
    const emailDelivery = await this.email.sendTransactional({
      to: dto.email,
      subject: `You're invited to ${org.name} on PulseShelf (${dto.role.toUpperCase()})`,
      text: `${user.name} invited you to join ${org.name} on PulseShelf with role "${dto.role}".\n\nAccept invite: ${inviteUrl}`,
    });

    await this.audit.record({
      organizationId: org.id,
      actor: user,
      action: "TEAM_INVITE_CREATED",
      resourceType: "team_invite",
      resourceId: invite.id,
      details: { email: dto.email, role: dto.role, emailDriver: emailDelivery.driver },
    });

    const { tokenHash: _omitHash, ...publicInvite } = invite;
    return {
      ok: true,
      invite: { ...publicInvite, token: rawToken },
      invitePath: `/invite/${rawToken}`,
      emailDelivery,
    };
  }

  async getInviteByToken(token: string) {
    const hash = sha256Hex(token);
    const inv =
      (await this.db.findOne("teamInvites", { tokenHash: hash })) ??
      (await this.db.findOne("teamInvites", { token }));
    if (
      !inv ||
      inv.status !== "PENDING" ||
      new Date(inv.expiresAt).getTime() < Date.now()
    ) {
      throw new NotFoundException("Invite link is invalid or already used.");
    }
    return {
      ok: true,
      invite: {
        id: inv.id,
        organizationName: inv.organizationName,
        email: inv.email,
        role: inv.role,
        expiresAt: inv.expiresAt,
      },
    };
  }

  async acceptInvite(dto: AcceptInviteDto, currentUser?: User) {
    const hash = sha256Hex(dto.token);
    const result = await this.db.runTransaction(async () => {
      const inv =
        (await this.db.findOne("teamInvites", {
          tokenHash: hash,
          status: "PENDING",
        })) ??
        (await this.db.findOne("teamInvites", {
          token: dto.token,
          status: "PENDING",
        }));
      if (!inv || new Date(inv.expiresAt).getTime() < Date.now()) {
        throw new BadRequestException("Invite token is invalid or expired.");
      }

      if (
        currentUser &&
        currentUser.email.trim().toLowerCase() !== inv.email.trim().toLowerCase()
      ) {
        throw new ForbiddenException(
          "This invite was issued for a different email address."
        );
      }

      const org = await this.db.findOne("organizations", {
        id: inv.organizationId,
      });
      if (!org) throw new NotFoundException("Organization not found.");

      let targetUser = currentUser
        ? await this.db.findOne("users", { id: currentUser.id })
        : await this.db.findOne("users", { email: inv.email });

      const now = new Date().toISOString();
      if(targetUser&&!currentUser)throw new BadRequestException("Sign in to your existing account to accept.")
      if (!targetUser) {
        if (!dto.name || !dto.password) {
          throw new BadRequestException(
            "Enter your name and password to accept this invite."
          );
        }
        targetUser = {
          id: `usr_${randomToken(8)}`,
          name: dto.name,
          email: inv.email,
          role: this.mapInviteRoleToUserRole(inv.role),
          passwordHash: hashPassword(dto.password),
          activeOrganizationId: org.id,
          createdAt: now,
          lastLoginAt: now,
        };
        await this.db.insertOne("users", targetUser);
      } else {
        targetUser =
          (await this.db.updateOne(
            "users",
            { id: targetUser.id },
            {
              activeOrganizationId: org.id,
            }
          )) ?? targetUser;
      }

      const payer=await account(this.db,org);
      if(!billingAccess(payer).writable || (!org.memberIds.includes(targetUser.id)&&org.memberIds.length>=limits(payer).seats)) throw new ForbiddenException("Review subscription and available team seats");
      const memberIds = org.memberIds.includes(targetUser.id)
        ? org.memberIds
        : [...org.memberIds, targetUser.id];
      const members = [...(org.members ?? [])];
      const existingMember = members.find((m) => m.userId === targetUser!.id);
      if (existingMember) {
        if (targetUser.id === org.ownerUserId && inv.role !== "founder") {
          throw new ForbiddenException(
            "Workspace Owner Guard: cannot demote the workspace owner until ownership transfer is implemented."
          );
        }
        if (
          existingMember.role === "founder" &&
          inv.role !== "founder" &&
          this.countActiveFounders(org) <= 1
        ) {
          throw new BadRequestException(
            "Last-Founder Guard: cannot demote the sole remaining founder of this workspace."
          );
        }
        existingMember.role = inv.role;
      } else {
        members.push({
          userId: targetUser.id,
          name: targetUser.name,
          email: targetUser.email,
          role: inv.role,
          joinedAt: now,
        });
      }

      const updatedOrg =
        (await this.db.updateOne(
          "organizations",
          { id: org.id },
          { memberIds, members }
        )) ?? org;

      await this.db.updateOne(
        "teamInvites",
        { id: inv.id },
        { status: "ACCEPTED" }
      );

      return { user: targetUser, org: updatedOrg, inviteId: inv.id, role: inv.role };
    });

    await this.audit.record({
      organizationId: result.org.id,
      actor: result.user,
      action: "TEAM_INVITE_ACCEPTED",
      resourceType: "team_invite",
      resourceId: result.inviteId,
      details: { role: result.role },
    });

    const jwt = signJwt({
      sub: result.user.id,
      email: result.user.email,
      role: result.user.role,
      orgId: result.org.id,
      tokenVersion: result.user.tokenVersion ?? 1,
    });

    return {
      ok: true,
      token: jwt,
      organization: result.org,
      user: {
        id: result.user.id,
        name: result.user.name,
        email: result.user.email,
        role: result.user.role,
      },
    };
  }

  private countActiveFounders(org: { ownerUserId: string; memberIds: string[]; members?: Array<{ userId: string; role: string }> }): number {
    if (org.members && org.members.length > 0) {
      return org.members.filter(
        (m) => m.role === "founder" && org.memberIds.includes(m.userId)
      ).length;
    }
    return org.memberIds.includes(org.ownerUserId) ? 1 : 0;
  }

  async updateMemberRole(
    user: User,
    targetUserId: string,
    dto: UpdateMemberRoleDto
  ) {
    let previousRole = "ops";

    await this.db.runTransaction(async () => {
      const org = await this.db.findOne("organizations", {
        id: user.activeOrganizationId,
      });
      if (!org) throw new NotFoundException("Workspace not found.");
      const targetUser = await this.db.findOne("users", { id: targetUserId });
      if (!targetUser || !org.memberIds.includes(targetUser.id)) {
        throw new NotFoundException("Member not found.");
      }

      const members = [...(org.members ?? [])];
      const existing = members.find((m) => m.userId === targetUserId);
      previousRole =
        existing?.role ??
        (org.ownerUserId === targetUserId ? "founder" : "ops");

      // Last-Founder Guard: prevent demoting the sole remaining founder
      if (
        previousRole === "founder" &&
        dto.role !== "founder" &&
        this.countActiveFounders(org) <= 1
      ) {
        throw new BadRequestException(
          "Last-Founder Guard: cannot demote the sole remaining founder of this workspace."
        );
      }

      // Workspace Owner Guard: prevent demoting the owner until ownership transfer exists
      if (targetUserId === org.ownerUserId && dto.role !== "founder") {
        throw new ForbiddenException(
          "Workspace Owner Guard: cannot demote the workspace owner until ownership transfer is implemented."
        );
      }

      // Update role strictly on this organization's membership so other workspaces are never affected.
      if (existing) {
        existing.role = dto.role;
      } else {
        members.push({
          userId: targetUser.id,
          name: targetUser.name,
          email: targetUser.email,
          role: dto.role,
          joinedAt: targetUser.createdAt,
        });
      }

      await this.db.updateOne("organizations", { id: org.id }, { members });
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "MEMBER_ROLE_CHANGED",
      resourceType: "user",
      resourceId: targetUserId,
      details: {
        before: { role: previousRole },
        after: { role: dto.role },
      },
    });

    return { ok: true };
  }

  async revokeMember(user: User, targetUserId: string) {
    let previousRole = "ops";

    await this.db.runTransaction(async () => {
      const org = await this.db.findOne("organizations", {
        id: user.activeOrganizationId,
      });
      if (!org) throw new NotFoundException("Workspace not found.");
      const targetUser = await this.db.findOne("users", { id: targetUserId });
      if (!targetUser || !org.memberIds.includes(targetUser.id)) {
        throw new NotFoundException("Member not found.");
      }

      const existing = (org.members ?? []).find(
        (m) => m.userId === targetUserId
      );
      previousRole =
        existing?.role ??
        (org.ownerUserId === targetUserId ? "founder" : "ops");

      if (
        previousRole === "founder" &&
        this.countActiveFounders(org) <= 1
      ) {
        throw new BadRequestException(
          "Last-Founder Guard: cannot remove the sole remaining founder of this workspace."
        );
      }

      // Workspace Owner Guard: prevent removing the owner until ownership transfer exists
      if (targetUserId === org.ownerUserId) {
        throw new ForbiddenException(
          "Workspace Owner Guard: cannot remove the workspace owner until ownership transfer is implemented."
        );
      }

      const nextMemberIds = org.memberIds.filter((id) => id !== targetUserId);
      const nextMembers = (org.members ?? []).filter(
        (m) => m.userId !== targetUserId
      );

      await this.db.updateOne(
        "organizations",
        { id: org.id },
        { memberIds: nextMemberIds, members: nextMembers }
      );

      // Instant JWT revocation: bump target user's tokenVersion
      await this.db.updateOne(
        "users",
        { id: targetUserId },
        { tokenVersion: (targetUser.tokenVersion ?? 1) + 1 }
      );
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "MEMBER_REVOKED",
      resourceType: "user",
      resourceId: targetUserId,
      details: {
        before: { role: previousRole, active: true },
        after: { active: false },
      },
    });

    return { ok: true, revokedUserId: targetUserId };
  }
}

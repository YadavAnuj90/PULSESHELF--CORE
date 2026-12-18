import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Secret, TOTP } from "otpauth";
import { ENV } from "../../config/env.config";
import {
  constantTimeEqual,
  hashArgon2id,
  randomToken,
  sha256Hex,
  signPlatformJwt,
  verifyArgon2id,
  verifyArgon2idDummy,
  verifyPlatformJwt,
} from "../../common/utils/crypto.util";
import { PlatformLockoutService } from "../../common/utils/lockout.util";
import { DatabaseService } from "../../database/database.service";
import type {
  PlatformMfaChallenge,
  PlatformSession,
  PlatformUser,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { open as openIdentitySecret, seal as sealIdentitySecret } from "../auth/identity";
import type {
  PlatformAcceptInviteDto,
  PlatformChangePasswordDto,
  PlatformLoginDto,
  PlatformMfaEnrollConfirmDto,
  PlatformMfaEnrollStartDto,
  PlatformMfaVerifyDto,
  PlatformReauthDto,
} from "./dto/platform-auth.dto";

export interface PlatformRequestMeta {
  ip: string;
  userAgent: string;
}

export function sanitizePlatformUser(u: PlatformUser) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    status: u.status,
    mfaEnabled: u.mfaEnabled,
    tokenVersion: u.tokenVersion,
    backupCodesRemaining: u.backupCodesHashed?.length ?? 0,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt ?? null,
  };
}

@Injectable()
export class PlatformAuthService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly lockout: PlatformLockoutService,
  ) {}

  private normalizeCode(raw: string): string {
    return raw.trim().toUpperCase().replace(/\s+/g, "");
  }

  private generateBackupCodes(): { plaintext: string[]; hashed: string[] } {
    const plaintext: string[] = [];
    const hashed: string[] = [];
    for (let i = 0; i < 10; i++) {
      const code = `PS-${randomToken(2).toUpperCase()}-${randomToken(2).toUpperCase()}`;
      plaintext.push(code);
      hashed.push(sha256Hex(this.normalizeCode(code)));
    }
    return { plaintext, hashed };
  }

  private async issueChallenge(
    user: PlatformUser,
    kind: "verify" | "enroll",
  ): Promise<string> {
    const rawSecret = randomToken(24);
    const challengeId = `pch_${randomToken(8)}`;
    const now = Date.now();
    const record: PlatformMfaChallenge = {
      id: challengeId,
      tokenHash: sha256Hex(rawSecret),
      userId: user.id,
      kind,
      attempts: 0,
      maxAttempts: 5,
      expiresAt: new Date(now + 5 * 60_000).toISOString(),
      createdAt: new Date(now).toISOString(),
    };
    await this.db.insertOne("platformMfaChallenges", record);
    return signPlatformJwt(
      {
        sub: user.id,
        email: user.email,
        sid: challengeId,
        jti: rawSecret,
        kind: kind === "enroll" ? "mfa_enroll" : "mfa_challenge",
        tokenVersion: user.tokenVersion ?? 1,
      },
      300,
    );
  }

  private async loadValidChallenge(
    challengeToken: string,
    expectedKind: "verify" | "enroll",
  ): Promise<{ challenge: PlatformMfaChallenge; user: PlatformUser }> {
    const claims = verifyPlatformJwt(challengeToken);
    const expectedJwtKind = expectedKind === "enroll" ? "mfa_enroll" : "mfa_challenge";
    if (!claims || claims.kind !== expectedJwtKind || !claims.jti || !claims.sid) {
      throw new UnauthorizedException("Invalid or expired MFA challenge.");
    }

    const challenge = await this.db.findOne("platformMfaChallenges", {
      id: claims.sid,
    });
    if (
      !challenge ||
      challenge.kind !== expectedKind ||
      challenge.userId !== claims.sub ||
      challenge.usedAt ||
      Date.now() >= Date.parse(challenge.expiresAt) ||
      challenge.attempts >= challenge.maxAttempts ||
      !constantTimeEqual(challenge.tokenHash, sha256Hex(claims.jti))
    ) {
      throw new UnauthorizedException("MFA challenge expired, consumed, or locked.");
    }

    const user = await this.db.findOne("platformUsers", { id: challenge.userId });
    if (!user || user.status !== "ACTIVE" || (user.tokenVersion ?? 1) !== claims.tokenVersion) {
      throw new UnauthorizedException("Invalid platform account state.");
    }

    return { challenge, user };
  }

  private async bumpChallengeFailure(challenge: PlatformMfaChallenge) {
    const nextAttempts = challenge.attempts + 1;
    await this.db.updateOne(
      "platformMfaChallenges",
      { id: challenge.id },
      {
        attempts: nextAttempts,
        ...(nextAttempts >= challenge.maxAttempts
          ? { usedAt: new Date().toISOString() }
          : {}),
      },
    );
  }

  private verifyTotpAgainstEncrypted(
    userId: string,
    encryptedSecret: string,
    rawCode: string,
    lastUsedStep?: number,
  ): { valid: boolean; step?: number } {
    const secretBase32 = openIdentitySecret(encryptedSecret, userId);
    const cleanCode = rawCode.trim().replace(/\s+/g, "");
    const nowMs = Date.now();
    const delta = new TOTP({ secret: secretBase32 }).validate({
      token: cleanCode,
      window: 1,
      timestamp: nowMs,
    });
    if (delta === null) return { valid: false };
    const step = Math.floor(nowMs / 30_000) + delta;
    if (lastUsedStep !== undefined && step <= lastUsedStep) {
      // Block TOTP replay inside same time step
      return { valid: false };
    }
    return { valid: true, step };
  }

  private async createSession(
    user: PlatformUser,
    meta: PlatformRequestMeta,
  ): Promise<{ session: PlatformSession; sessionToken: string; csrfToken: string }> {
    const nowMs = Date.now();
    const session: PlatformSession = {
      id: `pses_${randomToken(10)}`,
      userId: user.id,
      createdAt: new Date(nowMs).toISOString(),
      lastSeenAt: new Date(nowMs).toISOString(),
      absoluteExpiresAt: new Date(nowMs + ENV.platformSessionMaxMs).toISOString(),
      ip: meta.ip || "unknown",
      userAgent: (meta.userAgent || "unknown").slice(0, 256),
    };
    await this.db.insertOne("platformSessions", session);

    const sessionToken = signPlatformJwt(
      {
        sub: user.id,
        email: user.email,
        sid: session.id,
        kind: "session",
        tokenVersion: user.tokenVersion ?? 1,
      },
      Math.floor(ENV.platformSessionMaxMs / 1000),
    );
    const csrfToken = randomToken(24);
    return { session, sessionToken, csrfToken };
  }

  async login(dto: PlatformLoginDto, meta: PlatformRequestMeta) {
    const block = await this.lockout.checkBlocked(meta.ip, dto.email);
    if (block.blocked) {
      throw new HttpException(
        {
          ok: false,
          error: `Too many failed sign-in attempts. Retry in ${block.retryAfterSec}s.`,
          retryAfterSec: block.retryAfterSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.db.findOne("platformUsers", { email: dto.email });
    const passwordOk =
      user && user.passwordHash
        ? await verifyArgon2id(dto.password, user.passwordHash)
        : (await verifyArgon2idDummy(dto.password), false);

    if (!user || !passwordOk || user.status !== "ACTIVE") {
      await this.lockout.recordFailure(meta.ip, dto.email);
      if (user) {
        await this.db.updateOne(
          "platformUsers",
          { id: user.id },
          { failedAttempts: (user.failedAttempts ?? 0) + 1 },
        );
      }
      await this.audit.recordPlatformFailureEvent({
        ip: meta.ip,
        accountKey: dto.email,
        actor: user
          ? { id: user.id, email: user.email, role: user.role }
          : { id: "anonymous", email: dto.email, role: "unknown" },
        action: "PLATFORM_LOGIN_FAILED",
        resourceType: "platform_auth",
        reason: "Invalid credentials or inactive status",
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException("Invalid credentials.");
    }

    const kind = user.mfaEnabled && user.mfaSecretEnc ? "verify" : "enroll";
    const challengeToken = await this.issueChallenge(user, kind);

    return {
      ok: true,
      mfaRequired: true,
      enrollRequired: kind === "enroll",
      challengeToken,
    };
  }

  async enrollMfaStart(dto: PlatformMfaEnrollStartDto) {
    const { user } = await this.loadValidChallenge(dto.challengeToken, "enroll");
    if (user.mfaEnabled && user.mfaSecretEnc) {
      throw new BadRequestException("MFA is already enrolled for this account.");
    }

    const secret = new Secret({ size: 20 });
    const totp = new TOTP({
      issuer: "PulseShelf Admin",
      label: user.email,
      algorithm: "SHA1",
      digits: 6,
      period: 30,
      secret,
    });
    const sealed = sealIdentitySecret(secret.base32, user.id);
    await this.db.updateOne(
      "platformUsers",
      { id: user.id },
      {
        pendingMfaSecretEnc: sealed,
        pendingMfaExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    );

    return {
      ok: true,
      secret: secret.base32,
      otpauthUri: totp.toString(),
    };
  }

  async enrollMfaConfirm(dto: PlatformMfaEnrollConfirmDto, meta: PlatformRequestMeta) {
    const { challenge, user } = await this.loadValidChallenge(dto.challengeToken, "enroll");
    if (user.mfaEnabled && user.mfaSecretEnc) {
      throw new BadRequestException("MFA is already enrolled.");
    }
    if (
      !user.pendingMfaSecretEnc ||
      !user.pendingMfaExpiresAt ||
      Date.now() > Date.parse(user.pendingMfaExpiresAt)
    ) {
      throw new BadRequestException("MFA enrollment expired. Restart enrollment.");
    }

    const check = this.verifyTotpAgainstEncrypted(
      user.id,
      user.pendingMfaSecretEnc,
      dto.code,
    );
    if (!check.valid || check.step === undefined) {
      await this.bumpChallengeFailure(challenge);
      await this.lockout.recordFailure(meta.ip, user.email);
      await this.audit.recordPlatformFailureEvent({
        ip: meta.ip,
        accountKey: user.email,
        actor: user,
        action: "PLATFORM_MFA_FAILED",
        resourceType: "platform_mfa",
        reason: "Invalid TOTP during enrollment confirmation",
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException("Invalid authenticator code.");
    }

    const backup = this.generateBackupCodes();
    const nowIso = new Date().toISOString();

    const updatedUser = await this.db.runTransaction(async () => {
      await this.db.updateOne(
        "platformMfaChallenges",
        { id: challenge.id },
        { usedAt: nowIso },
      );
      return (
        (await this.db.updateOne(
          "platformUsers",
          { id: user.id },
          {
            mfaEnabled: true,
            mfaSecretEnc: user.pendingMfaSecretEnc,
            pendingMfaSecretEnc: "",
            pendingMfaExpiresAt: "",
            lastTotpStep: check.step,
            backupCodesHashed: backup.hashed,
            failedAttempts: 0,
            lastLoginAt: nowIso,
          },
        )) ?? user
      );
    });

    await this.lockout.resetFailures(meta.ip, updatedUser.email);
    const { session, sessionToken, csrfToken } = await this.createSession(
      updatedUser,
      meta,
    );

    await this.audit.recordPlatformEvent({
      actor: updatedUser,
      action: "PLATFORM_MFA_ENROLLED",
      resourceType: "platform_user",
      resourceId: updatedUser.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    await this.audit.recordPlatformEvent({
      actor: updatedUser,
      action: "PLATFORM_LOGIN_SUCCESS",
      resourceType: "platform_session",
      resourceId: session.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    return {
      user: sanitizePlatformUser(updatedUser),
      sessionToken,
      csrfToken,
      backupCodes: backup.plaintext,
    };
  }

  async verifyMfa(dto: PlatformMfaVerifyDto, meta: PlatformRequestMeta) {
    const block = await this.lockout.checkBlocked(meta.ip);
    if (block.blocked) {
      throw new HttpException(
        { ok: false, error: `Too many failed MFA attempts. Retry in ${block.retryAfterSec}s.` },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const { challenge, user } = await this.loadValidChallenge(dto.challengeToken, "verify");
    if (!user.mfaEnabled || !user.mfaSecretEnc) {
      throw new BadRequestException("MFA enrollment required.");
    }

    const normalized = this.normalizeCode(dto.code);
    const codeHash = sha256Hex(normalized);
    let matchedBackupIdx = -1;
    for (let i = 0; i < (user.backupCodesHashed?.length ?? 0); i++) {
      if (constantTimeEqual(user.backupCodesHashed[i], codeHash)) {
        matchedBackupIdx = i;
        break;
      }
    }

    let totpStep: number | undefined;
    let backupCodeUsed = false;

    if (matchedBackupIdx >= 0) {
      backupCodeUsed = true;
    } else {
      const check = this.verifyTotpAgainstEncrypted(
        user.id,
        user.mfaSecretEnc,
        dto.code,
        user.lastTotpStep,
      );
      if (!check.valid || check.step === undefined) {
        await this.bumpChallengeFailure(challenge);
        await this.lockout.recordFailure(meta.ip, user.email);
        await this.audit.recordPlatformFailureEvent({
          ip: meta.ip,
          accountKey: user.email,
          actor: user,
          action: "PLATFORM_MFA_FAILED",
          resourceType: "platform_mfa",
          reason: "Invalid or replayed TOTP/backup code",
          userAgent: meta.userAgent,
        });
        throw new UnauthorizedException("Invalid or expired MFA code.");
      }
      totpStep = check.step;
    }

    const nowIso = new Date().toISOString();
    const nextBackupCodes = backupCodeUsed
      ? user.backupCodesHashed.filter((_, idx) => idx !== matchedBackupIdx)
      : user.backupCodesHashed;

    const updatedUser = await this.db.runTransaction(async () => {
      await this.db.updateOne(
        "platformMfaChallenges",
        { id: challenge.id },
        { usedAt: nowIso },
      );
      return (
        (await this.db.updateOne(
          "platformUsers",
          { id: user.id },
          {
            ...(totpStep !== undefined ? { lastTotpStep: totpStep } : {}),
            backupCodesHashed: nextBackupCodes,
            failedAttempts: 0,
            lastLoginAt: nowIso,
          },
        )) ?? user
      );
    });

    await this.lockout.resetFailures(meta.ip, updatedUser.email);
    const { session, sessionToken, csrfToken } = await this.createSession(
      updatedUser,
      meta,
    );

    await this.audit.recordPlatformEvent({
      actor: updatedUser,
      action: "PLATFORM_MFA_VERIFIED",
      resourceType: "platform_session",
      resourceId: session.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      details: { backupCodeUsed },
    });
    await this.audit.recordPlatformEvent({
      actor: updatedUser,
      action: "PLATFORM_LOGIN_SUCCESS",
      resourceType: "platform_session",
      resourceId: session.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    return {
      user: sanitizePlatformUser(updatedUser),
      sessionToken,
      csrfToken,
      backupCodeUsed,
    };
  }

  async logout(user: PlatformUser, session: PlatformSession, meta: PlatformRequestMeta) {
    await this.db.updateOne(
      "platformSessions",
      { id: session.id },
      { revokedAt: new Date().toISOString() },
    );
    await this.audit.recordPlatformEvent({
      actor: user,
      action: "PLATFORM_LOGOUT",
      resourceType: "platform_session",
      resourceId: session.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    return { ok: true };
  }

  getMe(user: PlatformUser, session: PlatformSession) {
    return {
      ok: true,
      user: sanitizePlatformUser(user),
      session: {
        id: session.id,
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt,
        absoluteExpiresAt: session.absoluteExpiresAt,
        ip: session.ip,
      },
    };
  }

  async listSessions(user: PlatformUser) {
    const all = await this.db.findMany(
      "platformSessions",
      { userId: user.id },
      { sort: { createdAt: -1 } },
    );
    const active = all.filter(
      (s) => !s.revokedAt && Date.now() < Date.parse(s.absoluteExpiresAt),
    );
    return { ok: true, sessions: active };
  }

  async revokeSession(
    actor: PlatformUser,
    sessionId: string,
    meta: PlatformRequestMeta,
  ) {
    const target = await this.db.findOne("platformSessions", { id: sessionId });
    if (!target) {
      throw new NotFoundException("Platform session not found.");
    }
    if (target.userId !== actor.id && actor.role !== "super_admin") {
      throw new ForbiddenException("Cannot revoke another operator's session.");
    }
    await this.db.updateOne(
      "platformSessions",
      { id: target.id },
      { revokedAt: new Date().toISOString() },
    );
    await this.audit.recordPlatformEvent({
      actor,
      action: "PLATFORM_SESSION_REVOKED",
      resourceType: "platform_session",
      resourceId: target.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    return { ok: true, revokedSessionId: target.id };
  }

  async reauth(
    user: PlatformUser,
    session: PlatformSession,
    dto: PlatformReauthDto,
    meta: PlatformRequestMeta,
  ) {
    const passwordOk =
      user.passwordHash && (await verifyArgon2id(dto.password, user.passwordHash));

    let mfaOk = false;
    let nextStep: number | undefined;
    let nextBackups = user.backupCodesHashed;

    if (passwordOk && user.mfaEnabled && user.mfaSecretEnc) {
      const normalized = this.normalizeCode(dto.code);
      const codeHash = sha256Hex(normalized);
      const backupIdx = user.backupCodesHashed.findIndex((h) =>
        constantTimeEqual(h, codeHash),
      );
      if (backupIdx >= 0) {
        mfaOk = true;
        nextBackups = user.backupCodesHashed.filter((_, idx) => idx !== backupIdx);
      } else {
        const res = this.verifyTotpAgainstEncrypted(
          user.id,
          user.mfaSecretEnc,
          dto.code,
          user.lastTotpStep,
        );
        if (res.valid && res.step !== undefined) {
          mfaOk = true;
          nextStep = res.step;
        }
      }
    }

    if (!passwordOk || !mfaOk) {
      await this.audit.recordPlatformFailureEvent({
        ip: meta.ip,
        accountKey: user.email,
        actor: user,
        action: "PLATFORM_REAUTH_FAILED",
        resourceType: "platform_auth",
        reason: "Re-authentication failed password or MFA verification",
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException("Invalid password or MFA code.");
    }

    await this.db.updateOne("platformUsers", { id: user.id }, {
      ...(nextStep !== undefined ? { lastTotpStep: nextStep } : {}),
      backupCodesHashed: nextBackups,
    });

    const reauthToken = signPlatformJwt(
      {
        sub: user.id,
        email: user.email,
        sid: session.id,
        kind: "reauth",
        tokenVersion: user.tokenVersion ?? 1,
      },
      300,
    );

    await this.audit.recordPlatformEvent({
      actor: user,
      action: "PLATFORM_REAUTH_SUCCESS",
      resourceType: "platform_session",
      resourceId: session.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    return { ok: true, reauthToken, expiresInSec: 300 };
  }

  assertValidReauthHeader(
    reauthHeader: string | undefined,
    user: PlatformUser,
    session: PlatformSession,
  ) {
    if (!reauthHeader) {
      throw new ForbiddenException("Re-authentication header (x-platform-reauth) required.");
    }
    const claims = verifyPlatformJwt(reauthHeader.trim());
    if (
      !claims ||
      claims.aud !== "platform" ||
      claims.kind !== "reauth" ||
      claims.sub !== user.id ||
      claims.sid !== session.id ||
      claims.tokenVersion !== (user.tokenVersion ?? 1)
    ) {
      throw new ForbiddenException("Invalid or expired re-authentication token.");
    }
  }

  async changePassword(
    user: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    dto: PlatformChangePasswordDto,
    meta: PlatformRequestMeta,
  ) {
    this.assertValidReauthHeader(reauthHeader, user, session);

    const currentOk =
      user.passwordHash && (await verifyArgon2id(dto.currentPassword, user.passwordHash));
    if (!currentOk) {
      throw new UnauthorizedException("Current password is incorrect.");
    }
    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException("New password must differ from current password.");
    }

    const nextHash = await hashArgon2id(dto.newPassword);
    const nextVersion = (user.tokenVersion ?? 1) + 1;
    const nowIso = new Date().toISOString();

    await this.db.runTransaction(async () => {
      await this.db.updateOne(
        "platformUsers",
        { id: user.id },
        { passwordHash: nextHash, tokenVersion: nextVersion },
      );
      const userSessions = await this.db.findMany("platformSessions", { userId: user.id });
      for (const s of userSessions) {
        if (s.id !== session.id && !s.revokedAt) {
          await this.db.updateOne("platformSessions", { id: s.id }, { revokedAt: nowIso });
        }
      }
    });

    const refreshedSessionToken = signPlatformJwt(
      {
        sub: user.id,
        email: user.email,
        sid: session.id,
        kind: "session",
        tokenVersion: nextVersion,
      },
      Math.floor(ENV.platformSessionMaxMs / 1000),
    );

    await this.audit.recordPlatformEvent({
      actor: user,
      action: "PLATFORM_PASSWORD_CHANGED",
      resourceType: "platform_user",
      resourceId: user.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    return { ok: true, sessionToken: refreshedSessionToken };
  }

  async regenerateBackupCodes(
    user: PlatformUser,
    session: PlatformSession,
    reauthHeader: string | undefined,
    meta: PlatformRequestMeta,
  ) {
    this.assertValidReauthHeader(reauthHeader, user, session);
    const backup = this.generateBackupCodes();
    await this.db.updateOne(
      "platformUsers",
      { id: user.id },
      { backupCodesHashed: backup.hashed },
    );
    await this.audit.recordPlatformEvent({
      actor: user,
      action: "PLATFORM_BACKUP_CODES_REGENERATED",
      resourceType: "platform_user",
      resourceId: user.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    return { ok: true, backupCodes: backup.plaintext };
  }

  async acceptInvite(dto: PlatformAcceptInviteDto, meta: PlatformRequestMeta) {
    const tokenHash = sha256Hex(dto.token);
    const nowIso = new Date().toISOString();

    const updatedUser = await this.db.runTransaction(async () => {
      const invite = await this.db.findOne("platformInvites", { tokenHash });
      if (
        !invite ||
        invite.usedAt ||
        invite.revokedAt ||
        Date.now() >= Date.parse(invite.expiresAt)
      ) {
        throw new BadRequestException("Platform invite token is invalid or expired.");
      }

      await this.db.updateOne(
        "platformInvites",
        { id: invite.id },
        { usedAt: nowIso },
      );

      const passwordHash = await hashArgon2id(dto.password);
      const existing = await this.db.findOne("platformUsers", { email: invite.email });
      if (existing) {
        return (
          (await this.db.updateOne(
            "platformUsers",
            { id: existing.id },
            {
              name: dto.name,
              passwordHash,
              role: invite.role,
              status: "ACTIVE",
              mfaEnabled: false,
              mfaSecretEnc: "",
              backupCodesHashed: [],
              tokenVersion: (existing.tokenVersion ?? 1) + 1,
            },
          )) ?? existing
        );
      }

      const created: PlatformUser = {
        id: `pusr_${randomToken(8)}`,
        email: invite.email,
        name: dto.name,
        passwordHash,
        role: invite.role,
        status: "ACTIVE",
        mfaEnabled: false,
        backupCodesHashed: [],
        tokenVersion: 1,
        createdBy: invite.createdBy,
        createdAt: nowIso,
        failedAttempts: 0,
      };
      await this.db.insertOne("platformUsers", created);
      return created;
    });

    await this.audit.recordPlatformEvent({
      actor: updatedUser,
      action: "PLATFORM_INVITE_ACCEPTED",
      resourceType: "platform_user",
      resourceId: updatedUser.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    const challengeToken = await this.issueChallenge(updatedUser, "enroll");
    return {
      ok: true,
      mfaRequired: true,
      enrollRequired: true,
      challengeToken,
      user: sanitizePlatformUser(updatedUser),
    };
  }
}

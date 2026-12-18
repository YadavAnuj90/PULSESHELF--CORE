import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AuditLog,
  DatabaseSchema,
  PlatformInvite,
  PlatformUser,
} from "../src/database/database.types";

function sha256Hex(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function appendAudit(
  db: Partial<DatabaseSchema>,
  action: "PLATFORM_MIGRATION_APPLIED" | "PLATFORM_MIGRATION_ROLLED_BACK",
  details: Record<string, unknown>,
) {
  const logs = (db.auditLogs ??= []);
  const platLogs = logs
    .filter((l) => l.organizationId === "PLATFORM")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const latest = platLogs[0];
  const prevHash = latest?.entryHash ?? "GENESIS";
  const sequence = (latest?.sequence ?? 0) + 1;
  const createdAt = new Date(
    Math.max(Date.now(), latest ? Date.parse(latest.createdAt) + 1 : 0),
  ).toISOString();
  const entryHash = sha256Hex(
    [prevHash, "PLATFORM", "migration:superadmins", action, createdAt, JSON.stringify(details)].join("|"),
  );
  const entry: AuditLog = {
    id: `aud_${crypto.randomBytes(8).toString("hex")}`,
    organizationId: "PLATFORM",
    sequence,
    actorType: "system",
    actorId: "migration:superadmins",
    actorUserId: "migration:superadmins",
    actorEmail: "system@pulseshelf.local",
    actorRole: "system",
    action,
    resourceType: "platform_superadmin_migration",
    details,
    prevHash,
    entryHash,
    createdAt,
  };
  logs.unshift(entry);
}

export interface SuperAdminMigrationResult {
  mode: "dry-run" | "apply" | "rollback";
  candidateCount: number;
  candidateEmails: string[];
  migratedCount: number;
  invitesCreated: Array<{ email: string; invitePath: string; expiresAt: string }>;
  rolledBackCount: number;
  backupPath?: string;
}

export async function runSuperAdminMigration(opts: {
  mode: "dry-run" | "apply" | "rollback";
  allowlistEmails?: string[];
  dataFile?: string;
  backupDir?: string;
  backupFile?: string;
}): Promise<SuperAdminMigrationResult> {
  const dataFile = path.resolve(
    opts.dataFile ?? process.env.DATA_FILE ?? path.resolve(process.cwd(), "data", "db.json"),
  );
  const backupDir = path.resolve(opts.backupDir ?? path.resolve(process.cwd(), "backups"));

  const envAllowlist = (process.env.SUPERADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const db: Partial<DatabaseSchema> = fs.existsSync(dataFile)
    ? (JSON.parse(fs.readFileSync(dataFile, "utf8")) as Partial<DatabaseSchema>)
    : {};
  const users = (db.users ??= []);
  const platformUsers = (db.platformUsers ??= []);
  const platformInvites = (db.platformInvites ??= []);

  const dbFlaggedEmails = users
    .filter((u) => u.isSuperAdmin === true)
    .map((u) => u.email.trim().toLowerCase());

  const candidateEmails = Array.from(
    new Set([
      ...(opts.allowlistEmails ?? []).map((e) => e.trim().toLowerCase()),
      ...envAllowlist,
      ...dbFlaggedEmails,
    ].filter(Boolean)),
  ).sort();

  if (opts.mode === "dry-run") {
    return {
      mode: "dry-run",
      candidateCount: candidateEmails.length,
      candidateEmails,
      migratedCount: 0,
      invitesCreated: [],
      rolledBackCount: 0,
    };
  }

  const MIGRATION_TAG = "phase1a_superadmin_conversion";

  if (opts.mode === "apply") {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const backupPath = path.join(backupDir, `superadmins-backup-${stamp}.json`);
    const flaggedUsers = users.filter((u) => u.isSuperAdmin === true).map((u) => ({ id: u.id, email: u.email }));
    fs.writeFileSync(
      backupPath,
      JSON.stringify({ createdAt: new Date().toISOString(), flaggedUsers }, null, 2),
      { mode: 0o600 },
    );

    let migratedCount = 0;
    const invitesCreated: Array<{ email: string; invitePath: string; expiresAt: string }> = [];
    const nowIso = new Date().toISOString();

    for (const email of candidateEmails) {
      if (platformUsers.some((p) => p.email.toLowerCase() === email)) {
        continue;
      }
      const customerMatch = users.find((u) => u.email.toLowerCase() === email);
      // NEVER copy customer passwordHash; leave account in INVITED state + short-lived invite link
      const pUser: PlatformUser = {
        id: `pusr_${crypto.randomBytes(8).toString("hex")}`,
        email,
        name: customerMatch?.name ?? "Migrated Super Admin",
        passwordHash: "",
        role: "super_admin",
        status: "INVITED",
        mfaEnabled: false,
        backupCodesHashed: [],
        tokenVersion: 1,
        createdBy: "migration:superadmins",
        createdAt: nowIso,
        failedAttempts: 0,
        migrationTag: MIGRATION_TAG,
      };
      platformUsers.push(pUser);

      const rawToken = crypto.randomBytes(24).toString("hex");
      const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      const invite: PlatformInvite = {
        id: `pinv_${crypto.randomBytes(8).toString("hex")}`,
        tokenHash: sha256Hex(rawToken),
        email,
        role: "super_admin",
        expiresAt,
        createdBy: "migration:superadmins",
        createdAt: nowIso,
        migrationTag: MIGRATION_TAG,
      };
      platformInvites.push(invite);
      invitesCreated.push({ email, invitePath: `/admin/accept-invite/${rawToken}`, expiresAt });
      migratedCount += 1;
    }

    for (const u of users) {
      if (u.isSuperAdmin === true) {
        delete u.isSuperAdmin;
      }
    }

    appendAudit(db, "PLATFORM_MIGRATION_APPLIED", {
      migration: MIGRATION_TAG,
      migratedCount,
      emails: candidateEmails,
    });
    fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), "utf8");

    return {
      mode: "apply",
      candidateCount: candidateEmails.length,
      candidateEmails,
      migratedCount,
      invitesCreated,
      rolledBackCount: 0,
      backupPath,
    };
  }

  // rollback
  let rolledBackCount = 0;
  const targetBackup =
    opts.backupFile ??
    (fs.existsSync(backupDir)
      ? fs
          .readdirSync(backupDir)
          .filter((f) => f.startsWith("superadmins-backup-") && f.endsWith(".json"))
          .sort()
          .at(-1)
      : undefined);

  if (targetBackup) {
    const fullPath = path.isAbsolute(targetBackup) ? targetBackup : path.join(backupDir, targetBackup);
    const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8")) as {
      flaggedUsers?: Array<{ id: string }>;
    };
    const flaggedSet = new Set((parsed.flaggedUsers ?? []).map((x) => x.id));
    for (const u of users) {
      if (flaggedSet.has(u.id)) {
        u.isSuperAdmin = true;
      }
    }
  }

  const prevUserLen = platformUsers.length;
  db.platformUsers = platformUsers.filter((p) => p.migrationTag !== MIGRATION_TAG);
  db.platformInvites = platformInvites.filter((i) => i.migrationTag !== MIGRATION_TAG);
  rolledBackCount = prevUserLen - db.platformUsers.length;

  appendAudit(db, "PLATFORM_MIGRATION_ROLLED_BACK", {
    migration: MIGRATION_TAG,
    rolledBackCount,
  });
  fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), "utf8");

  return {
    mode: "rollback",
    candidateCount: candidateEmails.length,
    candidateEmails,
    migratedCount: 0,
    invitesCreated: [],
    rolledBackCount,
  };
}

const isCli =
  typeof require !== "undefined"
    ? require.main === module
    : Boolean(
        process.argv[1] &&
          path.resolve(process.argv[1]).toLowerCase() ===
            path.resolve(process.cwd(), "scripts", "migrate-superadmins.ts").toLowerCase(),
      );

if (isCli) {
  const args = process.argv.slice(2);
  const mode = args.includes("--rollback")
    ? "rollback"
    : args.includes("--apply")
      ? "apply"
      : "dry-run";
  const getArg = (flag: string) => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const allowArg = getArg("--allowlist");
  void runSuperAdminMigration({
    mode,
    allowlistEmails: allowArg ? allowArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    dataFile: getArg("--data-file"),
    backupDir: getArg("--backup-dir"),
    backupFile: getArg("--backup-file"),
  })
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

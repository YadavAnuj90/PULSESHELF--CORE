import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSchema, TeamInvite } from "../src/database/database.types";

type LegacyTeamInvite = TeamInvite & {
  token?: string;
  migratedAt?: string;
  migrationTag?: string;
};

export interface PendingInvitesMigrationResult {
  mode: "dry-run" | "apply" | "rollback";
  totalInvites: number;
  legacyPlaintextCount: number;
  alreadyHashedCount: number;
  migratedCount: number;
  rolledBackCount: number;
  backupPath?: string;
}

function sha256Hex(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function sealBackupPayload(plaintext: string, keySecret: string): string {
  const key = crypto.createHash("sha256").update(`ps-backup:${keySecret}`).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${enc.toString("hex")}`;
}

function openBackupPayload(sealed: string, keySecret: string): string {
  const [, ivHex, tagHex, dataHex] = sealed.split(":");
  const key = crypto.createHash("sha256").update(`ps-backup:${keySecret}`).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

export async function runPendingInvitesMigration(opts: {
  mode: "dry-run" | "apply" | "rollback";
  dataFile?: string;
  backupDir?: string;
  backupFile?: string;
  backupKey?: string;
}): Promise<PendingInvitesMigrationResult> {
  const dataFile = path.resolve(
    opts.dataFile ?? process.env.DATA_FILE ?? path.resolve(process.cwd(), "data", "db.json"),
  );
  const backupDir = path.resolve(
    opts.backupDir ?? path.resolve(process.cwd(), "backups"),
  );
  const backupKey = opts.backupKey ?? process.env.JWT_SECRET ?? "pulseshelf-dev-backup-key";

  if (!fs.existsSync(dataFile)) {
    return {
      mode: opts.mode,
      totalInvites: 0,
      legacyPlaintextCount: 0,
      alreadyHashedCount: 0,
      migratedCount: 0,
      rolledBackCount: 0,
    };
  }

  const rawDb = fs.readFileSync(dataFile, "utf8");
  const db = JSON.parse(rawDb) as Partial<DatabaseSchema> & {
    teamInvites?: LegacyTeamInvite[];
  };
  const invites: LegacyTeamInvite[] = Array.isArray(db.teamInvites) ? db.teamInvites : [];

  const legacyInvites = invites.filter(
    (inv) => typeof inv.token === "string" && inv.token.length > 0,
  );
  const alreadyHashed = invites.filter((inv) => !inv.token && Boolean(inv.tokenHash));

  if (opts.mode === "dry-run") {
    return {
      mode: "dry-run",
      totalInvites: invites.length,
      legacyPlaintextCount: legacyInvites.length,
      alreadyHashedCount: alreadyHashed.length,
      migratedCount: 0,
      rolledBackCount: 0,
    };
  }

  if (opts.mode === "apply") {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const backupPath = path.join(backupDir, `pending-invites-backup-${stamp}.json`);
    const backupRecords = legacyInvites.map((inv) => ({
      id: inv.id,
      organizationId: inv.organizationId,
      hadTokenHash: Boolean(inv.tokenHash),
      sealedToken: sealBackupPayload(inv.token as string, backupKey),
    }));
    fs.writeFileSync(
      backupPath,
      JSON.stringify({ createdAt: new Date().toISOString(), records: backupRecords }, null, 2),
      { mode: 0o600 },
    );

    let migratedCount = 0;
    const nowIso = new Date().toISOString();
    db.teamInvites = invites.map((inv) => {
      if (typeof inv.token !== "string" || !inv.token.length) {
        return inv;
      }
      migratedCount += 1;
      const { token, ...rest } = inv;
      return {
        ...rest,
        tokenHash: inv.tokenHash || sha256Hex(token),
        migratedAt: nowIso,
        migrationTag: "phase05_pending_invites_hash",
      };
    });

    fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), "utf8");
    return {
      mode: "apply",
      totalInvites: invites.length,
      legacyPlaintextCount: legacyInvites.length,
      alreadyHashedCount: alreadyHashed.length,
      migratedCount,
      rolledBackCount: 0,
      backupPath,
    };
  }

  // rollback
  const targetBackup =
    opts.backupFile ??
    fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("pending-invites-backup-") && f.endsWith(".json"))
      .sort()
      .at(-1);
  if (!targetBackup) {
    throw new Error(`No pending-invites backup file found in ${backupDir}`);
  }
  const fullBackupPath = path.isAbsolute(targetBackup)
    ? targetBackup
    : path.join(backupDir, targetBackup);
  const parsed = JSON.parse(fs.readFileSync(fullBackupPath, "utf8")) as {
    records: Array<{ id: string; hadTokenHash: boolean; sealedToken: string }>;
  };
  const byId = new Map(parsed.records.map((r) => [r.id, r]));

  let rolledBackCount = 0;
  db.teamInvites = invites.map((inv) => {
    const rec = byId.get(inv.id);
    if (!rec) return inv;
    rolledBackCount += 1;
    const restored: LegacyTeamInvite = {
      ...inv,
      token: openBackupPayload(rec.sealedToken, backupKey),
    };
    if (!rec.hadTokenHash) {
      delete (restored as Partial<LegacyTeamInvite>).tokenHash;
    }
    delete restored.migratedAt;
    delete restored.migrationTag;
    return restored;
  });

  fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), "utf8");
  return {
    mode: "rollback",
    totalInvites: invites.length,
    legacyPlaintextCount: legacyInvites.length,
    alreadyHashedCount: alreadyHashed.length,
    migratedCount: 0,
    rolledBackCount,
    backupPath: fullBackupPath,
  };
}

const isCliEntry =
  typeof require !== "undefined"
    ? require.main === module
    : Boolean(
        process.argv[1] &&
          path.resolve(process.argv[1]).toLowerCase() ===
            path.resolve(process.cwd(), "scripts", "migrate-pending-invites.ts").toLowerCase(),
      );

if (isCliEntry) {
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
  void runPendingInvitesMigration({
    mode,
    dataFile: getArg("--data-file"),
    backupDir: getArg("--backup-dir"),
    backupFile: getArg("--backup-file"),
  })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

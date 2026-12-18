import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AuditLog, DatabaseSchema } from "../src/database/database.types";

function loadDotEnvIfPresent() {
  const envPath = path.resolve(process.cwd(), ".env");
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envPath);
  }
}

function sha256Hex(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export async function resetPlatformUserMfa(opts: {
  email: string;
  reason?: string;
  allowProduction?: boolean;
  dataFile?: string;
}) {
  loadDotEnvIfPresent();
  const nodeEnv = process.env.NODE_ENV ?? "development";
  if (nodeEnv === "production" && !opts.allowProduction) {
    throw new Error(
      "Refusing platform:reset-mfa in NODE_ENV=production without explicit --allow-production flag.",
    );
  }

  const email = opts.email.trim().toLowerCase();
  const dataFile = path.resolve(
    opts.dataFile ?? process.env.DATA_FILE ?? path.resolve(process.cwd(), "data", "db.json"),
  );
  if (!fs.existsSync(dataFile)) {
    throw new Error(`Database file not found at ${dataFile}`);
  }

  const db = JSON.parse(fs.readFileSync(dataFile, "utf8")) as Partial<DatabaseSchema>;
  const users = (db.platformUsers ??= []);
  const sessions = (db.platformSessions ??= []);
  const target = users.find((u) => u.email.toLowerCase() === email);
  if (!target) {
    throw new Error(`No platform user found with email '${email}'.`);
  }

  const nowIso = new Date().toISOString();
  target.mfaEnabled = false;
  target.mfaSecretEnc = "";
  target.pendingMfaSecretEnc = "";
  target.pendingMfaExpiresAt = "";
  target.backupCodesHashed = [];
  target.tokenVersion = (target.tokenVersion ?? 1) + 1;

  let revokedSessions = 0;
  for (const s of sessions) {
    if (s.userId === target.id && !s.revokedAt) {
      s.revokedAt = nowIso;
      revokedSessions += 1;
    }
  }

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
  const details = { targetEmail: target.email, revokedSessions };
  const entryHash = sha256Hex(
    [prevHash, "PLATFORM", "cli:platform:reset-mfa", "PLATFORM_MFA_RESET", createdAt, canonicalJson(details)].join("|"),
  );
  const auditEntry: AuditLog = {
    id: `aud_${crypto.randomBytes(8).toString("hex")}`,
    organizationId: "PLATFORM",
    sequence,
    actorType: "platform",
    actorId: "cli:platform:reset-mfa",
    actorUserId: "cli:platform:reset-mfa",
    actorEmail: "cli@platform.local",
    actorRole: "super_admin",
    action: "PLATFORM_MFA_RESET",
    resourceType: "platform_user",
    resourceId: target.id,
    reason: opts.reason ?? "CLI emergency MFA reset",
    details,
    prevHash,
    entryHash,
    createdAt,
  };
  logs.unshift(auditEntry);

  fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), "utf8");
  return { ok: true, email: target.email, revokedSessions, tokenVersion: target.tokenVersion };
}

async function main() {
  const args = process.argv.slice(2);
  const allowProduction = args.includes("--allow-production");
  const getArg = (flag: string) => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const email = getArg("--email");
  if (!email) {
    throw new Error("Usage: npm run platform:reset-mfa -- --email user@pulseshelf.in [--reason ...]");
  }
  const res = await resetPlatformUserMfa({
    email,
    reason: getArg("--reason"),
    allowProduction,
    dataFile: getArg("--data-file"),
  });
  console.log(JSON.stringify(res, null, 2));
}

const isCli =
  typeof require !== "undefined"
    ? require.main === module
    : Boolean(
        process.argv[1] &&
          path.resolve(process.argv[1]).toLowerCase() ===
            path.resolve(process.cwd(), "scripts", "platform-reset-mfa.ts").toLowerCase(),
      );

if (isCli) {
  void main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

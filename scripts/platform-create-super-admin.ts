import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import * as readline from "node:readline";
import { Algorithm, hash as argon2Hash } from "@node-rs/argon2";
import { Secret, TOTP } from "otpauth";
import type { AuditLog, DatabaseSchema, PlatformUser } from "../src/database/database.types";

const ARGON2_PARAMS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
};

function loadDotEnvIfPresent() {
  const envPath = path.resolve(process.cwd(), ".env");
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envPath);
  }
}

function sha256Hex(val: string | Buffer): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function sealIdentityV2(plaintext: string, userId: string, identityKey: string, keyId: string): string {
  const key = crypto
    .createHash("sha256")
    .update(`identity-v2/${keyId}/${identityKey}`)
    .digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(userId));
  const payload = Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString(
    "base64url",
  );
  return `id-v2:${keyId}:${payload}`;
}

function validateStrongPassword(password: string) {
  if (
    password.length < 12 ||
    password.length > 128 ||
    !/[A-Z]/.test(password) ||
    !/[a-z]/.test(password) ||
    !/\d/.test(password) ||
    !/[^A-Za-z0-9]/.test(password)
  ) {
    throw new Error(
      "Password must be >=12 chars with uppercase, lowercase, digit, and symbol.",
    );
  }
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

function appendPlatformAuditJson(
  db: Partial<DatabaseSchema>,
  actor: { id: string; email: string; role: string },
  action: "PLATFORM_SUPER_ADMIN_BOOTSTRAPPED",
  resourceId: string,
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
  const details = { mfaEnrolmentRequired: true };
  const entryHash = sha256Hex(
    [prevHash, "PLATFORM", actor.id, action, createdAt, canonicalJson(details)].join("|"),
  );
  const entry: AuditLog = {
    id: `aud_${crypto.randomBytes(8).toString("hex")}`,
    organizationId: "PLATFORM",
    sequence,
    actorType: "platform",
    actorId: actor.id,
    actorUserId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action,
    resourceType: "platform_user",
    resourceId,
    details,
    prevHash,
    entryHash,
    createdAt,
  };
  logs.unshift(entry);
}

async function promptText(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function promptHidden(question: string): Promise<string> {
  let muted = false;
  const mutableStdout = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) process.stdout.write(chunk, encoding);
      callback();
    },
  });
  const rl = readline.createInterface({
    input: process.stdin,
    output: mutableStdout,
    terminal: true,
  });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      process.stdout.write("\n");
      rl.close();
      resolve(ans);
    });
    muted = true;
  });
}

export async function createBootstrapSuperAdmin(opts: {
  email: string;
  name: string;
  password: string;
  allowProduction?: boolean;
  dataFile?: string;
}) {
  loadDotEnvIfPresent();
  const nodeEnv = process.env.NODE_ENV ?? "development";
  if (nodeEnv === "production" && !opts.allowProduction) {
    throw new Error(
      "Refusing to bootstrap super_admin when NODE_ENV=production without explicit --allow-production flag.",
    );
  }

  const email = opts.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Invalid email address.");
  }
  validateStrongPassword(opts.password);

  const identityKey =
    process.env.IDENTITY_KEY ?? "pulseshelf-dev-identity-key-replace-before-prod-2026";
  const identityKeyId = process.env.IDENTITY_KEY_ID ?? "id-2026-01";
  const dataFile = path.resolve(
    opts.dataFile ?? process.env.DATA_FILE ?? path.resolve(process.cwd(), "data", "db.json"),
  );

  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  const db: Partial<DatabaseSchema> = fs.existsSync(dataFile)
    ? (JSON.parse(fs.readFileSync(dataFile, "utf8")) as Partial<DatabaseSchema>)
    : {};
  const platformUsers = (db.platformUsers ??= []);
  if (platformUsers.some((u) => u.email.toLowerCase() === email)) {
    throw new Error(`A platform user with email '${email}' already exists.`);
  }

  const userId = `pusr_${crypto.randomBytes(8).toString("hex")}`;
  const passwordHash = await argon2Hash(opts.password, ARGON2_PARAMS);
  const secret = new Secret({ size: 20 });
  const totp = new TOTP({
    issuer: "PulseShelf Admin",
    label: email,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret,
  });

  const nowIso = new Date().toISOString();
  const user: PlatformUser = {
    id: userId,
    email,
    name: opts.name.trim() || "Platform Super Admin",
    passwordHash,
    role: "super_admin",
    status: "ACTIVE",
    pendingMfaSecretEnc: sealIdentityV2(secret.base32, userId, identityKey, identityKeyId),
    pendingMfaExpiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    mfaEnabled: false,
    backupCodesHashed: [],
    tokenVersion: 1,
    createdBy: "cli:platform:create-super-admin",
    createdAt: nowIso,
    failedAttempts: 0,
  };
  platformUsers.push(user);
  appendPlatformAuditJson(
    db,
    { id: user.id, email: user.email, role: user.role },
    "PLATFORM_SUPER_ADMIN_BOOTSTRAPPED",
    user.id,
  );
  fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), "utf8");

  return {
    id: user.id,
    email: user.email,
    role: user.role,
    mfaEnabled: user.mfaEnabled,
    otpauthUri: totp.toString(),
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((a) => a.startsWith("--password")) || process.env.PLATFORM_PASSWORD) {
    throw new Error(
      "Passwords MUST be entered interactively via hidden prompt (never via argv or environment variables).",
    );
  }
  const allowProduction = args.includes("--allow-production");
  const getArg = (flag: string) => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  if ((process.env.NODE_ENV ?? "development") === "production" && !allowProduction) {
    throw new Error(
      "Refusing to run in NODE_ENV=production without explicit --allow-production flag.",
    );
  }

  const email = await promptText("Super Admin work email: ");
  const name = await promptText("Full name: ");
  const password = await promptHidden("Password (hidden, >=12 chars, upper/lower/digit/symbol): ");
  const confirm = await promptHidden("Confirm password: ");
  if (password !== confirm) {
    throw new Error("Passwords do not match.");
  }

  const res = await createBootstrapSuperAdmin({
    email,
    name,
    password,
    allowProduction,
    dataFile: getArg("--data-file"),
  });

  console.log(`Created platform super_admin: ${res.email} (${res.id})`);
  console.log("Forced MFA setup is required on first login.");
  console.log(`Initial TOTP URI (scan with authenticator):\n${res.otpauthUri}`);
}

const isCli =
  typeof require !== "undefined"
    ? require.main === module
    : Boolean(
        process.argv[1] &&
          path.resolve(process.argv[1]).toLowerCase() ===
            path.resolve(process.cwd(), "scripts", "platform-create-super-admin.ts").toLowerCase(),
      );

if (isCli) {
  void main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

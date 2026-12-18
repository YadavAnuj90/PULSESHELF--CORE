import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AuditLog, DatabaseSchema } from "../src/database/database.types";

function sha256Hex(val: string | Buffer): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function deriveLegacyKmsKey(secret: string, keyVersion = 1): Buffer {
  return crypto.createHash("sha256").update(`${secret}:pulseshelf-kms-v${keyVersion}`).digest();
}

function deriveKmsV2Key(masterKey: string, keyId: string): Buffer {
  return crypto.createHash("sha256").update(`${masterKey}:pulseshelf-kms-v2:${keyId}`).digest();
}

function decryptLegacyKmsV1(ciphertext: string, legacySecret: string): string {
  if (ciphertext.startsWith("{")) {
    const env = JSON.parse(ciphertext) as { keyVersion?: number; iv?: string; authTag?: string; ciphertext?: string };
    if (!env.iv || !env.authTag || !env.ciphertext) throw new Error("Malformed JSON KMS envelope");
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      deriveLegacyKmsKey(legacySecret, env.keyVersion ?? 1),
      Buffer.from(env.iv, "hex"),
    );
    decipher.setAuthTag(Buffer.from(env.authTag, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(env.ciphertext, "hex")), decipher.final()]).toString("utf8");
  }
  const m = /^v(\d+):([^:]+):([^:]+):([^:]+)$/.exec(ciphertext);
  if (!m) throw new Error("Unrecognized KMS v1 format");
  const [, kvStr, ivHex, tagHex, dataHex] = m;
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    deriveLegacyKmsKey(legacySecret, Number(kvStr) || 1),
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
}

function encryptKmsV2(plaintext: string, masterKey: string, keyId: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKmsV2Key(masterKey, keyId), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `kms-v2:${keyId}:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${enc.toString("hex")}`;
}

function decryptKmsV2(ciphertext: string, masterKey: string): string {
  const [, keyId, ivHex, tagHex, dataHex] = ciphertext.split(":");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    deriveKmsV2Key(masterKey, keyId),
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
}

function encryptKmsV1(plaintext: string, legacySecret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveLegacyKmsKey(legacySecret, 1), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${enc.toString("hex")}`;
}

function legacyIdKey(secret: string): Buffer {
  return crypto.createHash("sha256").update(`identity-v1/${secret}`).digest();
}

function v2IdKey(identityKey: string, keyId: string): Buffer {
  return crypto.createHash("sha256").update(`identity-v2/${keyId}/${identityKey}`).digest();
}

function decryptLegacyIdentityV1(ciphertext: string, userId: string, legacySecret: string): string {
  const b = Buffer.from(ciphertext, "base64url");
  const c = crypto.createDecipheriv("aes-256-gcm", legacyIdKey(legacySecret), b.subarray(0, 12));
  c.setAAD(Buffer.from(userId));
  c.setAuthTag(b.subarray(-16));
  return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString("utf8");
}

function encryptIdentityV2(plaintext: string, userId: string, identityKey: string, keyId: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", v2IdKey(identityKey, keyId), iv);
  c.setAAD(Buffer.from(userId));
  const payload = Buffer.concat([iv, c.update(plaintext), c.final(), c.getAuthTag()]).toString("base64url");
  return `id-v2:${keyId}:${payload}`;
}

function decryptIdentityV2(ciphertext: string, userId: string, identityKey: string): string {
  const [, keyId, body] = ciphertext.split(":");
  const b = Buffer.from(body, "base64url");
  const c = crypto.createDecipheriv("aes-256-gcm", v2IdKey(identityKey, keyId), b.subarray(0, 12));
  c.setAAD(Buffer.from(userId));
  c.setAuthTag(b.subarray(-16));
  return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString("utf8");
}

function encryptLegacyIdentityV1(plaintext: string, userId: string, legacySecret: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", legacyIdKey(legacySecret), iv);
  c.setAAD(Buffer.from(userId));
  return Buffer.concat([iv, c.update(plaintext), c.final(), c.getAuthTag()]).toString("base64url");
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
    [prevHash, "PLATFORM", "migration:secrets", action, createdAt, JSON.stringify(details)].join("|"),
  );
  const entry: AuditLog = {
    id: `aud_${crypto.randomBytes(8).toString("hex")}`,
    organizationId: "PLATFORM",
    sequence,
    actorType: "system",
    actorId: "migration:secrets",
    actorUserId: "migration:secrets",
    actorEmail: "system@pulseshelf.local",
    actorRole: "system",
    action,
    resourceType: "secret_separation",
    details,
    prevHash,
    entryHash,
    createdAt,
  };
  logs.unshift(entry);
}

export interface SecretMigrationResult {
  mode: "dry-run" | "apply" | "rollback";
  counts: {
    erpConnectionsTotal: number;
    erpLegacyPending: number;
    erpMigrated: number;
    webhookHooksTotal: number;
    webhookHooksLegacyPending: number;
    webhookHooksMigrated: number;
    userFactorsTotal: number;
    userFactorsLegacyPending: number;
    userFactorsMigrated: number;
  };
  interrupted?: boolean;
  rolledBackCount: number;
  backupPath?: string;
}

export async function runSecretSeparationMigration(opts: {
  mode: "dry-run" | "apply" | "rollback";
  workersPaused?: boolean;
  dataFile?: string;
  backupDir?: string;
  backupFile?: string;
  legacyJwtSecret?: string;
  kmsMasterKey?: string;
  kmsKeyId?: string;
  identityKey?: string;
  identityKeyId?: string;
  stopAfterCount?: number;
}): Promise<SecretMigrationResult> {
  if ((opts.mode === "apply" || opts.mode === "rollback") && !opts.workersPaused) {
    throw new Error(
      "Refusing secret migration without --workers-paused. Pause BullMQ workers first.",
    );
  }

  const dataFile = path.resolve(
    opts.dataFile ?? process.env.DATA_FILE ?? path.resolve(process.cwd(), "data", "db.json"),
  );
  const backupDir = path.resolve(opts.backupDir ?? path.resolve(process.cwd(), "backups"));

  const legacyJwt =
    opts.legacyJwtSecret ??
    process.env.LEGACY_JWT_SECRET ??
    process.env.JWT_SECRET ??
    "pulseshelf-dev-secret-replace-before-production-2026";
  const kmsMasterKey =
    opts.kmsMasterKey ??
    process.env.KMS_MASTER_KEY ??
    "pulseshelf-dev-kms-master-key-replace-before-prod-2026";
  const kmsKeyId = opts.kmsKeyId ?? process.env.KMS_KEY_ID ?? "kms-2026-01";
  const identityKey =
    opts.identityKey ??
    process.env.IDENTITY_KEY ??
    "pulseshelf-dev-identity-key-replace-before-prod-2026";
  const identityKeyId = opts.identityKeyId ?? process.env.IDENTITY_KEY_ID ?? "id-2026-01";

  if (!fs.existsSync(dataFile)) {
    return {
      mode: opts.mode,
      counts: {
        erpConnectionsTotal: 0,
        erpLegacyPending: 0,
        erpMigrated: 0,
        webhookHooksTotal: 0,
        webhookHooksLegacyPending: 0,
        webhookHooksMigrated: 0,
        userFactorsTotal: 0,
        userFactorsLegacyPending: 0,
        userFactorsMigrated: 0,
      },
      rolledBackCount: 0,
    };
  }

  const db = JSON.parse(fs.readFileSync(dataFile, "utf8")) as Partial<DatabaseSchema>;
  const jobs = db.jobs ?? [];
  if (
    opts.mode !== "dry-run" &&
    jobs.some((j) => j.status === "PROCESSING" || j.status === "QUEUED" || (j.status as string) === "RUNNING")
  ) {
    throw new Error("Active PROCESSING/QUEUED queue job detected; pause and drain queue workers before migrating secrets.");
  }

  const erpConns = db.erpConnections ?? [];
  const hookEvents = (db.platformEvents ?? []).filter((e) => e.payload?.kind === "hook" && Boolean(e.vault));
  const users = db.users ?? [];

  const erpLegacy = erpConns.filter((c) => Boolean(c.encryptedConfig) && !c.encryptedConfig.startsWith("kms-v2:"));
  const hookLegacy = hookEvents.filter((h) => Boolean(h.vault) && !String(h.vault).startsWith("kms-v2:"));
  const factorUsersLegacy = users.filter(
    (u) =>
      (Boolean(u.factor) && !String(u.factor).startsWith("id-v2:")) ||
      (Boolean(u.pendingFactor) && !String(u.pendingFactor).startsWith("id-v2:")),
  );

  const counts = {
    erpConnectionsTotal: erpConns.length,
    erpLegacyPending: erpLegacy.length,
    erpMigrated: 0,
    webhookHooksTotal: hookEvents.length,
    webhookHooksLegacyPending: hookLegacy.length,
    webhookHooksMigrated: 0,
    userFactorsTotal: users.filter((u) => Boolean(u.factor || u.pendingFactor)).length,
    userFactorsLegacyPending: factorUsersLegacy.length,
    userFactorsMigrated: 0,
  };

  if (opts.mode === "dry-run") {
    return { mode: "dry-run", counts, rolledBackCount: 0 };
  }

  if (opts.mode === "apply") {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const backupPath = path.join(backupDir, `secrets-backup-${stamp}.json`);
    const backupPayload = {
      createdAt: new Date().toISOString(),
      ciphertextOnly: true,
      erpConnections: erpLegacy.map((c) => ({ id: c.id, encryptedConfig: c.encryptedConfig })),
      webhookHooks: hookLegacy.map((h) => ({ id: h.id, vault: h.vault })),
      userFactors: factorUsersLegacy.map((u) => ({
        id: u.id,
        factor: u.factor ?? "",
        pendingFactor: u.pendingFactor ?? "",
      })),
    };
    fs.writeFileSync(backupPath, JSON.stringify(backupPayload, null, 2), { mode: 0o600 });

    let processed = 0;
    let interrupted = false;
    const flushDb = () => fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), "utf8");

    for (const c of erpLegacy) {
      if (opts.stopAfterCount !== undefined && processed >= opts.stopAfterCount) {
        interrupted = true;
        break;
      }
      const plain = decryptLegacyKmsV1(c.encryptedConfig, legacyJwt);
      const next = encryptKmsV2(plain, kmsMasterKey, kmsKeyId);
      if (decryptKmsV2(next, kmsMasterKey) !== plain) {
        throw new Error(`Verification failed after re-encrypting ERP connection ${c.id}`);
      }
      c.encryptedConfig = next;
      counts.erpMigrated += 1;
      processed += 1;
      flushDb();
    }

    if (!interrupted) {
      for (const h of hookLegacy) {
        if (opts.stopAfterCount !== undefined && processed >= opts.stopAfterCount) {
          interrupted = true;
          break;
        }
        const plain = decryptLegacyKmsV1(String(h.vault), legacyJwt);
        const next = encryptKmsV2(plain, kmsMasterKey, kmsKeyId);
        if (decryptKmsV2(next, kmsMasterKey) !== plain) {
          throw new Error(`Verification failed after re-encrypting hook ${h.id}`);
        }
        h.vault = next;
        counts.webhookHooksMigrated += 1;
        processed += 1;
        flushDb();
      }
    }

    if (!interrupted) {
      for (const u of factorUsersLegacy) {
        if (opts.stopAfterCount !== undefined && processed >= opts.stopAfterCount) {
          interrupted = true;
          break;
        }
        if (u.factor && !u.factor.startsWith("id-v2:")) {
          const plain = decryptLegacyIdentityV1(u.factor, u.id, legacyJwt);
          const next = encryptIdentityV2(plain, u.id, identityKey, identityKeyId);
          if (decryptIdentityV2(next, u.id, identityKey) !== plain) {
            throw new Error(`Verification failed for user factor ${u.id}`);
          }
          u.factor = next;
        }
        if (u.pendingFactor && !u.pendingFactor.startsWith("id-v2:")) {
          const plain = decryptLegacyIdentityV1(u.pendingFactor, u.id, legacyJwt);
          const next = encryptIdentityV2(plain, u.id, identityKey, identityKeyId);
          if (decryptIdentityV2(next, u.id, identityKey) !== plain) {
            throw new Error(`Verification failed for user pendingFactor ${u.id}`);
          }
          u.pendingFactor = next;
        }
        counts.userFactorsMigrated += 1;
        processed += 1;
        flushDb();
      }
    }

    appendAudit(db, "PLATFORM_MIGRATION_APPLIED", {
      migration: "secret_separation",
      counts,
      interrupted,
    });
    flushDb();
    return { mode: "apply", counts, interrupted, rolledBackCount: 0, backupPath };
  }

  // rollback: restore original legacy v1 ciphertext OR re-encrypt v2 -> v1 cleanly
  let rolledBackCount = 0;
  let backupById: {
    erp: Map<string, string>;
    hooks: Map<string, string>;
    users: Map<string, { factor: string; pendingFactor: string }>;
  } | null = null;

  const targetBackup =
    opts.backupFile ??
    (fs.existsSync(backupDir)
      ? fs
          .readdirSync(backupDir)
          .filter((f) => f.startsWith("secrets-backup-") && f.endsWith(".json"))
          .sort()
          .at(-1)
      : undefined);

  if (targetBackup) {
    const fullPath = path.isAbsolute(targetBackup) ? targetBackup : path.join(backupDir, targetBackup);
    const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8")) as {
      erpConnections?: Array<{ id: string; encryptedConfig: string }>;
      webhookHooks?: Array<{ id: string; vault: string }>;
      userFactors?: Array<{ id: string; factor: string; pendingFactor: string }>;
    };
    backupById = {
      erp: new Map((parsed.erpConnections ?? []).map((x) => [x.id, x.encryptedConfig])),
      hooks: new Map((parsed.webhookHooks ?? []).map((x) => [x.id, x.vault])),
      users: new Map((parsed.userFactors ?? []).map((x) => [x.id, x])),
    };
  }

  for (const c of erpConns) {
    if (c.encryptedConfig?.startsWith("kms-v2:")) {
      const restored = backupById?.erp.get(c.id);
      c.encryptedConfig = restored ?? encryptKmsV1(decryptKmsV2(c.encryptedConfig, kmsMasterKey), legacyJwt);
      rolledBackCount += 1;
    }
  }
  for (const h of hookEvents) {
    if (String(h.vault).startsWith("kms-v2:")) {
      const restored = backupById?.hooks.get(h.id);
      h.vault = restored ?? encryptKmsV1(decryptKmsV2(String(h.vault), kmsMasterKey), legacyJwt);
      rolledBackCount += 1;
    }
  }
  for (const u of users) {
    let touched = false;
    const bak = backupById?.users.get(u.id);
    if (u.factor?.startsWith("id-v2:")) {
      u.factor = bak?.factor || encryptLegacyIdentityV1(decryptIdentityV2(u.factor, u.id, identityKey), u.id, legacyJwt);
      touched = true;
    }
    if (u.pendingFactor?.startsWith("id-v2:")) {
      u.pendingFactor =
        bak?.pendingFactor ||
        encryptLegacyIdentityV1(decryptIdentityV2(u.pendingFactor, u.id, identityKey), u.id, legacyJwt);
      touched = true;
    }
    if (touched) rolledBackCount += 1;
  }

  appendAudit(db, "PLATFORM_MIGRATION_ROLLED_BACK", {
    migration: "secret_separation",
    rolledBackCount,
  });
  fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), "utf8");
  return { mode: "rollback", counts, rolledBackCount };
}

const isCli =
  typeof require !== "undefined"
    ? require.main === module
    : Boolean(
        process.argv[1] &&
          path.resolve(process.argv[1]).toLowerCase() ===
            path.resolve(process.cwd(), "scripts", "migrate-secret-separation.ts").toLowerCase(),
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
  void runSecretSeparationMigration({
    mode,
    workersPaused: args.includes("--workers-paused"),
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

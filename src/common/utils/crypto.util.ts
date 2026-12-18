import * as crypto from "node:crypto";
import { Algorithm, hash as argon2Hash, verify as argon2Verify } from "@node-rs/argon2";
import { ENV } from "../../config/env.config";
import type { SessionPayload } from "../../database/database.types";

/**
 * OWASP Password Storage Cheat Sheet minimum configuration for Argon2id:
 * 19 MiB memory (19456 KiB), 2 iterations, parallelism 1, 32-byte output.
 * Benchmarked via scripts/benchmark-argon2.cjs (~10.9 ms avg on win32/x64).
 */
export const OWASP_ARGON2ID_PARAMS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} as const;

let cachedDummyHash: Promise<string> | null = null;

export async function hashArgon2id(password: string): Promise<string> {
  return argon2Hash(password, OWASP_ARGON2ID_PARAMS);
}

export async function verifyArgon2id(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash || !storedHash.startsWith("$argon2")) return false;
  try {
    return await argon2Verify(storedHash, password);
  } catch {
    return false;
  }
}

export async function verifyArgon2idDummy(password: string): Promise<void> {
  if (!cachedDummyHash) {
    cachedDummyHash = hashArgon2id("pulseshelf-dummy-timing-guard-password-2026!");
  }
  const dummy = await cachedDummyHash;
  try {
    await argon2Verify(dummy, password);
  } catch {
    // intentionally ignored; used only to equalize response timing
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(":");
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, "hex");
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function randomToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString("hex");
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function base64UrlEncode(data: string | Buffer): string {
  return Buffer.from(data)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function base64UrlDecode(str: string): string {
  const padded =
    str.replaceAll("-", "+").replaceAll("_", "/") +
    "===".slice((str.length + 3) % 4);
  return Buffer.from(padded, "base64").toString("utf8");
}

export type JwtAudience = "customer" | "platform" | "developer";

export interface BaseJwtClaims {
  jti?: string;
  sub: string;
  email?: string;
  role?: string;
  orgId?: string;
  sid?: string;
  kind?: "session" | "mfa_challenge" | "mfa_enroll" | "reauth";
  scope?: string;
  tokenVersion?: number;
  aud?: JwtAudience;
  iat: number;
  exp: number;
}

function signHmacJwt<T extends BaseJwtClaims>(
  claims: Omit<T, "iat" | "exp">,
  secret: string,
  ttlSeconds: number,
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    ...claims,
    jti: claims.jti ?? randomToken(16),
    iat: now,
    exp: now + ttlSeconds,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.createHmac("sha256", secret).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

function verifyHmacJwt<T extends BaseJwtClaims>(
  token: string,
  secret: string,
  expectedAudience: JwtAudience,
): T | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(base64UrlDecode(headerB64)) as { alg?: string; typ?: string };
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;

    const signingInput = `${headerB64}.${payloadB64}`;
    const expectedSig = base64UrlEncode(
      crypto.createHmac("sha256", secret).update(signingInput).digest(),
    );
    if (!constantTimeEqual(sigB64, expectedSig)) {
      return null;
    }

    const payload = JSON.parse(base64UrlDecode(payloadB64)) as T;
    if (payload.aud !== expectedAudience) return null;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function signCustomerJwt(
  claims: Omit<SessionPayload, "iat" | "exp" | "aud">,
  ttlSeconds = ENV.tokenTtlSeconds,
): string {
  return signHmacJwt<SessionPayload>(
    { ...claims, aud: "customer" },
    ENV.jwtSecret,
    ttlSeconds,
  );
}

export function verifyCustomerJwt(token: string): SessionPayload | null {
  return verifyHmacJwt<SessionPayload>(token, ENV.jwtSecret, "customer");
}

// Legacy aliases routed strictly through customer audience enforcement
export const signJwt = signCustomerJwt;
export const verifyJwt = verifyCustomerJwt;

export interface PlatformJwtClaims extends BaseJwtClaims {
  aud: "platform";
  email: string;
  sid: string;
  kind: "session" | "mfa_challenge" | "mfa_enroll" | "reauth";
  tokenVersion: number;
}

export function signPlatformJwt(
  claims: Omit<PlatformJwtClaims, "iat" | "exp" | "aud">,
  ttlSeconds: number,
): string {
  return signHmacJwt<PlatformJwtClaims>(
    { ...claims, aud: "platform" },
    ENV.platformJwtSecret,
    ttlSeconds,
  );
}

export function verifyPlatformJwt(token: string): PlatformJwtClaims | null {
  return verifyHmacJwt<PlatformJwtClaims>(token, ENV.platformJwtSecret, "platform");
}

export interface DeveloperJwtClaims extends BaseJwtClaims {
  aud: "developer";
  orgId: string;
  scope: string;
}

export function signDeveloperJwt(
  claims: Omit<DeveloperJwtClaims, "iat" | "exp" | "aud">,
  ttlSeconds = 3600,
): string {
  return signHmacJwt<DeveloperJwtClaims>(
    { ...claims, aud: "developer" },
    ENV.developerJwtSecret,
    ttlSeconds,
  );
}

export function verifyDeveloperJwt(token: string): DeveloperJwtClaims | null {
  return verifyHmacJwt<DeveloperJwtClaims>(token, ENV.developerJwtSecret, "developer");
}

// --- KMS Secret Encryption (Dual-Read v1 & v2, Write v2 ONLY) ---

export interface EncryptedSecretEnvelope {
  keyVersion: number;
  iv: string;
  authTag: string;
  ciphertext: string;
}

function deriveLegacyKmsKey(secret: string, keyVersion = 1): Buffer {
  return crypto
    .createHash("sha256")
    .update(`${secret}:pulseshelf-kms-v${keyVersion}`)
    .digest();
}

function deriveKmsV2Key(masterKey: string, keyId: string): Buffer {
  return crypto
    .createHash("sha256")
    .update(`${masterKey}:pulseshelf-kms-v2:${keyId}`)
    .digest();
}

export function isLegacyKmsCiphertext(ciphertext: string): boolean {
  if (!ciphertext) return false;
  return !ciphertext.startsWith("kms-v2:");
}

export function encryptSecretV2(
  plaintext: string,
  masterKey = ENV.kmsMasterKey,
  keyId = ENV.kmsKeyId,
): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    deriveKmsV2Key(masterKey, keyId),
    iv,
  );
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `kms-v2:${keyId}:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function encryptSecretEnvelope(
  plaintext: string,
  keyVersion = 1,
): EncryptedSecretEnvelope {
  // Retains envelope structure for unit checks; key derivation uses dedicated KMS_MASTER_KEY
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    deriveLegacyKmsKey(ENV.kmsMasterKey, keyVersion),
    iv,
  );
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    keyVersion,
    iv: iv.toString("hex"),
    authTag: authTag.toString("hex"),
    ciphertext: encrypted.toString("hex"),
  };
}

export function encryptSecret(plaintext: string, keyId: number | string = ENV.kmsKeyId): string {
  const resolvedKeyId = typeof keyId === "number" ? ENV.kmsKeyId : keyId;
  return encryptSecretV2(plaintext, ENV.kmsMasterKey, resolvedKeyId);
}

export function decryptLegacyKmsV1(ciphertext: string, legacySecret: string): string {
  if (!ciphertext || !legacySecret) return "";
  if (ciphertext.startsWith("{")) {
    try {
      const env = JSON.parse(ciphertext) as Partial<EncryptedSecretEnvelope>;
      if (!env.iv || !env.authTag || !env.ciphertext) return "";
      const kv = env.keyVersion ?? 1;
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        deriveLegacyKmsKey(legacySecret, kv),
        Buffer.from(env.iv, "hex"),
      );
      decipher.setAuthTag(Buffer.from(env.authTag, "hex"));
      return Buffer.concat([
        decipher.update(Buffer.from(env.ciphertext, "hex")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      return "";
    }
  }

  const match = /^v(\d+):([^:]+):([^:]+):([^:]+)$/.exec(ciphertext);
  if (!match) return "";
  const kv = Number(match[1]) || 1;
  const [, , ivHex, tagHex, dataHex] = match;
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      deriveLegacyKmsKey(legacySecret, kv),
      Buffer.from(ivHex, "hex"),
    );
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([
      decipher.update(Buffer.from(dataHex, "hex")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return "";
  }
}

export function encryptLegacyKmsV1(plaintext: string, legacySecret: string, keyVersion = 1): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    deriveLegacyKmsKey(legacySecret, keyVersion),
    iv,
  );
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `v${keyVersion}:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptSecret(ciphertext: string): string {
  if (!ciphertext) return "";

  // New v2 format: kms-v2:<keyId>:<ivHex>:<authTagHex>:<ciphertextHex>
  if (ciphertext.startsWith("kms-v2:")) {
    const parts = ciphertext.split(":");
    if (parts.length !== 5) return "";
    const [, keyId, ivHex, tagHex, dataHex] = parts;
    try {
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        deriveKmsV2Key(ENV.kmsMasterKey, keyId),
        Buffer.from(ivHex, "hex"),
      );
      decipher.setAuthTag(Buffer.from(tagHex, "hex"));
      return Buffer.concat([
        decipher.update(Buffer.from(dataHex, "hex")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      return "";
    }
  }

  // Dual-read legacy v1 / JSON envelope formats
  const candidates = [
    ENV.legacyJwtSecret,
    ...(ENV.nodeEnv !== "production" ? [ENV.jwtSecret, ENV.kmsMasterKey] : []),
  ].filter(Boolean);

  for (const secret of candidates) {
    const out = decryptLegacyKmsV1(ciphertext, secret);
    if (out) return out;
  }
  return "";
}

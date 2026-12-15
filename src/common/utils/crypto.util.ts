import * as crypto from "node:crypto";
import { ENV } from "../../config/env.config";
import type { SessionPayload } from "../../database/database.types";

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

export function signJwt(
  claims: Omit<SessionPayload, "iat" | "exp">,
  ttlSeconds = ENV.tokenTtlSeconds
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    ...claims,
    jti:randomToken(16),
    iat: now,
    exp: now + ttlSeconds,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto
    .createHmac("sha256", ENV.jwtSecret)
    .update(signingInput)
    .digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export function verifyJwt(token: string): SessionPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const signingInput = `${headerB64}.${payloadB64}`;
    const expectedSig = base64UrlEncode(
      crypto.createHmac("sha256", ENV.jwtSecret).update(signingInput).digest()
    );
    const sigBuf = Buffer.from(sigB64);
    const expectedBuf = Buffer.from(expectedSig);
    if (
      sigBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expectedBuf)
    ) {
      return null;
    }
    const payload = JSON.parse(base64UrlDecode(payloadB64)) as SessionPayload;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export interface EncryptedSecretEnvelope {
  keyVersion: number;
  iv: string;
  authTag: string;
  ciphertext: string;
}

function deriveAesKey(keyVersion = 1): Buffer {
  return crypto
    .createHash("sha256")
    .update(`${ENV.jwtSecret}:pulseshelf-kms-v${keyVersion}`)
    .digest();
}

export function encryptSecretEnvelope(
  plaintext: string,
  keyVersion = 1
): EncryptedSecretEnvelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    deriveAesKey(keyVersion),
    iv
  );
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return {
    keyVersion,
    iv: iv.toString("hex"),
    authTag: authTag.toString("hex"),
    ciphertext: encrypted.toString("hex"),
  };
}

export function encryptSecret(plaintext: string, keyVersion = 1): string {
  const env = encryptSecretEnvelope(plaintext, keyVersion);
  return `v${env.keyVersion}:${env.iv}:${env.authTag}:${env.ciphertext}`;
}

export function decryptSecret(ciphertext: string): string {
  if (!ciphertext) return "";

  // JSON envelope format with keyVersion (default 1)
  if (ciphertext.startsWith("{")) {
    try {
      const env = JSON.parse(ciphertext) as Partial<EncryptedSecretEnvelope>;
      if (!env.iv || !env.authTag || !env.ciphertext) return "";
      const kv = env.keyVersion ?? 1;
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        deriveAesKey(kv),
        Buffer.from(env.iv, "hex")
      );
      decipher.setAuthTag(Buffer.from(env.authTag, "hex"));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(env.ciphertext, "hex")),
        decipher.final(),
      ]);
      return decrypted.toString("utf8");
    } catch {
      return "";
    }
  }

  // Versioned prefix format: v<keyVersion>:<iv>:<authTag>:<ciphertext>
  const match = /^v(\d+):([^:]+):([^:]+):([^:]+)$/.exec(ciphertext);
  if (!match) return "";
  const kv = Number(match[1]) || 1;
  const [, , ivHex, tagHex, dataHex] = match;
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    deriveAesKey(kv),
    Buffer.from(ivHex, "hex")
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

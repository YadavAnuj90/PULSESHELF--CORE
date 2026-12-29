import * as fs from "node:fs";
import * as path from "node:path";

const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

const DEFAULT_DEV_JWT = "pulseshelf-dev-secret-replace-before-production-2026";
const DEFAULT_DEV_PLATFORM_JWT = "pulseshelf-dev-platform-jwt-secret-replace-2026";
const DEFAULT_DEV_DEVELOPER_JWT = "pulseshelf-dev-developer-jwt-secret-replace-2026";
const DEFAULT_DEV_KMS_KEY = "pulseshelf-dev-kms-master-key-replace-before-prod-2026";
const DEFAULT_DEV_IDENTITY_KEY = "pulseshelf-dev-identity-key-replace-before-prod-2026";

function parseList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseTrustProxy(raw: string | undefined, nodeEnv: string): boolean | number | string {
  if (raw === undefined || raw === "") {
    return nodeEnv === "production" ? 1 : false;
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

const resolvedNodeEnv = process.env.NODE_ENV ?? "development";

export const ENV = {
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: resolvedNodeEnv,
  appPublicUrl: process.env.APP_PUBLIC_URL ?? "http://localhost:3000",
  jwtSecret: process.env.JWT_SECRET ?? DEFAULT_DEV_JWT,
  platformJwtSecret: process.env.PLATFORM_JWT_SECRET ?? DEFAULT_DEV_PLATFORM_JWT,
  developerJwtSecret: process.env.DEVELOPER_JWT_SECRET ?? DEFAULT_DEV_DEVELOPER_JWT,
  kmsMasterKey: process.env.KMS_MASTER_KEY ?? DEFAULT_DEV_KMS_KEY,
  kmsKeyId: process.env.KMS_KEY_ID ?? "kms-2026-01",
  identityKey: process.env.IDENTITY_KEY ?? DEFAULT_DEV_IDENTITY_KEY,
  identityKeyId: process.env.IDENTITY_KEY_ID ?? "id-2026-01",
  legacyJwtSecret: process.env.LEGACY_JWT_SECRET ?? "",
  cookieName: process.env.COOKIE_NAME ?? "ps_session",
  cookieSecure:
    process.env.COOKIE_SECURE !== undefined
      ? process.env.COOKIE_SECURE === "true"
      : resolvedNodeEnv === "production",
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY, resolvedNodeEnv),
  corsOrigins: (
    process.env.CORS_ORIGINS ?? "http://localhost:3000,http://127.0.0.1:3000"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  platformCorsOrigins: parseList(
    process.env.PLATFORM_CORS_ORIGINS ??
      "http://admin.localhost:3000,http://localhost:3000",
  ),
  platformAllowedCidrs: parseList(process.env.PLATFORM_ALLOWED_CIDRS),
  tokenTtlSeconds: 60 * 60 * 24 * 7,
  platformSessionIdleMs: 30 * 60 * 1000,
  platformSessionMaxMs: 8 * 60 * 60 * 1000,

  // Module 1: Database, Immutable Storage & Queue drivers
  dataFile: process.env.DATA_FILE
    ? path.resolve(process.env.DATA_FILE)
    : path.resolve(process.cwd(), "data", "db.json"),
  localStorageDir: process.env.LOCAL_STORAGE_DIR
    ? path.resolve(process.env.LOCAL_STORAGE_DIR)
    : path.resolve(process.cwd(), "storage"),
  dbDriver: process.env.DB_DRIVER ?? "auto",
  mongodbUri: process.env.MONGODB_URI ?? "",
  storageDriver: process.env.STORAGE_DRIVER ?? "local",
  s3Bucket: process.env.S3_BUCKET ?? "pulseshelf-raw",
  s3Region: process.env.S3_REGION ?? "auto",
  s3Endpoint: process.env.S3_ENDPOINT ?? "",
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
  queueDriver: process.env.QUEUE_DRIVER ?? "auto",
  redisUrl: process.env.REDIS_URL ?? "",

  // Phase 4: Commercial Integrations (Razorpay, Transactional Email, Inbound Webhook, WhatsApp Cloud)
  razorpayKeyId: process.env.RAZORPAY_KEY_ID ?? "",
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET ?? "",
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? "",
  resendApiKey: process.env.RESEND_API_KEY ?? "",
  emailFrom: process.env.EMAIL_FROM ?? "PulseShelf <alerts@pulseshelf.in>",
  inboundWebhookSecret: process.env.INBOUND_WEBHOOK_SECRET ?? "",
  whatsappToken: process.env.WHATSAPP_TOKEN ?? "",
  whatsappPhoneId: process.env.WHATSAPP_PHONE_ID ?? "",
  whatsappTemplateName: process.env.WHATSAPP_TEMPLATE_NAME ?? "",
  billingSupplierName: process.env.BILLING_SUPPLIER_NAME ?? "",
  billingSupplierGstin: process.env.BILLING_SUPPLIER_GSTIN ?? "",
  billingSupplierAddress: process.env.BILLING_SUPPLIER_ADDRESS ?? "",
};

export function getPlatformSessionCookieName(secure = ENV.cookieSecure): string {
  return secure ? "__Host-ps_admin_session" : "ps_admin_session";
}

export function getPlatformCsrfCookieName(secure = ENV.cookieSecure): string {
  return secure ? "__Host-ps_admin_csrf" : "ps_admin_csrf";
}

export interface BootConfigInput {
  nodeEnv: string;
  jwtSecret: string;
  platformJwtSecret?: string;
  developerJwtSecret?: string;
  kmsMasterKey?: string;
  identityKey?: string;
  legacyJwtSecret?: string;
  redisUrl?: string;
  corsOrigins: string[];
  platformCorsOrigins?: string[];
  cookieSecure?: boolean;
  queueDriver?: string;
  dbDriver: string;
  mongodbUri: string;
  storageDriver: string;
  s3Endpoint: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  inboundWebhookSecret: string;
  authRateLimitMax?: number;
  globalRateLimitMax?: number;
}

const WEAK_JWT_VALUES = new Set([
  DEFAULT_DEV_JWT,
  DEFAULT_DEV_PLATFORM_JWT,
  DEFAULT_DEV_DEVELOPER_JWT,
  DEFAULT_DEV_KMS_KEY,
  DEFAULT_DEV_IDENTITY_KEY,
  "secret",
  "changeme",
  "password",
  "dev-secret",
  "pulseshelf-secret",
]);

function assertStrongKey(label: string, val: string | undefined) {
  const s = (val ?? "").trim();
  if (!s || WEAK_JWT_VALUES.has(s) || s.length < 32) {
    throw new Error(
      `FATAL: ${label} must be set to a strong random value (>= 32 chars) when NODE_ENV=production.`,
    );
  }
  return s;
}

export function validateProductionBootConfig(
  cfg: BootConfigInput = {
    ...ENV,
    authRateLimitMax: Number(process.env.RATE_LIMIT_AUTH_MAX ?? 30),
    globalRateLimitMax: Number(process.env.RATE_LIMIT_GLOBAL_MAX ?? 300),
  }
): { ok: true; warnings: string[] } {
  const warnings: string[] = [];
  if (cfg.nodeEnv !== "production") {
    return { ok: true, warnings };
  }

  const keys: Array<[string, string]> = [
    ["JWT_SECRET", assertStrongKey("JWT_SECRET", cfg.jwtSecret)],
    ["PLATFORM_JWT_SECRET", assertStrongKey("PLATFORM_JWT_SECRET", cfg.platformJwtSecret)],
    ["DEVELOPER_JWT_SECRET", assertStrongKey("DEVELOPER_JWT_SECRET", cfg.developerJwtSecret)],
    ["KMS_MASTER_KEY", assertStrongKey("KMS_MASTER_KEY", cfg.kmsMasterKey)],
    ["IDENTITY_KEY", assertStrongKey("IDENTITY_KEY", cfg.identityKey)],
  ];
  const seenKeys = new Set<string>();
  for (const [label, keyVal] of keys) {
    if (seenKeys.has(keyVal)) {
      throw new Error(
        `FATAL: Secret separation violated in production: ${label} must not equal any other signing or encryption key.`,
      );
    }
    seenKeys.add(keyVal);
  }

  if (!cfg.redisUrl || !cfg.redisUrl.trim()) {
    throw new Error(
      "FATAL: REDIS_URL must be configured when NODE_ENV=production (required for platform lockout and rate limiting).",
    );
  }

  if (cfg.cookieSecure === false)
    throw new Error("FATAL: COOKIE_SECURE must be true in production.");
  if (cfg.queueDriver === "memory")
    throw new Error("FATAL: QUEUE_DRIVER must use Redis in production.");
  try {
    const redis = new URL(cfg.redisUrl);
    if (!["redis:", "rediss:"].includes(redis.protocol) || !redis.hostname) throw Error();
  } catch {
    throw new Error("FATAL: REDIS_URL must be a valid Redis address.");
  }

  if (cfg.legacyJwtSecret && cfg.legacyJwtSecret.trim()) {
    warnings.push(
      "LEGACY_JWT_SECRET is still set for dual-read decryption; remove it after confirming secret-separation migration.",
    );
  }

  const allowLocalhostCors = process.env.ALLOW_LOCALHOST_CORS === "true";
  if (!cfg.corsOrigins || cfg.corsOrigins.length === 0) {
    throw new Error(
      "FATAL: CORS_ORIGINS must list explicit origin(s) when NODE_ENV=production."
    );
  }
  for (const origin of [...cfg.corsOrigins, ...(cfg.platformCorsOrigins ?? [])]) {
    let valid = false;
    try {
      const url = new URL(origin);
      const local = /(^|\.)localhost$|^127\.|^\[::1\]$|^0\.0\.0\.0$/i.test(url.hostname);
      valid = url.origin === origin && !origin.includes("*") &&
        (local ? allowLocalhostCors && ["http:", "https:"].includes(url.protocol) : url.protocol === "https:");
    } catch {
      // Do not log invalid origin values. They may include credentials.
    }
    if (!valid) {
      throw new Error("FATAL: CORS_ORIGINS and PLATFORM_CORS_ORIGINS require explicit HTTPS origins. Wildcard and insecure origins are forbidden.");
    }
  }

  const allowEphemeralJson = process.env.ALLOW_EPHEMERAL_JSON_DB === "true";
  if (cfg.dbDriver === "json" && !allowEphemeralJson) {
    throw new Error(
      "FATAL: Ephemeral DB_DRIVER=json is blocked in production. Configure MONGODB_URI."
    );
  }
  if (
    (cfg.dbDriver === "auto" || cfg.dbDriver === "mongodb") &&
    !cfg.mongodbUri.trim() &&
    !allowEphemeralJson
  ) {
    throw new Error(
      "FATAL: MONGODB_URI must be configured when NODE_ENV=production."
    );
  }

  if (
    cfg.storageDriver === "s3" &&
    (!cfg.s3Endpoint.trim() || !cfg.s3AccessKeyId.trim() || !cfg.s3SecretAccessKey.trim())
  ) {
    throw new Error(
      "FATAL: S3_ENDPOINT, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required when STORAGE_DRIVER=s3."
    );
  }

  if (
    [cfg.authRateLimitMax, cfg.globalRateLimitMax].some(v => v !== undefined && (!Number.isSafeInteger(v) || v <= 0))
  ) {
    throw new Error(
      "FATAL: Rate limit thresholds must remain positive in production."
    );
  }

  if (!cfg.inboundWebhookSecret.trim()) {
    if (process.env.STRICT_WEBHOOK_SECRET === "true") {
      throw new Error(
        "FATAL: INBOUND_WEBHOOK_SECRET must be set when STRICT_WEBHOOK_SECRET=true in production."
      );
    }
    warnings.push("INBOUND_WEBHOOK_SECRET is unset; email ingestion webhooks are unsigned.");
  }

  return { ok: true, warnings };
}

validateProductionBootConfig();

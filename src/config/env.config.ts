import * as fs from "node:fs";
import * as path from "node:path";

const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

const DEFAULT_DEV_JWT = "pulseshelf-dev-secret-replace-before-production-2026";

export const ENV = {
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: process.env.NODE_ENV ?? "development",
  appPublicUrl: process.env.APP_PUBLIC_URL ?? "http://localhost:3000",
  jwtSecret: process.env.JWT_SECRET ?? DEFAULT_DEV_JWT,
  cookieName: process.env.COOKIE_NAME ?? "ps_session",
  corsOrigins: (
    process.env.CORS_ORIGINS ?? "http://localhost:3000,http://127.0.0.1:3000"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  tokenTtlSeconds: 60 * 60 * 24 * 7,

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
};

export interface BootConfigInput {
  nodeEnv: string;
  jwtSecret: string;
  corsOrigins: string[];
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
  "secret",
  "changeme",
  "password",
  "dev-secret",
  "pulseshelf-secret",
]);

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

  const secret = (cfg.jwtSecret ?? "").trim();
  if (!secret || WEAK_JWT_VALUES.has(secret) || secret.length < 32) {
    throw new Error(
      "FATAL: JWT_SECRET must be set to a strong random value (>= 32 chars) when NODE_ENV=production."
    );
  }

  const allowLocalhostCors = process.env.ALLOW_LOCALHOST_CORS === "true";
  if (!cfg.corsOrigins || cfg.corsOrigins.length === 0) {
    throw new Error(
      "FATAL: CORS_ORIGINS must list explicit origin(s) when NODE_ENV=production."
    );
  }
  for (const origin of cfg.corsOrigins) {
    if (origin === "*") {
      throw new Error(
        "FATAL: Wildcard '*' CORS_ORIGINS is forbidden with credentials in production."
      );
    }
    if (
      !allowLocalhostCors &&
      (/^http:\/\//i.test(origin) || /localhost|127\.0\.0\.1/i.test(origin))
    ) {
      throw new Error(
        `FATAL: Production CORS_ORIGINS must use HTTPS and non-localhost origins (got '${origin}').`
      );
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
    (cfg.authRateLimitMax !== undefined && cfg.authRateLimitMax <= 0) ||
    (cfg.globalRateLimitMax !== undefined && cfg.globalRateLimitMax <= 0)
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

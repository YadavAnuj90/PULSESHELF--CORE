import {
  type BootConfigInput,
  validateProductionBootConfig,
} from "../src/config/env.config";

const VALID_PROD_CFG: BootConfigInput = {
  nodeEnv: "production",
  jwtSecret: "9f3d82c7a1b04e688f92e1a4c567d8e0b2a3c4d5e6f70819",
  corsOrigins: ["https://app.pulseshelf.in"],
  dbDriver: "mongodb",
  mongodbUri: "mongodb+srv://cluster.pulseshelf.mongodb.net/pulseshelf",
  storageDriver: "s3",
  s3Endpoint: "https://r2.cloudflarestorage.com",
  s3AccessKeyId: "r2_access_key_prod",
  s3SecretAccessKey: "r2_secret_key_prod",
  inboundWebhookSecret: "whsec_prod_pulseshelf_hmac",
  authRateLimitMax: 30,
  globalRateLimitMax: 300,
};

describe("PulseShelf Deep Milestone 12 — Production Security Boot Guard", () => {
  it("accepts a hardened production environment configuration", () => {
    const res = validateProductionBootConfig(VALID_PROD_CFG);
    expect(res.ok).toBe(true);
    expect(res.warnings).toHaveLength(0);
  });

  it("blocks weak or default JWT secrets in production", () => {
    expect(() =>
      validateProductionBootConfig({
        ...VALID_PROD_CFG,
        jwtSecret: "pulseshelf-dev-secret-replace-before-production-2026",
      })
    ).toThrow(/JWT_SECRET/i);

    expect(() =>
      validateProductionBootConfig({
        ...VALID_PROD_CFG,
        jwtSecret: "short-secret",
      })
    ).toThrow(/JWT_SECRET/i);
  });

  it("blocks wildcard '*' or insecure HTTP/localhost CORS origins in production", () => {
    expect(() =>
      validateProductionBootConfig({
        ...VALID_PROD_CFG,
        corsOrigins: ["*"],
      })
    ).toThrow(/Wildcard/i);

    expect(() =>
      validateProductionBootConfig({
        ...VALID_PROD_CFG,
        corsOrigins: ["http://localhost:3000"],
      })
    ).toThrow(/HTTPS/i);
  });

  it("blocks ephemeral JSON DB and missing MongoDB URI in production", () => {
    expect(() =>
      validateProductionBootConfig({
        ...VALID_PROD_CFG,
        dbDriver: "json",
      })
    ).toThrow(/DB_DRIVER=json/i);

    expect(() =>
      validateProductionBootConfig({
        ...VALID_PROD_CFG,
        dbDriver: "mongodb",
        mongodbUri: "",
      })
    ).toThrow(/MONGODB_URI/i);
  });

  it("blocks incomplete S3 / R2 credentials and disabled rate limits in production", () => {
    expect(() =>
      validateProductionBootConfig({
        ...VALID_PROD_CFG,
        storageDriver: "s3",
        s3SecretAccessKey: "",
      })
    ).toThrow(/S3_SECRET_ACCESS_KEY/i);

    expect(() =>
      validateProductionBootConfig({
        ...VALID_PROD_CFG,
        globalRateLimitMax: 0,
      })
    ).toThrow(/Rate limit/i);
  });

  it("permits development defaults cleanly when nodeEnv !== production", () => {
    const res = validateProductionBootConfig({
      ...VALID_PROD_CFG,
      nodeEnv: "development",
      jwtSecret: "dev",
      corsOrigins: ["http://localhost:3000"],
      dbDriver: "json",
      mongodbUri: "",
    });
    expect(res.ok).toBe(true);
  });
});

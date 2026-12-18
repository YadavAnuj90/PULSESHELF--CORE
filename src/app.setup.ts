import { randomUUID } from "node:crypto";
import { observe } from "./modules/health/metrics";
import type { INestApplication } from "@nestjs/common";
import cookieParser from "cookie-parser";
import * as express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { HttpExceptionFilter } from "./common/filters/http-exception.filter";
import { ENV } from "./config/env.config";

export function configureApp(
  app: INestApplication,
  opts?: {
    authRateLimitMax?: number;
    platformAuthRateLimitMax?: number;
    scannerRateLimitMax?: number;
    leadsRateLimitMax?: number;
    globalRateLimitMax?: number;
  },
) {
  app.setGlobalPrefix("api");
  if (ENV.trustProxy !== false) {
    app.getHttpAdapter().getInstance().set("trust proxy", ENV.trustProxy);
  } else {
    app.getHttpAdapter().getInstance().set("trust proxy", false);
  }
  app.use(
    helmet({
      contentSecurityPolicy: false,
      hsts: ENV.nodeEnv === "production" ? { maxAge: 31536000, includeSubDomains: true } : false,
    }),
  );
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const id = randomUUID(),
      start = performance.now();
    res.setHeader("X-Request-ID", id);
    res.setHeader("Cache-Control", "private, no-store");
    res.once("finish", () =>
      observe(
        id,
        req.method,
        req.route?.path,
        res.statusCode,
        Math.round(performance.now() - start),
      ),
    );
    next();
  });
  app.use(cookieParser());
  app.use(
    express.json({
      limit: "2mb",
      verify(req, res, buf) {
        if (req.url?.split("?")[0] === "/api/webhooks/razorpay")
          Object.assign(req, { rawBody: buf.toString("utf8") });
      },
    }),
  );

  // Scoped CORS separation:
  // - /api/platform* allows ONLY ENV.platformCorsOrigins (admin origins) and rejects customer origins.
  // - Other routes allow ENV.corsOrigins cleanly.
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    const reqPath = (req.originalUrl || req.url || "").split("?")[0];
    const isPlatformRoute = reqPath.startsWith("/api/platform");

    res.setHeader("Vary", "Origin");
    if (isPlatformRoute) {
      if (origin) {
        if (!ENV.platformCorsOrigins.includes(origin)) {
          return res.status(403).json({
            ok: false,
            error: "CORS origin not permitted for platform portal.",
          });
        }
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Credentials", "true");
        res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, X-CSRF-Token, X-Platform-Reauth",
        );
      }
      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }
      return next();
    }

    if (origin && ENV.corsOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-CSRF-Token",
      );
    }
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
    return next();
  });

  app.use(
    "/api/platform/auth",
    rateLimit({
      windowMs: 60 * 1000,
      max:
        opts?.platformAuthRateLimitMax ??
        Number(process.env.RATE_LIMIT_PLATFORM_AUTH_MAX ?? 20),
      standardHeaders: true,
      legacyHeaders: false,
      message: { ok: false, error: "Too many platform authentication requests. Please wait." },
    }),
  );

  app.use(
    "/api/auth",
    rateLimit({
      windowMs: 60 * 1000,
      max: opts?.authRateLimitMax ?? Number(process.env.RATE_LIMIT_AUTH_MAX ?? 30),
      standardHeaders: true,
      legacyHeaders: false,
      message: { ok: false, error: "Too many auth requests. Please wait a minute." },
    }),
  );

  app.use(
    "/api/scanner",
    rateLimit({
      windowMs: 60 * 1000,
      max: opts?.scannerRateLimitMax ?? Number(process.env.RATE_LIMIT_SCANNER_MAX ?? 20),
      standardHeaders: true,
      legacyHeaders: false,
      message: { ok: false, error: "Scanner rate limit reached. Please retry in a minute." },
    }),
  );

  app.use(
    ["/api/pilot", "/api/contact"],
    rateLimit({
      windowMs: 60 * 1000,
      max: opts?.leadsRateLimitMax ?? Number(process.env.RATE_LIMIT_LEADS_MAX ?? 15),
      standardHeaders: true,
      legacyHeaders: false,
      message: { ok: false, error: "Too many submission attempts. Please wait a minute." },
    }),
  );

  app.use(
    "/api",
    rateLimit({
      windowMs: 60 * 1000,
      max: opts?.globalRateLimitMax ?? Number(process.env.RATE_LIMIT_GLOBAL_MAX ?? 300),
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => req.path === "/health",
      message: { ok: false, error: "API rate limit exceeded. Please slow down." },
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());
}

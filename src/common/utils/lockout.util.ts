import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import IORedis from "ioredis";
import { ENV } from "../../config/env.config";

interface MemoryBucket {
  count: number;
  windowExpiresAt: number;
  lockedUntilMs: number;
}

function lockDurationSecondsForCount(count: number): number {
  if (count >= 10) return 1800; // 30 minutes
  if (count >= 8) return 300;   // 5 minutes
  if (count >= 5) return 60;    // 1 minute
  return 0;
}

@Injectable()
export class PlatformLockoutService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlatformLockoutService.name);
  private redis: IORedis | null = null;
  private readonly memoryBuckets = new Map<string, MemoryBucket>();
  private readonly windowMs = 15 * 60 * 1000;

  async onModuleInit() {
    if (ENV.nodeEnv === "production") {
      if (!ENV.redisUrl.trim()) {
        throw new Error(
          "FATAL: REDIS_URL must be configured in production for platform authentication lockout.",
        );
      }
      this.redis = new IORedis(ENV.redisUrl, {
        maxRetriesPerRequest: 2,
        enableReadyCheck: true,
        lazyConnect: false,
      });
      await this.redis.ping();
      this.logger.log("Platform lockout Redis connection verified.");
      return;
    }

    if (ENV.redisUrl.trim() && ENV.queueDriver !== "memory") {
      try {
        this.redis = new IORedis(ENV.redisUrl, {
          maxRetriesPerRequest: 1,
          lazyConnect: true,
        });
        await this.redis.connect();
        await this.redis.ping();
        this.logger.log("Platform lockout Redis connected.");
      } catch (err) {
        this.logger.warn(
          `Redis unavailable in ${ENV.nodeEnv} (${(err as Error).message}); using in-memory test/dev lockout fallback.`,
        );
        try {
          this.redis?.disconnect();
        } catch {
          // ignore
        }
        this.redis = null;
      }
    }
  }

  async onModuleDestroy() {
    if (this.redis) {
      await this.redis.quit().catch(() => this.redis?.disconnect());
      this.redis = null;
    }
  }

  private memGet(key: string): MemoryBucket | null {
    const entry = this.memoryBuckets.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (now > entry.windowExpiresAt && now > entry.lockedUntilMs) {
      this.memoryBuckets.delete(key);
      return null;
    }
    return entry;
  }

  private memIncrement(key: string): { count: number; lockSeconds: number } {
    const now = Date.now();
    const existing = this.memGet(key);
    const count = existing && now <= existing.windowExpiresAt ? existing.count + 1 : 1;
    const lockSeconds = lockDurationSecondsForCount(count);
    const lockedUntilMs =
      lockSeconds > 0
        ? Math.max(existing?.lockedUntilMs ?? 0, now + lockSeconds * 1000)
        : existing?.lockedUntilMs ?? 0;

    this.memoryBuckets.set(key, {
      count,
      windowExpiresAt: now + this.windowMs,
      lockedUntilMs,
    });
    return { count, lockSeconds };
  }

  async checkBlocked(
    ip: string,
    accountEmail?: string,
  ): Promise<{ blocked: boolean; retryAfterSec: number }> {
    const normIp = ip || "unknown";
    const normEmail = (accountEmail ?? "").trim().toLowerCase();

    if (this.redis) {
      const keys = [`ps:plat:lock:ip:${normIp}`];
      if (normEmail) keys.push(`ps:plat:lock:acct:${normEmail}`);
      const ttls = await Promise.all(keys.map((k) => this.redis!.ttl(k)));
      const maxTtl = Math.max(0, ...ttls);
      return { blocked: maxTtl > 0, retryAfterSec: maxTtl };
    }

    const now = Date.now();
    let maxMs = 0;
    const ipB = this.memGet(`ip:${normIp}`);
    if (ipB && ipB.lockedUntilMs > now) {
      maxMs = Math.max(maxMs, ipB.lockedUntilMs - now);
    }
    if (normEmail) {
      const acB = this.memGet(`acct:${normEmail}`);
      if (acB && acB.lockedUntilMs > now) {
        maxMs = Math.max(maxMs, acB.lockedUntilMs - now);
      }
    }
    return {
      blocked: maxMs > 0,
      retryAfterSec: maxMs > 0 ? Math.ceil(maxMs / 1000) : 0,
    };
  }

  async recordFailure(
    ip: string,
    accountEmail: string,
  ): Promise<{ ipCount: number; acctCount: number; lockSeconds: number }> {
    const normIp = ip || "unknown";
    const normEmail = accountEmail.trim().toLowerCase();

    if (this.redis) {
      const ipFailKey = `ps:plat:fail:ip:${normIp}`;
      const acctFailKey = `ps:plat:fail:acct:${normEmail}`;
      const [ipCount, acctCount] = await Promise.all([
        this.redis.incr(ipFailKey),
        this.redis.incr(acctFailKey),
      ]);
      const ttlSec = Math.floor(this.windowMs / 1000);
      if (ipCount === 1) await this.redis.expire(ipFailKey, ttlSec);
      if (acctCount === 1) await this.redis.expire(acctFailKey, ttlSec);

      const ipLock = lockDurationSecondsForCount(ipCount);
      const acctLock = lockDurationSecondsForCount(acctCount);
      if (ipLock > 0) {
        await this.redis.set(`ps:plat:lock:ip:${normIp}`, "1", "EX", ipLock);
      }
      if (acctLock > 0) {
        await this.redis.set(`ps:plat:lock:acct:${normEmail}`, "1", "EX", acctLock);
      }
      return {
        ipCount,
        acctCount,
        lockSeconds: Math.max(ipLock, acctLock),
      };
    }

    const ipRes = this.memIncrement(`ip:${normIp}`);
    const acRes = this.memIncrement(`acct:${normEmail}`);
    return {
      ipCount: ipRes.count,
      acctCount: acRes.count,
      lockSeconds: Math.max(ipRes.lockSeconds, acRes.lockSeconds),
    };
  }

  async resetFailures(ip: string, accountEmail: string): Promise<void> {
    const normEmail = accountEmail.trim().toLowerCase();
    const normIp = ip || "unknown";
    if (this.redis) {
      await this.redis.del(
        `ps:plat:fail:acct:${normEmail}`,
        `ps:plat:lock:acct:${normEmail}`,
      );
      return;
    }
    this.memoryBuckets.delete(`acct:${normEmail}`);
    // Clear IP bucket on verified MFA login so legitimate operator retries don't carry old count
    this.memoryBuckets.delete(`ip:${normIp}`);
  }
}

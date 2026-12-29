import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { Queue, UnrecoverableError } from "bullmq";
import IORedis from "ioredis";
import { ENV } from "../../config/env.config";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { TerminalIngestionError } from "../../common/utils/file-validation.util";
import { DatabaseService } from "../../database/database.service";
import type { BackgroundJob } from "../../database/database.types";

function isTerminalError(err: unknown): boolean {
  if (err instanceof TerminalIngestionError || err instanceof UnrecoverableError) {
    return true;
  }
  return Boolean(
    err &&
    typeof err === "object" &&
    "isTerminal" in err &&
    (err as { isTerminal?: boolean }).isTerminal === true,
  );
}

@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private readonly redis: IORedis | null = null;
  private readonly bullQueue: Queue | null = null;
  private readonly dlqQueue: Queue | null = null;
  private readonly driver: "memory" | "bullmq" = "memory";
  private readonly inFlightJobs = new Map<
    string,
    Promise<{ job: BackgroundJob; result: Record<string, unknown> }>
  >();
  private readonly localLocks = new Set<string>();

  constructor(private readonly db: DatabaseService) {
    if (ENV.redisUrl && ENV.queueDriver !== "memory") {
      try {
        this.redis = new IORedis(ENV.redisUrl, {
          maxRetriesPerRequest: null,
          lazyConnect: true,
        });
        this.bullQueue = new Queue("pulseshelf-jobs", {
          connection: this.redis,
          defaultJobOptions: {
            attempts: 3,
            backoff: { type: "exponential", delay: 2000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        });
        this.dlqQueue = new Queue("pulseshelf-jobs-dlq", {
          connection: this.redis,
        });
        this.driver = "bullmq";
        this.logger.log("BullMQ + Redis job queue & DLQ initialized.");
      } catch (err) {
        if (ENV.nodeEnv === "production") throw new Error("Redis queue initialization failed");
        this.logger.warn(
          `Redis unavailable (${(err as Error).message}). Using in-memory async worker.`,
        );
      }
    } else {
      this.logger.log("Using in-memory async job queue (zero Redis required locally).");
    }
  }

  async scheduleFinancialCheck(organizationId: string, day: string) {
    if (!this.bullQueue || !this.db.driverInfo.mongoConnected)
      throw new Error("Distributed financial checks need MongoDB and BullMQ");
    await this.bullQueue.add(
      "financial-check",
      { organizationId, day },
      {
        jobId: "check-" + sha256Hex(organizationId + "-" + day),
        attempts: 3,
        backoff: { type: "exponential", delay: 30000 },
      },
    );
  }

  async onModuleDestroy() {
    if (this.dlqQueue) await this.dlqQueue.close();
    if (this.bullQueue) await this.bullQueue.close();
    if (this.redis) await this.redis.quit();
  }

  async runJob<T extends Record<string, unknown>>(
    organizationId: string,
    type: BackgroundJob["type"],
    payload: Record<string, unknown>,
    processor: () => Promise<T>,
    opts?: { maxAttempts?: number; jobId?: string },
  ): Promise<{ job: BackgroundJob; result: T }> {
    const dedupeKey = opts?.jobId?.trim()
      ? JSON.stringify([organizationId, type, opts.jobId.trim()])
      : undefined;
    if (dedupeKey) {
      const active = this.inFlightJobs.get(dedupeKey);
      if (active) {
        this.logger.log(`Coalescing concurrent duplicate job for dedupeKey="${dedupeKey}".`);
        return (await active) as { job: BackgroundJob; result: T };
      }
    }

    const execPromise = this.executeJobInternal(organizationId, type, payload, processor, {
      maxAttempts: opts?.maxAttempts,
      dedupeKey,
    });

    if (dedupeKey) {
      this.inFlightJobs.set(
        dedupeKey,
        execPromise as Promise<{ job: BackgroundJob; result: Record<string, unknown> }>,
      );
    }

    try {
      return await execPromise;
    } finally {
      if (dedupeKey) {
        this.inFlightJobs.delete(dedupeKey);
      }
    }
  }

  private async executeJobInternal<T extends Record<string, unknown>>(
    organizationId: string,
    type: BackgroundJob["type"],
    payload: Record<string, unknown>,
    processor: () => Promise<T>,
    opts?: { maxAttempts?: number; dedupeKey?: string },
  ): Promise<{ job: BackgroundJob; result: T }> {
    const maxAttempts = opts?.maxAttempts ?? 2;
    const now = new Date().toISOString();
    const job: BackgroundJob = {
      id: `job_${randomToken(6)}`,
      organizationId,
      type,
      driver: this.driver,
      status: "QUEUED",
      attempts: 0,
      maxAttempts,
      deadLettered: false,
      ...(opts?.dedupeKey ? { dedupeKey: JSON.parse(opts.dedupeKey)[2] as string } : {}),
      payload,
      createdAt: now,
      updatedAt: now,
    };

    await this.db.insertOne("jobs", job, { prepend: true });

    if (this.bullQueue) {
      await this.bullQueue
        .add(
          type,
          { jobId: job.id, organizationId, ...payload },
          opts?.dedupeKey ? { jobId: sha256Hex(opts.dedupeKey) } : undefined,
        )
        .catch(() => {
          // Graceful fallback when Redis isn't reachable at runtime
        });
    }

    let lastErr: Error | null = null;
    let attemptsExecuted = 0;
    let errorCategory: "TERMINAL" | "RETRYABLE" = "RETRYABLE";

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attemptsExecuted = attempt;
      await this.updateJob(job.id, { status: "PROCESSING", attempts: attempt });
      try {
        const result = await processor();
        const updated = await this.updateJob(job.id, {
          status: "COMPLETED",
          attempts: attempt,
          deadLettered: false,
          error: undefined,
          errorCategory: undefined,
          result,
        });
        return { job: updated ?? job, result };
      } catch (err) {
        lastErr = err as Error;
        if (isTerminalError(err)) {
          errorCategory = "TERMINAL";
          this.logger.warn(
            `Job ${job.id} (${type}) hit TERMINAL error on attempt ${attempt}: ${lastErr.message}. Skipping retries.`,
          );
          break;
        }
        if (attempt < maxAttempts) {
          this.logger.warn(
            `Job ${job.id} (${type}) attempt ${attempt}/${maxAttempts} failed (${lastErr.message}). Retrying...`,
          );
        }
      }
    }

    await this.updateJob(job.id, {
      status: "FAILED",
      attempts: attemptsExecuted,
      deadLettered: true,
      errorCategory,
      error: lastErr?.message ?? "Unknown job failure",
    });

    if (this.dlqQueue) {
      await this.dlqQueue
        .add(`${type}_DLQ`, {
          jobId: job.id,
          organizationId,
          payload,
          errorCategory,
          error: lastErr?.message,
          failedAt: new Date().toISOString(),
        })
        .catch(() => {});
    }

    throw lastErr ?? new Error("Job execution failed");
  }

  async getJob(jobId: string, organizationId: string): Promise<BackgroundJob | null> {
    return this.db.findOne("jobs", { id: jobId, organizationId });
  }

  private async updateJob(
    jobId: string,
    patch: Partial<
      Pick<
        BackgroundJob,
        "status" | "result" | "error" | "errorCategory" | "attempts" | "deadLettered"
      >
    >,
  ): Promise<BackgroundJob | null> {
    return this.db.updateOne(
      "jobs",
      { id: jobId },
      { ...patch, updatedAt: new Date().toISOString() },
    );
  }

  // Only immutable public postal directory results may be shared. Workspace
  // access is checked in PinController before every lookup, including hits.
  async postalCache<T>(fingerprint: string, make: () => T): Promise<T> {
    if (!this.redis || this.redis.status !== "ready") return make();
    const key = "pulseshelf:directory:v1:" + sha256Hex(fingerprint);
    let timer: NodeJS.Timeout | undefined;
    try {
      const raw = await Promise.race([
        this.redis.get(key),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 150);
        }),
      ]);
      if (raw) return JSON.parse(raw) as T;
    } catch {
      // Directory is bundled with the application, so a read failure is recoverable.
    } finally {
      clearTimeout(timer);
    }
    const result = make();
    const value = JSON.stringify(result);
    if (value.length <= 50000) void this.redis.set(key, value, "EX", 600).catch(() => {});
    return result;
  }

  async queueReady() {
    if (!this.redis) return this.driver === "memory" && ENV.nodeEnv !== "production";
    if (this.redis.status !== "ready") return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      return (
        (await Promise.race([
          this.redis.ping(),
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve("timeout"), 1000);
          }),
        ])) === "PONG"
      );
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async withDistributedLock<T>(
    key: string,
    ttlMs: number,
    fn: () => Promise<T>,
  ): Promise<{ acquired: boolean; result?: T }> {
    const lockKey = `pulseshelf:lock:${key}`;
    if (this.redis) {
      const token = randomToken(16);
      if (!(await this.queueReady())) throw new Error("Distributed scheduler lock unavailable");
      const res = await this.redis.set(lockKey, token, "PX", ttlMs, "NX");
      if (res !== "OK") return { acquired: false };
      // A processor exception must propagate. Re-running as a local operation can double-charge.
      try {
        return { acquired: true, result: await fn() };
      } finally {
        const release =
          'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
        await this.redis.eval(release, 1, lockKey, token).catch(() => {});
      }
    }
    if (ENV.nodeEnv === "production") throw new Error("Distributed scheduler lock unavailable");
    if (this.localLocks.has(lockKey)) return { acquired: false };
    this.localLocks.add(lockKey);
    try {
      const result = await fn();
      return { acquired: true, result };
    } finally {
      this.localLocks.delete(lockKey);
    }
  }

  async listJobs(organizationId: string): Promise<BackgroundJob[]> {
    return this.db.findMany("jobs", { organizationId }, { sort: { createdAt: -1 }, limit: 20 });
  }
}

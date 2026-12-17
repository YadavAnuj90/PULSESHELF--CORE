import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { AssuranceService } from "./modules/auth/assurance.service";
import { AppModule } from "./app.module";
import { ENV } from "./config/env.config";
import { DatabaseService } from "./database/database.service";

async function startWorker() {
  const logger = new Logger("PulseShelfBullMQWorker");
  if (!ENV.redisUrl) {
    logger.warn(
      "REDIS_URL is not configured. External BullMQ worker idle/skipped (API uses inline retry+DLQ queue locally).",
    );
    return;
  }

  const appCtx = await NestFactory.createApplicationContext(AppModule);
  const db = appCtx.get(DatabaseService);
  const connection = new IORedis(ENV.redisUrl, { maxRetriesPerRequest: null });
  const dlq = new Queue("pulseshelf-jobs-dlq", { connection });

  const worker = new Worker(
    "pulseshelf-jobs",
    async (bullJob) => {
      const data = bullJob.data as { jobId?: string; organizationId?: string };
      logger.log(
        `Processing BullMQ job ${bullJob.name} (jobId=${data.jobId ?? bullJob.id}) for org=${data.organizationId ?? "unknown"}`,
      );
      if (bullJob.name === "financial-check") {
        if (typeof data.organizationId !== "string" || typeof bullJob.data.day !== "string")
          throw new Error("Invalid finance job");
        return appCtx.get(AssuranceService).scheduled(data.organizationId, bullJob.data.day);
      }
      if (data.jobId) {
        await db.updateOne("jobs", { id: data.jobId }, { updatedAt: new Date().toISOString() });
      }
      return { processedBy: "bullmq-external-worker", at: new Date().toISOString() };
    },
    { connection, concurrency: 4 },
  );

  worker.on("failed", async (bullJob, err) => {
    logger.error(`BullMQ job ${bullJob?.id} failed: ${err.message}`);
    if (bullJob && bullJob.attemptsMade >= (bullJob.opts.attempts ?? 3)) {
      await dlq.add(`${bullJob.name}_DLQ`, {
        bullJobId: bullJob.id,
        data: bullJob.data,
        error: err.message,
        failedAt: new Date().toISOString(),
      });
    }
  });

  const shutdown = async () => {
    logger.log("Shutting down PulseShelf BullMQ Worker...");
    await worker.close();
    await dlq.close();
    await connection.quit();
    await appCtx.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  logger.log("PulseShelf BullMQ Worker listening on queue 'pulseshelf-jobs' (concurrency=4).");
}

startWorker().catch((err) => {
  console.error("Failed to boot BullMQ worker:", err);
  process.exit(1);
});

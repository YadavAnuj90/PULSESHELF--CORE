import { QueueService } from "../queue/queue.service";
import { metrics } from "./metrics";
import {
  Controller,
  Get,
  Headers,
  ServiceUnavailableException,
  ForbiddenException,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiServiceUnavailableResponse, ApiTags } from "@nestjs/swagger";
import { ENV } from "../../config/env.config";
import { DatabaseService } from "../../database/database.service";
import { StorageService } from "../storage/storage.service";

@ApiTags("Health")
@Controller("health")
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly queue:QueueService,
  ) {}

  @Get("status")
  @ApiOperation({ summary: "Verify lightweight DB read readiness" })
  @ApiOkResponse({ description: "Database read succeeded." })
  @ApiServiceUnavailableResponse({ description: "Storage/database check failed." })
  async status() {
    try {
      await this.db.findOne("organizations", { id: "status-check" });
    } catch {
      throw new ServiceUnavailableException("Storage check failed");
    }
    if (!await this.queue.queueReady()) throw new ServiceUnavailableException("Queue readiness check failed");
    return { ok: true, checks: ["API", "Database read", "Queue"], at: new Date().toISOString() };
  }
  @Get("metrics")
  @ApiBearerAuth("bearer")
  @ApiOperation({ summary: "Protected request latency and error counters (METRICS_TOKEN Bearer required)" })
  @ApiOkResponse({ description: "Runtime metrics payload." })
  stats(@Headers("authorization") auth: string) {
    if (!process.env.METRICS_TOKEN || auth !== "Bearer " + process.env.METRICS_TOKEN)
      throw new ForbiddenException();
    return metrics();
  }
  @Get()
  @ApiOperation({ summary: "Full infrastructure readiness status (database, storage, queue, integrations)" })
  @ApiOkResponse({ description: "Service readiness and driver statuses without secret leakage." })
  check() {
    return {
      ok: true,
      service: "pulseshelf-backend",
      framework: "nestjs",
      version: "1.1.0",
      envReady: Boolean(ENV.jwtSecret),
      uptimeSec: Math.round(process.uptime()),
      uptimeSeconds: Math.round(process.uptime()),
      database: this.db.driverInfo,
      storage: {
        driver: this.storage.storageDriver,
      },
      queue: {
        driver: ENV.redisUrl && ENV.queueDriver !== "memory" ? "bullmq" : "memory",
        redisConfigured: Boolean(ENV.redisUrl),
      },
      integrations: {
        razorpayLive: Boolean(ENV.razorpayKeyId && ENV.razorpayKeySecret),
        razorpayWebhookProtected: Boolean(ENV.razorpayWebhookSecret),
        resendEmail: Boolean(ENV.resendApiKey),
        inboundEmailHmacProtected: Boolean(ENV.inboundWebhookSecret),
        whatsappCloud: Boolean(ENV.whatsappToken && ENV.whatsappPhoneId),
      },
      timestamp: new Date().toISOString(),
    };
  }
}

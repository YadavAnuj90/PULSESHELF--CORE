import { Controller, Get, UseGuards } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import type { User } from "../../database/database.types";
import { QueueService } from "./queue.service";

@ApiTags("Jobs")
@ApiAuthSecurity()
@Controller("jobs")
@UseGuards(JwtAuthGuard, RolesGuard)
export class QueueController {
  constructor(private readonly queueService: QueueService) {}

  @Get()
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List BullMQ/in-memory async parsing jobs for active organization" })
  @ApiOkResponse({ description: "Queue job statuses and error categories." })
  async list(@CurrentUser() user: User) {
    const jobs = await this.queueService.listJobs(user.activeOrganizationId);
    return { ok: true, jobs };
  }
}

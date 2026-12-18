import { Body, Controller, Get, Post, UseGuards } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ApiAuthSecurity, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import type { User } from "../../database/database.types";
import { NotificationsService } from "./notifications.service";

const SendTestBriefSchema = z.object({
  recipient: z.string().trim().min(3).optional(),
});

const RunScheduledBriefSchema = z.object({
  force: z.boolean().optional(),
  isoWeek: z.string().regex(/^\d{4}-W\d{2}$/, "Use YYYY-Wnn ISO week format").optional(),
});

@ApiTags("Notifications")
@ApiAuthSecurity()
@Controller("notifications")
@UseGuards(JwtAuthGuard, RolesGuard)
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get("brief-preview")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Preview Monday executive brief text and delivery log" })
  @ApiOkResponse({ description: "Executive brief preview." })
  preview(@CurrentUser() user: User) {
    return this.notificationsService.getBriefPreview(user);
  }

  @Post("test-brief")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Send manual test brief to specified email or WhatsApp recipient" })
  @ApiZodBody(SendTestBriefSchema, { required: false })
  @ApiOkResponse({ description: "Test brief delivery result." })
  sendTest(
    @CurrentUser() user: User,
    @Body() body: { recipient?: string }
  ) {
    return this.notificationsService.sendTestBrief(user, body?.recipient);
  }

  @Post("run-scheduled")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Trigger weekly executive brief dispatch (idempotent per organizationId + isoWeek + channel)" })
  @ApiZodBody(RunScheduledBriefSchema, { required: false })
  @ApiOkResponse({ description: "Weekly sweep summary with skippedDuplicate flag if already sent." })
  runScheduled(
    @CurrentUser() user: User,
    @Body() body?: { force?: boolean; isoWeek?: string }
  ) {
    return this.notificationsService.runScheduledDispatch(
      user.activeOrganizationId,
      body
    );
  }
}


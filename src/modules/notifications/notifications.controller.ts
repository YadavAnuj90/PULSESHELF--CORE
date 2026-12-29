import { WeeklyService, WeeklyCommandSchema, type WeeklyCommand } from "./weekly.service";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { Response } from "express";
import { Body, Query, Res, Controller, Get, Post, UseGuards } from "@nestjs/common";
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
  recipient: z
    .union([
      z.string().trim().email(),
      z
        .string()
        .trim()
        .regex(/^\+?[\d ()-]{10,25}$/)
        .refine((s) => /^\d{10,15}$/.test(s.replace(/\D/g, ""))),
    ])
    .optional(),
});

const RunScheduledBriefSchema = z.object({
  from: z
    .string()
    .regex(/^\d{4}-\d\d-\d\d$/)
    .optional(),
  force: z.boolean().optional().describe("Legacy input. Accepted deliveries are never replayed."),
  isoWeek: z
    .string()
    .regex(/^\d{4}-W\d{2}$/, "Use YYYY-Wnn ISO week format")
    .describe("Legacy input. Dispatch uses the current IST week.")
    .optional(),
});

@ApiTags("Notifications")
@ApiAuthSecurity()
@Controller("notifications")
@UseGuards(JwtAuthGuard, RolesGuard)
export class NotificationsController {
  constructor(
    private readonly notificationsService: NotificationsService,
    private readonly weekly: WeeklyService,
  ) {}

  @Get("weekly")
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary: "Compare completed growth weeks, priorities, archive and delivery history",
  })
  @ApiOkResponse({ description: "Weekly founder report for the active workspace." })
  readWeekly(@CurrentUser() user: User, @Query("from") from?: string) {
    return this.weekly.read(user, from);
  }

  @Post("weekly")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Save a weekly snapshot or update an action with revision protection" })
  @ApiZodBody(WeeklyCommandSchema)
  @ApiOkResponse({ description: "Saved report revision." })
  updateWeekly(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(WeeklyCommandSchema)) cmd: WeeklyCommand,
  ) {
    return this.weekly.update(user, cmd);
  }

  @Get("weekly.csv")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Export weekly metrics, coverage and priorities" })
  @ApiOkResponse({ description: "Spreadsheet-safe CSV report." })
  async weeklyCsv(
    @CurrentUser() user: User,
    @Query("from") from: string | undefined,
    @Res() res: Response,
  ) {
    const { from: start, csv } = await this.weekly.csv(user, from);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="PulseShelf-Weekly-' + start + '.csv"',
    );
    res.send(csv);
  }

  @Get("brief-preview")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Preview Monday executive brief text and delivery log" })
  @ApiOkResponse({ description: "Executive brief preview." })
  preview(@CurrentUser() user: User) {
    return this.notificationsService.getBriefPreview(user);
  }

  @Post("test-brief")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Send manual test brief to specified email or WhatsApp recipient" })
  @ApiZodBody(SendTestBriefSchema, { required: false })
  @ApiOkResponse({ description: "Test brief delivery result." })
  sendTest(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SendTestBriefSchema.default({}))) body: { recipient?: string },
  ) {
    return this.notificationsService.sendTestBrief(user, body?.recipient);
  }

  @Post("run-scheduled")
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Trigger weekly executive brief dispatch (idempotent per organizationId + isoWeek + channel)",
  })
  @ApiZodBody(RunScheduledBriefSchema, { required: false })
  @ApiOkResponse({
    description: "Weekly sweep summary with skippedDuplicate flag if already sent.",
  })
  runScheduled(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(RunScheduledBriefSchema.default({})))
    body?: { force?: boolean; isoWeek?: string; from?: string },
  ) {
    return this.notificationsService.runScheduledDispatch(user.activeOrganizationId, body);
  }
}

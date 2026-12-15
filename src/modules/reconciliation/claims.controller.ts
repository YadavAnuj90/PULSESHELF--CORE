import { Body, Controller, Get, Headers, Param, Post, Res, UseGuards } from "@nestjs/common";
import { ApiHeader, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import type { Response } from "express";
import { z } from "zod";
import { command } from "./claims";
import { ClaimEventSchema, ClaimsService } from "./claims.service";
const request = z.object({ revision: z.number().int().nonnegative(), action: command });

@ApiTags("Claims")
@ApiAuthSecurity()
@Controller("claims")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class ClaimsController {
  constructor(private service: ClaimsService) {}
  @Get()
  @ApiOperation({ summary: "List structured claim workflows, SLA deadlines, and proof status" })
  @ApiOkResponse({ description: "Claims list and workflow metrics." })
  list(@CurrentUser() u: User) {
    return this.service.list(u);
  }
  @Get(":id")
  @ApiOperation({ summary: "Inspect full workflow timeline, proof packets, and delivery attempts for a claim" })
  @ApiParam({ name: "id", description: "Claim ID" })
  @ApiOkResponse({ description: "Detailed claim workflow." })
  detail(@CurrentUser() u: User, @Param("id") id: string) {
    return this.service.detail(u, id);
  }
  @Post(":id")
  @ApiOperation({ summary: "Execute optimistic-locked claim workflow command (create/assign/prepare/approve/submit/verify/reverse)" })
  @ApiParam({ name: "id", description: "Claim ID" })
  @ApiZodBody(request)
  @ApiOkResponse({ description: "Claim workflow updated." })
  @ApiValidationError()
  change(
    @CurrentUser() u: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(request)) dto: z.infer<typeof request>,
  ) {
    return this.service.change(u, id, dto.revision, dto.action);
  }
  @Get(":id/package/:version")
  @ApiOperation({ summary: "Download immutable versioned claim evidence ZIP package" })
  @ApiParam({ name: "id", description: "Claim ID" })
  @ApiParam({ name: "version", description: "Packet version number", type: Number })
  @ApiProduces("application/zip")
  @ApiOkResponse({ description: "Versioned ZIP proof package." })
  async download(
    @CurrentUser() u: User,
    @Param("id") id: string,
    @Param("version") version: string,
    @Res() res: Response,
  ) {
    const bytes = await this.service.download(u, id, Number(version));
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", "attachment; filename=claim-v" + Number(version) + ".zip");
    res.send(bytes);
  }
}
@ApiTags("Webhooks")
@Controller("claim-events")
export class ClaimEventsController {
  constructor(private service: ClaimsService) {}
  @Post()
  @ApiOperation({ summary: "HMAC-signed claim delivery & marketplace status webhook receiver" })
  @ApiHeader({ name: "x-claim-timestamp", required: true, description: "10-digit UNIX epoch seconds" })
  @ApiHeader({ name: "x-claim-signature", required: true, description: "64-char hex HMAC-SHA256 signature" })
  @ApiZodBody(ClaimEventSchema)
  @ApiOkResponse({ description: "Claim event recorded or deduplicated." })
  receive(
    @Body() body: unknown,
    @Headers("x-claim-timestamp") timestamp: string,
    @Headers("x-claim-signature") signature: string,
  ) {
    return this.service.receive(body, timestamp, signature);
  }
}

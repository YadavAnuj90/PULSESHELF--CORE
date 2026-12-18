import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Post,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ApiBody, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import { EmailService } from "../email/email.service";
import { type InboundEmailWebhookDto, InboundEmailWebhookSchema } from "./dto/ingestion.dto";
import { IngestionService } from "./ingestion.service";

interface PostmarkPayload {
  From?: string;
  FromFull?: { Email?: string };
  To?: string;
  ToFull?: Array<{ Email?: string }>;
  Subject?: string;
  Attachments?: Array<{
    Name?: string;
    ContentType?: string;
    Content?: string;
  }>;
}

interface SendGridPayload {
  from?: string;
  to?: string;
  subject?: string;
  attachments?: Array<{
    name?: string;
    filename?: string;
    contentType?: string;
    type?: string;
    contentBase64?: string;
    content?: string;
  }>;
  attachmentName?: string;
  attachmentBase64?: string;
}

@ApiTags("Webhooks")
@Controller("webhooks")
export class WebhooksController {
  constructor(
    private readonly ingestionService: IngestionService,
    private readonly emailService: EmailService,
  ) {}

  private assertHmac(rawPayload: string, sig?: string) {
    if (!this.emailService.verifyInboundHmac(rawPayload, sig)) {
      throw new UnauthorizedException("Invalid inbound email webhook signature.");
    }
  }

  @Get("inbound-status")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Get @ingest email auto-forwarder address and recent webhook batches" })
  @ApiOkResponse({ description: "Inbound email address and recent deliveries." })
  getInboundStatus(@CurrentUser() user: User) {
    return this.ingestionService.getInboundWebhookStatus(user);
  }

  @Post("inbound-email")
  @ApiOperation({ summary: "Generic HMAC-signed inbound email webhook with base64 attachments" })
  @ApiHeader({ name: "x-pulseshelf-signature", required: false, description: "HMAC-SHA256 payload signature" })
  @ApiHeader({ name: "x-webhook-signature", required: false, description: "Alternate HMAC header" })
  @ApiZodBody(InboundEmailWebhookSchema)
  @ApiOkResponse({ description: "Attachments vaulted and ingested." })
  @ApiValidationError()
  receiveEmail(
    @Body(new ZodValidationPipe(InboundEmailWebhookSchema))
    dto: InboundEmailWebhookDto,
    @Headers("x-pulseshelf-signature") signature?: string,
    @Headers("x-webhook-signature") altSignature?: string,
  ) {
    this.assertHmac(JSON.stringify(dto), signature ?? altSignature);
    return this.ingestionService.processInboundEmail(dto);
  }

  @Post("inbound-email/postmark")
  @ApiOperation({ summary: "Postmark inbound webhook payload receiver" })
  @ApiHeader({ name: "x-pulseshelf-signature", required: false })
  @ApiHeader({ name: "x-postmark-signature", required: false })
  @ApiBody({
    schema: {
      type: "object",
      required: ["To", "Attachments"],
      properties: {
        From: { type: "string", example: "vendor@blinkit.com" },
        FromFull: { type: "object", properties: { Email: { type: "string" } } },
        To: { type: "string", example: "brand-slug@ingest.pulseshelf.in" },
        ToFull: { type: "array", items: { type: "object", properties: { Email: { type: "string" } } } },
        Subject: { type: "string" },
        Attachments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              Name: { type: "string" },
              ContentType: { type: "string" },
              Content: { type: "string", description: "Base64-encoded file content" },
            },
          },
        },
      },
    },
  })
  @ApiOkResponse({ description: "Postmark attachments ingested." })
  receivePostmark(
    @Body() payload: PostmarkPayload,
    @Headers("x-pulseshelf-signature") signature?: string,
    @Headers("x-postmark-signature") pmSignature?: string,
  ) {
    this.assertHmac(JSON.stringify(payload), signature ?? pmSignature);
    const to = payload.ToFull?.[0]?.Email ?? payload.To ?? "";
    const from = payload.FromFull?.Email ?? payload.From ?? "";
    const attachments = (payload.Attachments ?? [])
      .filter((a) => a.Name && a.Content)
      .map((a) => ({
        name: a.Name as string,
        contentType: a.ContentType ?? "text/csv",
        contentBase64: a.Content as string,
      }));
    if (!to || attachments.length === 0) {
      throw new BadRequestException(
        "Postmark payload must include To recipient and at least one base64 attachment.",
      );
    }
    return this.ingestionService.processInboundEmail({
      to,
      from,
      subject: payload.Subject ?? "",
      attachments,
    });
  }

  @Post("inbound-email/sendgrid")
  @ApiOperation({ summary: "SendGrid Inbound Parse webhook payload receiver" })
  @ApiHeader({ name: "x-pulseshelf-signature", required: false })
  @ApiHeader({ name: "x-twilio-email-event-webhook-signature", required: false })
  @ApiBody({
    schema: {
      type: "object",
      required: ["to"],
      properties: {
        from: { type: "string" },
        to: { type: "string", example: "brand-slug@ingest.pulseshelf.in" },
        subject: { type: "string" },
        attachments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              filename: { type: "string" },
              contentType: { type: "string" },
              contentBase64: { type: "string" },
            },
          },
        },
        attachmentName: { type: "string" },
        attachmentBase64: { type: "string" },
      },
    },
  })
  @ApiOkResponse({ description: "SendGrid attachments ingested." })
  receiveSendGrid(
    @Body() payload: SendGridPayload,
    @Headers("x-pulseshelf-signature") signature?: string,
    @Headers("x-twilio-email-event-webhook-signature") sgSignature?: string,
  ) {
    this.assertHmac(JSON.stringify(payload), signature ?? sgSignature);
    const to = payload.to ?? "";
    const from = payload.from ?? "";
    const attachments = (payload.attachments ?? [])
      .map((a) => ({
        name: a.name ?? a.filename ?? "inbound_attachment.csv",
        contentType: a.contentType ?? a.type ?? "text/csv",
        contentBase64: a.contentBase64 ?? a.content ?? "",
      }))
      .filter((a) => a.contentBase64.length > 0);

    if (attachments.length === 0 && payload.attachmentName && payload.attachmentBase64) {
      attachments.push({
        name: payload.attachmentName,
        contentType: "text/csv",
        contentBase64: payload.attachmentBase64,
      });
    }

    if (!to || attachments.length === 0) {
      throw new BadRequestException(
        "SendGrid payload must include to recipient and at least one attachment.",
      );
    }
    return this.ingestionService.processInboundEmail({
      to,
      from,
      subject: payload.subject ?? "",
      attachments,
    });
  }
}

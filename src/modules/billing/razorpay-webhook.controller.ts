import { Req, Body, Controller, Headers, HttpCode, HttpStatus, Post } from "@nestjs/common";
import { ApiBody, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { BillingService } from "./billing.service";

@ApiTags("Webhooks")
@Controller("webhooks")
export class RazorpayWebhookController {
  constructor(private readonly billingService: BillingService) {}

  @Post("razorpay")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Idempotent Razorpay webhook receiver (constant-time HMAC verification & event ledger)",
  })
  @ApiHeader({ name: "x-razorpay-signature", required: true, description: "HMAC-SHA256 webhook signature" })
  @ApiHeader({ name: "x-razorpay-event-id", required: false, description: "Unique Razorpay delivery ID for replay deduplication" })
  @ApiBody({
    description: "Raw Razorpay webhook JSON envelope",
    schema: {
      type: "object",
      additionalProperties: true,
      properties: {
        event: { type: "string", example: "subscription.charged" },
        created_at: { type: "number", example: 1797170000 },
        payload: { type: "object", additionalProperties: true },
      },
    },
  })
  @ApiOkResponse({ description: "Processed event or idempotent duplicate acknowledgement." })
  handleWebhook(
    @Req() req:{rawBody?:string},
    @Body() payload: Record<string, unknown>,
    @Headers("x-razorpay-signature") signature?: string,
    @Headers("x-razorpay-event-id") eventId?: string
  ) {
    return this.billingService.handleRazorpayWebhook(payload, signature, eventId,req.rawBody);
  }
}

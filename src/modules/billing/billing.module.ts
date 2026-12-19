import { Module } from "@nestjs/common";
import { SuccessController } from "./success.controller";
import { BillingController } from "./billing.controller";
import { BillingService } from "./billing.service";
import { RazorpayWebhookController } from "./razorpay-webhook.controller";

@Module({
  controllers: [SuccessController,BillingController, RazorpayWebhookController],
  providers: [BillingService],
  exports: [BillingService],
})
export class BillingModule {}

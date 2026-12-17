import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import { BillingService } from "./billing.service";
import {
  type SubscribePlanDto,
  SubscribePlanSchema,
  type VerifyRazorpayPaymentDto,
  VerifyRazorpayPaymentSchema,
} from "./dto/billing.dto";

@ApiTags("Billing")
@ApiAuthSecurity()
@Controller("billing")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  @Get()
  @ApiOperation({ summary: "Get active subscription plan, SKU/brand limits, and GST invoice history" })
  @ApiOkResponse({ description: "Subscription and billing status." })
  status(@CurrentUser() user: User) {
    return this.billingService.getBillingStatus(user);
  }

  @Post("renewal")
  @ApiOperation({summary:"Authorize, schedule a change or cancel a recurring mandate"})
  @ApiOkResponse({description:"Provider confirmation or hosted authorization link"})
  renewal(@CurrentUser() user:User,@Body() raw:unknown){return this.billingService.renew(user,raw)}
  @Post("checkout")
  @ApiOperation({ summary: "Create Razorpay checkout order for Growth, Scale, or Partner plan" })
  @ApiZodBody(SubscribePlanSchema)
  @ApiOkResponse({ description: "Checkout order ID, INR amount, and pending invoice." })
  @ApiValidationError()
  checkout(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SubscribePlanSchema)) dto: SubscribePlanDto
  ) {
    return this.billingService.createCheckoutOrder(user, dto);
  }

  @Post("verify-payment")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Verify Razorpay HMAC payment signature and activate plan" })
  @ApiZodBody(VerifyRazorpayPaymentSchema)
  @ApiOkResponse({ description: "Signature verified and workspace subscription activated." })
  @ApiValidationError()
  verifyPayment(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(VerifyRazorpayPaymentSchema))
    dto: VerifyRazorpayPaymentDto
  ) {
    return this.billingService.verifyPaymentAndActivate(user, dto);
  }

  @Post("subscribe")
  @ApiOperation({ summary: "Activate or update subscription plan tier and billing cycle" })
  @ApiZodBody(SubscribePlanSchema)
  @ApiOkResponse({ description: "Subscription updated." })
  @ApiValidationError()
  subscribe(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SubscribePlanSchema)) dto: SubscribePlanDto
  ) {
    return this.billingService.subscribe(user, dto);
  }

  @Get("invoices/:id/pdf")
  @ApiOperation({ summary: "Download GST-compliant tax invoice PDF" })
  @ApiParam({ name: "id", description: "Subscription invoice ID" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "PDF invoice stream." })
  async downloadInvoicePdf(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Res() res: Response
  ) {
    const { fileName, buffer } = await this.billingService.buildInvoicePdf(user, id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }
}

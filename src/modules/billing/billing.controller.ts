import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import {
  ApiAuthSecurity,
  ApiValidationError,
  ApiZodBody,
} from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import { BillingService } from "./billing.service";
import {
  type EmailInvoiceDto,
  EmailInvoiceSchema,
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
  @ApiOperation({
    summary: "Get active subscription plan, SKU/brand limits, and GST invoice history",
  })
  @ApiOkResponse({ description: "Subscription and billing status." })
  status(@CurrentUser() user: User) {
    return this.billingService.getBillingStatus(user);
  }

  @Post("renewal")
  @Roles("founder")
  @ApiOperation({
    summary: "Authorize, schedule a change, or cancel a Razorpay AutoPay recurring mandate",
  })
  @ApiOkResponse({ description: "Provider confirmation or hosted authorization link." })
  renewal(@CurrentUser() user: User, @Body() raw: unknown) {
    return this.billingService.renew(user, raw);
  }

  @Post("quote")
  @ApiOperation({
    summary: "Preview subscription term, proration credit, promo discount, and 18% GST",
  })
  @ApiZodBody(SubscribePlanSchema)
  @ApiOkResponse({ description: "Signed quote totals and terms snapshot." })
  @ApiValidationError()
  quote(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SubscribePlanSchema)) dto: SubscribePlanDto,
  ) {
    return this.billingService.preview(user, dto);
  }

  @Post("manage")
  @Roles("founder")
  @ApiOperation({
    summary: "Manage GST billing profile, scheduled plan/cycle change, cancellation, or resume",
  })
  @ApiOkResponse({ description: "Billing profile or prepaid lifecycle updated." })
  manage(@CurrentUser() user: User, @Body() raw: unknown) {
    return this.billingService.manage(user, raw);
  }
  @Post("checkout")
  @Roles("founder")
  @ApiOperation({ summary: "Create Razorpay checkout order for Growth, Scale, or Partner plan" })
  @ApiZodBody(SubscribePlanSchema)
  @ApiOkResponse({ description: "Checkout order ID, INR amount, and pending invoice." })
  @ApiValidationError()
  checkout(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SubscribePlanSchema)) dto: SubscribePlanDto,
  ) {
    return this.billingService.createCheckoutOrder(user, dto);
  }

  @Post("verify-payment")
  @Roles("founder")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Verify Razorpay HMAC payment signature and activate plan" })
  @ApiZodBody(VerifyRazorpayPaymentSchema)
  @ApiOkResponse({ description: "Signature verified and workspace subscription activated." })
  @ApiValidationError()
  verifyPayment(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(VerifyRazorpayPaymentSchema))
    dto: VerifyRazorpayPaymentDto,
  ) {
    return this.billingService.verifyPaymentAndActivate(user, dto);
  }

  @Post("subscribe")
  @Roles("founder")
  @ApiOperation({ summary: "Activate or update subscription plan tier and billing cycle" })
  @ApiZodBody(SubscribePlanSchema)
  @ApiOkResponse({ description: "Subscription updated." })
  @ApiValidationError()
  subscribe(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SubscribePlanSchema)) dto: SubscribePlanDto,
  ) {
    return this.billingService.subscribe(user, dto);
  }

  @Get("invoices/export-zip")
  @ApiOperation({
    summary: "Download all paid GST Tax Invoices, Sec 34 Credit Notes, and CSV summary for a Financial Year as a ZIP",
  })
  @ApiQuery({
    name: "fy",
    required: false,
    description: "Indian Financial Year label (e.g., 2026-27) or ALL",
  })
  @ApiProduces("application/zip")
  @ApiOkResponse({ description: "Bulk GST invoices ZIP archive." })
  async exportInvoicesZip(
    @CurrentUser() user: User,
    @Query("fy") fy: string | undefined,
    @Res() res: Response,
  ) {
    const { fileName, buffer } = await this.billingService.buildFinancialYearInvoiceZip(user, fy);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  @Get("invoices/:id/pdf")
  @ApiOperation({ summary: "Download GST-compliant tax invoice PDF" })
  @ApiParam({ name: "id", description: "Subscription invoice ID" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "PDF invoice stream." })
  async downloadInvoicePdf(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    const { fileName, buffer } = await this.billingService.buildInvoicePdf(user, id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  @Post("invoices/:id/test-complete")
  @Roles("founder")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Auto-complete a pending subscription payment in non-production dev/test mode",
  })
  @ApiParam({ name: "id", description: "Subscription invoice ID" })
  @ApiOkResponse({
    description: "Test payment captured, plan activated, and sequential GST invoice issued.",
  })
  completeTestPayment(@CurrentUser() user: User, @Param("id") id: string) {
    return this.billingService.completeTestPayment(user, id);
  }

  @Post("invoices/:id/sync")
  @Roles("founder")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Check Razorpay directly for a captured payment on a pending invoice" })
  @ApiParam({ name: "id", description: "Subscription invoice ID" })
  @ApiOkResponse({ description: "Pending invoice synced or still awaiting capture." })
  syncPendingInvoice(@CurrentUser() user: User, @Param("id") id: string) {
    return this.billingService.syncPendingInvoice(user, id);
  }

  @Post("invoices/:id/email")
  @Roles("founder")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Email Rule 46 GST Tax Invoice PDF to billing or specified email" })
  @ApiParam({ name: "id", description: "Subscription invoice ID" })
  @ApiZodBody(EmailInvoiceSchema)
  @ApiOkResponse({ description: "Invoice PDF emailed." })
  @ApiValidationError()
  emailInvoice(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(EmailInvoiceSchema)) dto: EmailInvoiceDto,
  ) {
    return this.billingService.emailInvoiceToCustomer(user, id, dto.email);
  }

  @Get("invoices/:id/credit-note/pdf")
  @ApiOperation({
    summary: "Download Sec 34 GST Credit Note PDF for a refunded subscription invoice",
  })
  @ApiParam({ name: "id", description: "Subscription invoice ID" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "GST Credit Note PDF stream." })
  async downloadCreditNotePdf(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    const { fileName, buffer } = await this.billingService.buildCreditNotePdf(user, id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }
}

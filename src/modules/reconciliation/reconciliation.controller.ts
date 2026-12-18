import { CorrectionSchema, type Correction } from "./dto/reconciliation.dto";
import type {} from "multer";
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiMultipartBody, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import {
  type AppendAllocationDto,
  AppendAllocationSchema,
  type ApproveDisputeDto,
  ApproveDisputeSchema,
  type BulkUpdateStatusDto,
  BulkUpdateStatusSchema,
  type DispatchClaimDto,
  DispatchClaimSchema,
  type EscalateDisputeDto,
  EscalateDisputeSchema,
  type ParseBankStatementDto,
  ParseBankStatementSchema,
  type RunNudgesDto,
  RunNudgesSchema,
  type UpdateCnLifecycleDto,
  UpdateCnLifecycleSchema,
  type UpdateReconciliationStatusDto,
  UpdateReconciliationStatusSchema,
} from "./dto/reconciliation.dto";
import { ReconciliationService } from "./reconciliation.service";

@ApiTags("Reconciliation")
@ApiAuthSecurity()
@Controller("reconciliation")
@UseGuards(JwtAuthGuard, RolesGuard)
export class ReconciliationController {
  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Get()
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List 3-way PO/GRN/Payout discrepancies, aging buckets, and SOR shrinkage items" })
  @ApiQuery({ name: "model", required: false, enum: ["OUTRIGHT", "SOR"] })
  @ApiQuery({ name: "platform", required: false, enum: ["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"] })
  @ApiQuery({ name: "status", required: false })
  @ApiQuery({ name: "from", required: false, description: "Filter start date (YYYY-MM-DD)" })
  @ApiQuery({ name: "to", required: false, description: "Filter end date (YYYY-MM-DD)" })
  @ApiOkResponse({ description: "Filtered reconciliation items and KPIs." })
  list(
    @CurrentUser() user: User,
    @Query("model") model?: string,
    @Query("platform") platform?: string,
    @Query("status") status?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.reconciliationService.list(user, { model, platform, status, from, to });
  }

  @Post("run")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Execute cross-batch 3-way PO ↔ GRN ↔ Payout & SOR reconciliation" })
  @ApiOkResponse({ description: "Reconciliation run summary." })
  runCrossBatch(@CurrentUser() user: User) {
    return this.reconciliationService.runCrossBatchMatch(user);
  }

  @Post("run-nudges")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Generate automated D+3 / D+7 escalation nudges and <24h SLA warnings" })
  @ApiZodBody(RunNudgesSchema)
  @ApiOkResponse({ description: "Generated escalation drafts and SLA alerts." })
  @ApiValidationError()
  runNudges(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(RunNudgesSchema)) dto: RunNudgesDto,
  ) {
    return this.reconciliationService.runSlaNudges(user, dto);
  }

  @Post("bulk-status")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Bulk update status across selected dispute claims" })
  @ApiZodBody(BulkUpdateStatusSchema)
  @ApiOkResponse({ description: "Updated claim count and state transitions." })
  @ApiValidationError()
  bulkUpdateStatus(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(BulkUpdateStatusSchema)) dto: BulkUpdateStatusDto,
  ) {
    return this.reconciliationService.bulkUpdateStatus(user, dto);
  }

  @Get("bank-utrs")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "List bank NEFT/RTGS statement credits and matched claim UTRs" })
  @ApiOkResponse({ description: "Bank UTR ledger and unmatched credits." })
  bankUtrReconciliation(@CurrentUser() user: User) {
    return this.reconciliationService.getBankUtrReconciliation(user);
  }

  @Post("bank-utrs/match")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Auto-match bank NEFT/RTGS UTR credits against open claims and credit notes" })
  @ApiOkResponse({ description: "Matched UTR summary." })
  matchBankUtrs(@CurrentUser() user: User) {
    return this.reconciliationService.matchBankUtrs(user);
  }

  @Post("bank-utrs/parse-statement")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Parse HDFC/ICICI/Axis/Kotak bank statement CSV for UTR cash verification" })
  @ApiZodBody(ParseBankStatementSchema)
  @ApiOkResponse({ description: "Parsed bank settlement rows." })
  @ApiValidationError()
  parseBankStatement(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(ParseBankStatementSchema))
    dto: ParseBankStatementDto,
  ) {
    return this.reconciliationService.parseBankStatement(user, dto);
  }

  @Get("cn-lifecycle")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Track Credit Note lifecycle from Debit Note raised through GSTR-2B tie-out" })
  @ApiOkResponse({ description: "Credit Note pipeline breakdown." })
  cnLifecycle(@CurrentUser() user: User) {
    return this.reconciliationService.getCnLifecycle(user);
  }

  @Get("export/summary")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Get Dr == Cr balanced accounting export summary and GST slab totals" })
  @ApiOkResponse({ description: "Balanced accounting summary." })
  exportSummary(@CurrentUser() user: User) {
    return this.reconciliationService.getExportSummary(user);
  }

  @Get("export/tally")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Download Tally / Zoho settlement CSV ledger (Dr == Cr, formula-safe)" })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async exportTally(@CurrentUser() user: User, @Res() res: Response) {
    const { fileName, csv } = await this.reconciliationService.buildTallyExportCsv(user);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Get("export/tally-xml")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Download TallyPrime multi-slab GST & Sec 52 TCS XML vouchers (Dr == Cr)" })
  @ApiProduces("application/xml")
  @ApiOkResponse({ description: "TallyPrime XML voucher payload." })
  async exportTallyXml(@CurrentUser() user: User, @Res() res: Response) {
    const { fileName, xml } = await this.reconciliationService.buildTallyExportXml(user);
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(xml);
  }

  @Get("export/recovery-xml")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Download TallyPrime bank-UTR recovery & Claims Suspense reversal XML vouchers" })
  @ApiProduces("application/xml")
  @ApiOkResponse({ description: "TallyPrime recovery XML payload." })
  async exportRecoveryXml(@CurrentUser() user: User, @Res() res: Response) {
    const { fileName, xml } = await this.reconciliationService.buildRecoveryVoucherXml(user);
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(xml);
  }

  @Get(":id/evidence")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Download dispute evidence summary CSV for a claim" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV stream." })
  async downloadEvidence(@CurrentUser() user: User, @Param("id") id: string, @Res() res: Response) {
    const { fileName, csv } = await this.reconciliationService.buildEvidencePacketCsv(user, id);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Get(":id/evidence-pdf")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Download formatted Dispute Evidence PDF dossier" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "PDF dossier stream." })
  async downloadEvidencePdf(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    const { fileName, buffer } = await this.reconciliationService.buildEvidencePdf(user, id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  @Get(":id/evidence-zip")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Download SHA-256 Proof Pack ZIP (PDF dossier, source files, POD scans, QC photos)" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiProduces("application/zip")
  @ApiOkResponse({ description: "ZIP proof archive stream." })
  async downloadEvidenceZip(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    const { fileName, buffer } = await this.reconciliationService.buildEvidenceZip(user, id);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  @Get(":id/claim-eml")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Download ready-to-send RFC-822 .EML claim draft with attachments for KAM desk" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiProduces("message/rfc822")
  @ApiOkResponse({ description: ".EML draft file." })
  async downloadClaimEml(@CurrentUser() user: User, @Param("id") id: string, @Res() res: Response) {
    const { fileName, eml } = await this.reconciliationService.buildClaimEml(user, id);
    res.setHeader("Content-Type", "message/rfc822; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(eml);
  }

  @Post(":id/dispatch-claim")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "1-click dispatch claim packet with evidence ZIP to marketplace KAM desk" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiZodBody(DispatchClaimSchema)
  @ApiOkResponse({ description: "Claim ticket CLM-... created and dispatched." })
  @ApiValidationError()
  dispatchClaim(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(DispatchClaimSchema)) dto: DispatchClaimDto,
  ) {
    return this.reconciliationService.dispatchClaim(user, id, dto);
  }

  @Post(":id/escalate")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Escalate open claim to marketplace KAM / vendor support" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiZodBody(EscalateDisputeSchema)
  @ApiOkResponse({ description: "Escalation recorded." })
  @ApiValidationError()
  escalate(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(EscalateDisputeSchema)) dto: EscalateDisputeDto,
  ) {
    return this.reconciliationService.escalateDispute(user, id, dto);
  }

  @Post(":id/evidence-files")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Attach POD scan, carton QC photo, or packing video URL to a claim proof pack" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiMultipartBody({
    description: "Multipart evidence image/PDF upload (<= 10 MB) or packing video URL",
    fileRequired: false,
    fileDescription: "POD scan or carton QC photo (PDF/PNG/JPG)",
    properties: {
      kind: { type: "string", enum: ["POD_SCAN", "QC_PHOTO", "PACKING_VIDEO"], default: "POD_SCAN" },
      label: { type: "string", example: "Signed Blinkit Hub POD #4419" },
      videoUrl: { type: "string", format: "uri", example: "https://storage.example.com/pack-4419.mp4" },
    },
  })
  @ApiOkResponse({ description: "Evidence attachment vaulted with SHA-256 hash." })
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  attachEvidence(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body("kind") kind?: string,
    @Body("label") label?: string,
    @Body("videoUrl") videoUrl?: string,
  ) {
    const normalizedKind: "POD_SCAN" | "QC_PHOTO" | "PACKING_VIDEO" =
      kind === "QC_PHOTO" || kind === "PACKING_VIDEO" ? kind : "POD_SCAN";
    return this.reconciliationService.attachEvidence(user, id, {
      kind: normalizedKind,
      label: label ?? (file?.originalname || normalizedKind),
      videoUrl,
      ...(file
        ? {
            file: {
              originalname: file.originalname,
              mimetype: file.mimetype,
              buffer: file.buffer,
            },
          }
        : {}),
    });
  }

  @Delete(":id/evidence-files/:attachmentId")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Remove an uploaded POD/QC evidence attachment from a claim" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiParam({ name: "attachmentId", description: "Attachment ID" })
  @ApiOkResponse({ description: "Attachment deleted." })
  removeEvidence(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Param("attachmentId") attachmentId: string,
  ) {
    return this.reconciliationService.removeEvidence(user, id, attachmentId);
  }

  @Patch(":id/cn-lifecycle")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Update Credit Note lifecycle stage and reference metadata" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiZodBody(UpdateCnLifecycleSchema)
  @ApiOkResponse({ description: "CN lifecycle updated." })
  @ApiValidationError()
  updateCnLifecycle(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateCnLifecycleSchema))
    dto: UpdateCnLifecycleDto,
  ) {
    return this.reconciliationService.updateCnLifecycle(user, id, dto);
  }

  @Get(":id/allocations")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Inspect immutable integer-paisa allocation ledger entries for a claim" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiOkResponse({ description: "Append-only allocation ledger entries and running balance." })
  getAllocations(@CurrentUser() user: User, @Param("id") id: string) {
    return this.reconciliationService.getAllocationLedger(user, id);
  }

  @Post(":id/allocations")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Append partial recovery / Credit Note / Bank UTR / Write-off in integer paise" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiZodBody(AppendAllocationSchema)
  @ApiOkResponse({ description: "Allocation entry appended idempotently." })
  @ApiValidationError()
  appendAllocation(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(AppendAllocationSchema))
    dto: AppendAllocationDto,
  ) {
    return this.reconciliationService.appendAllocation(user, id, dto);
  }

  @Post(":id/corrections")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Post reversing or adjusting ledger entry in integer paise (Founder / CA only)" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiZodBody(CorrectionSchema)
  @ApiOkResponse({ description: "Correction entry posted." })
  @ApiValidationError()
  correct(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CorrectionSchema)) dto: Correction,
  ) {
    return this.reconciliationService.correct(user, id, dto);
  }

  @Post(":id/approve")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Maker-Checker sign-off for claim settlement or write-off (approver !== submitter)" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiZodBody(ApproveDisputeSchema)
  @ApiOkResponse({ description: "Approval recorded." })
  @ApiValidationError()
  approveClaim(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ApproveDisputeSchema)) dto: ApproveDisputeDto,
  ) {
    return this.reconciliationService.approveClaim(user, id, dto);
  }

  @Patch(":id/status")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Transition claim state machine (enforces legal transitions & Maker-Checker lock)" })
  @ApiParam({ name: "id", description: "Reconciliation / claim ID" })
  @ApiZodBody(UpdateReconciliationStatusSchema)
  @ApiOkResponse({ description: "Status transitioned." })
  @ApiValidationError()
  updateStatus(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateReconciliationStatusSchema))
    dto: UpdateReconciliationStatusDto,
  ) {
    return this.reconciliationService.updateStatus(user, id, dto);
  }
}

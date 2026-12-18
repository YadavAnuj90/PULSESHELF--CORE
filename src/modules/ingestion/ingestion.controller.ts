import type {} from "multer";
import {
  Body,
  Controller,
  Get,
  Param,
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
import { ApiAuthSecurity, ApiMultipartBody, ApiValidationError, zodToOpenApi } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard, OptionalJwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { QCommPlatform, User } from "../../database/database.types";
import { type UploadPortalFileDto, UploadPortalFileSchema } from "./dto/ingestion.dto";
import { IngestionService } from "./ingestion.service";

@ApiTags("Imports")
@Controller("imports")
export class IngestionController {
  constructor(private readonly ingestionService: IngestionService) {}

  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops", "agency")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "List ingested batches, row counts, and SHA-256 hashes for active workspace" })
  @ApiOkResponse({ description: "Import batch list." })
  list(@CurrentUser() user: User) {
    return this.ingestionService.listImports(user);
  }

  @Post("preview")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Inspect headers, Excel tabs, and exclusive 1-to-1 column auto-mapping before ingest" })
  @ApiMultipartBody({
    description: "Multipart CSV/XLSX/PDF file preview form (up to 15 MB)",
    fileRequired: true,
    fileDescription: "CSV, XLSX, or PDF settlement/PO/GRN file",
    properties: {
      platform: {
        type: "string",
        enum: ["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"],
        default: "Blinkit",
      },
      docType: {
        type: "string",
        enum: ["PO", "GRN", "DEBIT_NOTE", "CREDIT_NOTE", "PAYOUT", "BANK_UTR", "SOR_STOCK"],
        default: "GRN",
      },
      sheetName: { type: "string", description: "Optional XLSX worksheet tab name" },
    },
  })
  @ApiOkResponse({ description: "Detected headers, sheet names, and non-overlapping column mapping suggestions." })
  @ApiValidationError()
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 15 * 1024 * 1024 } }))
  preview(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File,
    @Body()
    body: {
      platform?: QCommPlatform;
      docType?: string;
      sheetName?: string;
    },
  ) {
    return this.ingestionService.previewFile(user, {
      fileName: file?.originalname ?? "upload.csv",
      buffer: file?.buffer ?? Buffer.alloc(0),
      platform: body.platform ?? "Blinkit",
      docType: body.docType ?? "GRN",
      sheetName: body.sheetName,
    });
  }

  @Post("upload")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({
    summary: "Upload & vault portal file (magic-byte check, file SHA-256 + line-item deduplication)",
  })
  @ApiMultipartBody({
    description: "Upload multipart file OR raw CSV content alongside UploadPortalFileSchema fields",
    fileRequired: false,
    fileDescription: "Portal CSV/XLSX/PDF file (up to 15 MB)",
    properties: (zodToOpenApi(UploadPortalFileSchema).properties ?? {}) as Record<string, never>,
  })
  @ApiOkResponse({ description: "Batch vaulted, parsed/queued, and deduplicated." })
  @ApiValidationError()
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 15 * 1024 * 1024 } }))
  upload(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body(new ZodValidationPipe(UploadPortalFileSchema)) dto: UploadPortalFileDto,
  ) {
    return this.ingestionService.uploadFile(user, dto, file);
  }

  @Post("simulate-email")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Simulate an inbound @ingest email delivery into the active workspace" })
  @ApiOkResponse({ description: "Simulated inbound batch created." })
  simulateEmail(@CurrentUser() user: User) {
    return this.ingestionService.simulateInboundEmail(user);
  }

  @Post(":batchId/reparse")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Idempotently enqueue re-parse job for a vaulted batch" })
  @ApiParam({ name: "batchId", description: "Import batch ID" })
  @ApiOkResponse({ description: "Batch queued or re-parsed." })
  reparse(@CurrentUser() user: User, @Param("batchId") batchId: string) {
    return this.ingestionService.reparseBatch(user, batchId);
  }

  @Get(":batchId/failed-rows")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Inspect row-level quarantine and validation errors for a batch" })
  @ApiParam({ name: "batchId", description: "Import batch ID" })
  @ApiOkResponse({ description: "Batch diagnostics and failed row reasons." })
  getFailedRows(@CurrentUser() user: User, @Param("batchId") batchId: string) {
    return this.ingestionService.getBatchDiagnostics(user, batchId);
  }

  @Get(":batchId/failed-rows.csv")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Download formula-sanitized CSV of quarantined failed rows" })
  @ApiParam({ name: "batchId", description: "Import batch ID" })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export with formula injection neutralization." })
  async downloadFailedRowsCsv(
    @CurrentUser() user: User,
    @Param("batchId") batchId: string,
    @Res() res: Response,
  ) {
    const { fileName, csv } = await this.ingestionService.exportFailedRowsCsv(user, batchId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Get(":batchId/download-url")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Generate short-lived presigned/signed download URL for vaulted raw file" })
  @ApiParam({ name: "batchId", description: "Import batch ID" })
  @ApiOkResponse({ description: "Signed vault download URL." })
  getDownloadUrl(@CurrentUser() user: User, @Param("batchId") batchId: string) {
    return this.ingestionService.getVaultDownloadUrl(user, batchId);
  }

  @Get(":batchId/download")
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: "Download original raw vaulted file using authenticated session or HMAC exp/sig query" })
  @ApiParam({ name: "batchId", description: "Import batch ID" })
  @ApiQuery({ name: "exp", required: false, description: "Signed URL expiry epoch seconds" })
  @ApiQuery({ name: "sig", required: false, description: "HMAC signature for presigned URL" })
  @ApiProduces("application/octet-stream")
  @ApiOkResponse({ description: "Original vaulted file stream." })
  async downloadRaw(
    @Param("batchId") batchId: string,
    @Query("exp") exp: string | undefined,
    @Query("sig") sig: string | undefined,
    @Res() res: Response,
    @CurrentUser() user?: User,
  ) {
    const { batch, buffer } = await this.ingestionService.downloadVaultFile(batchId, {
      user,
      exp,
      sig,
    });
    res.setHeader("Content-Type", batch.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${batch.fileName}"`);
    res.send(buffer);
  }

  @Post("jobs/:jobId/retry")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("founder", "ca", "ops")
  @ApiAuthSecurity()
  @ApiOperation({ summary: "Retry a failed ingestion background job" })
  @ApiParam({ name: "jobId", description: "Job ID" })
  @ApiOkResponse({ description: "Job re-enqueued." })
  retryJob(@CurrentUser() user: User, @Param("jobId") jobId: string) {
    return this.ingestionService.retryJob(user, jobId);
  }
}

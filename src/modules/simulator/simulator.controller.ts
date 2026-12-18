import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import {
  type PollPinCodeMonitorsDto,
  PollPinCodeMonitorsSchema,
  type SimulateAllocationDto,
  SimulateAllocationSchema,
  type SyncDarkStoresDto,
  SyncDarkStoresSchema,
  type UpsertInventoryBatchDto,
  UpsertInventoryBatchSchema,
  type UpsertPinCodeMonitorDto,
  UpsertPinCodeMonitorSchema,
  type VerifyDockQcDto,
  VerifyDockQcSchema,
} from "./dto/simulator.dto";
import { SimulatorService } from "./simulator.service";

const AllocateBatchUnitsSchema = z.object({
  qty: z.number().int().positive("Allocation qty must be a positive integer (> 0)."),
  poNumber: z.string().trim().optional(),
  minShelfLifePct: z.coerce.number().min(10).max(95).optional(),
});

@ApiTags("Supply & Simulator")
@ApiAuthSecurity()
@Controller("simulator")
@UseGuards(JwtAuthGuard, RolesGuard)
export class SimulatorController {
  constructor(private readonly simulatorService: SimulatorService) {}

  @Get("open-pos")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List open purchase orders eligible for FEFO fill-rate simulation" })
  @ApiOkResponse({ description: "Open POs list." })
  getOpenPos(@CurrentUser() user: User) {
    return this.simulatorService.getPublicOpenPos(user);
  }

  @Post("allocate")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Run PO fill-rate & 60–75% shelf-life gate allocation simulation" })
  @ApiZodBody(SimulateAllocationSchema)
  @ApiOkResponse({ description: "Prioritized PO allocation plan and avoided penalty." })
  @ApiValidationError()
  allocate(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SimulateAllocationSchema))
    dto: SimulateAllocationDto
  ) {
    return this.simulatorService.allocate(user, dto);
  }

  @Get("batches")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List warehouse FEFO batch lots with expiry status and available units" })
  @ApiOkResponse({ description: "Warehouse batch registry." })
  getBatches(@CurrentUser() user: User) {
    return this.simulatorService.getBatches(user);
  }

  @Post("batches")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Create or update warehouse batch lot with manufacturing/expiry dates & QC flags" })
  @ApiZodBody(UpsertInventoryBatchSchema)
  @ApiOkResponse({ description: "Warehouse batch saved." })
  @ApiValidationError()
  upsertBatch(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(UpsertInventoryBatchSchema))
    dto: UpsertInventoryBatchDto
  ) {
    return this.simulatorService.upsertBatch(user, dto);
  }

  @Delete("batches/:id")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Delete warehouse inventory batch lot" })
  @ApiParam({ name: "id", description: "Batch ID" })
  @ApiOkResponse({ description: "Batch deleted." })
  deleteBatch(@CurrentUser() user: User, @Param("id") id: string) {
    return this.simulatorService.deleteBatch(user, id);
  }

  @Post("batches/:id/allocate")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Concurrency-safe FEFO atomic lot allocation (blocks expired lots and negative stock)" })
  @ApiParam({ name: "id", description: "Batch ID" })
  @ApiZodBody(AllocateBatchUnitsSchema)
  @ApiOkResponse({ description: "Units atomically allocated; remaining stock returned." })
  @ApiValidationError()
  allocateBatchUnits(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body() body: { qty: number; poNumber?: string; minShelfLifePct?: number }
  ) {
    return this.simulatorService.allocateBatchUnits(user, id, body);
  }

  @Get("po/:poId/asn-pdf")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Generate & download pre-dispatch ASN manifest PDF with FEFO batch & Dock QC details" })
  @ApiParam({ name: "poId", description: "PO Record ID" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "ASN manifest PDF stream." })
  async downloadAsnPdf(
    @CurrentUser() user: User,
    @Param("poId") poId: string,
    @Res() res: Response
  ) {
    const { fileName, buffer } = await this.simulatorService.buildAsnManifestPdf(
      user,
      poId
    );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  @Get("dark-stores")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Get dark-store stock health, DOH risk classification, and ad-waste alerts" })
  @ApiQuery({ name: "targetDays", required: false, type: Number, example: 14, description: "Target days of cover (3..60)" })
  @ApiOkResponse({ description: "Dark-store cluster stock & DRR classification." })
  getDarkStores(
    @CurrentUser() user: User,
    @Query("targetDays") targetDays?: string
  ) {
    const parsed = targetDays ? Number(targetDays) : 14;
    return this.simulatorService.getDarkStores(
      user,
      Number.isFinite(parsed) && parsed >= 3 && parsed <= 60 ? parsed : 14
    );
  }

  @Get("replenishment")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Get 14-day DRR replenishment recommendations per SKU and hub" })
  @ApiQuery({ name: "targetDays", required: false, type: Number, example: 14 })
  @ApiOkResponse({ description: "Replenishment plan." })
  getReplenishmentPlan(
    @CurrentUser() user: User,
    @Query("targetDays") targetDays?: string
  ) {
    const parsed = targetDays ? Number(targetDays) : 14;
    return this.simulatorService.getDarkStores(
      user,
      Number.isFinite(parsed) && parsed >= 3 && parsed <= 60 ? parsed : 14
    );
  }

  @Get("picklist-csv")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Download warehouse dispatch pick-list CSV for target days of cover" })
  @ApiQuery({ name: "targetDays", required: false, type: Number, example: 14 })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "Formula-safe pick-list CSV." })
  async downloadPicklistCsv(
    @CurrentUser() user: User,
    @Query("targetDays") targetDays: string | undefined,
    @Res() res: Response
  ) {
    const parsed = targetDays ? Number(targetDays) : 14;
    const coverDays =
      Number.isFinite(parsed) && parsed >= 3 && parsed <= 60 ? parsed : 14;
    const { fileName, csv } = await this.simulatorService.buildPicklistCsv(
      user,
      coverDays
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Post("dark-stores/sync")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Sync dark-store hub inventory & DRR telemetry snapshots" })
  @ApiZodBody(SyncDarkStoresSchema)
  @ApiOkResponse({ description: "Dark-store snapshots synced." })
  @ApiValidationError()
  syncDarkStores(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(SyncDarkStoresSchema)) dto: SyncDarkStoresDto
  ) {
    return this.simulatorService.syncDarkStores(user, dto);
  }

  @Get("dock-qc")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "Inspect pre-dispatch Dock QC pass/hold audit (EAN-13, FSSAI, MRP)" })
  @ApiOkResponse({ description: "Dock QC audit summary." })
  getDockQc(@CurrentUser() user: User) {
    return this.simulatorService.getDockQcAudit(user);
  }

  @Post("dock-qc/verify")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Record Dock QC EAN-13, FSSAI, and MRP sticker verification" })
  @ApiZodBody(VerifyDockQcSchema)
  @ApiOkResponse({ description: "Dock QC verified." })
  @ApiValidationError()
  verifyDockQc(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(VerifyDockQcSchema)) dto: VerifyDockQcDto
  ) {
    return this.simulatorService.verifyDockQc(user, dto);
  }

  @Get("pincode-monitors")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List configured pin-code dark-store availability monitors" })
  @ApiOkResponse({ description: "Pin-code monitors list." })
  getPinCodeMonitors(@CurrentUser() user: User) {
    return this.simulatorService.getPinCodeMonitors(user);
  }

  @Post("pincode-monitors")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Create or update a 6-digit Indian pin-code stock monitor" })
  @ApiZodBody(UpsertPinCodeMonitorSchema)
  @ApiOkResponse({ description: "Pin-code monitor saved." })
  @ApiValidationError()
  upsertPinCodeMonitor(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(UpsertPinCodeMonitorSchema))
    dto: UpsertPinCodeMonitorDto
  ) {
    return this.simulatorService.upsertPinCodeMonitor(user, dto);
  }

  @Delete("pincode-monitors/:id")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Delete pin-code stock monitor" })
  @ApiParam({ name: "id", description: "Monitor ID" })
  @ApiOkResponse({ description: "Monitor deleted." })
  deletePinCodeMonitor(@CurrentUser() user: User, @Param("id") id: string) {
    return this.simulatorService.deletePinCodeMonitor(user, id);
  }

  @Post("pincode-monitors/poll")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Poll pin-code dark-store availability and refresh ad-waste alerts" })
  @ApiZodBody(PollPinCodeMonitorsSchema)
  @ApiOkResponse({ description: "Pin-code telemetry poll results." })
  @ApiValidationError()
  pollPinCodeMonitors(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(PollPinCodeMonitorsSchema))
    dto: PollPinCodeMonitorsDto
  ) {
    return this.simulatorService.pollPinCodeMonitors(user, dto);
  }
}

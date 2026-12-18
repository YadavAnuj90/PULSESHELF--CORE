import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import {
  type BulkImportSkusDto,
  BulkImportSkusSchema,
  type CreateSkuDto,
  CreateSkuSchema,
  type ResolveUnmappedDto,
  ResolveUnmappedSchema,
  type UpdateSkuDto,
  UpdateSkuSchema,
} from "./dto/skus.dto";
import { SkusService } from "./skus.service";

@ApiTags("SKUs")
@ApiAuthSecurity()
@Controller("skus")
@UseGuards(JwtAuthGuard, RolesGuard)
export class SkusController {
  constructor(private readonly skusService: SkusService) {}

  @Get()
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List SKU Master catalog and unmapped platform SKU quarantine (COGS masked for ops/agency_buyer)" })
  @ApiQuery({ name: "search", required: false })
  @ApiQuery({ name: "supplyModel", required: false, enum: ["OUTRIGHT", "SOR"] })
  @ApiQuery({ name: "platform", required: false, enum: ["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"] })
  @ApiOkResponse({ description: "SKUs list and unmapped quarantine items." })
  list(
    @CurrentUser() user: User,
    @Query("search") search?: string,
    @Query("supplyModel") supplyModel?: string,
    @Query("platform") platform?: string
  ) {
    return this.skusService.list(user, { search, supplyModel, platform });
  }

  @Post()
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Create internal SKU with HSN, GST slab, COGS, EAN-13, FSSAI, and platform IDs" })
  @ApiZodBody(CreateSkuSchema)
  @ApiOkResponse({ description: "SKU created." })
  @ApiValidationError()
  create(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(CreateSkuSchema)) dto: CreateSkuDto
  ) {
    return this.skusService.create(user, dto);
  }

  @Post("import")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Bulk import SKUs from UTF-8 CSV payload" })
  @ApiZodBody(BulkImportSkusSchema)
  @ApiOkResponse({ description: "Bulk SKU import summary." })
  @ApiValidationError()
  bulkImport(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(BulkImportSkusSchema)) dto: BulkImportSkusDto
  ) {
    return this.skusService.bulkImportCsv(user, dto);
  }

  @Post("unmapped/:id/resolve")
  @Roles("founder", "ca", "ops")
  @ApiOperation({ summary: "Map a quarantined platform SKU to an internal SKU and replay quarantined rows" })
  @ApiParam({ name: "id", description: "Unmapped SKU quarantine record ID" })
  @ApiZodBody(ResolveUnmappedSchema)
  @ApiOkResponse({ description: "Mapping saved and quarantined rows replayed." })
  @ApiValidationError()
  resolveUnmapped(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ResolveUnmappedSchema)) dto: ResolveUnmappedDto
  ) {
    return this.skusService.resolveUnmapped(user, id, dto);
  }

  @Patch(":id")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Update internal SKU catalog record" })
  @ApiParam({ name: "id", description: "SKU ID" })
  @ApiZodBody(UpdateSkuSchema)
  @ApiOkResponse({ description: "SKU updated." })
  @ApiValidationError()
  update(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateSkuSchema)) dto: UpdateSkuDto
  ) {
    return this.skusService.update(user, id, dto);
  }

  @Delete(":id")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Delete internal SKU catalog record" })
  @ApiParam({ name: "id", description: "SKU ID" })
  @ApiOkResponse({ description: "SKU deleted." })
  remove(@CurrentUser() user: User, @Param("id") id: string) {
    return this.skusService.remove(user, id);
  }
}

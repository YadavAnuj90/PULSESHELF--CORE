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
  UseGuards,
} from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import {
  type CreateRateCardDto,
  CreateRateCardSchema,
  type UpdateRateCardDto,
  UpdateRateCardSchema,
} from "./dto/rate-cards.dto";
import { RateCardsService } from "./rate-cards.service";

@ApiTags("Rate Cards")
@ApiAuthSecurity()
@Controller("rate-cards")
@UseGuards(JwtAuthGuard, RolesGuard)
export class RateCardsController {
  constructor(private readonly rateCardsService: RateCardsService) {}

  @Get()
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({ summary: "List effective-dated commercial rate-card slabs across platforms" })
  @ApiOkResponse({ description: "Rate cards list." })
  list(@CurrentUser() user: User) {
    return this.rateCardsService.list(user);
  }

  @Get("drift-audit")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Run historical effective-date commission & fee drift audit across settlements" })
  @ApiOkResponse({ description: "Flagged rate-card variances evaluated on transaction date." })
  auditDrift(@CurrentUser() user: User) {
    return this.rateCardsService.auditDrift(user);
  }

  @Post()
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Create effective-dated rate-card slab (rejects overlapping date windows)" })
  @ApiZodBody(CreateRateCardSchema)
  @ApiOkResponse({ description: "Rate-card slab created." })
  @ApiValidationError()
  create(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(CreateRateCardSchema)) dto: CreateRateCardDto
  ) {
    return this.rateCardsService.create(user, dto);
  }

  @Post("seed-defaults")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Seed baseline Blinkit/Zepto/Instamart/Minutes commercial rate-card templates" })
  @ApiOkResponse({ description: "Default slabs seeded." })
  seedDefaults(@CurrentUser() user: User) {
    return this.rateCardsService.seedDefaults(user);
  }

  @Patch(":id")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Update effective-dated rate-card slab (overlap-validated)" })
  @ApiParam({ name: "id", description: "Rate card ID" })
  @ApiZodBody(UpdateRateCardSchema)
  @ApiOkResponse({ description: "Rate card updated." })
  @ApiValidationError()
  update(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateRateCardSchema)) dto: UpdateRateCardDto
  ) {
    return this.rateCardsService.update(user, id, dto);
  }

  @Delete(":id")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Delete commercial rate-card slab" })
  @ApiParam({ name: "id", description: "Rate card ID" })
  @ApiOkResponse({ description: "Rate card deleted." })
  remove(@CurrentUser() user: User, @Param("id") id: string) {
    return this.rateCardsService.remove(user, id);
  }
}

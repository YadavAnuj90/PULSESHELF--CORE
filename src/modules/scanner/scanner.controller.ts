import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { OptionalJwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import type { User } from "../../database/database.types";
import { type AnalyzeScanDto, AnalyzeScanSchema } from "./dto/scanner.dto";
import { ScannerService } from "./scanner.service";

@ApiTags("Scanner")
@Controller("scanner")
export class ScannerController {
  constructor(private readonly scannerService: ScannerService) {}

  @Post("analyze")
  @HttpCode(HttpStatus.OK)
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: "Run unauthenticated/optional-auth CSV payout leakage scan with magic-byte validation" })
  @ApiZodBody(AnalyzeScanSchema)
  @ApiOkResponse({ description: "Detected exceptions and SHA-256 checksum." })
  @ApiValidationError()
  analyze(
    @Body(new ZodValidationPipe(AnalyzeScanSchema)) dto: AnalyzeScanDto,
    @CurrentUser() user?: User
  ) {
    return this.scannerService.analyze(dto, user);
  }
}

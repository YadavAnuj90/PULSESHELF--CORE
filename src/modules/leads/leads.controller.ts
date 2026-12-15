import { Body, Controller, Post } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import {
  type ContactMessageDto,
  ContactMessageSchema,
  type PilotLeadDto,
  PilotLeadSchema,
} from "./dto/leads.dto";
import { LeadsService } from "./leads.service";

@ApiTags("Leads")
@Controller("leads")
export class LeadsController {
  constructor(private readonly leadsService: LeadsService) {}

  @Post("pilot")
  @ApiOperation({ summary: "Submit public pilot walkthrough request" })
  @ApiZodBody(PilotLeadSchema)
  @ApiOkResponse({ description: "Pilot lead recorded." })
  @ApiValidationError()
  createPilot(@Body(new ZodValidationPipe(PilotLeadSchema)) dto: PilotLeadDto) {
    return this.leadsService.createPilotLead(dto);
  }

  @Post("contact")
  @ApiOperation({ summary: "Submit public contact inquiry message" })
  @ApiZodBody(ContactMessageSchema)
  @ApiOkResponse({ description: "Contact message recorded." })
  @ApiValidationError()
  createContact(
    @Body(new ZodValidationPipe(ContactMessageSchema)) dto: ContactMessageDto
  ) {
    return this.leadsService.createContactMessage(dto);
  }
}

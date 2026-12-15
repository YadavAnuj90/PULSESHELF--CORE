import { Injectable } from "@nestjs/common";
import { randomToken } from "../../common/utils/crypto.util";
import { DatabaseService } from "../../database/database.service";
import type { ContactMessageDto, PilotLeadDto } from "./dto/leads.dto";

@Injectable()
export class LeadsService {
  constructor(private readonly db: DatabaseService) {}

  async createPilotLead(dto: PilotLeadDto) {
    const lead = await this.db.insertOne("pilotLeads", {
      id: `lead_${randomToken(6)}`,
      name: dto.name,
      email: dto.email,
      role: dto.role,
      createdAt: new Date().toISOString(),
    });

    return {
      ok: true,
      leadId: lead.id,
      message: "You're booked for a free 14-day pilot & leakage audit.",
    };
  }

  async createContactMessage(dto: ContactMessageDto) {
    const saved = await this.db.insertOne("contactMessages", {
      id: `msg_${randomToken(6)}`,
      name: dto.name,
      email: dto.email,
      message: dto.message,
      createdAt: new Date().toISOString(),
    });

    return {
      ok: true,
      ticketId: saved.id,
      message: "Received. Our founding team will reply within 1 business day.",
    };
  }
}

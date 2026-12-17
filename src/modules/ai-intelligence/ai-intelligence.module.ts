import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module";
import { ReconciliationModule } from "../reconciliation/reconciliation.module";
import { AiIntelligenceController } from "./ai-intelligence.controller";
import { AiIntelligenceService } from "./ai-intelligence.service";

@Module({
  imports: [AuditModule, ReconciliationModule],
  controllers: [AiIntelligenceController],
  providers: [AiIntelligenceService],
  exports: [AiIntelligenceService],
})
export class AiIntelligenceModule {}

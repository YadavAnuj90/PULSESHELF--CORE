import { ReconciliationModule } from "../reconciliation/reconciliation.module";
import { Module } from "@nestjs/common";
import { IngestionController } from "./ingestion.controller";
import { IngestionService } from "./ingestion.service";
import { PortalParserService } from "./parsers/portal-parser.service";
import { WebhooksController } from "./webhooks.controller";

@Module({
  imports: [ReconciliationModule],
  controllers: [IngestionController, WebhooksController],
  providers: [IngestionService, PortalParserService],
  exports: [IngestionService],
})
export class IngestionModule {}

import { AutomationService } from "./automation.service";
import { Module } from "@nestjs/common";
import { IngestionModule } from "../ingestion/ingestion.module";
import { ReconciliationModule } from "../reconciliation/reconciliation.module";
import { ConnectorsController } from "./connectors.controller";
import { ConnectorsService } from "./connectors.service";

@Module({
  imports: [ReconciliationModule, IngestionModule],
  controllers: [ConnectorsController],
  providers: [ConnectorsService, AutomationService],
  exports: [ConnectorsService],
})
export class ConnectorsModule {}

import { RevenueController } from "./revenue.controller";
import { ClaimsController, ClaimEventsController } from "./claims.controller";
import { ClaimsService } from "./claims.service";
import { InvestigationController } from "./investigation.controller";
import { CentreController, CentreService } from "./action-centre.controller";
import { NotificationsModule } from "../notifications/notifications.module";
import { Module } from "@nestjs/common";
import { EvidenceService } from "./evidence.service";
import { ReconciliationController } from "./reconciliation.controller";
import { ReconciliationService } from "./reconciliation.service";

@Module({
  imports:[NotificationsModule],
  controllers: [CentreController,
    RevenueController,
    ClaimsController,
    ClaimEventsController,
    InvestigationController,
    ReconciliationController,
  ],
  providers: [CentreService,ClaimsService, ReconciliationService, EvidenceService],
  exports: [ClaimsService,ReconciliationService],
})
export class ReconciliationModule {}

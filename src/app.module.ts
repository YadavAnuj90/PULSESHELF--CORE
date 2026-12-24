import { Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { CogsMaskingInterceptor } from "./common/interceptors/cogs-masking.interceptor";
import { DatabaseModule } from "./database/database.module";
import { AuditModule } from "./modules/audit/audit.module";
import { AiIntelligenceModule } from "./modules/ai-intelligence/ai-intelligence.module";
import { AuthModule } from "./modules/auth/auth.module";
import { BillingModule } from "./modules/billing/billing.module";
import { ConnectorsModule } from "./modules/connectors/connectors.module";
import { EmailModule } from "./modules/email/email.module";
import { HealthModule } from "./modules/health/health.module";
import { IngestionModule } from "./modules/ingestion/ingestion.module";
import { LeadsModule } from "./modules/leads/leads.module";
import { NotificationsModule } from "./modules/notifications/notifications.module";
import { ProfitabilityModule } from "./modules/profitability/profitability.module";
import { QueueModule } from "./modules/queue/queue.module";
import { RateCardsModule } from "./modules/rate-cards/rate-cards.module";
import { ReconciliationModule } from "./modules/reconciliation/reconciliation.module";
import { ScannerModule } from "./modules/scanner/scanner.module";
import { SimulatorModule } from "./modules/simulator/simulator.module";
import { SkusModule } from "./modules/skus/skus.module";
import { StorageModule } from "./modules/storage/storage.module";
import { PlatformAuthModule } from "./modules/platform-auth/platform-auth.module";
import { PlatformAdminModule } from "./modules/platform-admin/platform-admin.module";
import { TaxModule } from "./modules/tax/tax.module";
import { TeamModule } from "./modules/team/team.module";
import { WorkspaceModule } from "./modules/workspace/workspace.module";
import { GrowthIntelligenceModule } from "./modules/growth-intelligence/growth-intelligence.module";
import { GrowthAdsModule } from "./modules/growth-ads/growth-ads.module";

@Module({
  imports: [
    DatabaseModule,
    AuditModule,
    EmailModule,
    RateCardsModule,
    StorageModule,
    QueueModule,
    HealthModule,
    AuthModule,
    WorkspaceModule,
    SkusModule,
    IngestionModule,
    ReconciliationModule,
    ProfitabilityModule,
    SimulatorModule,
    TaxModule,
    TeamModule,
    NotificationsModule,
    BillingModule,
    ConnectorsModule,
    ScannerModule,
    LeadsModule,
    AiIntelligenceModule,
    GrowthIntelligenceModule,
    GrowthAdsModule,
    PlatformAuthModule,
    PlatformAdminModule,
  ],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: CogsMaskingInterceptor,
    },
  ],
})
export class AppModule {}

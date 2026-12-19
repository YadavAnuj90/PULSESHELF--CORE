import { Module } from "@nestjs/common";
import { BillingModule } from "../billing/billing.module";
import { PlatformAuthModule } from "../platform-auth/platform-auth.module";
import { PlatformAdminController } from "./platform-admin.controller";
import { PlatformAdminService } from "./platform-admin.service";

@Module({
  imports: [PlatformAuthModule, BillingModule],
  controllers: [PlatformAdminController],
  providers: [PlatformAdminService],
  exports: [PlatformAdminService],
})
export class PlatformAdminModule {}

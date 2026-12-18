import { Module } from "@nestjs/common";
import { SuperAdminGuard } from "../../common/guards/superadmin.guard";
import { AuditModule } from "../audit/audit.module";
import { StorageModule } from "../storage/storage.module";
import { SuperAdminController } from "./superadmin.controller";
import { SuperAdminService } from "./superadmin.service";

@Module({
  imports: [AuditModule, StorageModule],
  controllers: [SuperAdminController],
  providers: [SuperAdminService, SuperAdminGuard],
  exports: [SuperAdminService],
})
export class SuperAdminModule {}

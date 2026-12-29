import { WeeklyService } from "./weekly.service";
import { Module } from "@nestjs/common";
import { NotificationsController } from "./notifications.controller";
import { NotificationsService } from "./notifications.service";

@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService, WeeklyService],
  exports: [NotificationsService],
})
export class NotificationsModule {}

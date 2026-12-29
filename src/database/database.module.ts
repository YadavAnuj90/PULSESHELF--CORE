import { Global, Module } from "@nestjs/common";
import { PlatformControlsService } from "../common/services/platform-controls.service";
import { DatabaseService } from "./database.service";

@Global()
@Module({
  providers: [DatabaseService, PlatformControlsService],
  exports: [DatabaseService, PlatformControlsService],
})
export class DatabaseModule {}

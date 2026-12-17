import { PlatformController } from "./platform.controller";
import { DeveloperController, PlatformWorker } from "./developer.controller";
import { AssuranceService } from "./assurance.service";
import { IdentityController } from "./identity";
import { EnterpriseController } from "./enterprise.controller";
import { Module } from "@nestjs/common";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";

@Module({
  controllers: [PlatformController,DeveloperController,AuthController, IdentityController, EnterpriseController],
  providers: [PlatformWorker,AuthService, AssuranceService],
  exports: [AuthService],
})
export class AuthModule {}

import { IdentityController } from "./identity";
import { EnterpriseController } from "./enterprise.controller";
import { Module } from "@nestjs/common";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";

@Module({
  controllers: [AuthController, IdentityController, EnterpriseController],
  providers: [AuthService],
  exports: [AuthService],
})
export class AuthModule {}

import { Module } from "@nestjs/common";
import { PlatformAuthGuard } from "../../common/guards/platform-auth.guard";
import { PlatformCsrfGuard } from "../../common/guards/platform-csrf.guard";
import { PlatformIpGuard } from "../../common/guards/platform-ip.guard";
import { PlatformRolesGuard } from "../../common/guards/platform-roles.guard";
import { PlatformLockoutService } from "../../common/utils/lockout.util";
import { PlatformAuthController } from "./platform-auth.controller";
import { PlatformAuthService } from "./platform-auth.service";

@Module({
  controllers: [PlatformAuthController],
  providers: [
    PlatformAuthService,
    PlatformLockoutService,
    PlatformIpGuard,
    PlatformCsrfGuard,
    PlatformAuthGuard,
    PlatformRolesGuard,
  ],
  exports: [
    PlatformAuthService,
    PlatformLockoutService,
    PlatformIpGuard,
    PlatformCsrfGuard,
    PlatformAuthGuard,
    PlatformRolesGuard,
  ],
})
export class PlatformAuthModule {}

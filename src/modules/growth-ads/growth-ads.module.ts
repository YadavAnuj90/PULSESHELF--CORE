import { Module } from "@nestjs/common";
import { GrowthIntelligenceModule } from "../growth-intelligence/growth-intelligence.module";
import { SkusModule } from "../skus/skus.module";
import { GrowthAdsController } from "./growth-ads.controller";
import { GrowthAdsService } from "./growth-ads.service";

@Module({
  imports: [SkusModule, GrowthIntelligenceModule],
  controllers: [GrowthAdsController],
  providers: [GrowthAdsService],
  exports: [GrowthAdsService],
})
export class GrowthAdsModule {}

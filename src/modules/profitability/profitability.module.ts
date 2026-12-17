import { BenchmarksController,ResearchController } from "./benchmarks.controller";
import { MarginsController } from "./margins.controller";
import { MarketController, MarketFeedController, MarketService } from "./market.controller";
import { Module } from "@nestjs/common";
import { TaxModule } from "../tax/tax.module";
import { ProfitabilityController } from "./profitability.controller";
import { ProfitabilityService } from "./profitability.service";

@Module({
  imports: [TaxModule],
  controllers: [BenchmarksController,ResearchController,ProfitabilityController, MarginsController, MarketController, MarketFeedController],
  providers: [ProfitabilityService, MarketService],
})
export class ProfitabilityModule {}

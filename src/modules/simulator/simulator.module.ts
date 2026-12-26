import {GrowthIntelligenceModule} from "../growth-intelligence/growth-intelligence.module";
import {GrowthAdsModule} from "../growth-ads/growth-ads.module";
import {CollectionService} from "../connectors/collection.service";
import { DemandReplenishmentController } from "./demand-replenishment.controller";
import { OmsEnterpriseController } from "./oms-enterprise.controller";
import { WmsAdvancedController } from "./wms-advanced.controller";
import { StockoutAutomationController } from "./stockout-automation.controller";
import {StoreController} from "./store.controller";
import {PinController} from "./pin.controller";
import {MarketplaceController} from "../connectors/marketplace.controller";
import {ShippingController} from "./shipping.controller";
import { OperationsController } from "./operations.controller";
import { SupplyController } from "./supply.controller";
import { Module } from "@nestjs/common";
import { SimulatorController } from "./simulator.controller";
import { SimulatorService } from "./simulator.service";

@Module({
  imports:[GrowthIntelligenceModule,GrowthAdsModule],
  controllers: [DemandReplenishmentController, OmsEnterpriseController, WmsAdvancedController, StockoutAutomationController, StoreController,PinController,MarketplaceController,SimulatorController, SupplyController, OperationsController,ShippingController],
  providers: [CollectionService, SimulatorService, SupplyController],
})
export class SimulatorModule {}

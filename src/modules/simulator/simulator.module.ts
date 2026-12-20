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
  controllers: [DemandReplenishmentController, OmsEnterpriseController, WmsAdvancedController, StockoutAutomationController, StoreController,PinController,MarketplaceController,SimulatorController, SupplyController, OperationsController,ShippingController],
  providers: [SimulatorService, SupplyController],
})
export class SimulatorModule {}

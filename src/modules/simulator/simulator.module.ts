import {ShippingController} from "./shipping.controller";
import { OperationsController } from "./operations.controller";
import { SupplyController } from "./supply.controller";
import { Module } from "@nestjs/common";
import { SimulatorController } from "./simulator.controller";
import { SimulatorService } from "./simulator.service";

@Module({
  controllers: [SimulatorController, SupplyController, OperationsController,ShippingController],
  providers: [SimulatorService, SupplyController],
})
export class SimulatorModule {}

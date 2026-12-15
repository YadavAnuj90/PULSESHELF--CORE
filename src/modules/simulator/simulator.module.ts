import { SupplyController } from "./supply.controller";
import { Module } from "@nestjs/common";
import { SimulatorController } from "./simulator.controller";
import { SimulatorService } from "./simulator.service";

@Module({
  controllers: [SimulatorController, SupplyController],
  providers: [SimulatorService],
})
export class SimulatorModule {}

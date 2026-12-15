import { FinanceController } from "./finance.controller";
import { Module } from "@nestjs/common";
import { TaxController } from "./tax.controller";
import { TaxService } from "./tax.service";

@Module({
  controllers: [TaxController, FinanceController],
  providers: [TaxService],
  exports: [TaxService],
})
export class TaxModule {}

import { Global, Module } from "@nestjs/common";
import { RateCardsController } from "./rate-cards.controller";
import { RateCardsService } from "./rate-cards.service";

@Global()
@Module({
  controllers: [RateCardsController],
  providers: [RateCardsService],
  exports: [RateCardsService],
})
export class RateCardsModule {}

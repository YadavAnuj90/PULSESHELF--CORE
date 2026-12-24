import type { GrowthAdActionRecord, GrowthAdPlatform } from "../../../database/database.types";

export interface AdConsoleInstruction {
  platform: GrowthAdPlatform;
  consoleName: string;
  campaignName: string;
  adGroupName: string;
  keyword: string;
  skuCode: string;
  recommendedDailyBudgetPaise: number;
  recommendedBidDeltaPct: number;
  operationType: "PAUSE_TARGET" | "REDUCE_BID_OR_BUDGET" | "INCREASE_BUDGET" | "RAISE_DEFENSE_BID";
  manualChecklistStep: string;
}

export interface AdExecutionApplyResult {
  executedViaApi: boolean;
  mode: "CONSOLE_EXPORT_ASSISTED" | "AUTHORIZED_PARTNER_API";
  externalAuditRef: string;
  message: string;
}

/**
 * Pluggable interface for future brand-authorized marketplace ad-console API adapters
 * (Blinkit Brand Ads, Zepto Ads, Swiggy Instamart Ads, BigBasket Ads).
 * Default implementation generates deterministic console instructions without brittle scraping.
 */
export interface AdPlatformExecutionAdapter {
  readonly adapterId: string;
  buildConsoleInstruction(action: GrowthAdActionRecord): AdConsoleInstruction;
  recordExecutionConfirmation(
    action: GrowthAdActionRecord,
    actorEmail: string,
  ): Promise<AdExecutionApplyResult>;
}

const CONSOLE_NAMES: Record<GrowthAdPlatform, string> = {
  Blinkit: "Blinkit Brand Central · Ads Manager",
  Zepto: "Zepto Brands · Sponsored Ads Console",
  Instamart: "Swiggy BrandVerse · Instamart Ads",
  BigBasket: "BigBasket Monetization · BB Ads Portal",
};

export class ManualConsoleExportExecutionAdapter implements AdPlatformExecutionAdapter {
  readonly adapterId = "manual_console_export_v1";

  buildConsoleInstruction(action: GrowthAdActionRecord): AdConsoleInstruction {
    const operationType: AdConsoleInstruction["operationType"] =
      action.actionType === "PAUSE_OOS_BLEED"
        ? "PAUSE_TARGET"
        : action.actionType === "SCALE_WINNER"
          ? "INCREASE_BUDGET"
          : action.actionType === "DEFEND_SHELF_RANK"
            ? "RAISE_DEFENSE_BID"
            : "REDUCE_BID_OR_BUDGET";

    return {
      platform: action.platform,
      consoleName: CONSOLE_NAMES[action.platform],
      campaignName: action.campaignName,
      adGroupName: action.adGroupName,
      keyword: action.keyword,
      skuCode: action.skuCode,
      recommendedDailyBudgetPaise: action.recommendedDailyBudgetPaise,
      recommendedBidDeltaPct: action.recommendedBidDeltaPct,
      operationType,
      manualChecklistStep: action.recommendedConsoleStep,
    };
  }

  async recordExecutionConfirmation(
    action: GrowthAdActionRecord,
    actorEmail: string,
  ): Promise<AdExecutionApplyResult> {
    return {
      executedViaApi: false,
      mode: "CONSOLE_EXPORT_ASSISTED",
      externalAuditRef: `console_${action.platform.toLowerCase()}_${action.id}`,
      message: `Marked applied in ${CONSOLE_NAMES[action.platform]} by ${actorEmail}.`,
    };
  }
}

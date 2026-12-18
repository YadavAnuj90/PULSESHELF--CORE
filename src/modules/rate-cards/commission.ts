import { paisa, safe } from "../../common/finance";
import type { PayoutRecord, QCommPlatform, RateCard } from "../../database/database.types";
import { prorate } from "../reconciliation/intelligence";
import { today } from "../tax/finance";

export function effectiveSlab(
  cards: RateCard[],
  platform: QCommPlatform,
  sku?: string,
  date?: string,
) {
  const day = (date || today()).slice(0, 10);
  const keys = [sku?.trim().toUpperCase(), "DEFAULT"];
  return (
    cards
      .filter(
        (c) =>
          c.platform === platform &&
          keys.includes(c.categoryOrSku.trim().toUpperCase()) &&
          (!c.effectiveFrom || c.effectiveFrom.slice(0, 10) <= day) &&
          (!c.effectiveTo || c.effectiveTo.slice(0, 10) >= day),
      )
      .sort(
        (a, b) =>
          keys.indexOf(a.categoryOrSku.trim().toUpperCase()) -
            keys.indexOf(b.categoryOrSku.trim().toUpperCase()) ||
          (b.effectiveFrom || "").localeCompare(a.effectiveFrom || "") ||
          a.id.localeCompare(b.id),
      )[0] ?? null
  );
}

export function commissionReview(
  p: Pick<
    PayoutRecord,
    "platform" | "internalSku" | "payoutDate" | "grossSalesInr" | "commissionInr"
  >,
  cards: RateCard[],
) {
  const card = effectiveSlab(cards, p.platform, p.internalSku, p.payoutDate);
  const gross = paisa(p.grossSalesInr),
    actual = paisa(p.commissionInr);
  const actualBps = gross > 0 ? prorate(actual, 10000, gross) : 0;
  const expected = card ? prorate(gross, paisa(card.commissionPct), 10000) : null;
  const excess = expected === null ? 0 : Math.max(0, safe(actual - expected));
  const drift = card ? actualBps - paisa(card.commissionPct) : 0;
  return {
    card,
    actualCommissionPct: actualBps / 100,
    contractedCommissionPct: card?.commissionPct ?? null,
    expectedCommissionInr: expected === null ? null : expected / 100,
    overchargeInr: excess / 100,
    driftPct: drift / 100,
    driftStatus: !card
      ? "NO_RATE_CARD"
      : drift > 50 && excess > 5000
        ? "COMMISSION_CREEP"
        : drift < -50
          ? "FAVORABLE_RATE"
          : "WITHIN_CONTRACT",
  };
}

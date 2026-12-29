import {
  computePricingDashboard,
  buildPricingCsv,
} from "../src/modules/growth-intelligence/growth-intelligence.engine";
import { simulate } from "../src/modules/growth-intelligence/price-decisions";
import type { GrowthPriceObservationRecord as Quote } from "../src/database/database.types";
const at = "2026-12-27T06:30:00.000Z";
const now = Date.parse(at);
function q(sp: number, extras: Partial<Quote> = {}): Quote {
  const discountPaisa = Math.max(0, 10000 - sp);
  return {
    id: "p" + sp,
    organizationId: "A",
    dedupHash: "p" + sp,
    provider: "LICENSED_PARTNER_WEBHOOK",
    batchRef: "a",
    platform: "Blinkit",
    city: "Mumbai",
    pinCode: "400053",
    skuCode: "A",
    brandName: "Own",
    isOwnBrand: true,
    productTitle: "Product",
    packSizeValue: 100,
    packSizeUnit: "g",
    mrpPaisa: 10000,
    sellingPricePaisa: sp,
    discountPaisa,
    discountPct: discountPaisa / 100,
    effectivePer100Paisa: sp,
    promoTag: "",
    inStock: true,
    stockKnown: true,
    observedAt: at,
    createdAt: at,
    ...extras,
  };
}
const rival = { brandName: "B", skuCode: "B1", matchedOwnSku: "A", isOwnBrand: false };
const compute = (observations: Quote[]) => computePricingDashboard({ observations, now });
describe("Price intelligence", () => {
  it("never pairs different PINs or guesses a competitor from the SKU filter", () => {
    const x = compute([
      q(9000),
      q(7500, { ...rival, pinCode: "400052" }),
      q(6000, { ...rival, matchedOwnSku: undefined }),
    ]);
    expect(x.parityMatrix[0].comparisons).toEqual([]);
    expect(x.summary.undercutAlertsCount).toBe(0);
    expect(x.quality.unmatched).toBe(2);
    expect(buildPricingCsv(x.parityMatrix)).toContain("NO_COMPARISON");
  });
  it("compares exact equivalent prices, matches flags, and uses inclusive undercut but exclusive markdown limits", () => {
    const own = q(8000);
    const smaller = q(4000, { ...rival, packSizeValue: 50, effectivePer100Paisa: 8000 });
    const x = compute([own, smaller]);
    expect(x.signals).toEqual([]);
    expect(x.parityMatrix[0]).toMatchObject({ undercutFlagged: false, unitParityGapPct: 0 });
    const z = compute([
      own,
      q(3680, { ...smaller, sellingPricePaisa: 3680, effectivePer100Paisa: 7360 }),
    ]);
    expect(z.signals[0]).toMatchObject({ equivalentGap: 640, deltaPct: 8 });
    expect(z.parityMatrix[0].undercutFlagged).toBe(true);
    expect(compute([own, q(7361, rival)]).signals).toHaveLength(0);
    expect(compute([own, q(5000, { ...rival, packSizeUnit: "ml" })]).signals).toHaveLength(0);
  });
  it("raises a separate price-cut alert when the rival still costs more", () => {
    const dash = compute([
      q(8200),
      q(10000, { ...rival, observedAt: "2026-12-25T10:00:00.000Z" }),
      q(8800, rival),
    ]);
    expect(dash.summary.undercutAlertsCount).toBe(0);
    expect(dash.signals).toEqual([
      expect.objectContaining({
        signalType: "COMPETITOR_PRICE_CUT",
        deltaPaisa: 1200,
        deltaPct: 12,
      }),
    ]);
  });
  it("distinguishes dispersion across PINs, platforms and cities", () => {
    const quotes = [q(9500), q(8500, { pinCode: "400052" }), q(8200, { platform: "Zepto" })];
    expect(
      compute(quotes)
        .signals.map((s) => s.signalType)
        .sort(),
    ).toEqual(["PIN_SPREAD", "PLATFORM_SPREAD"]);
    const x = compute([...quotes, q(9800, { city: "Pune", pinCode: "411001" })]);
    expect(x.summary.cityDispersionAlertsCount).toBe(1);
    expect(x.spreads.find((s) => s.type === "City")).toMatchObject({ low: 8500, high: 9800 });
  });
  it("excludes conflicts, stale, future and unavailable listings from recommendations", () => {
    const x = computePricingDashboard({
      observations: [
        q(9500),
        q(6000, rival),
        q(6500, rival),
        q(6500, { ...rival, skuCode: "C", inStock: false }),
        q(7000, { ...rival, skuCode: "D", observedAt: new Date(now - 3600000).toISOString() }),
        q(5000, { observedAt: new Date(now + 100).toISOString() }),
      ],
      now,
      freshness: { Blinkit: 30 },
    });
    expect(x.quality).toMatchObject({ future: 1, unavailable: 1, conflicts: 1, stale: 1 });
    expect(x.parityMatrix[0].lowestCompetitorBrand).toBeNull();
    expect(x.signals).toHaveLength(0);
  });
  it("calculates promotion days on the last IST quote, preserving missing data and comparable pack history", () => {
    const x = compute([
      q(9000, { promoTag: "Launch" }),
      q(10000, { observedAt: "2026-12-26T19:00:00.000Z" }),
      q(9500, { observedAt: "2026-12-20T08:00:00.000Z" }),
      q(4000, { observedAt: "2026-11-27T09:00:00.000Z", packSizeValue: 50 }),
    ]);
    expect(x.listings[0]).toMatchObject({
      promo: "Started",
      min: 9000,
      max: 9500,
      promoDays: 2,
      observedDays: 2,
      delta7d: -500,
      delta30d: null,
      movement: -1000,
    });
    expect(x.discountTimeline).toHaveLength(2);
    expect(x.discountTimeline[1]).toEqual({
      date: "2026-12-27",
      ownAvgDiscountPct: 10,
      competitorAvgDiscountPct: null,
    });
  });
  it("models contribution in paise and blocks loss-making or below-floor prices", () => {
    const row = { ownSellingPricePaisa: 10000, ownMrpPaisa: 12000, floor: 8000 };
    const model = { price: 9000, cost: 5000, feePct: 10, marginPct: 20 };
    expect(simulate(row, model)).toMatchObject({
      previous: 4000,
      contribution: 3100,
      fee: 900,
      minimum: 8000,
      volumeLiftPct: 29.1,
      reason: null,
    });
    expect(simulate(row, { ...model, price: 7999 }).reason).toMatch(/floor/);
    expect(simulate(row, { ...model, price: 12001 }).reason).toMatch(/MRP/);
    expect(simulate(row, { ...model, cost: 8100 }).reason).toMatch(/margin/);
    expect(() => simulate(row, { ...model, feePct: 80 })).toThrow();
  });
});

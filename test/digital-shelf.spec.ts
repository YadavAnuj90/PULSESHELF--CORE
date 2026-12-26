import { computeSearchRankDashboard } from "../src/modules/growth-intelligence/digital-shelf";
import type { GrowthRankObservationRecord as Row } from "../src/database/database.types";
const today = "2026-12-26T10:00:00.000Z";
const week = "2026-12-19T10:00:00.000Z";
function observation(position: number, overrides: Partial<Row> = {}): Row {
  const id = String(position);
  return {
    id,
    organizationId: "brand",
    dedupHash: id,
    provider: "LICENSED_PARTNER_WEBHOOK",
    batchRef: "batch",
    platform: "Blinkit",
    city: "Mumbai",
    pinCode: "400053",
    keyword: "protein bar",
    normalizedKeyword: "protein bar",
    brandName: "Brand",
    isOwnBrand: true,
    skuCode: "SKU",
    productTitle: "Nutty cacao bar",
    organicRank: position,
    sponsoredRank: null,
    slotPosition: position,
    slotType: "ORGANIC",
    inStock: true,
    mrpPaisa: 10000,
    sellingPricePaisa: 9000,
    observedAt: today,
    createdAt: today,
    ...overrides,
  };
}
const rival = { brandName: "Rival", skuCode: "R1", isOwnBrand: false, stockKnown: true };
function dashboard(observations: Row[], now = Date.parse(today)) {
  return computeSearchRankDashboard({ ownBrandName: "Brand", watchlist: [], observations, now });
}
describe("Digital shelf captures", () => {
  it("keeps the final capture per PIN per IST day, separating physical share from organic rank", () => {
    const result = dashboard([
      observation(1, { observedAt: "2026-12-25T20:01:00.000Z" }),
      observation(2, { observedAt: week }),
      observation(8, { stockKnown: true, inStock: false }),
      observation(1, { ...rival, slotType: "SPONSORED", organicRank: null, sponsoredRank: 1 }),
      observation(2, { pinCode: "400054" }),
    ]);
    expect(result.rankCells).toHaveLength(2);
    expect(result.trendline).toHaveLength(2);
    expect(result.trendline[1].avgOrganicRank).toBe(5);
    expect(result.rankCells[0]).toMatchObject({
      delta7d: -6,
      score: 100,
      visible: null,
      stale: false,
      inStock: false,
    });
    expect(result.rankCells[1]).toMatchObject({ delta7d: null, visible: true, inStock: null });
    expect(result.shelf.brands[0]).toMatchObject({
      top5SharePct: 50,
      top10SharePct: 66.7,
      organicSharePct: 100,
      sponsoredSharePct: 0,
    });
    expect(result.shelf.assessed).toBe(1);
    expect(result.shelf.discovery.map((k) => k.keyword)).toEqual(
      expect.arrayContaining(["protein bar", "nutty cacao bar"]),
    );
  });
  it("does not carry an older rank, fabricate a loss, infer stock or include a future observation", () => {
    const result = dashboard([
      observation(1, { observedAt: week }),
      observation(2, { ...rival, stockKnown: false }),
      observation(3, { observedAt: "2030-01-01T00:00:00.000Z" }),
    ]);
    expect(result.rankCells[0]).toMatchObject({
      organicRank: null,
      delta7d: null,
      rankDropTriggered: false,
      score: null,
      skuCode: "",
    });
    expect(result.shelf.movements[0].inStock).toBeNull();
    expect(result.shelf.future).toBe(1);
    expect(result.shelf.firstScreenPct).toBeNull();
  });
  it("excludes conflicting slots, counts duplicates once, and withholds stale or ambiguous scores", () => {
    const result = dashboard([
      observation(1),
      observation(1, rival),
      observation(2),
      observation(2),
    ]);
    expect(result.shelf.conflicts).toBe(1);
    expect(result.shelf.totals.top20Slots).toBe(1);
    expect(result.rankCells[0].score).toBeNull();
    const old = dashboard([observation(2)], Date.parse(today) + 86400001);
    expect(old.rankCells[0]).toMatchObject({ score: null, stale: true });
  });
  it("compares competitors at the same location and flags first observations only with history", () => {
    const rows = [
      observation(7, { ...rival, observedAt: week, sponsoredRank: 1, inStock: false }),
      observation(2, { ...rival, sponsoredRank: 3 }),
      observation(1, { ...rival, skuCode: "NEW" }),
      observation(5, { ...rival, pinCode: "400054" }),
    ];
    const result = dashboard(rows);
    expect(result.shelf.movements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          skuCode: "R1",
          pinCode: "400053",
          firstSeen: false,
          delta: 5,
          paidDelta: -2,
          stockChanged: true,
        }),
        expect.objectContaining({ skuCode: "NEW", firstSeen: true, delta: null }),
        expect.objectContaining({
          pinCode: "400054",
          firstSeen: false,
          delta: null,
          stockChanged: false,
        }),
      ]),
    );
    expect(result.shelf.brands[1].pins).toHaveLength(2);
  });
  it("distinguishes a confirmed top 20 exit from an incomplete capture", () => {
    const rows = Array.from({ length: 20 }, (_, i) =>
      observation(i + 1, { ...rival, skuCode: "R" + i }),
    );
    const prior = observation(19, { observedAt: week });
    expect(dashboard([...rows, prior]).rankCells[0]).toMatchObject({
      organicRank: null,
      outside: true,
      rankDropTriggered: true,
      delta7d: -2,
    });
    expect(dashboard([...rows.slice(1), prior]).rankCells[0]).toMatchObject({
      outside: false,
      rankDropTriggered: false,
      delta7d: null,
    });
  });
  it("identifies a fully observed first screen without the brand", () => {
    const rows = Array.from({ length: 6 }, (_, i) =>
      observation(i + 1, { ...rival, skuCode: "R" + i }),
    );
    expect(dashboard(rows).shelf.firstScreenPct).toBe(0);
  });
});

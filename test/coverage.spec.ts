import {
  coverage,
  coverageScopes,
  defaults,
  parseTargets,
  type CollectionState,
} from "../src/modules/connectors/coverage";
import { pull, platforms } from "../src/modules/connectors/marketplace";
import { collectPages } from "../src/modules/connectors/partner-collection";
import { intelligence } from "../src/modules/simulator/pin-intelligence";
import { storeReport } from "../src/modules/simulator/store-intelligence";
import type { PinCodeMonitorRecord } from "../src/database/database.types";

const now = Date.parse("2025-02-02T10:00:00Z");
const at = new Date(now - 60000).toISOString();
const grant = { url: "https://test.invalid/feed", token: "test-token", kind: "partner" as const };
afterEach(() => {
  jest.restoreAllMocks();
});

it("counts observed OOS as fresh, respects the shorter PIN TTL and never infers a nearby store", () => {
  const monitor: PinCodeMonitorRecord = {
    id: "pin",
    organizationId: "demo",
    platform: "Minutes",
    internalSku: "TEA",
    pinCode: "110001",
    darkStoreCode: "DS1",
    city: "New Delhi",
    lastStatus: "OOS",
    lastCheckedAt: at,
    observationSource: "partner",
    enabled: true,
    lastOnHandEstimate: 0,
    dailyRunRate: 1,
    safetyStockDays: 2,
    dailyAdSpendInr: 0,
    createdAt: at,
  };
  const state: CollectionState = {
    id: "id",
    organizationId: "demo",
    platform: "Minutes",
    payload: {
      sources: {},
      history: [],
      revision: 1,
      rules: {
        ...defaults,
        minimum: 50,
        csv: defaults.csv + "\nstock,TEA,,110001,DS1\nstock,TEA,,110001,DS2",
      },
    },
  };
  function check(time: number) {
    const stock = {
      pins: intelligence([monitor], [], [], 5, time, 7, false),
      stores: storeReport([], [], [monitor], [], time, 5),
    };
    return coverage(
      { states: [state], stock, ads: [], ranks: [], prices: [], watchlist: [] },
      time,
    ).find((m) => m.platform === "Minutes")!;
  }
  const m = check(now);
  expect(m.rows.map((r) => r.status)).toEqual(["Fresh", "Missing"]);
  expect(m.byKind[0]).toMatchObject({ fresh: 1, expected: 2, meets: true });
  expect(m.byKind.some((k) => k.kind === "ads")).toBe(false);
  expect(check(now + 5 * 60000).rows[0].status).toBe("Stale");
  expect(() => parseTargets(defaults.csv + "\nads,TEA,,,", "Minutes")).toThrow();
});

it("tracks missing keyword locations across all five markets, excluding inactive targets", () => {
  const w = {
    id: "kw",
    organizationId: "demo",
    keyword: "Tea",
    normalizedKeyword: "tea",
    targetPlatforms: platforms,
    targetCities: ["Delhi"],
    targetPinCodes: ["110001"],
    heroSkus: [],
    competitorBrands: [],
    fold1Cutoff: 6,
    rankDropThreshold: 1,
    estimatedDailyOrdersAtRank1: 0,
    heroUnitPricePaisa: 0,
    active: true,
    createdAt: at,
    updatedAt: at,
  };
  const scoped = coverageScopes({
    states: [
      {
        id: "one",
        organizationId: "demo",
        platform: "Blinkit",
        payload: {
          revision: 1,
          sources: {},
          history: [],
          rules: {
            ...defaults,
            csv: defaults.csv + "\nprice,TEA,Delhi,110001,",
          },
        },
      },
    ],
    watchlist: [
      { ...w, targetPlatforms: ["Zepto"] },
      { ...w, active: false },
    ],
  });
  expect(scoped.find((s) => s.market === "Blinkit")?.detailed).toEqual(["price"]);
  expect(scoped.find((s) => s.market === "Zepto")?.detailed).toEqual(["rank"]);
  expect(scoped.find((s) => s.market === "Minutes")?.detailed).toEqual([]);
  expect(coverageScopes({ states: [], watchlist: [w] }, "BigBasket")).toEqual([
    { market: "BigBasket", detailed: ["rank"] },
  ]);
  const results = coverage(
    {
      states: [],
      stock: null,
      ads: [],
      ranks: [],
      prices: [],
      watchlist: [w, { ...w, keyword: "Coffee", active: false }],
    },
    now,
  );
  expect(results).toHaveLength(5);
  for (const m of results) {
    expect(m.rows.map((r) => r.origin)).toEqual(["Keyword city", "Keyword PIN"]);
    expect(m.gaps).toBe(2);
    expect(m.below).toBe(true);
  }
});

it("combines stock pages in order and rejects looping checkpoints", async () => {
  const response = (cursor: string, listing: string, hasMore: boolean) =>
    Response.json({ platform: "Zepto", rows: [{ listing }], cursor, hasMore });
  const mock = jest
    .spyOn(global, "fetch")
    .mockResolvedValueOnce(response("a", "L1", true))
    .mockResolvedValueOnce(response("b", "L2", false));
  const report = await pull(grant, "Zepto");
  expect(report.csv).toMatch(/L1[\s\S]*L2/);
  expect(report.cursor).toBe("b");
  mock
    .mockResolvedValueOnce(response("z", "L3", true))
    .mockResolvedValueOnce(response("b", "L4", false));
  await expect(pull(grant, "Zepto", "b")).rejects.toThrow();
});

it("keeps a valid checkpoint for idle deltas and rejects mismatched marketplaces or report dates", async () => {
  const mock = jest
    .spyOn(global, "fetch")
    .mockResolvedValueOnce(Response.json({ platform: "BigBasket", rows: [] }));
  expect(await collectPages(grant, "BigBasket", "ads", "existing")).toMatchObject({
    cursor: "existing",
    total: 0,
  });
  for (const [platform, date] of [
    ["Zepto", "2024-01-01"],
    ["BigBasket", "2999-01-01"],
  ]) {
    mock.mockResolvedValueOnce(
      Response.json({
        platform: "BigBasket",
        rows: [
          {
            platform,
            date,
            sku: "A",
            city: "Delhi",
            campaign: "ABC",
            spend: 10,
            orders: 1,
            total_sales: 30,
          },
        ],
      }),
    );
    await expect(collectPages(grant, "BigBasket", "ads")).rejects.toThrow();
  }
});

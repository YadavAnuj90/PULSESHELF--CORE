import {
  analyze,
  metrics,
  performanceCsv,
  shift,
  ist,
  type AdContext,
} from "../src/modules/growth-ads/ad-insights";
import { budgetView, changeBudget, type AdPlan } from "../src/modules/growth-ads/ad-budget";
import { generateAdRoasRecommendations } from "../src/modules/growth-ads/growth-ads.engine";
import { buildAdPerformanceRecord } from "../src/modules/growth-ads/parsers/growth-ad-report.parser";
import type { DatabaseService } from "../src/database/database.service";

const now = Date.parse("2026-04-14T19:00:00Z");
const day = (n: number) => shift(ist(now), n);
function row(n: number, good = true) {
  return buildAdPerformanceRecord({
    date: day(n),
    organizationId: "org",
    fileHash: "hash",
    sourceKind: "PORTAL_CSV_XLSX",
    platform: "Blinkit",
    city: "Chennai",
    campaignName: good ? "=Test" : "Stop",
    adGroupName: "A",
    skuCode: good ? "TOP" : "LOW",
    keyword: "snacks",
    spendPaise: 50000,
    dailyBudgetPaise: 50000,
    impressions: 500,
    clicks: 50,
    orders: good ? 10 : 0,
    directSalesPaise: good ? 400000 : 0,
    indirectSalesPaise: good ? 100000 : 0,
  });
}
function context(): AdContext {
  return {
    records: Array.from({ length: 7 }, (_, i) => [row(-1 - i), row(-1 - i, false)]).flat(),
    now,
    brand: "Brand",
    canViewCogs: true,
    stock: [
      {
        platform: "Blinkit",
        city: "Chennai",
        skuCode: "TOP",
        totalLocations: 4,
        oosLocations: 0,
        inStockSharePct: 100,
        oosSharePct: 0,
      },
    ],
    shelf: [],
    margins: new Map(),
    config: { monthlyAdBudgetPaise: 5000000, targetRoas: 4, enabled: false } as AdContext["config"],
    freshness: {},
  };
}
function increases(c: AdContext) {
  return generateAdRoasRecommendations({
    organizationId: "org",
    ownBrandName: c.brand,
    records: c.records,
    existingActions: [],
    stockSignals: c.stock,
    shelfSignals: c.shelf,
    marginBySku: c.margins,
    nowIso: new Date(c.now).toISOString(),
    targetRoas: 4,
    freshness: c.freshness,
  }).filter((a) => a.recommendedBidDeltaPct > 0);
}
describe("Advertising analysis and allocation", () => {
  it("uses weighted ratios, explicit attribution and unknown denominators", () => {
    expect(metrics([row(-1), row(-2, false)])).toMatchObject({
      ctr: 10,
      cpo: 10000,
      cvr: 10,
      acos: 20,
      roas: 5,
      direct: 400000,
      indirect: 100000,
    });
    expect(metrics([{ ...row(-1), attributionKnown: false, clicksKnown: false }])).toMatchObject({
      unsplit: 500000,
      ctr: null,
      cpc: null,
      cvr: null,
    });
    expect(metrics([row(-1, false)])).toMatchObject({ acos: null, cpo: null });
    expect(metrics([]).roas).toBeNull();
  });
  it("separates unknown inventory from current exposure, masks margins and escapes CSV formulas", () => {
    const c = context();
    c.stock[0].oosLocations = 1;
    c.margins.set("TOP", { skuCode: "TOP", preAdMarginRatio: 0.2, breakevenAcosPct: 20 });
    const { analysis: a } = analyze(c);
    expect(a).toMatchObject({
      noSalesSpend: 350000,
      exposure: 87500,
      unknownStockSpend: 350000,
      underTargetSpend: 350000,
    });
    expect(performanceCsv(a)).toContain("'=Test");
    const filter = { city: "chennai", keyword: "SNACKS", sku: "top" };
    expect(analyze(c, filter).analysis.contribution).toBe(350000);
    expect(analyze({ ...c, canViewCogs: false }, filter).analysis.targets[0]).toMatchObject({
      breakeven: null,
      contribution: null,
    });
  });
  it("requires matching days for prior periods and excludes future observations", () => {
    const c = context();
    expect(day(0)).toBe("2026-04-15");
    c.records.push(row(1), ...Array.from({ length: 7 }, (_, i) => row(-8 - i)));
    const query = { dateFrom: day(-7), dateTo: day(-1), campaign: "=Test" };
    expect(analyze(c, query).analysis.campaigns[0].priorRoas).toBe(10);
    c.records.pop();
    expect(analyze(c, query).analysis.comparable).toBe(false);
    expect(analyze(c).analysis.total.to).toBe(day(-1));
  });
  it("blocks scaling on stale, missing, thin or wrong-city evidence, unknown caps and unprofitable SKUs", () => {
    const c = context();
    expect(increases(c)).toHaveLength(1);
    expect(increases({ ...c, now: now + 3 * 86400000 })).toHaveLength(0);
    expect(increases({ ...c, stock: [{ ...c.stock[0], limited: true }] })).toHaveLength(0);
    expect(increases({ ...c, stock: [] })).toHaveLength(0);
    expect(increases({ ...c, records: c.records.slice(0, 2) })).toHaveLength(0);
    expect(
      increases({ ...c, records: c.records.map((r) => ({ ...r, dailyBudgetPaise: 0 })) }),
    ).toHaveLength(0);
    expect(increases({ ...c, stock: [{ ...c.stock[0], city: "Delhi" }] })).toHaveLength(0);
    c.margins.set("TOP", { skuCode: "TOP", preAdMarginRatio: 0.1, breakevenAcosPct: 10 });
    expect(increases(c)).toHaveLength(0);
    expect(budgetView(c, []).destinations).toHaveLength(0);
  });
  it("enforces pacing, completed weeks and a positive remaining budget", () => {
    const c = context();
    expect(budgetView(c, []).month).toMatchObject({
      spend: 700000,
      remaining: 4300000,
      dailyLimit: 268750,
      projected: 3000000,
    });
    expect(budgetView({ ...c, records: c.records.slice(1) }, []).destinations).toHaveLength(0);
    c.config.monthlyAdBudgetPaise = 700000;
    expect(budgetView(c, []).destinations).toHaveLength(0);
  });
  it("records an immutable matched seven-day result starting the day after application", async () => {
    const c = context(),
      plans: AdPlan[] = [];
    const db = {
      insertOne: async (_: string, p: AdPlan) => plans.push(p),
      updateOne: async (_: string, filter: { id: string }, patch: Partial<AdPlan>) =>
        Object.assign(plans[0], patch),
    } as unknown as DatabaseService;
    const v = budgetView(c, plans);
    const { id } = await changeBudget(
      db,
      "org",
      "ops",
      {
        action: "propose",
        proof: v.proof,
        amount: 5000,
        note: "Test movement",
        source: v.sources[0].id,
        destination: v.destinations[0].id,
      },
      c,
      plans,
    );
    await changeBudget(db, "org", "ca", { action: "approve", id, revision: 1 }, c, plans);
    await changeBudget(db, "org", "ops", { action: "apply", id, revision: 2 }, c, plans);
    expect(plans[0].payload.estimatedDailySalesDelta).toBe(41000);
    for (let n = 0; n <= 7; n++)
      c.records.push(
        { ...row(n), totalSalesPaise: 550000, directSalesPaise: 450000, spendPaise: 55000 },
        { ...row(n, false), spendPaise: 45000 },
      );
    c.now += 7 * 86400000;
    expect(budgetView(c, plans).items[0].ready).toBe(false);
    c.now += 86400000;
    await changeBudget(db, "org", "ca", { action: "measure", id, revision: 3 }, c, plans);
    expect(plans[0].payload.outcome).toMatchObject({
      from: day(1),
      to: day(7),
      salesChange: 350000,
      spendChange: 0,
      roasChange: 0.5,
    });
    await expect(
      changeBudget(db, "org", "ca", { action: "measure", id, revision: 4 }, c, plans),
    ).rejects.toThrow();
  });
});

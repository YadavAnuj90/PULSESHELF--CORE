import { metrics, observe } from "../src/modules/health/metrics";
import {
  lossLedger,
  opportunities,
  decisionReview,
} from "../src/modules/growth-intelligence/advisory";
import { sourcePerformance } from "../src/modules/connectors/reliability";
import { identityTokens } from "../src/modules/connectors/marketplace";
const start = Date.parse("2026-12-01T12:00:00+05:30");
const hour = 3600000;
const site = {
  sku: "A",
  platform: "Blinkit",
  city: "Delhi",
  pin: "110001",
  store: "DL",
  oos: day(),
  status: "IN_STOCK",
  latestRestock: start + day(),
  intervals: [{ start, end: start + day(), dailyPaisa: 101 }],
};
function day() {
  return hour * 24;
}
it("reconciles paise across IST midnight, shared stores and confirmed restocks", () => {
  const x = lossLedger([site, { ...site, pin: "110002" }]);
  expect(x.pins.reduce((n, p) => n + p.value, 0)).toBe(101);
  expect(x.pins.map((p) => p.pin).sort()).toEqual(["110001", "110002"]);
  expect(x.summary).toEqual({ value: 101, priced: 1, missing: 0 });
  expect(x.rows.map((r) => r.date)).toEqual(["2026-12-01", "2026-12-02"]);
  expect(x.rows.map((r) => r.durationMs)).toEqual([12 * hour, 12 * hour]);
  expect(x.rows.reduce((n, r) => n + r.value, 0)).toBe(101);
  expect(x.rows[1].restoredDaily).toBe(101);
  expect(lossLedger([{ ...site, status: "UNKNOWN" }]).rows[1].restoredDaily).toBeNull();
  expect(lossLedger([{ ...site, intervals: [] }]).summary.value).toBeNull();
});
it("requires paired fresh stock evidence, scopes advertising by city and counts each report once", () => {
  const own = {
    ...site,
    own: true,
    stockVerified: true,
    linkedSku: "A",
    unit: "g",
    status: "Current",
    history: [{ at: "2026-12-01" }],
  };
  const rival = { ...own, sku: "B", brand: "Rival", own: false, status: "Out of stock" };
  const ad = {
    platform: "Blinkit",
    date: "2026-12-01",
    campaignName: "C",
    city: "Delhi",
    skuCode: "A",
    spendPaise: 100,
  };
  const result = opportunities(
    {
      listings: [
        own,
        rival,
        { ...rival, stockVerified: false },
        { ...rival, status: "Stale" },
        { ...rival, pin: "110021" },
      ],
    } as any,
    [],
    [ad, { ...ad, city: "Pune" }] as any,
    [site, site],
    start,
  );
  expect(result.openings).toHaveLength(1);
  expect(result.spend).toHaveLength(1);
  expect(result.spend[0].exposed).toBe(100);
});
it("normalizes quantities without merging different multipacks or measurement families", () => {
  expect(identityTokens("1 kg")).toEqual(identityTokens("1000 g"));
  expect(identityTokens("1 L")).toEqual(identityTokens("1000ml"));
  expect(identityTokens("1kg")).not.toEqual(identityTokens("1L"));
  expect(identityTokens("2 x 100g")).not.toEqual(identityTokens("200g"));
});
it("separates provider performance from controls and unmeasured runs", () => {
  const history = ["Success", "Review", "Failed", "Schedule"].map((action, i) => ({
    stream: "stock" as const,
    action,
    at: i,
    durationMs: i + 1,
    actor: "test",
    mode: "Manual" as const,
    message: "",
  }));
  expect(sourcePerformance(history, "stock")).toEqual({
    attempts: 3,
    successful: 1,
    score: 33,
    p95Ms: 3,
  });
  expect(sourcePerformance(history, "ads").score).toBeNull();
});

it("reports rolling latency, throttles and failures without retaining route identifiers", () => {
  for (let i = 0; i < 1000; i++) observe("req", "GET", "/api/growth/private-workspace", 200, i);
  observe("req", "GET", "/api/growth/private-workspace", 500, 1000);
  observe("req", "GET", "/api/connectors/marketplace", 429, 25);
  observe("req", "POST", "/api/billing/verify", 503, 700);
  const report = metrics();
  expect(report.groups.dashboard).toMatchObject({ requests: 1001, p95Ms: 950, errors: 1 });
  expect(report.groups.integrations).toMatchObject({ requests: 1, throttled: 1, errors: 0 });
  expect(report.groups.billing).toMatchObject({ requests: 1, errors: 1 });
  expect(report.sample).toBe(1000);
  expect(JSON.stringify(report)).not.toContain("private-workspace");
});

it("trains only on prior, evidenced decisions with the same market, area and basis", () => {
  const item = {
    platform: "Blinkit",
    area: "Ads",
    observed: true,
    asOf: "2026-01-01",
    title: "Review",
    detail: "Campaign",
    href: "/growth/ads",
    priority: 1,
    basis: "Daily spend",
    impact: 100,
    status: "New",
    key: "now",
    changes: [],
  };
  const decisions = Array.from({ length: 7 }, (_, i) => ({
    ...item,
    key: "r" + i,
    status: "Resolved",
    changes: [
      {
        action: "Resolve",
        at: "2026-01-0" + (i + 1),
        delta: i === 5 ? -10 : 10,
        baseline: 100,
        after: i === 5 ? 110 : 90,
        evidence: "report",
      },
    ],
  }));
  const result = decisionReview(
    [item, ...decisions, { ...item, key: "other", platform: "Zepto" }],
    Date.parse("2026-01-06T12:00:00Z"),
  );
  expect(result.measured).toBe(6);
  expect(result.improved).toBe(5);
  expect(result.history[4].probability).toBeNull();
  expect(result.history[5].probability).toBeCloseTo(6 / 7);
  expect(result.recommendations.find((r) => r.key === "now")).toMatchObject({
    tested: 1,
    probability: 0.75,
  });
  expect(result.recommendations.find((r) => r.key === "other")?.probability).toBeNull();
});

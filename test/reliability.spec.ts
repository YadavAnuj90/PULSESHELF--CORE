import { coverage, defaults, type CollectionState } from "../src/modules/connectors/coverage";
import { evaluate, reconcileQuality } from "../src/modules/connectors/reliability";
const now = Date.parse("2026-08-20T06:30:00Z");
const state: CollectionState = {
  id: "state",
  organizationId: "brand",
  platform: "Blinkit",
  payload: {
    rules: { ...defaults, csv: defaults.csv + "\nprice,S1,Delhi,110001," },
    history: [],
    sources: {},
    revision: 0,
  },
};
function report(active: boolean, age?: number) {
  return coverage(
    {
      states: active ? [state] : [],
      stock: null,
      ads: [],
      watchlist: [],
      ranks: [],
      prices:
        age === undefined
          ? []
          : [
              {
                platform: "Blinkit",
                city: "Delhi",
                skuCode: "S1",
                pinCode: "110001",
                observedAt: new Date(now - age * 60000).toISOString(),
              } as Parameters<typeof coverage>[0]["prices"][number],
            ],
    },
    now,
  ).find((m) => m.platform === "Blinkit")!;
}
it("warns before expiry, requires fresh evidence for recovery and separates changed scope", () => {
  const missing = report(true),
    near = report(true, 1420),
    late = report(true, 1500),
    clear = report(false);
  expect(evaluate(near, [], 0, now)).toMatchObject({
    state: "Expiring",
    forecast: [{ kind: "price", count: 1, at: now + 1200000 }],
  });
  expect(evaluate(clear, [], 0, now).state).toBe("Unscored");
  const initial = reconcileQuality(undefined, evaluate(missing, [], 0, now), missing, [], now);
  expect(initial.active[0].key).toBe("coverage-price");
  const check = (m: typeof missing) =>
    reconcileQuality(initial, evaluate(m, [], 0, now), m, [], now + 1);
  expect(check(late).active[0].opened).toBe(now);
  expect(check(near).archive[0].outcome).toBe("Recovered");
  expect(check(clear).archive[0].outcome).toBe("Scope changed");
  expect(check(report(true, -1)).active).toHaveLength(1);
});
it("recognises interrupted, rate-limited, overdue and recovered sources independently of coverage", () => {
  const m = report(false);
  const feed = {
    stream: "shelf" as const,
    enabled: true,
    connected: true,
    running: false,
    failures: 3,
    minutes: 60,
    nextAt: now - 3600000,
    lastAttempt: now - 7200000,
  };
  const run = (s: typeof feed & { outcome?: string; retryAt?: number }) => evaluate(m, [s], 0, now);
  expect(run(feed).issues[0].detail).toContain("overdue");
  expect(run({ ...feed, retryAt: now + 60000 }).issues[0].detail).toContain("Rate limited");
  const incident = reconcileQuality(undefined, run({ ...feed, outcome: "Failed" }), m, [feed], now);
  expect(incident.active[0].severity).toBe("Critical");
  const good = {
    ...feed,
    failures: 0,
    nextAt: now + 60000,
    outcome: "Success",
    lastSuccess: now + 1,
  };
  expect(reconcileQuality(incident, run(good), m, [good], now + 1).archive[0].outcome).toBe(
    "Recovered",
  );
});

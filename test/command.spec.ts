import { rankWindow } from "../src/modules/growth-intelligence/command";
import {
  bounds,
  estimateLoss,
  taskState,
  type DeskRecord,
} from "../src/modules/growth-intelligence/command";

describe("Growth dashboard rules", () => {
  it("clips periods to Indian dates and rejects invalid, reversed and future windows", () => {
    const now = Date.parse("2026-06-10T19:30:00Z");
    expect(bounds({}, now)).toMatchObject({
      from: "2026-06-05",
      to: "2026-06-11",
      days: 7,
      end: now,
    });
    for (const range of [
      { from: "2026-06-12" },
      { to: "2026-06-12" },
      { from: "2026-01-01" },
      { from: "2026-02-31" },
    ])
      expect(() => bounds(range, now)).toThrow();
  });
  it("counts overlapping store intervals once, keeps SKU and platform separate, and reports missing costs", () => {
    const row = {
      platform: "Blinkit",
      sku: "A",
      pin: "110001",
      store: "store",
      oos: 1,
      intervals: [{ start: 0, end: 86400000, dailyPaisa: 500 }],
    };
    expect(
      estimateLoss([
        row,
        {
          ...row,
          pin: "110002",
          intervals: [{ start: 43200000, end: 129600000, dailyPaisa: 600 }],
        },
        { ...row, platform: "Zepto" },
        { ...row, sku: "B" },
        { ...row, sku: "C", intervals: [] },
      ]),
    ).toEqual({ value: 1850, missing: 1, priced: 3 });
    expect(estimateLoss([]).value).toBeNull();
  });
  it("escalates at the next Indian calendar day even for snoozed work, without reopening resolved work", () => {
    const state = (action: string, today: string) =>
      taskState(
        {
          revision: 1,
          payload: { kind: "task", changes: [{ action, until: "2026-07-01", due: "2026-06-10" }] },
        } as DeskRecord,
        today,
      );
    expect(state("Snooze", "2026-06-10").status).toBe("Snoozed");
    expect(state("Snooze", "2026-06-11").status).toBe("Escalated");
    expect(state("Resolve", "2026-06-11").status).toBe("Resolved");
  });
});

it("preserves prior-week rank comparisons without scoring old or future-only keywords", () => {
  const row = {
    platform: "Blinkit",
    pinCode: "110001",
    normalizedKeyword: "fruit",
    city: "Delhi",
    observedAt: "2026-12-20T09:00:00Z",
  };
  const prior = { ...row, observedAt: "2026-12-13T09:00:00Z" };
  const end = Date.parse(row.observedAt);
  expect(
    rankWindow(
      [
        row,
        prior,
        { ...prior, pinCode: "110002" },
        { ...prior, normalizedKeyword: "bread" },
        { ...row, observedAt: "2026-12-21T09:00:00Z" },
      ],
      end - 6 * 86400000,
      end,
    ),
  ).toEqual([row, prior]);
});

import {
  briefText,
  deliveryDue,
  scorecard,
  summarizeWeek,
  weekStart,
  type Report,
} from "../src/modules/notifications/weekly";
import { buildAdPerformanceRecord } from "../src/modules/growth-ads/parsers/growth-ad-report.parser";
import { shift } from "../src/modules/growth-ads/ad-insights";
import type {
  GrowthPriceObservationRecord,
  GrowthRankObservationRecord,
} from "../src/database/database.types";

type Input = Parameters<typeof summarizeWeek>[0];
const from = "2026-12-14",
  at = "2026-12-20T18:29:00Z";
function data(): Input {
  return {
    monitors: [],
    runs: [],
    events: [],
    stocks: [],
    watchlist: [],
    ranks: [],
    prices: [],
    rules: [],
    policies: [],
    ads: [],
    minutes: 0,
    name: "Test",
  };
}
function ad(n: number, spendPaise = 10000, sales = 50000) {
  return buildAdPerformanceRecord({
    organizationId: "org",
    fileHash: "hash",
    sourceKind: "PORTAL_CSV_XLSX",
    date: shift(from, n),
    platform: "Blinkit",
    city: "Delhi",
    skuCode: "P",
    campaignName: "Target",
    impressions: 500,
    clicks: 10,
    orders: sales ? 3 : 0,
    spendPaise,
    directSalesPaise: sales,
    indirectSalesPaise: 0,
  });
}
function build(d: Input): Report {
  return {
    week: summarizeWeek(d, from),
    previous: summarizeWeek(d, shift(from, -7)),
    capturedAt: at,
    name: d.name,
    sandbox: false,
  };
}
describe("Weekly founder report", () => {
  it("closes weeks on Sunday in IST and schedules only after 9 on Monday across year boundaries", () => {
    const t = Date.parse("2027-01-03T18:30:00Z");
    expect(weekStart(undefined, t - 1)).toBe("2026-12-21");
    expect(weekStart(undefined, t)).toBe("2026-12-28");
    expect(() => weekStart("2027-01-04", t)).toThrow();
    expect(() => weekStart("2026-12-29", t)).toThrow();
    expect(deliveryDue(t + 9 * 3600000 - 1)).toBe(false);
    expect(deliveryDue(t + 9 * 3600000)).toBe(true);
    expect(deliveryDue(t + 23 * 3600000)).toBe(true);
    expect(deliveryDue(t + 86400000)).toBe(false);
  });
  it("excludes current week and stale stock, while exposing stockouts and missing evidence", () => {
    const d = data();
    const monitor = {
      id: "m",
      platform: "Blinkit",
      pinCode: "110001",
      city: "Delhi",
      darkStoreCode: "DEL",
      internalSku: "OATS",
      enabled: true,
      createdAt: "2026-12-01T00:00:00Z",
      lastCheckedAt: at,
      observationSource: "test",
      lastStatus: "OOS",
      organizationId: "org",
      dailyRunRate: 5,
      safetyStockDays: 2,
      dailyAdSpendInr: 100,
    } as const;
    d.monitors = [
      monitor,
      { ...monitor, id: "old", internalSku: "OLD", lastCheckedAt: "2026-12-14T00:00:00Z" },
      { ...monitor, id: "future", internalSku: "FUTURE", lastCheckedAt: "2026-12-20T18:30:00Z" },
    ];
    const r = build(d);
    expect(r.week.total).toMatchObject({
      known: 1,
      unknown: 1,
      outages: 1,
      availability: 0,
      share: null,
      roas: null,
    });
    expect(r.week.actions[0].detail).toContain("110001");
    expect(r.week.actions[0].title).toContain("OATS");
    expect(briefText(r)).not.toContain("null");
    expect(briefText(r)).not.toContain("FUTURE");
    expect(scorecard(r)[0][3]).toBeNull();
  });
  it("weights spend and sales, counts only completed calendar weeks and suppresses changes on incomplete periods", () => {
    const d = data();
    d.ads = Array.from({ length: 14 }, (_, i) => ad(i - 7));
    d.ads.push({ ...ad(0, 70000, 0), campaignName: "Waste" }, ad(7, 1200000, 0));
    const r = build(d);
    expect(r.week.total).toMatchObject({
      spend: 140000,
      sales: 350000,
      days: 7,
      noSales: 70000,
      roas: 2.5,
    });
    expect(r.previous.total.roas).toBe(5);
    expect(scorecard(r)[5][3]).toBe("-2.5×");
    expect(r.week.actions[0].title).toContain("Waste");
    expect(r.week.channels.find((x) => x.platform === "Zepto")?.roas).toBeNull();
    d.ads.push({ ...ad(2), platform: "Zepto" });
    expect(scorecard(build(d))[5][3]).toBeNull();
    d.ads.pop();
    d.ads.shift();
    expect(scorecard(build(d))[5][3]).toBeNull();
  });
  it("uses comparable local quotes and observed top ten slots and ignores future prices", () => {
    const d = data();
    const own = {
      id: "a",
      organizationId: "org",
      dedupHash: "a",
      batchRef: "one",
      provider: "SELLER_PORTAL_UPLOAD",
      platform: "Blinkit",
      city: "Delhi",
      pinCode: "110001",
      skuCode: "P",
      brandName: "Test",
      productTitle: "Oats",
      isOwnBrand: true,
      mrpPaisa: 10000,
      sellingPricePaisa: 9500,
      stockKnown: true,
      inStock: true,
      observedAt: at,
      createdAt: at,
    } as const;
    const rank: GrowthRankObservationRecord = {
      ...own,
      keyword: "oats",
      normalizedKeyword: "oats",
      organicRank: 2,
      sponsoredRank: null,
      slotPosition: 2,
      slotType: "ORGANIC",
    };
    d.ranks = [
      rank,
      {
        ...rank,
        id: "b",
        skuCode: "Q",
        brandName: "Rival",
        isOwnBrand: false,
        organicRank: 1,
        slotPosition: 1,
      },
    ];
    const price: GrowthPriceObservationRecord = {
      ...own,
      packSizeValue: 100,
      packSizeUnit: "g",
      discountPct: 5,
      discountPaisa: 500,
      effectivePer100Paisa: 9500,
      promoTag: "",
    };
    d.prices = [
      price,
      {
        ...price,
        id: "b",
        skuCode: "Q",
        brandName: "Rival",
        isOwnBrand: false,
        matchedOwnSku: "P",
        sellingPricePaisa: 7000,
        effectivePer100Paisa: 7000,
      },
      { ...price, observedAt: "2026-12-20T18:30:00Z", sellingPricePaisa: 6000 },
    ];
    const r = build(d);
    expect(r.week.total).toMatchObject({ slots: 2, share: 50, pairs: 1, undercuts: 1 });
    expect(r.week.actions.some((t) => t.key === "price")).toBe(true);
  });
});

import { NotificationsService } from "../src/modules/notifications/notifications.service";
import { ENV } from "../src/config/env.config";
describe("Weekly delivery transport without external traffic", () => {
  it("requires a provider confirmation and records both WhatsApp rejection and acceptance", async () => {
    const insertOne = jest.fn(),
      sendTransactional = jest.fn(),
      notification = new NotificationsService(
        { insertOne } as never,
        { sendTransactional } as never,
        {} as never,
        {} as never,
      );
    const cfg = {
      whatsappToken: ENV.whatsappToken,
      whatsappPhoneId: ENV.whatsappPhoneId,
      whatsappTemplateName: ENV.whatsappTemplateName,
    };
    const network = jest.spyOn(global, "fetch").mockRejectedValue(new Error("offline"));
    try {
      Object.assign(ENV, {
        whatsappToken: "fake",
        whatsappPhoneId: "fake",
        whatsappTemplateName: "sample",
      });
      network.mockResolvedValueOnce(
        new Response(JSON.stringify({ messages: [{ id: "wa-test" }] }), { status: 200 }),
      );
      expect(await notification.dispatchMessage("org", "9876543210", "Brief")).toMatchObject({
        status: "SENT_CLOUD_API",
        externalMessageId: "wa-test",
      });
      expect(await notification.dispatchMessage("org", "9876543210", "Brief")).toMatchObject({
        status: "FAILED",
      });
      expect(network).toHaveBeenCalledTimes(2);
      sendTransactional
        .mockResolvedValueOnce({ delivered: true, driver: "resend" })
        .mockResolvedValueOnce({ delivered: true, driver: "resend", messageId: "mail-test" });
      expect((await notification.dispatchMessage("org", "a@example.com", "Brief")).status).toBe(
        "FAILED",
      );
      expect((await notification.dispatchMessage("org", "a@example.com", "Brief")).status).toBe(
        "SENT_EMAIL",
      );
      expect(insertOne).toHaveBeenCalledTimes(4);
    } finally {
      Object.assign(ENV, cfg);
      network.mockRestore();
    }
  });
});

import { sheetConfig, sheetWorkspaces } from "./order-sheet";
import { BadRequestException } from "@nestjs/common";
import { z } from "zod";
import Papa from "papaparse";
import { check } from "../tax/finance";
import { grant, fetchFeed, grants, platformSchema } from "./marketplace";
import {
  PartnerFeedSyncSchema,
  PartnerPriceRowSchema,
  PartnerRankRowSchema,
} from "../growth-intelligence/dto/growth-intelligence.dto";
import type { Organization, QCommPlatform } from "../../database/database.types";
import { istDay, type Stream } from "./coverage";

const connection = grant
  .pick({ url: true, token: true, expiresAt: true, provider: true, minutes: true, owner: true })
  .strict();
const dictionary = z.record(
  z.string(),
  z.partialRecord(
    platformSchema,
    z.object({ shelf: connection.optional(), ads: connection.optional() }).strict(),
  ),
);
export function configuredSources() {
  try {
    const growth = dictionary.parse(JSON.parse(process.env.MARKETPLACE_GROWTH_FEEDS_JSON || "{}"));
    const stock = grants();
    return {
      orgs: new Set([...Object.keys(stock), ...Object.keys(growth), ...sheetWorkspaces()]),
      get(org: Organization, platform: QCommPlatform, stream: Stream) {
        const source =
          stream === "stock" ? stock[org.id]?.[platform] : growth[org.id]?.[platform]?.[stream];
        // A server-authorized spreadsheet can back the stock stream when no direct grant exists.
        if (!source && stream === "stock") {
          const sheet = sheetConfig(org.id);
          if (sheet?.owner === org.ownerUserId && sheet?.platforms?.includes(platform)) {
            return {
              provider: "Seller spreadsheet" as const,
              sheet: true,
              owner: sheet.owner,
              minutes: sheet.minutes,
              expiresAt: sheet.expiresAt,
              url: "https://sheets.googleapis.com/v4/spreadsheets/" + sheet.sheetId,
              token: sheet.refreshToken,
            };
          }
        }
        if (
          !source ||
          (source.owner && source.owner !== org.ownerUserId) ||
          (platform === "Minutes" && stream === "ads")
        )
          return;
        return source;
      },
    };
  } catch {
    throw new BadRequestException("Check the server marketplace feed configuration.");
  }
}

const base = z.object({
  platform: platformSchema,
  cursor: z.string().min(1).max(512).optional(),
  hasMore: z.boolean().default(false),
});
const shelf = base
  .extend({
    rankObservations: z.array(PartnerRankRowSchema).max(500).default([]),
    priceObservations: z
      .array(
        PartnerPriceRowSchema.extend({
          packSizeValue: z.number().positive().max(100000),
          packSizeUnit: z.enum(["g", "ml", "unit"]),
        }),
      )
      .max(500)
      .default([]),
  })
  .strict();
const text = z.string().trim().min(1).max(120);
const money = z.number().nonnegative().max(100000000);
const count = z.number().int().nonnegative().max(1000000000);
const ads = base
  .extend({
    rows: z
      .array(
        z
          .object({
            date: z.string().date(),
            platform: platformSchema.optional(),
            city: text,
            sku: text,
            campaign: text,
            ad_group: text.optional(),
            keyword: text.optional(),
            spend: money,
            total_sales: money,
            orders: count,
            direct_sales: money.optional(),
            indirect_sales: money.optional(),
            daily_budget: money.optional(),
            clicks: count.optional(),
            impressions: count.optional(),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();

export async function collectPages(
  source: z.infer<typeof connection>,
  platform: QCommPlatform,
  stream: "shelf" | "ads",
  cursor?: string,
) {
  const seen = new Set<string>();
  const ranks: z.infer<typeof shelf>["rankObservations"] = [],
    prices: z.infer<typeof shelf>["priceObservations"] = [],
    reports: z.infer<typeof ads>["rows"] = [];
  const time = Date.now();
  let bytes = 0;
  for (let page = 1; page <= 10; page++) {
    const { body, csv } = await fetchFeed(source, platform, cursor);
    bytes += Buffer.byteLength(body);
    check(!csv && bytes <= 5000000, "Expected bounded partner JSON.");
    let input: unknown;
    try {
      input = JSON.parse(body);
    } catch {
      throw new BadRequestException("Malformed partner JSON.");
    }
    const result = (stream === "shelf" ? shelf : ads).safeParse(input);
    check(
      result.success && result.data.platform === platform,
      "Invalid partner fields or marketplace.",
    );
    const response = result.data;
    const next = response.cursor;
    const before = ranks.length + prices.length + reports.length;
    if ("rows" in response) {
      for (const r of response.rows) {
        check(
          (!r.platform || r.platform === platform) && r.date <= istDay(time),
          "Wrong ad marketplace or future report day.",
        );
        reports.push({ ...r, platform });
      }
    } else {
      for (const r of [...response.rankObservations, ...response.priceObservations]) {
        check(
          r.platform === platform && Date.parse(r.observedAt) <= Date.now(),
          "Wrong marketplace or future observation.",
        );
      }
      ranks.push(...response.rankObservations);
      prices.push(...response.priceObservations);
    }
    const total = ranks.length + prices.length + reports.length;
    check(
      total <= 5000 && (total > before || (cursor && !response.hasMore)),
      "Empty or oversized partner report.",
    );
    check(
      !next || (!seen.has(next) && (next !== cursor || total === before)),
      "Repeated page cursor.",
    );
    if (!response.hasMore) {
      const fields = [
        "platform",
        "date",
        "city",
        "sku",
        "campaign",
        "ad_group",
        "keyword",
        "spend",
        "total_sales",
        "direct_sales",
        "indirect_sales",
        "orders",
        "daily_budget",
        "clicks",
        "impressions",
      ] as const;
      return {
        cursor: next ?? cursor,
        total,
        pages: page,
        shelf: PartnerFeedSyncSchema.parse({ rankObservations: ranks, priceObservations: prices }),
        ads: reports.length
          ? Buffer.from(
              Papa.unparse({
                fields: [...fields],
                data: reports.map((row) => fields.map((f) => row[f] ?? "")),
              }),
            )
          : null,
      };
    }
    check(next, "Missing next page cursor.");
    if (cursor) seen.add(cursor);
    cursor = next;
  }
  throw new BadRequestException("Too many partner pages.");
}

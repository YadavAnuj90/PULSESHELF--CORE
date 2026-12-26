import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { z } from "zod";
import Papa from "papaparse";
import type { SkuMaster, QCommPlatform } from "../../database/database.types";
import { check } from "../tax/finance";
import { markets } from "./providers";
export const platforms = Object.values(markets);
export const platformSchema = z.enum(["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"]);
export const header =
  "listing,ean,pack,variant,title,pin,store,status,qty,eta,price,mrp,observed,po,units,cost,days";
const columns = header.split(",");
export type Line = {
  listing: string;
  ean: string;
  pack: string;
  variant: string;
  title: string;
  pin: string;
  store: string;
  status: string;
  qty?: number;
  eta?: number;
  price?: number;
  mrp?: number;
  observed: string;
  po: string;
  units: string;
  cost: string;
  days: string;
  sku?: string;
};
export type FeedRun = {
  id: string;
  actor: string;
  organizationId: string;
  createdAt: string;
  platform: QCommPlatform;
  source: string;
  payload: {
    status: "Success" | "Failed" | "Review" | "Mapped";
    message: string;
    lines: Line[];
    digest?: string;
    sourceKey?: string;
    cursor?: string;
    orders?: number;
    updates?: number;
    retryAt?: number;
    replay?: string;
    missing?: number;
    binding?: { listing: string; sku: string; pack: string; variant: string; ean: string };
  };
};
export const key = (p: string, l: Line) => JSON.stringify([p, l.listing, l.pin, l.store]);
export const norm = (s: string) => s.toUpperCase().replace(/\s+/g, "");
export function parseFeed(csv: string) {
  check(Buffer.byteLength(csv) <= 1500000, "Feed exceeds 1.5 MB");
  const { data, errors } = Papa.parse<string[]>(csv.replace(/^\uFEFF/, "").trim(), {
    skipEmptyLines: "greedy",
    delimiter: ",",
  });
  const fields = data.shift()?.map((x) => x.trim().toLowerCase()) || [];
  check(
    !errors.length &&
      fields.length === columns.length &&
      new Set(fields).size === columns.length &&
      columns.every((c) => fields.includes(c)) &&
      data.length &&
      data.length <= 500,
    "Use the exact feed headers and 1–500 data rows.",
  );
  return data.map((row, index): Line => {
    const msg = "Row " + (index + 2) + " · ";
    check(
      row.length === fields.length && row.every((v) => v.length <= 200 && !/[\x00-\x1f]/.test(v)),
      msg + "check field count or length",
    );
    const [
      listing,
      ean,
      pack,
      variant,
      title,
      pin,
      location,
      state,
      q,
      t,
      p,
      m,
      at,
      po,
      units,
      cost,
      days,
    ] = columns.map((c) => row[fields.indexOf(c)].trim());
    const store = location.toUpperCase(),
      status = state.toUpperCase();
    check(
      /^[\w.:-]{1,100}$/.test(listing) &&
        (!pin || /^[1-9]\d{5}$/.test(pin)) &&
        (!store || /^[\w.:-]{1,80}$/.test(store)),
      msg + "invalid listing, PIN or store",
    );
    if (ean)
      check(
        /^\d{13}$/.test(ean) &&
          ean.split("").reduce((n, v, i) => n + Number(v) * (i % 2 ? 3 : 1), 0) % 10 === 0,
        msg + "invalid EAN-13 checksum",
      );
    check(
      z.string().datetime({ offset: true }).safeParse(at).success && Date.parse(at) <= Date.now(),
      msg + "use a past ISO timestamp with offset",
    );
    check(
      ["", "UNKNOWN", "IN_STOCK", "LOW_STOCK", "OOS", "DELISTED", "NON_SERVICEABLE"].includes(
        status,
      ),
      msg + "unknown availability status",
    );
    check((!status || pin || store) && (status || po || p || m), msg + "missing data or location");
    check(
      (!q || /^\d{1,8}$/.test(q)) && (!t || (/^\d{1,4}$/.test(t) && +t <= 1440)),
      msg + "invalid stock or ETA",
    );
    check(
      !q ||
        (["OOS", "IN_STOCK", "LOW_STOCK"].includes(status) && (+q === 0) === (status === "OOS")),
      msg + "stock conflicts with availability",
    );
    const money = (v: string) => {
      if (!v) return;
      check(/^\d{1,8}(\.\d{1,2})?$/.test(v) && +v > 0, msg + "invalid INR amount");
      return Math.round(+v * 100);
    };
    const price = money(p),
      mrp = money(m);
    check(!mrp || !price || price <= mrp, msg + "price exceeds MRP");
    check(
      [po, units, cost, days].every(Boolean) || ![po, units, cost, days].some(Boolean),
      msg + "supply all four PO fields",
    );
    if (po) {
      check(
        /^\d{1,8}$/.test(units) && +units > 0 && /^\d{1,3}$/.test(days),
        msg + "invalid order terms",
      );
      money(cost);
    }
    return {
      listing,
      ean,
      pack,
      variant,
      title,
      pin,
      store,
      status: status || "UNKNOWN",
      qty: q ? +q : undefined,
      eta: t ? +t : undefined,
      price,
      mrp,
      observed: new Date(at).toISOString(),
      po,
      units,
      cost,
      days,
    };
  });
}
// Index once per batch. Exact boundaries keep 1 kg distinct from 11 kg.
export function identityIndex(skus: SkuMaster[], history: FeedRun[]) {
  const mappings = new Map<string, Set<SkuMaster>>(),
    barcodes = new Map<string, Set<SkuMaster>>();
  const bindings = new Map<string, NonNullable<FeedRun["payload"]["binding"]>>();
  const put = (map: Map<string, Set<SkuMaster>>, id: string, s: SkuMaster) => {
    const group = map.get(id) ?? new Set<SkuMaster>();
    group.add(s);
    map.set(id, group);
  };
  for (const s of skus) {
    if (s.ean13Barcode) put(barcodes, s.ean13Barcode, s);
    for (const m of s.platformMappings || []) put(mappings, m.platform + ":" + m.platformSkuId, s);
  }
  for (const r of history) {
    const b = r.payload.binding;
    if (b && !bindings.has(r.platform + ":" + b.listing))
      bindings.set(r.platform + ":" + b.listing, b);
  }
  const tokens = (v: string) =>
    v
      .toUpperCase()
      .replace(/(\d)\s+(?=[A-Z])/g, "$1")
      .split(/[^\p{L}\p{N}.]+/u)
      .filter(Boolean)
      .join(" ");
  return (l: Line, platform: QCommPlatform) => {
    const id = platform + ":" + l.listing,
      binding = bindings.get(id);
    const barcode = barcodes.get(l.ean),
      candidate = mappings.get(id) ?? barcode;
    if (candidate?.size !== 1) return;
    const [s] = candidate;
    if (l.ean && s.ean13Barcode && l.ean !== s.ean13Barcode) return;
    if (barcode && (barcode.size !== 1 || !barcode.has(s))) return;
    if (binding && binding.sku === s.id) {
      if (
        (binding.ean && l.ean && binding.ean !== l.ean) ||
        norm(binding.pack) !== norm(l.pack) ||
        norm(binding.variant) !== norm(l.variant)
      )
        return;
    } else if (
      [l.pack, l.variant].some(
        (v) => v && (!tokens(v) || !(" " + tokens(s.title) + " ").includes(" " + tokens(v) + " ")),
      )
    )
      return;
    return s;
  };
}
export const grant = z.object({
  url: z
    .string()
    .url()
    .refine((x) => {
      const u = new URL(x);
      return u.protocol === "https:" && !u.username && !u.password && !u.hash;
    }),
  token: z.string().min(1),
  kind: z.enum(["api", "partner", "supplier", "intelligence"]),
  minutes: z.number().int().min(5).max(1440).optional(),
  owner: z.string().optional(),
  fields: z.record(z.string(), z.string().min(1).max(80)).optional(),
  statuses: z
    .record(
      z.string(),
      z.enum(["OOS", "LOW_STOCK", "IN_STOCK", "UNKNOWN", "DELISTED", "NON_SERVICEABLE"]),
    )
    .optional(),
});
export function grants() {
  try {
    return z
      .record(z.string(), z.record(z.string(), grant))
      .parse(JSON.parse(process.env.MARKETPLACE_FEEDS_JSON || "{}"));
  } catch {
    throw new BadRequestException("Invalid server feed configuration");
  }
}
export class RateLimit extends ServiceUnavailableException {
  constructor(public retryAt: number) {
    super("Source rate limit reached. Retry after " + new Date(retryAt).toISOString());
  }
}
export async function fetchFeed(
  g: Pick<z.infer<typeof grant>, "url" | "token">,
  platform: QCommPlatform,
  cursor?: string,
) {
  const url = new URL(g.url);
  url.searchParams.set("platform", platform);
  if (cursor) url.searchParams.set("cursor", cursor);
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, {
        headers: { Authorization: "Bearer " + g.token, Accept: "application/json, text/csv" },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (r.status === 429) {
        const value = r.headers.get("retry-after") || "60";
        const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
        throw new RateLimit(Date.now() + Math.min(86400000, Math.max(1000, ms || 60000)));
      }
      if (r.status >= 500) throw Error();
      check(r.ok, "Source rejected the feed request. Check the grant.");
      const reader = r.body?.getReader();
      check(reader, "Empty feed response");
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 2000000) {
          await reader.cancel();
          throw new BadRequestException("Feed page too large");
        }
        chunks.push(Buffer.from(value));
      }
      const body = Buffer.concat(chunks).toString("utf8");
      return { body, csv: r.headers.get("content-type")?.includes("text/csv") === true };
    } catch (e) {
      if (e instanceof RateLimit || e instanceof BadRequestException) throw e;
      if (i === 2)
        throw new ServiceUnavailableException(
          "Source unavailable after three attempts. Previous readings retained.",
        );
      await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** i));
    }
  }
  throw new ServiceUnavailableException();
}

export async function pull(g: z.infer<typeof grant>, platform: QCommPlatform, cursor?: string) {
  const pages: Record<string, string | number | null>[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < 10; page++) {
    const result = await fetchFeed(g, platform, cursor);
    if (result.csv) {
      check(!page && result.body.trim(), "Expected a non-empty stock report");
      return { csv: result.body, cursor: undefined };
    }
    let json: unknown;
    try {
      json = JSON.parse(result.body);
    } catch {
      throw new BadRequestException("Malformed stock feed JSON");
    }
    const response = z
      .object({
        platform: platformSchema,
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).max(500),
        cursor: z.string().max(512).optional(),
        hasMore: z.boolean().optional(),
      })
      .safeParse(json);
    check(
      response.success && response.data.platform === platform,
      "Unexpected feed format or marketplace",
    );
    const { cursor: next } = response.data;
    const rows = response.data.rows.map((input) => {
      const mapped: Record<string, string | number | null> = Object.create(null);
      for (const [key, value] of Object.entries(input)) {
        const k = g.fields && Object.hasOwn(g.fields, key) ? g.fields[key] : key;
        check(
          columns.includes(k) && !Object.hasOwn(mapped, k),
          "Unexpected or duplicate source field",
        );
        mapped[k] =
          k === "status" && g.statuses && Object.hasOwn(g.statuses, String(value))
            ? g.statuses[String(value)]
            : value;
      }
      return mapped;
    });
    check(
      rows.every((row) => Object.keys(row).every((c) => columns.includes(c))),
      "Unexpected feed column",
    );
    check(rows.length || cursor, "Empty initial feed");
    check(
      next !== "" && (!rows.length || !cursor || next !== cursor),
      "Invalid incremental cursor",
    );

    pages.push(...rows);
    check(pages.length <= 500, "Limit each stock sync to 500 rows");
    check(!next || !seen.has(next), "Repeated page cursor");
    if (!response.data.hasMore) {
      // Preserve the source units until the existing importer parses the combined page.
      return {
        csv: pages.length
          ? Papa.unparse({
              fields: columns,
              data: pages.map((row) => columns.map((c) => row[c] ?? "")),
            })
          : "",
        cursor: next ?? cursor,
      };
    }
    check(next && next !== cursor && rows.length, "Missing next page");
    if (cursor) seen.add(cursor);
    cursor = next;
  }
  throw new BadRequestException("Too many stock feed pages");
}

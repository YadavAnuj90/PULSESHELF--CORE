import { safeFetch } from "../../common/utils/ssrf-guard.util";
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
  revisionId?: string;
};
export type FeedRun = {
  id: string;
  actor: string;
  organizationId: string;
  createdAt: string;
  platform: QCommPlatform;
  source: string;
  payload: {
    status: "Success" | "Failed" | "Review" | "Mapped" | "Corrected";
    correction?: { original: string; previous: string; revision: number; reason: string };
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
// Match equivalent quantities, preserving multipacks and variant boundaries.
export function identityTokens(v: string) {
  return v
    .normalize("NFKC")
    .toUpperCase()
    .replace(/(\d),(?=\d{3}(?:\D|$))/g, "$1")
    .replace(/(\d)\s*[X×*]\s*(?=\d)/g, "$1 X ")
    .replace(
      /(\d+(?:\.\d+)?)\s*(KILOGRAMS?|KG|GRAMS?|GM|G|MILLILIT(?:ER|RE)S?|ML|LIT(?:ER|RE)S?|LTR|L)\b/g,
      (_, n: string, u: string) => {
        const scale = u.startsWith("K") || u.startsWith("L") ? 1000 : 1;
        const value = Number(n) * scale;
        if (!Number.isSafeInteger(Math.round(value)) || value <= 0) return n + u;
        return Number(value.toFixed(6)) + (u.startsWith("L") || u.startsWith("M") ? "ML" : "G");
      },
    )
    .split(/[^\p{L}\p{N}.]+/u)
    .filter(Boolean)
    .join(" ");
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
  const tokens = identityTokens;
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
        tokens(binding.pack) !== tokens(l.pack) ||
        tokens(binding.variant) !== tokens(l.variant)
      )
        return;
    } else if (
      (l.pack && /\d+ X \d/.test(tokens(s.title)) && !/\d+ X \d/.test(tokens(l.pack))) ||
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
  token: z
    .string()
    .min(1)
    .max(16384)
    .regex(/^[^\r\n]+$/),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  provider: z.enum(["Seller API", "Licensed provider", "Partner"]).optional(),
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
export function credentialState(g: { expiresAt?: string } | undefined, now = Date.now()) {
  if (!g) return "Disconnected";
  if (!g.expiresAt) return "Expiry unknown";
  const left = Date.parse(g.expiresAt) - now;
  return !Number.isFinite(left) || left <= 0
    ? "Expired"
    : left <= 7 * 86400000
      ? "Renew soon"
      : "Active";
}
export class RateLimit extends ServiceUnavailableException {
  constructor(public retryAt: number) {
    super("Source rate limit reached. Retry after " + new Date(retryAt).toISOString());
  }
}
export async function fetchFeed(
  g: Pick<z.infer<typeof grant>, "url" | "token" | "expiresAt">,
  platform: QCommPlatform,
  cursor?: string,
) {
  const url = new URL(g.url);
  url.searchParams.set("platform", platform);
  if (cursor) url.searchParams.set("cursor", cursor);
  for (let i = 0; i < 3; i++) {
    try {
      check(
        credentialState(g) !== "Expired",
        "Feed access expired. Rotate the grant and sync again.",
      );
      const r = await safeFetch(url.href, {
        headers: { Authorization: "Bearer " + g.token, Accept: "application/json, text/csv" },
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

// Correction events supersede only one closed observation. The received file and
// original PO/stock events remain available for audit. Never depend on DB sort order.
export const readingKey = (platform: QCommPlatform, line: Line) =>
  JSON.stringify([key(platform, line), line.observed]);

export function revisions(runs: FeedRun[]) {
  const index = new Map<string, FeedRun>();
  for (const r of runs) {
    const correction = r.payload.correction;
    if (r.payload.status !== "Corrected" || !correction || r.payload.lines.length !== 1) continue;
    const k = readingKey(r.platform, r.payload.lines[0]);
    if ((index.get(k)?.payload.correction?.revision ?? 0) < correction.revision) index.set(k, r);
  }
  return index;
}
export function effectiveRuns(runs: FeedRun[]) {
  const changes = revisions(runs);
  if (!changes.size) return runs;
  return runs.map((r) => {
    if (r.payload.status !== "Success") return r;
    const lines = r.payload.lines.map((l) => {
      const edit = changes.get(readingKey(r.platform, l));
      if (
        !edit ||
        edit.organizationId !== r.organizationId ||
        edit.payload.correction?.original !== r.id
      )
        return l;
      return { ...edit.payload.lines[0], revisionId: edit.id };
    });
    return { ...r, payload: { ...r.payload, lines } };
  });
}
// Compare only identical observation instants. A newer snapshot cannot validate an older export.
export function compareSnapshot(platform: QCommPlatform, csv: string, history: FeedRun[]) {
  const incoming = parseFeed(csv);
  const stamp = (line: Line) => JSON.stringify([key(platform, line), line.observed]);
  const expected = new Set(incoming.map(stamp));
  check(
    expected.size === incoming.length,
    "Duplicate listing, PIN, store and timestamp in comparison.",
  );
  const index = new Map<string, { line: Line; run: string }>();
  const newest = new Map<string, string>();
  for (const run of effectiveRuns(history)) {
    if (run.platform !== platform || run.payload.status !== "Success") continue;
    for (const line of run.payload.lines) {
      const id = stamp(line);
      const k = key(platform, line);
      if ((newest.get(k) ?? "") < line.observed) newest.set(k, line.observed);
      if (expected.has(id) && !index.has(id)) index.set(id, { line, run: run.id });
    }
  }
  const rows = incoming.map((line) => {
    const entry = index.get(stamp(line));
    const fields = (
      ["ean", "pack", "variant", "qty", "status", "price", "mrp", "eta"] as const
    ).filter(
      (k) => line[k] != null && line[k] !== "" && !(k === "status" && line.status === "UNKNOWN"),
    );
    const different = entry
      ? fields.filter((k) =>
          k === "pack" || k === "variant"
            ? identityTokens(entry.line[k]) !== identityTokens(line[k])
            : entry.line[k] !== line[k],
        )
      : [];
    const outcome = !entry
      ? "Missing"
      : different.length
        ? "Mismatch"
        : line.status === "UNKNOWN" && line.price === undefined && line.mrp === undefined
          ? "Insufficient"
          : "Matched";
    return {
      listing: line.listing,
      pin: line.pin,
      store: line.store,
      observed: line.observed,
      outcome,
      different,
      run: entry?.run,
      version: entry?.line.revisionId ?? entry?.run,
      correctable:
        outcome === "Mismatch" &&
        !!entry?.line.sku &&
        (newest.get(key(platform, line)) ?? "") > line.observed &&
        !line.po &&
        different.every((k) => ["status", "qty", "eta", "price", "mrp"].includes(k)),
      changes: different.map((field) => ({
        field,
        before: entry?.line[field],
        after: line[field],
      })),
    };
  });
  return {
    platform,
    rows,
    matched: rows.filter((r) => r.outcome === "Matched").length,
    checked: rows.length,
  };
}

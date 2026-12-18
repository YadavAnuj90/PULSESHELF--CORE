import { z } from "zod";
import Papa from "papaparse";
import { randomUUID } from "node:crypto";
import { check, norm } from "../tax/finance";
import { paisa, safe } from "../../common/finance";

const text = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^|\x00-\x1f]+$/);
const tag = text.transform(norm);
const count = z
  .string()
  .regex(/^\d{1,9}$/)
  .transform(Number);
const pos = count.refine((v) => v > 0);
const money = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,2})?$/)
  .transform(paisa);
const dec = z
  .string()
  .regex(/^\d{1,7}(\.\d{1,3})?$/)
  .transform(Number);
const optional = <T extends z.ZodTypeAny>(s: T) => s.or(z.literal("").transform(() => null));
const at = z
  .string()
  .datetime({ offset: true })
  .refine((s) => Date.parse(s) <= Date.now(), "Future observation")
  .transform((x) => new Date(x).toISOString());
const platform = z.enum(["Blinkit", "Zepto", "Instamart", "Minutes", "BigBasket"]);
const place = {
  at,
  platform,
  city: tag,
  pin: z.string().regex(/^[1-9]\d{5}$/),
  store: tag,
  sku: tag,
};
const shelf = z
  .object({
    ...place,
    owner: z.enum(["own", "rival"]),
    brand: tag,
    product: tag,
    category: tag,
    stock: optional(count),
    rate: optional(dec),
    price: optional(money),
    mrp: optional(money),
    pack: optional(dec.refine((x) => x > 0)),
    unit: z.enum(["g", "ml", "each", ""]),
    title: z.string().trim().max(240),
    images: optional(count),
    description: z.enum(["yes", "no", ""]),
    rating: optional(dec.refine((x) => x <= 5)),
    reviews: optional(count),
  })
  .strict();
const search = z
  .object({
    ...place,
    keyword: tag,
    product: tag,
    channel: z.enum(["organic", "sponsored"]),
    rank: pos,
    depth: pos,
  })
  .strict();
const ads = z
  .object({
    ...place,
    campaign: tag,
    keyword: tag,
    budget: money,
    spend: money,
    impressions: count,
    clicks: count,
    orders: count,
    paid: money,
    organic: money,
    cost: money,
  })
  .strict();
const geo = z
  .object({
    at,
    platform,
    city: tag,
    pin: place.pin,
    store: tag,
    latitude: dec.refine((x) => x >= 6 && x <= 38),
    longitude: dec.refine((x) => x >= 68 && x <= 98),
  })
  .strict();
const promotion = z
  .object({
    ...place,
    product: tag,
    offer: text,
    ends: z
      .string()
      .datetime({ offset: true })
      .transform((x) => new Date(x).toISOString()),
  })
  .strict();
const economics = z.object({ ...place, netPerUnit: money, costPerUnit: money }).strict();
const lift = z
  .object({
    ...place,
    campaign: tag,
    study: tag,
    exposed: pos,
    holdout: pos,
    exposedSales: money,
    holdoutSales: money,
  })
  .strict();
const seller=z.object({...place,product:tag,seller:tag,event:z.enum(["approved","revoked","observed"]),reference:text}).strict();
const schemas = { seller,shelf, search, ads, geo, promotion, economics, lift };
export const formats = {
  seller:seller.keyof().options.join(","),
  geo: geo.keyof().options.join(","),
  promotion: promotion.keyof().options.join(","),
  economics: economics.keyof().options.join(","),
  lift: lift.keyof().options.join(","),
  shelf: shelf.keyof().options.join(","),
  search: search.keyof().options.join(","),
  ads: ads.keyof().options.join(","),
};
export const feed = z
  .object({
    kind: z.enum(["seller","shelf", "search", "ads", "geo", "promotion", "economics", "lift"]),
    csv: z.string().max(300000).min(1),
  })
  .strict();
export const requestAction = z
  .object({
    kind: z.literal("request"),
    target: text,
    action: z.enum(["PAUSE", "RESUME"]),
    reason: text,
  })
  .strict();
export const receipt = z
  .object({
    kind: z.literal("receipt"),
    request: text,
    ref: text,
    at,
    state: z.enum(["PAUSED", "ACTIVE", "FAILED"]),
  })
  .strict();
export const saving = z
  .object({
    kind: z.literal("saving"),
    request: text,
    ref: text,
    at,
    from: at,
    to: at,
    baseline: money,
    actual: money,
  })
  .strict();
type Shelf = z.infer<typeof shelf>;
type Search = z.infer<typeof search>;
type Ad = z.infer<typeof ads>;
type Command = z.infer<typeof requestAction> | z.infer<typeof receipt> | z.infer<typeof saving>;
type Payload =
  | ({kind:"seller"} & z.infer<typeof seller>)
  | ({ kind: "shelf" } & Shelf)
  | ({ kind: "search" } & Search)
  | ({ kind: "ads" } & Ad)
  | {
      [K in "geo" | "promotion" | "economics" | "lift"]: { kind: K } & z.infer<(typeof schemas)[K]>;
    }["geo" | "promotion" | "economics" | "lift"]
  | Command;
export type MarketEvent = {
  id: string;
  organizationId: string;
  actor: string;
  authorId: string;
  sequence: number;
  createdAt: string;
  payload: {
    source: string;
    licenseRef?: string;
    reliability: "Provider signed" | "Workspace declared";
    record: Payload;
  };
};
type Row = Payload & {
  id: string;
  source: string;
  reliability: string;
  actor: string;
  createdAt: string;
};
type Of<K extends Payload["kind"]> = Extract<Row, { kind: K }>;
export const rows = (events: MarketEvent[]) =>
  events.map(
    (e) =>
      ({
        ...e.payload.record,
        id: e.id,
        source: e.payload.source,
        reliability: e.payload.reliability,
        actor: e.actor,
        createdAt: e.createdAt,
      }) as Row,
  );
const only = <K extends Payload["kind"]>(all: Row[], kind: K) =>
  all.filter((x): x is Of<K> => x.kind === kind);
const key = (...s: (string | number)[]) => s.join("|");
const location = (x: Pick<Shelf, "platform" | "store" | "pin">) => key(x.platform, x.store, x.pin);
const group = (x: Pick<Shelf, "platform" | "store" | "pin" | "sku">) => key(location(x), x.sku);
const product = (x: Shelf | Search) => key(x.platform, x.product);
const skuKey = (x: Shelf) => key(location(x), x.product);
const campaign = (x: Ad) => key(x.platform, x.campaign);
const day = (s: string) => new Date(Date.parse(s) + 19800000).toISOString().slice(0, 10);
const sum = (a: number[]) => a.reduce((s, x) => safe(s + x), 0);
const round = (n: number) => Math.round(n * 100) / 100;
const hour = 3600000;
export const ttl = 24 * hour;
function parse(data: z.infer<typeof feed>): Payload[] {
  const { kind, csv } = data;
  const parsed = Papa.parse<Record<string, string>>(csv.trim(), {
    header: true,
    skipEmptyLines: "greedy",
  });
  check(
    !parsed.errors.length &&
      parsed.meta.fields?.join(",") === formats[kind] &&
      parsed.data.length > 0 &&
      parsed.data.length <= 500,
    "Use the exact CSV template with 1–500 complete rows",
  );
  return parsed.data.map((raw, i) => {
    const result = schemas[kind].safeParse(raw);
    if (!result.success)
      check(false, "Row " + (i + 2) + " · check " + result.error.issues[0].path.join("."));
    return { kind, ...result.data } as Payload;
  });
}
function validateObservation(x: Extract<Payload, { store: string }>, kind: string, prior: Row[]) {
  const scope = prior.filter((p) => "store" in p && location(p) === location(x));
  check(
    !scope.some((p) => "city" in p && p.city !== x.city),
    "Conflicting city for this PIN and store",
  );
  if(x.kind==="seller"){
   check(only(scope,"shelf").some(p=>p.owner==="own"&&p.sku===x.sku&&p.product===x.product&&p.at<=x.at),"Map your product on shelf before recording its seller");
   check(!only(scope,"seller").some(p=>p.product===x.product&&p.seller===x.seller&&p.at===x.at&&(p.event==="observed")===(x.event==="observed")),"Duplicate or conflicting seller record");
   return;
  }
  if (x.kind === "geo") {
    check(!only(scope, "geo").some((p) => p.at === x.at), "Duplicate store coordinates");
    return;
  }
  if (x.kind === "promotion" || x.kind === "economics") {
    check(
      only(scope, "shelf").some(
        (p) =>
          p.sku === x.sku &&
          p.at <= x.at &&
          (x.kind === "promotion" ? p.product === x.product : p.owner === "own"),
      ),
      "Map this listing in shelf first",
    );
    if (x.kind === "promotion") {
      check(
        x.ends > x.at &&
          !only(scope, "promotion").some(
            (p) => p.product === x.product && p.offer === x.offer && p.at === x.at,
          ),
        "Invalid promotion dates or duplicate offer",
      );
    } else
      check(
        !only(scope, "economics").some((p) => p.sku === x.sku && p.at === x.at),
        "Duplicate unit economics",
      );
    return;
  }
  if (x.kind === "lift") {
    check(
      only(scope, "ads").some(
        (p) =>
          p.sku === x.sku && p.campaign === x.campaign && day(p.at) === day(x.at) && p.at <= x.at,
      ),
      "Import the matching daily campaign first",
    );
    check(
      !only(scope, "lift").some(
        (p) => p.sku === x.sku && p.campaign === x.campaign && day(p.at) === day(x.at),
      ),
      "One experiment per store, campaign, SKU and IST day",
    );
    return;
  }
  if ("owner" in x) {
    check(
      x.price != null || x.stock != null || x.rating != null || !!x.title,
      "Supply an observed metric",
    );
    check(
      (x.pack == null) === !x.unit &&
        (!x.mrp || x.price == null || x.price <= x.mrp) &&
        x.mrp !== 0,
      "Check pack unit, price and MRP",
    );
    const history = only(prior, "shelf");
    check(
      !history.some((p) => skuKey(p) === skuKey(x) && p.at === x.at),
      "Duplicate product observation",
    );
    check(
      !history.some(
        (p) =>
          product(p) === product(x) &&
          (p.owner !== x.owner || p.sku !== x.sku || p.brand !== x.brand),
      ),
      "Product mapping conflict",
    );
    check(
      !history.some(
        (p) =>
          group(p) === group(x) &&
          p.owner === "own" &&
          x.owner === "own" &&
          p.product !== x.product,
      ),
      "One own product per store and SKU",
    );
  } else if ("rank" in x) {
    check(x.rank <= x.depth, "Rank exceeds observed depth");
    check(
      only(prior, "shelf").some(
        (p) => group(p) === group(x) && product(p) === product(x) && p.at <= x.at,
      ),
      "Map the product in shelf first",
    );
    const snap = only(scope, "search").filter(
      (p) => p.keyword === x.keyword && p.at === x.at && p.channel === x.channel,
    );
    check(
      !snap.some((p) => p.rank === x.rank || p.product === x.product || p.depth !== x.depth),
      "Conflicting search snapshot",
    );
  } else if ("campaign" in x) {
    check(x.clicks <= x.impressions, "Clicks exceed impressions");
    const same = only(prior, "ads").filter(
      (p) => campaign(p) === campaign(x) && day(p.at) === day(x.at),
    );
    check(
      !same.some(
        (p) => p.budget !== x.budget || (group(p) === group(x) && p.keyword === x.keyword),
      ),
      "Conflicting daily budget or duplicate campaign slice",
    );
  }
}
function validateCommand(x: Command, all: Row[], signed: boolean) {
  const requests = only(all, "request"),
    receipts = only(all, "receipt"),
    savings = only(all, "saving");
  if (x.kind === "request") {
    const target = only(all, "ads").find((a) => a.id === x.target);
    check(target, "Unknown campaign");
    check(
      !only(all, "ads").some((a) => campaign(a) === campaign(target) && a.at > target.at),
      "Use the latest campaign report",
    );
    if (x.action === "PAUSE")
      check(
        Date.now() - Date.parse(target.at) <= ttl,
        "Refresh campaign data before requesting a pause",
      );
    const previous = requests.filter((r) =>
      only(all, "ads").some((a) => a.id === r.target && campaign(a) === campaign(target)),
    );
    check(
      !previous.some((r) => !receipts.some((v) => v.request === r.id)),
      "Campaign already has an outstanding request",
    );
    const last = receipts
      .filter((v) => v.state !== "FAILED" && previous.some((r) => r.id === v.request))
      .at(-1);
    check(
      x.action === "PAUSE" ? last?.state !== "PAUSED" : last?.state === "PAUSED",
      "Check the last confirmed campaign state",
    );
    return;
  }
  const req = requests.find((r) => r.id === x.request);
  check(signed && req && x.at >= req.createdAt, "Unknown request or invalid event time");
  check(![...receipts, ...savings].some((p) => p.ref === x.ref), "Duplicate provider reference");
  if (x.kind === "receipt") {
    check(!receipts.some((p) => p.request === x.request), "Request already resolved");
    if (x.state === "ACTIVE") {
      const ad = only(all, "ads").find((a) => a.id === req.target)!;
      const related = requests.filter((r) =>
        only(all, "ads").some((a) => a.id === r.target && campaign(a) === campaign(ad)),
      );
      check(
        !savings.some((s) => related.some((r) => r.id === s.request) && s.to > x.at),
        "Resume overlaps reported savings",
      );
    }
    check(
      x.state === "FAILED" || x.state === (req.action === "PAUSE" ? "PAUSED" : "ACTIVE"),
      "Confirmation does not match action",
    );
  } else {
    const proof = receipts.find((r) => r.request === req.id && r.state === "PAUSED");
    check(
      proof && x.from >= proof.at && x.from < x.to && x.to <= x.at && x.baseline >= x.actual,
      "Check confirmed pause window and amounts",
    );
    const ads = only(all, "ads"),
      ad = ads.find((a) => a.id === req.target)!;
    const related = requests.filter((r) =>
      ads.some((a) => a.id === r.target && campaign(a) === campaign(ad)),
    );
    check(
      !related.some(
        (r) =>
          r.action === "RESUME" &&
          r.createdAt >= proof.at &&
          r.createdAt < x.to &&
          !receipts.some((v) => v.request === r.id),
      ),
      "Await resume confirmation before reporting savings",
    );
    check(
      !receipts.some(
        (v) =>
          v.state === "ACTIVE" &&
          v.at >= proof.at &&
          v.at < x.to &&
          related.some((r) => r.id === v.request),
      ),
      "Savings after resume",
    );
    check(
      !savings.some(
        (v) => related.some((r) => r.id === v.request) && v.from < x.to && x.from < v.to,
      ),
      "Savings overlap",
    );
  }
}
export function append(
  events: MarketEvent[],
  data: z.infer<typeof feed> | Command,
  ctx: {
    organizationId: string;
    actor: string;
    authorId: string;
    source: string;
    signed: boolean;
    licenseRef?: string;
  },
) {
  const prior = rows(events);
  const inputs = "csv" in data ? parse(data) : [data];
  const added: MarketEvent[] = [];
  for (const record of inputs) {
    if ("store" in record) validateObservation(record, record.kind, prior);
    else validateCommand(record, prior, ctx.signed);
    const e: MarketEvent = {
      organizationId: ctx.organizationId,
      id: randomUUID(),
      actor: ctx.actor,
      authorId: ctx.authorId,
      createdAt: new Date().toISOString(),
      sequence: prior.length + 1,
      payload: {
        record,
        source: ctx.source,
        ...(ctx.signed && ctx.licenseRef ? { licenseRef: ctx.licenseRef } : {}),
        reliability: ctx.signed ? "Provider signed" : "Workspace declared",
      },
    };
    added.push(e);
    prior.push(...rows([e]));
  }
  return added;
}
function buckets<T>(items: T[], fn: (x: T) => string) {
  const map = new Map<string, T[]>();
  for (const x of items) {
    const k = fn(x),
      list = map.get(k) ?? [];
    list.push(x);
    map.set(k, list);
  }
  return [...map.values()];
}
const chronological = (a: { at: string }, b: { at: string }) => a.at.localeCompare(b.at);
function discount(x: Shelf) {
  return x.price != null && x.mrp ? round(100 * (1 - x.price / x.mrp)) : null;
}
export function actions(all: Row[]) {
  const ads = only(all, "ads"),
    receipts = only(all, "receipt"),
    savings = only(all, "saving");
  return only(all, "request").map((r) => {
    const a = ads.find((x) => x.id === r.target)!,
      proof = receipts.find((x) => x.request === r.id),
      evidence = savings.filter((x) => x.request === r.id);
    return {
      ...r,
      platform: a.platform,
      campaign: a.campaign,
      proof,
      state: proof?.state ?? "PENDING",
      evidence,
      saved: evidence.length ? sum(evidence.map((x) => x.baseline - x.actual)) : null,
    };
  });
}
export function report(events: MarketEvent[], now = Date.now()) {
  const all = rows(events),
    shelves = only(all, "shelf").sort(chronological),
    adRows = only(all, "ads").sort(chronological),
    searches = only(all, "search").sort(chronological);
  const audit = actions(all);
  const alerts: { type: string; label: string; ids: string[] }[] = [];
  const alert = (type: string, label: string, ...ids: string[]) =>
    alerts.push({ type, label, ids });
  const sellers=buckets(only(all,"seller"),s=>key(group(s),s.product,s.seller)).flatMap(list=>{
   list.sort(chronological);
   const last=list.filter(x=>x.event==="observed").at(-1);
   if(!last)return [];
   const rule=list.filter(x=>x.event!=="observed"&&x.at<=last.at).at(-1);
   const fresh=now-Date.parse(last.at)<=ttl;
   const status=rule?.event==="approved"?"Approved":rule?.event==="revoked"?"Revoked":"Unverified";
   if(fresh&&status!=="Approved")alert("Check seller",last.platform+" · "+last.pin+" · "+last.product+" · "+last.seller+" · "+status,last.id,...(rule?[rule.id]:[]));
   return [{...last,status,fresh,rule:rule?.reference,ids:list.map(x=>x.id)}];
  });
  const products = buckets(shelves, skuKey).map((list) => {
    const x = list.at(-1)!,
      prev = list.at(-2),
      age = now - Date.parse(x.at);
    const measured = list.filter((p) => p.stock != null),
      latest = measured.at(-1);
    let known = 0,
      out = 0,
      current = 0,
      lost = 0,
      measuredLoss = 0;
    for (let i = 0; i < measured.length; i++) {
      const p = measured[i],
        start = Date.parse(p.at),
        next = measured[i + 1] ? Date.parse(measured[i + 1].at) : now;
      const dt = Math.min(next - start, ttl);
      known += dt;
      if (!p.stock) {
        out += dt;
        current += dt;
        if (p.rate != null && p.price != null) {
          measuredLoss += dt;
          lost += (p.rate * p.price * dt) / (24 * hour);
        }
      } else current = 0;
      if (next - start > ttl) current = 0;
    }
    const valid = latest && now - Date.parse(latest.at) <= ttl ? latest : null;
    const stock = valid?.stock ?? null,
      rate = valid?.rate ?? null;
    const label = x.platform + " · " + x.city + " / " + x.pin + " · " + x.brand + " " + x.product;
    const suggested =
      stock != null && rate != null ? Math.max(0, Math.ceil(4 * rate) - stock) : null;
    if (x.owner === "own" && suggested && valid)
      alert(
        stock === 0 ? "Stockout" : "Replenish",
        label + " · " + suggested + " units for four days",
        valid.id,
      );
    if (age <= ttl && prev) {
      if (x.price !== null && prev.price !== null && x.price !== prev.price)
        alert("Price change", label, prev.id, x.id);
      if (x.title !== prev.title || x.description !== prev.description || x.images !== prev.images)
        alert("Content change", label, prev.id, x.id);
      if (x.rating != null && prev.rating != null && x.rating < prev.rating)
        alert("Rating decline", label, prev.id, x.id);
    }
    if (age <= ttl && !prev && shelves.some((p) => location(p) === location(x) && p.at < x.at))
      alert("Newly observed product", label, x.id);
    const complete =
      x.images == null || x.description === ""
        ? null
        : round(
            (Number(!!x.title) +
              Number(x.images > 0) +
              Number(x.description === "yes") +
              Number(x.price !== null) +
              Number(x.pack !== null)) *
              20,
          );
    return {
      ...x,
      discount: discount(x),
      unitPrice: x.pack && x.price != null ? round(x.price / x.pack) : null,
      complete,
      first: list[0].at,
      ageHours: round(age / hour),
      fresh: age <= ttl,
      stock,
      stockId: valid?.id,
      rate,
      suggested,
      availability: known ? round(((known - out) * 100) / known) : null,
      hours: round(known / hour),
      outHours: round(out / hour),
      currentHours: stock === 0 ? round(current / hour) : null,
      loss: measuredLoss ? safe(Math.round(lost)) : null,
      lossHours: round(measuredLoss / hour),
      ratingDelta: x.rating != null && prev?.rating != null ? round(x.rating - prev.rating) : null,
      reviewDelta: x.reviews != null && prev?.reviews != null ? x.reviews - prev.reviews : null,
      history: list,
    };
  });
  const fresh = products.filter((x) => x.fresh);
  const comparisons = buckets(fresh, group).flatMap((list) => {
    const own = list.find((x) => x.owner === "own");
    return list
      .filter((x) => x.owner === "rival")
      .map((r) => {
        const unitDelta =
          own && own.unit === r.unit && own.pack && r.pack && own.price != null && r.price
            ? round(100 * ((own.price * r.pack) / (r.price * own.pack) - 1))
            : null;
        const label =
          r.platform + " · " + r.city + " / " + r.pin + " · " + r.sku + " vs " + r.product;
        if (own) {
          if (unitDelta != null && unitDelta > 0)
            alert("Price review", label + " · " + unitDelta + "% premium", own.id, r.id);
          if (own.stock && r.stock === 0) alert("Rival stockout", label, own.stockId!, r.stockId!);
          if (own.stock === 0 && r.stock)
            alert("Availability gap", label, own.stockId!, r.stockId!);
        } else alert("Check assortment", label + " · own listing unobserved", r.id);
        return {
          label,
          own: own?.id,
          rival: r.id,
          unitDelta,
          ownStock: own?.stock ?? null,
          rivalStock: r.stock,
        };
      });
  });
  const geography = buckets(fresh, (x) => key(x.platform, x.city, x.pin)).map((list) => {
    const x = list[0],
      own = list.filter((p) => p.owner === "own"),
      observed = own.filter((p) => p.stock != null),
      out = observed.filter((p) => p.stock === 0);
    const rival = list.filter((p) => p.owner === "rival");
    if (
      !own.length &&
      rival.length &&
      fresh.some(
        (p) => p.owner === "own" && p.platform !== x.platform && rival.some((r) => p.sku === r.sku),
      )
    )
      alert(
        "Explore marketplace",
        x.city + " · " + x.platform + " · own coverage unknown",
        ...rival.map((r) => r.id),
      );
    const demand = out.filter((p) => p.rate != null);
    if (demand.some((x) => x.rate! > 0))
      alert(
        "Underserved city",
        x.city +
          " · " +
          x.platform +
          " · " +
          round(demand.reduce((s, v) => s + v.rate!, 0)) +
          " daily units at risk",
        ...demand.map((p) => p.stockId!),
      );
    return {
      platform: x.platform,
      city: x.city,
      pin: x.pin,
      stores: new Set(list.map((x) => x.store)).size,
      own: new Set(own.map((x) => x.product)).size,
      rivals: new Set(rival.map((x) => x.product)).size,
      available: observed.length ? round(100 * (1 - out.length / observed.length)) : null,
      samples: observed.length,
      ids: [...new Set(list.flatMap((x) => (x.stockId ? [x.id, x.stockId] : [x.id])))],
    };
  });
  const owned = new Set(shelves.filter((p) => p.owner === "own").map(product));
  const visibility = buckets(searches, (x) => key(location(x), x.at, x.keyword, x.channel)).map(
    (list) => {
      const x = list[0],
        own = list.filter((p) => owned.has(product(p)));
      return {
        at: x.at,
        platform: x.platform,
        store: x.store,
        pin: x.pin,
        keyword: x.keyword,
        channel: x.channel,
        share: round((100 * own.length) / x.depth),
        observed: list.length,
        depth: x.depth,
        best: own.length ? Math.min(...own.map((x) => x.rank)) : null,
        list,
      };
    },
  );
  const categories = buckets(fresh, (x) => key(x.platform, x.category)).map((list) => ({
    platform: list[0].platform,
    category: list[0].category,
    share: round((100 * list.filter((x) => x.owner === "own").length) / list.length),
    ids: list.map((x) => x.id),
  }));
  const ownStock = new Map(products.filter((p) => p.owner === "own").map((p) => [group(p), p]));
  const campaigns = buckets(adRows, (x) => key(campaign(x), day(x.at))).map((list) => {
    const x = list.at(-1)!,
      spend = sum(list.map((a) => a.spend)),
      paid = sum(list.map((a) => a.paid)),
      organic = sum(list.map((a) => a.organic)),
      cost = sum(list.map((a) => a.cost));
    const current = audit.filter((r) => r.campaign === x.campaign && r.platform === x.platform);
    const status = current.filter((r) => r.state !== "FAILED").at(-1)?.state ?? "UNKNOWN";
    const keywords = list.map((a) => {
      const own = ownStock.get(group(a));
      const stock = own?.stock ?? null;
      const profit = safe(a.paid - a.spend - a.cost);
      return {
        ...a,
        profit,
        stock,
        stockId: own?.stockId,
        roas: a.spend ? round(a.paid / a.spend) : null,
        ctr: a.impressions ? round((100 * a.clicks) / a.impressions) : null,
        warning:
          a.spend && a.orders === 0
            ? "Spend without orders"
            : profit < 0
              ? "Negative contribution"
              : null,
      };
    });
    const flagged = keywords.filter((k) => k.warning);
    const recommendation =
      now - Date.parse(x.at) > ttl
        ? "Refresh campaign report"
        : keywords.some((a) => a.stock === 0)
          ? "Review stockout"
          : keywords.some((a) => a.stock == null)
            ? "Check availability"
            : paid < spend + cost
              ? "Review negative contribution"
              : status === "PAUSED"
                ? "Review resume"
                : "Monitor";
    return {
      flaggedSpend: sum(flagged.map((k) => k.spend)),
      headroom: Math.max(0, x.budget - spend),
      marginPct: paid ? round(((paid - spend - cost) * 100) / paid) : null,
      day: day(x.at),
      campaign: x.campaign,
      platform: x.platform,
      target: x.id,
      spend,
      paid,
      organic,
      profit: safe(paid - spend - cost),
      budget: x.budget,
      pacing: x.budget ? round((100 * spend) / x.budget) : null,
      status,
      recommendation,
      keywords,
      latest: !adRows.some((a) => campaign(a) === campaign(x) && a.at > x.at),
    };
  });
  // All joins stay inside one workspace, platform, PIN and store.
  const coordinates = new Map(
    only(all, "geo")
      .sort(chronological)
      .map((r) => [location(r), r]),
  );
  const costs = new Map(
    only(all, "economics")
      .sort(chronological)
      .map((r) => [group(r), r]),
  );
  const coverage = buckets(products, location).map((list) => {
    const { platform, city, pin, store } = list[0],
      point = coordinates.get(location(list[0]));
    const known = list.filter((p) => p.stock != null);
    return {
      platform,
      city,
      pin,
      store,
      latitude: point?.latitude ?? null,
      longitude: point?.longitude ?? null,
      observed: list.length,
      known: known.length,
      inStock: known.filter((p) => p.stock! > 0).length,
      own: known.filter((p) => p.owner === "own").length,
      stale: list.filter((p) => !p.fresh).length,
      ids: [
        ...new Set([
          ...list.flatMap((p) => [p.id, ...(p.stockId ? [p.stockId] : [])]),
          ...(point ? [point.id] : []),
        ]),
      ],
    };
  });
  const health = buckets(
    all.filter((r): r is Extract<Row, { store: string }> => "store" in r),
    (r) => key(r.source, r.reliability, r.platform, r.kind),
  ).map((list) => {
    const last = list.sort(chronological).at(-1)!;
    return {
      source: last.source,
      reliability: last.reliability,
      platform: last.platform,
      kind: last.kind,
      count: list.length,
      at: last.at,
      age: round((now - Date.parse(last.at)) / hour),
      fresh: now - Date.parse(last.at) <= ttl,
      ids: [last.id],
    };
  });
  const offers = only(all, "promotion")
    .sort(chronological)
    .reverse()
    .map((x) => ({ ...x, active: Date.parse(x.ends) > now, fresh: now - Date.parse(x.at) <= ttl }));
  const benchmarks = buckets(fresh, (x) => key(x.platform, x.city, x.category)).map((list) => {
    const stats = (owner: Shelf["owner"]) => {
      const side = list.filter((p) => p.owner === owner),
        known = side.filter((p) => p.stock != null);
      const discounts = side.flatMap((p) => (p.discount == null ? [] : [p.discount]));
      return {
        items: new Set(side.map((p) => p.product)).size,
        known: known.length,
        available: known.length
          ? round((known.filter((p) => p.stock! > 0).length * 100) / known.length)
          : null,
        discount: discounts.length
          ? round(discounts.reduce((s, x) => s + x, 0) / discounts.length)
          : null,
      };
    };
    const { city, platform, category } = list[0];
    return {
      city,
      platform,
      category,
      own: stats("own"),
      rival: stats("rival"),
      ids: [...new Set(list.flatMap((p) => [p.id, p.stockId ?? p.id]))],
    };
  });
  const ownMarkets = new Set(
    fresh.filter((p) => p.owner === "own").map((p) => key(p.platform, p.sku)),
  );
  const ownCities = new Set(
    fresh.filter((p) => p.owner === "own").map((p) => key(p.platform, p.city, p.sku)),
  );
  const growth = buckets(fresh, group)
    .map((list) => {
      const { platform, city, store, pin, sku } = list[0],
        own = list.find((p) => p.owner === "own");
      const rivals = list.filter((p) => p.owner === "rival" && p.stock! > 0);
      const cost = costs.get(group(list[0]));
      const margin =
        cost && now - Date.parse(cost.at) <= 30 * ttl ? cost.netPerUnit - cost.costPerUnit : null;
      const daily = new Map<string, Of<"shelf">>();
      for (const row of own?.history ?? []) {
        if (row.rate != null && day(row.at) >= day(new Date(now - 6 * ttl).toISOString()))
          daily.set(day(row.at), row);
      }
      const samples = [...daily.values()];
      const demand =
        samples.length >= 3 && now - Date.parse(samples.at(-1)!.at) <= ttl
          ? round((7 * samples.reduce((n, r) => n + r.rate!, 0)) / samples.length)
          : null;
      const units =
        demand != null && own?.stock != null ? Math.max(0, Math.ceil(demand) - own.stock) : null;
      const contribution = units != null && margin != null ? safe(units * margin) : null;
      const action = !own
        ? !rivals.length
          ? "Check rival availability"
          : !ownMarkets.has(key(platform, sku))
            ? "Investigate marketplace"
            : !ownCities.has(key(platform, city, sku))
              ? "Investigate city"
              : "Check assortment"
        : own.stock == null
          ? "Refresh inventory"
          : margin != null && margin <= 0
            ? "Review unit economics"
            : units == null
              ? "Collect demand history"
              : !units
                ? "Covered"
                : margin == null
                  ? "Check unit costs"
                  : own.stock === 0
                    ? "Restore availability"
                    : "Review replenishment";
      return {
        platform,
        city,
        store,
        pin,
        sku,
        action,
        rivals: rivals.length,
        stock: own?.stock ?? null,
        days: samples.length,
        demand,
        units,
        margin,
        contribution,
        ids: [
          ...new Set([
            ...list.flatMap((p) => [p.id, p.stockId ?? p.id]),
            ...samples.map((r) => r.id),
            ...(cost ? [cost.id] : []),
          ]),
        ],
      };
    })
    .sort((a, b) => (b.contribution ?? 0) - (a.contribution ?? 0));
  const slices = buckets(adRows, (r) => key(group(r), r.campaign, day(r.at)));
  const spending = new Map(
    slices.map((list) => [key(group(list[0]), list[0].campaign, day(list[0].at)), list]),
  );
  const studies = only(all, "lift").map((x) => {
    const ads = spending.get(key(group(x), x.campaign, day(x.at))) ?? [];
    const spend = sum(ads.map((a) => a.spend));
    // Holdout sales normalized to exposed audience, rounded once to a paisa.
    const n = BigInt(x.holdout);
    const baseline = safe(Number((BigInt(x.holdoutSales) * BigInt(x.exposed) + n / 2n) / n));
    const incremental = safe(x.exposedSales - baseline);
    return {
      ...x,
      baseline,
      incremental,
      spend,
      iroas: spend ? round(incremental / spend) : null,
      ids: [x.id, ...ads.map((a) => a.id)],
    };
  });
  return {
    coverage,
    health,
    offers,
    benchmarks,
    growth,
    studies,
    revision: events.length,
    asOf: new Date(now).toISOString(),
    formats,
    sellers,products,
    geography,
    comparisons,
    alerts,
    visibility,
    categories,
    campaigns,
    audit,
    events,
  };
}

export function confirmed(events: MarketEvent[]) {
  const all = rows(events);
  const audit = actions(all).filter((x) => x.proof && x.state !== "FAILED");
  const received = only(all, "saving"),
    date = day(new Date().toISOString());
  const savings = (prefix: string) =>
    sum(received.filter((x) => day(x.at).startsWith(prefix)).map((x) => x.baseline - x.actual)) /
    100;
  return {
    paused: buckets(audit, (x) => key(x.platform, x.campaign)).filter(
      (g) => g.at(-1)?.state === "PAUSED",
    ).length,
    daily: savings(date),
    monthly: savings(date.slice(0, 7)),
    total: savings(""),
  };
}

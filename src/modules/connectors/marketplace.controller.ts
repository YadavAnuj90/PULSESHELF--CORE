import { CollectionService } from "./collection.service";
import { controls } from "./coverage";
import {
  ForbiddenException,
  Controller,
  Get,
  Post,
  Body,
  UseGuards,
  HttpException,
  ServiceUnavailableException,
  Logger,
} from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import Papa from "papaparse";
import { ApiAuthSecurity, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { sha256Hex } from "../../common/utils/crypto.util";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { DatabaseService } from "../../database/database.service";
import type { User, QCommPlatform } from "../../database/database.types";
import { check } from "../tax/finance";
import { capacity, meter } from "../billing/policy";
import { event, intake, orderHeader, observation } from "../simulator/operations";
import { authorizedSheet, readOrders } from "./order-sheet";
import {
  type FeedRun,
  type Line,
  header,
  grants,
  credentialState,
  identityTokens,
  platforms,
  platformSchema,
  parseFeed,
  compareSnapshot,
  revisions,
  readingKey,
  identityIndex,
  key,
  pull,
  RateLimit,
} from "./marketplace";

const command = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("csv"),
    platform: platformSchema,
    csv: z.string().min(1).max(1500000),
    supplier: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("sheet"), platform: platformSchema }),
  z.object({ kind: z.literal("pull"), platform: platformSchema }),
  z.object({ kind: z.literal("replay"), platform: platformSchema, id: z.string().uuid() }),
  z.object({
    kind: z.literal("map"),
    platform: platformSchema,
    id: z.string().uuid(),
    listing: z.string(),
    sku: z.string().min(1),
  }),
]);

function latest(history: FeedRun[]) {
  const rows = new Map<string, Line & { platform: QCommPlatform; source: string; run: string }>();
  for (const r of history)
    if (r.payload.status === "Success")
      for (const l of r.payload.lines) {
        const k = key(r.platform, l);
        if ((rows.get(k)?.observed || "") < l.observed)
          rows.set(k, { ...l, platform: r.platform, source: r.source, run: r.id });
      }
  return rows;
}
@ApiTags("Marketplace feeds")
@ApiAuthSecurity()
@Controller("connectors/marketplace")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class MarketplaceController {
  constructor(
    private db: DatabaseService,
    private collection: CollectionService,
    private controls: PlatformControlsService,
  ) {}
  private async context(u: User, write = false) {
    const organizationId = u.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(
      org && !org.suspended && org.workspaceMode !== "SANDBOX",
      "Choose an active live workspace",
    );
    const role = resolveEffectiveRole(u, org);
    const policy = org.accessRules?.find((x) => x.userId === u.id);
    if (
      policy &&
      (!["operations", "skus", "connectors"].every((k) => policy.read.includes(k)) ||
        (write && !["operations", "skus", "connectors"].every((k) => policy.write.includes(k))))
    )
      throw new ForbiddenException("Operations, connectors and product permissions required");
    const canWrite =
      (role === "founder" || role === "ca") &&
      (!policy || ["operations", "skus", "connectors"].every((k) => policy.write.includes(k)));
    if (write && !canWrite) throw new ForbiddenException("Founder or CA required");
    return { organizationId, canWrite, org };
  }
  private history(organizationId: string) {
    return this.db.findMany("marketplaceRuns", { organizationId }, { sort: { createdAt: -1 } });
  }
  @Get()
  @ApiOperation({
    summary: "Availability, SKU review and source health across quick-commerce feeds",
  })
  async read(@CurrentUser() u: User) {
    const { organizationId, canWrite, org } = await this.context(u);
    const history = await this.history(organizationId);
    const skus = await this.db.findMany("skus", { organizationId });
    const match = identityIndex(skus, history);
    const byPlatform = grants()[organizationId] || {};
    const states = await this.db.findMany("collectionStates", { organizationId });
    const state = (platform: QCommPlatform) => states.find((s) => s.platform === platform)?.payload;
    const done = new Set(history.map((r) => r.payload.replay).filter(Boolean));
    const stale = (line: Line & { platform: QCommPlatform }) =>
      Date.now() - Date.parse(line.observed) >
      Math.min(1440, state(line.platform)?.rules.stock ?? 1440) * 60000;
    const rows = [...latest(history).values()].map((l) => ({
      ...l,
      stale: stale(l),
      status: stale(l) ? "UNKNOWN" : l.status,
      units: undefined,
      cost: undefined,
      days: undefined,
      po: undefined,
    }));
    const review = history
      .filter((r) => r.payload.status === "Review" && !done.has(r.id))
      .map((r) => ({
        id: r.id,
        platform: r.platform,
        source: r.source,
        createdAt: r.createdAt,
        items: [
          ...new Map(
            r.payload.lines
              .filter((l) => !match(l, r.platform))
              .map((l) => [
                l.listing,
                {
                  listing: l.listing,
                  pack: l.pack,
                  variant: l.variant,
                  title: l.title,
                  ean: l.ean,
                },
              ]),
          ).values(),
        ],
      }));
    return {
      canWrite,
      header,
      rows,
      review,
      sheets: !!authorizedSheet(org),
      skus: skus.map((s) => ({ id: s.id, sku: s.internalSku, title: s.title })),
      sources: platforms.map((platform) => {
        const source = byPlatform[platform],
          g =
            (!source?.owner || source.owner === org.ownerUserId) &&
            credentialState(source) !== "Expired"
              ? source
              : undefined,
          runs = history.filter(
            (r) =>
              r.platform === platform &&
              r.payload.status !== "Mapped" &&
              r.payload.status !== "Corrected",
          );
        const feed = runs.find((r) => r.source === g?.kind);
        const schedule = state(platform)?.sources.stock?.schedule;
        const current = rows.filter((l) => l.platform === platform);
        return {
          platform,
          kind: g?.kind,
          minutes: !g
            ? undefined
            : schedule
              ? schedule.enabled
                ? schedule.minutes
                : undefined
              : g.owner
                ? g.minutes
                : undefined,
          latest: feed?.payload.status || runs[0]?.payload.status,
          lastSuccess: runs.find((r) => r.payload.status === "Success")?.createdAt,
          count: current.length,
          stale: current.filter((l) => l.stale).length,
          retryAt: feed?.payload.retryAt,
        };
      }),
      runs: history.slice(0, 100).map(({ payload: p, ...r }) => ({
        ...r,
        status: p.status,
        message: p.message,
        orders: p.orders,
        updates: p.updates,
        missing: p.missing,
        count: p.lines.length,
        digest: p.digest,
      })),
      snapshots: history
        .filter((r) => r.payload.status === "Success")
        .slice(0, 30)
        .map((r) => ({
          id: r.id,
          rows: r.payload.lines.map(
            ({
              listing,
              pin,
              store,
              observed,
              status,
              qty,
              price,
              mrp,
              sku,
              variant,
              pack,
              title,
            }) => ({
              listing,
              pin,
              store,
              observed,
              status,
              qty,
              price,
              mrp,
              sku,
              variant,
              pack,
              title,
              platform: r.platform,
              source: r.source,
            }),
          ),
        })),
    };
  }
  @Get("collection")
  @ApiOperation({ summary: "Read marketplace schedules, freshness history and coverage gaps" })
  async health(@CurrentUser() u: User) {
    const { org } = await this.context(u);
    return this.collection.read(u, org);
  }
  @Post("collection/compare")
  @ApiOperation({
    summary:
      "Compare an authorized stock and pricing export with recorded imports without applying changes",
  })
  @Roles("founder", "ca")
  async compare(@CurrentUser() u: User, @Body() raw: unknown) {
    const { organizationId } = await this.context(u, true);
    const data = z
      .object({ platform: platformSchema, csv: z.string().min(1).max(1500000) })
      .strict()
      .safeParse(raw);
    check(data.success, "Choose a marketplace and a feed CSV.");
    return compareSnapshot(data.data.platform, data.data.csv, await this.history(organizationId));
  }
  @Post("collection/correct")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Append a reviewed correction to a historical seller observation" })
  async correct(@CurrentUser() u: User, @Body() raw: unknown) {
    const input = z
      .object({
        platform: platformSchema,
        csv: z.string().max(1500000),
        row: z.number().int().min(0).max(499),
        version: z.string().uuid(),
        reason: z.string().trim().min(8).max(240),
      })
      .strict()
      .safeParse(raw);
    check(input.success, "Choose a reviewed row and provide the correction evidence.");
    const { platform, csv, row, version, reason } = input.data;
    const db = this.db;
    const { organizationId } = await this.context(u, true);
    if (db.driverInfo.activeDriver === "mongodb" && !db.driverInfo.transactionsEnabled)
      throw new ServiceUnavailableException("Corrections require replica-set transactions.");
    return db.runTransaction(async () => {
      await db.lockFinance(organizationId);
      const { org } = await this.context(u, true);
      const policy = org.accessRules?.find((r) => r.userId === u.id);
      if (policy && !policy.approve) throw new ForbiddenException("Reviewer access required.");
      const history = await this.history(organizationId);
      const finding = compareSnapshot(platform, csv, history).rows[row];
      check(
        finding?.correctable && finding.version === version && finding.run,
        "Compare again. Only unchanged historical inventory and price differences can be corrected.",
      );
      const incoming = parseFeed(csv)[row];
      const stamp = readingKey(platform, incoming);
      const prior = revisions(history).get(stamp);
      const original = history.find((r) => r.id === finding.run)!;
      const base =
        prior?.payload.lines[0] ??
        original.payload.lines.find((l) => readingKey(platform, l) === stamp)!;
      const updated = { ...base };
      for (const field of finding.different) Object.assign(updated, { [field]: incoming[field] });
      check(!updated.mrp || !updated.price || updated.price <= updated.mrp, "Price exceeds MRP.");
      check(
        updated.qty === undefined ||
          (["OOS", "IN_STOCK", "LOW_STOCK"].includes(updated.status) &&
            (updated.qty === 0) === (updated.status === "OOS")),
        "Supply the corrected stock quantity and status together.",
      );
      const id = randomUUID(),
        revision = (prior?.payload.correction?.revision ?? 0) + 1;
      await db.insertOne("marketplaceRuns", {
        id,
        organizationId,
        platform,
        actor: u.id,
        source: "Seller correction",
        createdAt: new Date().toISOString(),
        payload: {
          status: "Corrected",
          lines: [updated],
          digest: sha256Hex(csv),
          correction: { original: original.id, previous: version, revision, reason },
          message:
            "Correction " +
            revision +
            " for " +
            incoming.listing +
            " · " +
            finding.different.join(", ") +
            " · " +
            reason,
        },
      });
      return { id, revision, original: original.id };
    });
  }
  @Post("collection")
  @ApiOperation({ summary: "Collect a marketplace feed or update its schedule and coverage rules" })
  @ApiZodBody(controls, {
    description: "Use the current platform revision for schedule and coverage changes.",
    example: { action: "sync", platform: "Blinkit", stream: "shelf" },
  })
  @Roles("founder", "ca")
  async configure(@CurrentUser() u: User, @Body() raw: unknown) {
    await this.context(u, true);
    const parsed = controls.safeParse(raw);
    check(parsed.success, "Check the marketplace, interval, threshold and settings revision.");
    const a = parsed.data;
    if (a.action === "sync") {
      if (await this.controls.isPaused("pauseConnectorSyncs")) {
        throw new ServiceUnavailableException(
          "Connector syncs are temporarily paused by platform administration.",
        );
      }
      return this.collection.run(u, a.platform, a.stream, this.stock, false, true);
    }
    return this.collection.update(u, a);
  }
  private stock = (u: User, platform: QCommPlatform, sheet = false) =>
    this.ingest(u, { kind: sheet ? "sheet" : "pull", platform });
  @Post()
  @Roles("founder", "ca")
  @ApiOperation({
    summary: "Synchronize an authorized listing and PO feed or resolve product identities",
  })
  async write(@CurrentUser() u: User, @Body() raw: unknown) {
    const parsed = command.safeParse(raw);
    check(parsed.success, "Choose a marketplace and a valid source");
    if (parsed.data.kind === "pull" || parsed.data.kind === "sheet") {
      if (await this.controls.isPaused("pauseConnectorSyncs")) {
        throw new ServiceUnavailableException(
          "Connector syncs are temporarily paused by platform administration.",
        );
      }
    }
    if (parsed.data.kind === "pull") {
      await this.context(u, true);
      return this.collection.run(u, parsed.data.platform, "stock", this.stock);
    }
    return this.ingest(u, parsed.data);
  }
  private async ingest(u: User, a: z.infer<typeof command>) {
    const platform = a.platform;
    const { organizationId, org } = await this.context(u, true);
    const db = this.db;
    const g = grants()[organizationId]?.[platform];
    const sheet = a.kind === "sheet" ? authorizedSheet(org) : undefined;
    const source =
      a.kind === "pull"
        ? g?.kind || "api"
        : a.kind === "csv" && a.supplier
          ? "supplier CSV"
          : a.kind;
    const base = () => ({
      id: randomUUID(),
      platform,
      organizationId,
      source,
      actor: u.id,
      createdAt: new Date().toISOString(),
    });
    const runs = await this.history(organizationId);
    const prev = runs.find((r) => r.source === source && r.platform === platform);
    if (
      (a.kind === "pull" || a.kind === "sheet") &&
      prev?.payload.retryAt &&
      prev.payload.retryAt > Date.now()
    )
      throw new RateLimit(prev.payload.retryAt);
    const sourceKey = g && a.kind === "pull" ? sha256Hex(g.url) : undefined;
    const checkpoint = (rs: FeedRun[]) =>
      rs.find(
        (r) =>
          r.platform === platform &&
          r.source === source &&
          r.payload.sourceKey === sourceKey &&
          r.payload.status === "Success",
      )?.payload.cursor;
    let csv = "",
      cursor: string | undefined;
    try {
      if (a.kind === "pull") {
        check(
          g && (!g.owner || g.owner === org.ownerUserId) && credentialState(g) !== "Expired",
          "No authorized feed configured for this platform",
        );
        await meter(db, organizationId, "automations");
        const page = await pull(g, platform, checkpoint(runs));
        csv = page.csv;
        cursor = page.cursor;
      } else if (a.kind === "sheet") {
        check(
          sheet && (!sheet.platforms || sheet.platforms.includes(platform)),
          "No authorized spreadsheet for this owner",
        );
        await meter(db, organizationId, "automations");
        csv = await readOrders(organizationId, platform);
      } else if (a.kind === "csv") csv = a.csv;
      const incoming = csv ? parseFeed(csv) : [];
      return await db.runTransaction(async () => {
        await db.lockFinance(organizationId);
        if (db.driverInfo.activeDriver === "mongodb" && !db.driverInfo.transactionsEnabled)
          throw new ServiceUnavailableException(
            "Feed imports require MongoDB replica-set transactions.",
          );
        const currentOrg = (await this.context(u, true)).org;
        if (a.kind === "pull") {
          const active = grants()[organizationId]?.[platform];
          check(
            active &&
              active.url === g?.url &&
              active.token === g.token &&
              credentialState(active) !== "Expired" &&
              (!active.owner || active.owner === currentOrg.ownerUserId),
            "Source access changed. Retry the sync.",
          );
        }
        if (a.kind === "sheet") {
          const active = authorizedSheet(currentOrg);
          check(
            active &&
              (!active.owner || active.owner === currentOrg.ownerUserId) &&
              JSON.stringify(active) === JSON.stringify(sheet) &&
              credentialState(active) !== "Expired",
            "Spreadsheet access changed. Retry the sync.",
          );
        }
        const journal = await this.history(organizationId);
        if (a.kind === "pull")
          check(
            checkpoint(journal) === checkpoint(runs),
            "Feed advanced. Refresh before retrying.",
          );
        const run = base();
        const skus = await db.findMany("skus", { organizationId });
        let lines = incoming,
          replay: string | undefined;
        if (a.kind === "map" || a.kind === "replay") {
          const original = journal.find(
            (r) => r.id === a.id && r.platform === platform && r.payload.status === "Review",
          );
          check(
            original && !journal.some((r) => r.payload.replay === a.id),
            "Review already closed or missing",
          );
          if (a.kind === "map") {
            const line = original.payload.lines.find((l) => l.listing === a.listing),
              sku = skus.find((s) => s.id === a.sku);
            check(line && sku, "Select an existing listing and SKU");
            check(
              !skus.some(
                (s) =>
                  s.id !== sku.id &&
                  s.platformMappings.some(
                    (m) => m.platform === platform && m.platformSkuId === a.listing,
                  ),
              ),
              "Listing belongs to another SKU. Correct the product master first.",
            );
            check(
              !line.ean ||
                ((!sku.ean13Barcode || sku.ean13Barcode === line.ean) &&
                  !skus.some((s) => s.id !== sku.id && s.ean13Barcode === line.ean)),
              "Resolve conflicting EAN in the product master first",
            );
            const mappings = [...sku.platformMappings];
            if (!mappings.some((m) => m.platform === platform && m.platformSkuId === line.listing))
              mappings.push({ platform, platformSkuId: line.listing, platformTitle: line.title });
            await db.updateOne(
              "skus",
              { id: sku.id, organizationId },
              { platformMappings: mappings, updatedAt: run.createdAt },
            );
            const { listing, pack, variant, ean } = line;
            await db.insertOne("marketplaceRuns", {
              ...run,
              payload: {
                status: "Mapped",
                message: listing + " → " + sku.internalSku,
                lines: [],
                binding: { listing, pack, variant, ean, sku: sku.id },
              },
            });
            return { message: "Mapping saved. Review remaining items and apply the batch." };
          }
          lines = original.payload.lines;
          replay = a.id;
        }
        const digest = sha256Hex(JSON.stringify(lines.map(({ sku: _sku, ...rest }) => rest)));
        const identities = new Map<string, string>();
        const match = identityIndex(skus, journal);
        const resolved = lines.map((l) => {
          const identity = JSON.stringify([l.ean, l.pack, l.variant]);
          check(
            !identities.has(l.listing) || identities.get(l.listing) === identity,
            "Conflicting variants for one listing",
          );
          identities.set(l.listing, identity);
          return { ...l, sku: match(l, platform)?.internalSku };
        });
        const unmatched = resolved.filter((l) => !l.sku);
        if (unmatched.length) {
          check(!replay, "Resolve remaining listings first");
          const prior = journal.find(
            (r) =>
              r.platform === platform &&
              r.payload.status === "Review" &&
              r.payload.digest === digest &&
              !journal.some((j) => j.payload.replay === r.id),
          );
          const message = unmatched.length + " unmatched rows. Batch held for review.";
          if (!prior)
            await db.insertOne("marketplaceRuns", {
              ...run,
              payload: { status: "Review", message, lines: resolved, digest },
            });
          return { message, review: true };
        }
        const current = latest(journal);
        const previousKeys = new Set(
          [...current.values()]
            .filter((x) => x.platform === platform && x.source === source)
            .map((x) => key(platform, x)),
        );
        const changed: Line[] = [];
        for (const l of resolved) {
          const k = key(platform, l),
            old = current.get(k);
          previousKeys.delete(k);
          if (old && old.observed > l.observed) continue;
          if (old && old.observed === l.observed) {
            check(
              ["status", "qty", "price", "mrp", "eta", "sku", "pack", "variant", "ean"].every(
                (f) =>
                  f === "pack" || f === "variant"
                    ? identityTokens(old[f]) === identityTokens(l[f])
                    : old[f as keyof Line] === l[f as keyof Line],
              ),
              "Conflicting snapshot at the same time",
            );
            continue;
          }
          changed.push(l);
          current.set(k, { ...l, platform, source, run: run.id });
        }
        const pos = resolved.filter((l) => l.po);
        const history = await db.findMany(
          "operationsEvents",
          { organizationId },
          { sort: { sequence: 1 } },
        );
        const record = async (payload: Parameters<typeof event>[2]) => {
          const e = event(u, history.length + 1, payload);
          await db.insertOne("operationsEvents", e);
          history.push(e);
        };
        let orders = 0;
        if (pos.length) {
          const input = Papa.unparse([
            orderHeader.split(","),
            ...pos.map((l) => [
              platform,
              l.po,
              l.sku,
              l.units,
              l.cost,
              skus.find((s) => s.internalSku === l.sku)!.supplyModel,
              l.days,
            ]),
          ]);
          const rows = intake(
            input,
            { skus, poRecords: await db.findMany("poRecords", { organizationId }) },
            u,
            run.id,
            true,
          );
          if (rows.length) {
            await capacity(db, organizationId, { orders: rows.length });
            for (const po of rows) await db.insertOne("poRecords", po);
            orders = rows.length;
            await record({
              kind: "orders",
              ids: rows.map((r) => r.id),
              source,
              evidence: run.id,
              digest,
            });
          }
        }
        const monitors = await db.findMany("pinCodeMonitors", { organizationId, enabled: true });
        let updates = 0;
        for (const l of changed) {
          if (
            Date.now() - Date.parse(l.observed) > 86400000 ||
            !l.store ||
            !l.pin ||
            l.qty == null ||
            !["OOS", "LOW_STOCK", "IN_STOCK"].includes(l.status)
          )
            continue;
          const mon = monitors.find(
            (m) =>
              m.platform === platform &&
              m.pinCode === l.pin &&
              m.darkStoreCode.toUpperCase() === l.store &&
              m.internalSku === l.sku,
          );
          if (!mon || (mon.lastCheckedAt && Date.parse(mon.lastCheckedAt) > Date.parse(l.observed)))
            continue;
          if (mon.lastCheckedAt && Date.parse(mon.lastCheckedAt) === Date.parse(l.observed)) {
            check(
              mon.lastStatus === l.status && mon.lastOnHandEstimate === l.qty,
              "Conflicting PIN reading",
            );
            continue;
          }
          const patch = {
            lastCheckedAt: l.observed,
            lastStatus: l.status as typeof mon.lastStatus,
            lastOnHandEstimate: l.qty,
            lastEtaMinutes: l.eta,
            observationSource: source + " · " + run.id,
          };
          await db.updateOne("pinCodeMonitors", { organizationId, id: mon.id }, patch);
          Object.assign(mon, patch);
          const transition = observation(mon, history);
          if (transition) await record(transition);
          const filter = {
            organizationId,
            platform,
            darkStoreCode: l.store,
            internalSku: mon.internalSku.toUpperCase(),
          };
          const old = await db.findOne("darkStoreStocks", filter);
          if (old && old.lastSyncedAt === l.observed)
            check(old.onHandUnits === l.qty, "Conflicting store inventory");
          if (!old || old.lastSyncedAt < l.observed)
            await db.upsertOne("darkStoreStocks", filter, {
              ...filter,
              id: old?.id || randomUUID(),
              createdAt: old?.createdAt || run.createdAt,
              lastSyncedAt: l.observed,
              observationSource: patch.observationSource,
              skuTitle: mon.skuTitle || mon.internalSku,
              city: mon.city,
              onHandUnits: l.qty,
              dailyRunRate: mon.dailyRunRate,
              safetyStockDays: mon.safetyStockDays,
              dailyAdSpendInr: mon.dailyAdSpendInr,
            });
          updates++;
        }
        const missing =
          a.kind === "csv" || a.kind === "sheet" || (a.kind === "pull" && !cursor)
            ? previousKeys.size
            : 0;
        const message =
          changed.length +
          " new readings · " +
          orders +
          " orders · " +
          updates +
          " PIN updates" +
          (missing ? " · " + missing + " prior locations absent" : "");
        await db.insertOne("marketplaceRuns", {
          ...run,
          payload: {
            status: "Success",
            message,
            orders,
            updates,
            digest,
            lines: changed,
            cursor,
            sourceKey,
            replay,
            missing,
          },
        });
        return { message, orders, updates };
      });
    } catch (err) {
      const message =
        err instanceof HttpException
          ? err.message
          : "Synchronization failed. Check source and try again.";
      await db.insertOne("marketplaceRuns", {
        ...base(),
        payload: {
          status: "Failed",
          message,
          lines: [],
          retryAt: err instanceof RateLimit ? err.retryAt : undefined,
        },
      });
      if (err instanceof HttpException) throw err;
      throw new ServiceUnavailableException(message);
    }
  }
  private timer?: NodeJS.Timeout;
  private busy = false;
  onModuleInit() {
    if (process.env.NODE_ENV !== "test" && process.env.CONNECTOR_SCHEDULER !== "off") {
      this.timer = setInterval(
        () => void this.tick().catch(() => Logger.warn("Check marketplace feed configuration")),
        60000,
      );
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (await this.controls.isPaused("pauseConnectorSyncs")) return;
      await this.collection.tick(this.stock);
    } finally {
      this.busy = false;
    }
  }
}

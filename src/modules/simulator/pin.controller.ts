import { QueueService } from "../queue/queue.service";
import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ApiTags, ApiOperation } from "@nestjs/swagger";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { RolesGuard } from "../../common/guards/roles.guard";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { ApiAuthSecurity } from "../../common/swagger/zod-openapi.util";
import { DatabaseService } from "../../database/database.service";
import type { User } from "../../database/database.types";
import { check } from "../tax/finance";
import { capacity } from "../billing/policy";
import { sha256Hex } from "../../common/utils/crypto.util";
import { event, type OperationsEvent } from "./operations";
import {
  baseMap,
  directory,
  place,
  template,
  parsePins,
  intelligence,
  change,
  type PinChange,
} from "./pin-intelligence";

let directoryVersion: string | undefined;
function setup(events: OperationsEvent[]) {
  const territories = new Map<string, PinChange>();
  let revision = 0;
  for (const { payload: p } of events) {
    if (p.kind !== "pinSetup") continue;
    revision++;
    if (p.action === "territory") territories.set(p.id, p);
    if (p.action === "remove") territories.delete(p.id);
  }
  return { revision, territories: [...territories.values()] };
}
@ApiTags("PIN availability")
@ApiAuthSecurity()
@Controller("operations")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class PinController {
  constructor(
    private db: DatabaseService,
    private queue: QueueService,
  ) {}
  private async scope(user: User, write = false) {
    const organizationId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(
      org && !org.suspended && org.workspaceMode !== "SANDBOX",
      "Choose an active live workspace",
    );
    const role = resolveEffectiveRole(user, org);
    const finance = role === "founder" || role === "ca";
    const policy = org.accessRules?.find((r) => r.userId === user.id);
    if (policy) throw new ForbiddenException("PIN intelligence requires full operations access");
    if (write && !finance) throw new ForbiddenException("Founder or CA required");
    return { org, finance, organizationId };
  }
  @Get("pins/directory")
  @ApiOperation({ summary: "Search postal areas and localities or load national PIN map points" })
  async lookup(@CurrentUser() user: User, @Query() raw: unknown) {
    await this.scope(user);
    const parsed = z
      .object({
        q: z.string().trim().max(90).default(""),
        state: z.string().max(80).default(""),
        district: z.string().max(90).default(""),
        map: z.literal("1").optional(),
        offset: z.coerce.number().int().min(0).max(50000).default(0),
      })
      .safeParse(raw);
    check(parsed.success, "Check search parameters");
    const { state, district, q, map, offset } = parsed.data;
    const data = directory();
    if (map)
      return {
        points: baseMap(),
        total: Object.keys(data).length,
        states: [...new Set(Object.values(data).map((a) => a[0]))].sort(),
      };
    const fingerprint = JSON.stringify([
      (directoryVersion ??= sha256Hex(JSON.stringify(data))),
      state,
      district,
      q.toLowerCase(),
      offset,
    ]);
    return this.queue.postalCache(fingerprint, () => {
      const all = Object.keys(data);
      const districts = new Set<string>(),
        found: string[] = [];
      const search = q.toLowerCase();
      for (const pin of all) {
        const [s, d, area, , , offices] = data[pin];
        if (state && state !== s) continue;
        districts.add(d);
        if (district && district !== d) continue;
        if (
          !search ||
          pin.startsWith(search) ||
          [area, s, d, ...offices].some((str) => str.toLowerCase().includes(search))
        )
          found.push(pin);
      }
      return {
        districts: [...districts].sort(),
        count: found.length,
        rows: found.slice(offset, offset + 30).map(place),
      };
    });
  }
  @Get("pins")
  @ApiOperation({ summary: "Compare availability, observed outages and recovery by PIN and SKU" })
  async read(@CurrentUser() user: User, @Query("days") window?: string) {
    check(!window || ["1", "7", "30"].includes(window), "Choose 1, 7 or 30 days");
    return this.db.readSnapshot(async () => {
      const { org, finance, organizationId } = await this.scope(user);
      const f = { organizationId };
      const monitors = await this.db.findMany("pinCodeMonitors", { ...f, enabled: true });
      const runs = await this.db.findMany("marketplaceRuns", f);
      const states = await this.db.findMany("collectionStates", f);
      const events = await this.db.findMany("operationsEvents", f, { sort: { sequence: 1 } });
      const now = Date.now(),
        days = Number(window || 7);
      const rows = intelligence(
        monitors,
        runs,
        events,
        org.pinSchedule?.minutes || 0,
        now,
        days,
        finance,
        Object.fromEntries(states.map((s) => [s.platform, s.payload.rules.stock])),
      );
      const config = setup(events);
      const locations = [
        ...new Set([...rows.map((r) => r.pin), ...config.territories.flatMap((t) => t.pins)]),
      ].map(place);
      return { rows, locations, now, days, finance, template, ...config };
    });
  }
  @Post("pins")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Bulk onboard PIN monitors or change workspace territories atomically" })
  async save(@CurrentUser() user: User, @Body() body: unknown) {
    const input = change.safeParse(body);
    check(input.success, "Check territory name, PINs or CSV format");
    const a = input.data;
    const batch = a.kind === "bulk" ? parsePins(a.csv) : [];
    return this.db.runTransaction(async () => {
      const db = this.db,
        organizationId = user.activeOrganizationId;
      await db.lockFinance(organizationId);
      await this.scope(user, true);
      const history = await db.findMany(
        "operationsEvents",
        { organizationId },
        { sort: { sequence: 1 } },
      );
      check(
        history.every((e, i) => e.sequence === i + 1),
        "Operations history incomplete",
      );
      const config = setup(history);
      const payload: PinChange = {
        kind: "pinSetup",
        action: a.kind,
        pins: [],
        id: randomUUID(),
        name: "",
        count: 0,
      };
      if (a.kind === "bulk") {
        const skus = await db.findMany("skus", { organizationId });
        const existing = await db.findMany("pinCodeMonitors", { organizationId });
        const changes = batch.flatMap((b, i) => {
          const sku = skus.find((s) => s.internalSku.toUpperCase() === b.internalSku);
          check(sku, "Row " + (i + 2) + " · create SKU " + b.internalSku + " first");
          const old = existing.find(
            (m) =>
              m.platform === b.platform &&
              m.pinCode === b.pinCode &&
              m.internalSku.toUpperCase() === b.internalSku,
          );
          if (old) {
            check(
              old.enabled &&
                old.darkStoreCode.toUpperCase() === b.darkStoreCode &&
                old.city === b.city &&
                old.dailyRunRate === b.dailyRunRate &&
                old.safetyStockDays === b.safetyStockDays,
              "Row " +
                (i + 2) +
                " · monitor already exists with different settings. Review it in PIN radar.",
            );
            return [];
          }
          return [
            {
              ...b,
              skuTitle: sku.title,
              organizationId,
              enabled: true,
              id: randomUUID(),
              createdAt: new Date().toISOString(),
              dailyAdSpendInr: 0,
            },
          ];
        });
        if (!changes.length) return { message: "All monitors already exist.", count: 0 };
        await capacity(db, organizationId, { pins: changes.length });
        for (const m of changes) await db.insertOne("pinCodeMonitors", m);
        payload.pins = [...new Set(changes.map((m) => m.pinCode))];
        payload.count = changes.length;
        payload.digest = sha256Hex(a.csv);
      } else {
        if (a.revision !== config.revision)
          throw new ConflictException("Territories changed. Refresh first.");
        if (a.id) {
          check(
            config.territories.some((t) => t.id === a.id),
            "Unknown territory",
          );
          payload.id = a.id;
        }
        if (a.kind === "territory") {
          check(config.territories.length < 100 || a.id, "Territory limit reached");
          check(
            !config.territories.some(
              (t) => t.name.toLowerCase() === a.name.toLowerCase() && t.id !== a.id,
            ),
            "Territory name already used",
          );
          const missing = a.pins.find((pin) => !directory()[pin]);
          check(!missing, "PIN outside directory · " + missing);
          payload.name = a.name;
          payload.pins = [...new Set(a.pins)];
          payload.count = payload.pins.length;
        }
      }
      await db.insertOne("operationsEvents", event(user, history.length + 1, payload));
      return {
        count: payload.count,
        message:
          a.kind === "bulk"
            ? payload.count + " monitors added. Awaiting stock readings."
            : a.kind === "remove"
              ? "Territory removed. Monitors retained."
              : "Territory saved.",
      };
    });
  }
}

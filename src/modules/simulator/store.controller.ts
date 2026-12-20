import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ApiOkResponse, ApiOperation, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import { randomUUID } from "node:crypto";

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
import { event } from "./operations";
import { directory } from "./pin-intelligence";
import {
  buildStoreExportCsv,
  request,
  setupStore,
  storeReport,
  parseStock,
  storeKey,
  type StoreChange,
} from "./store-intelligence";

@ApiTags("Dark stores")
@ApiAuthSecurity()
@Controller("operations")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class StoreController {
  constructor(private db: DatabaseService) {}
  private async scope(user: User, write = false) {
    const organizationId = user.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(org && !org.suspended && org.workspaceMode !== "SANDBOX", "Choose an active live workspace");
    const role = resolveEffectiveRole(user, org);
    const finance = role === "founder" || role === "ca";
    const policy = org.accessRules?.find((r) => r.userId === user.id);
    if (policy) throw new ForbiddenException("Dark store intelligence requires full operations access");
    if (write && !finance) throw new ForbiddenException("Founder or CA required");
    return { org, finance, organizationId };
  }
  @Get("stores")
  @ApiOperation({
    summary: "Dark-store service areas, SKU balances, store performance and transfer proposals",
  })
  async read(@CurrentUser() user: User) {
    return this.db.readSnapshot(async () => {
      const { org, finance, organizationId } = await this.scope(user);
      const f = { organizationId };
      const events = await this.db.findMany("operationsEvents", f, { sort: { sequence: 1 } });
      const runs = await this.db.findMany("marketplaceRuns", f);
      const monitors = await this.db.findMany("pinCodeMonitors", { ...f, enabled: true });
      const stocks = await this.db.findMany("darkStoreStocks", f);
      const now = Date.now();
      return {
        ...storeReport(events, runs, monitors, stocks, now, org.pinSchedule?.minutes),
        now,
        canWrite: finance,
      };
    });
  }
  @Get("stores/export")
  @ApiOperation({
    summary: "Export dark-store network, SKU inventory, or transfer plan as a formula-safe CSV",
  })
  @ApiQuery({
    name: "type",
    required: false,
    enum: ["network", "inventory", "transfers"],
    description: "Export dataset type",
  })
  @ApiProduces("text/csv")
  @ApiOkResponse({ description: "CSV export stream." })
  async exportCsv(
    @CurrentUser() user: User,
    @Query("type") type: string | undefined,
    @Res() res: Response,
  ) {
    const resolvedType = type === "inventory" || type === "transfers" ? type : "network";
    const report = await this.db.readSnapshot(async () => {
      const { org, organizationId } = await this.scope(user);
      const f = { organizationId };
      const events = await this.db.findMany("operationsEvents", f, { sort: { sequence: 1 } });
      const runs = await this.db.findMany("marketplaceRuns", f);
      const monitors = await this.db.findMany("pinCodeMonitors", { ...f, enabled: true });
      const stocks = await this.db.findMany("darkStoreStocks", f);
      return storeReport(events, runs, monitors, stocks, Date.now(), org.pinSchedule?.minutes);
    });
    const { fileName, csv } = buildStoreExportCsv(report, resolvedType);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(csv);
  }

  @Post("stores")
  @Roles("founder", "ca")
  @ApiOperation({
    summary: "Record a store opening, closing, service territory or verified stock report",
  })
  async write(@CurrentUser() user: User, @Body() raw: unknown) {
    const result = request.safeParse(raw);
    check(result.success, "Check store identity, PINs, capacity, lead time and evidence.");
    const a = result.data;
    const batch = a.kind === "report" ? parseStock(a.csv) : [];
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
        "Incomplete operations history",
      );
      const { profiles, last, revision } = setupStore(history);
      const digest = a.kind === "report" ? sha256Hex(JSON.stringify(batch)) : "";
      if (
        a.kind === "report" &&
        history.some((e) => e.payload.kind === "storeReport" && e.payload.digest === digest)
      )
        return { count: 0, message: "Report already recorded." };
      if (a.revision !== revision)
        throw new ConflictException("Store records changed. Refresh before saving.");
      let entry: StoreChange;
      if (a.kind === "profile") {
        const value = a.value;
        value.pins = [...new Set(value.pins)].sort();
        const missing = value.pins.find((pin) => !directory()[pin]);
        check(!missing, "Unknown PIN " + missing);
        const prev = profiles.get(storeKey(value.platform, value.store));
        check(prev || value.active, "Create an active store first");
        if (prev && JSON.stringify(prev) === JSON.stringify(value))
          return { count: 0, message: "Store unchanged." };
        entry = { kind: "storeProfile", value };
      } else {
        const skuSet = new Set(
          (await db.findMany("skus", { organizationId })).map((s) => s.internalSku.toUpperCase()),
        );
        const rows = batch.filter((r, i) => {
          const id = storeKey(r.platform, r.store),
            p = profiles.get(id);
          const note = "Row " + (i + 2) + " · ";
          check(p?.active, note + "register or reopen " + id + " first");
          check(skuSet.has(r.sku), note + "unknown SKU " + r.sku);
          const prior = last.get(id + "/" + r.sku);
          if (prior && JSON.stringify(prior) === JSON.stringify(r)) return false;
          check(!prior || prior.observed < r.observed, note + "older or conflicting stock report");
          return true;
        });
        if (!rows.length) return { count: 0, message: "No new readings." };
        await capacity(db, organizationId, {});
        for (const r of rows) {
          const id = storeKey(r.platform, r.store);
          const filter = {
            organizationId,
            platform: r.platform,
            darkStoreCode: r.store,
            internalSku: r.sku,
          };
          const prior = await db.findOne("darkStoreStocks", filter);
          const qty = r.physical - r.reserved - r.blocked;
          check(
            !prior ||
              prior.lastSyncedAt < r.observed ||
              (prior.lastSyncedAt === r.observed && prior.onHandUnits === qty),
            "Store balance has a newer or conflicting reading for " + id + " · " + r.sku,
          );
          const p = profiles.get(id)!;
          await db.upsertOne("darkStoreStocks", filter, {
            ...filter,
            id: prior?.id ?? randomUUID(),
            city: p.city,
            skuTitle: prior?.skuTitle || r.sku,
            onHandUnits: qty,
            dailyRunRate: r.sold / r.days,
            safetyStockDays: p.safetyDays,
            dailyAdSpendInr: prior?.dailyAdSpendInr ?? 0,
            createdAt: prior?.createdAt ?? new Date().toISOString(),
            lastSyncedAt: r.observed,
            observationSource: "Store report · " + digest.slice(0, 12),
          });
        }
        entry = { kind: "storeReport", rows, digest, evidence: a.evidence };
      }
      await db.insertOne("operationsEvents", event(user, history.length + 1, entry));
      return {
        count: entry.kind === "storeReport" ? entry.rows.length : 1,
        message:
          entry.kind === "storeProfile" ? "Store saved." : entry.rows.length + " SKU balances recorded.",
      };
    });
  }
}

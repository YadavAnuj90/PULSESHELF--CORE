import { Body, Controller, Get, Post, UseGuards, ConflictException } from "@nestjs/common";
import { ApiTags, ApiOperation, ApiOkResponse } from "@nestjs/swagger";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { ApiAuthSecurity } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { DatabaseService } from "../../database/database.service";
import type { User } from "../../database/database.types";

import { ForbiddenException } from "@nestjs/common";
import { check, today } from "../tax/finance";
import {
  analyse,
  version,
  categories,
  current,
  mature,
  quarters,
  releases,
  publish,
  minSize,
  type BenchmarkEvent,
} from "./benchmarks";
import { prorate } from "../reconciliation/intelligence";
import { safe } from "../../common/finance";
import { Query } from "@nestjs/common";

const query = z
  .object({
    quarter: z.string().optional(),
    category: z.enum(categories).default(categories[0]),
    target: z.coerce.number().int().min(0).max(10000).optional(),
  })
  .strict();
const command = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("authorize"),
      quarter: z.string(),
      category: z.enum(categories),
      digest: z.string().length(64),
      version: z.literal(version),
      confirm: z.literal(true),
      revision: z.number().int(),
    })
    .strict(),
  z
    .object({ kind: z.literal("withdraw"), target: z.string().uuid(), revision: z.number().int() })
    .strict(),
]);
async function research(db: DatabaseService) {
  const reports = [];
  for (const approval of releases()) {
    const ids = approval.contributions.map((x) => x.id);
    const refs = await db.findMany("benchmarkEvents", { id: { $in: ids } });
    if (refs.length !== ids.length) continue;
    const tenants = refs.map((x) => x.organizationId);
    const orgs = await db.findMany("organizations", { id: { $in: tenants } });
    const history = await db.findMany("benchmarkEvents", { organizationId: { $in: tenants } });
    reports.push(...publish(approval, history, orgs));
  }
  return { reports, version, minSize };
}
@ApiTags("Industry research")
@Controller("research")
export class ResearchController {
  constructor(private db: DatabaseService) {}
  @Get()
  @ApiOperation({
    summary: "Approved historical Indian quick-commerce research, with sparse cohorts suppressed",
  })
  @ApiOkResponse({ description: "Fixed quarterly aggregates only" })
  publicReport() {
    return this.db.readSnapshot(() => research(this.db));
  }
}

@ApiTags("Industry benchmarks")
@ApiAuthSecurity()
@Controller("benchmarks")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class BenchmarksController {
  constructor(private db: DatabaseService) {}
  private async context(user: User) {
    const id = user.activeOrganizationId,
      org = await this.db.findOne("organizations", { id });
    if (!org || !org.memberIds.includes(user.id)) throw new ForbiddenException();
    const rule = org.accessRules?.find((x) => x.userId === user.id);
    const allowed =
      !rule ||
      ["finance", "market", "supply", "margins", "reconciliation", "rate-cards"].every((x) =>
        rule.read.includes(x),
      );
    const history = await this.db.findMany(
      "benchmarkEvents",
      { organizationId: id },
      { sort: { sequence: 1 } },
    );
    check(
      history.every((e, i) => e.sequence === i + 1),
      "Authorization journal gap",
    );
    return {
      owner: org.ownerUserId === user.id,
      sandbox: org.workspaceMode === "SANDBOX",
      id,
      allowed,
      history,
    };
  }
  private async measure(id: string, period: string, category: (typeof categories)[number]) {
    const f = { organizationId: id },
      order = { sort: { sequence: 1 as const } };
    return analyse(
      {
        financeEvents: await this.db.findMany("financeEvents", f, order),
        marginEvents: await this.db.findMany("marginEvents", f, order),
        marketEvents: await this.db.findMany("marketEvents", f, order),
        supplyEvents: await this.db.findMany("supplyEvents", f, order),
        payoutRecords: await this.db.findMany("payoutRecords", f),
        grnRecords: await this.db.findMany("grnRecords", f),
        sorSnapshots: await this.db.findMany("sorSnapshots", f),
        rateCards: await this.db.findMany("rateCards", f),
        reconciliations: await this.db.findMany("reconciliations", f),
      },
      period,
      category,
    );
  }
  @Get()
  @ApiOperation({ summary: "Private quarterly scorecard, provenance and optional fee scenario" })
  @ApiOkResponse({ description: "Workspace-only observations plus authorized public medians" })
  view(@CurrentUser() user: User, @Query() raw: unknown) {
    const parsed = query.safeParse(raw);
    check(parsed.success, "Check quarterly filters and proposed basis points");
    const { quarter = quarters()[0], category, target } = parsed.data;
    check(quarters().includes(quarter), "Choose one of eight completed quarters");
    return this.db.readSnapshot(async () => {
      const { owner, allowed, sandbox, id, history } = await this.context(user);
      if (!allowed) throw new ForbiddenException("Source module permissions required");
      const result = await this.measure(id, quarter, category);
      const publicData = await research(this.db);
      const peers = publicData.reports.filter(
        (x) => x.quarter === quarter && x.category === category,
      );
      const markets = result.markets.map((x) => {
        const peer = peers.find((y) => !y.city && y.platform === x.platform)?.values;
        const { gross, commission } = x.history[0];
        const scenario =
          target != null && gross > 0 ? safe(commission - prorate(gross, target, 10000)) : null;
        const gap =
          peer?.commission != null && x.values.commission != null
            ? +(x.values.commission - peer.commission).toFixed(2)
            : null;
        return { ...x, peer, scenario, gap };
      });
      const log = history.map((e) => ({
        id: e.id,
        at: e.createdAt,
        action: e.payload.kind,
        ...(e.payload.kind === "withdraw"
          ? { target: e.payload.target }
          : {
              quarter: e.payload.snapshot.quarter,
              category: e.payload.snapshot.category,
              version: e.payload.snapshot.version,
              digest: e.payload.snapshot.digest,
              active: current(history, e.payload.snapshot.quarter)?.id === e.id,
            }),
      }));
      return {
        ...result,
        markets,
        owner,
        sandbox,
        peers,
        log,
        revision: history.length,
        quarter,
        category,
        quarters: quarters(),
        categories,
        eligible: mature(quarter),
        version,
        minSize,
        asOf: today(),
      };
    });
  }
  @Post()
  @ApiOperation({
    summary: "Authorize one frozen quarter of aggregated ratios or withdraw authorization",
  })
  @ApiOkResponse({ description: "Append-only authorization record" })
  save(@CurrentUser() user: User, @Body() raw: unknown) {
    const result = command.safeParse(raw);
    check(result.success, "Explicit confirmation and a valid snapshot are required");
    const x = result.data;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(user.activeOrganizationId);
      const { owner, sandbox, id, history, allowed } = await this.context(user);
      if (!owner) throw new ForbiddenException("Only the owner may authorize publication");
      if (history.length !== x.revision)
        throw new ConflictException("Refresh authorization history");
      let payload: BenchmarkEvent["payload"];
      if (x.kind === "withdraw") {
        const prior = history.find((e) => e.id === x.target);
        check(
          prior?.payload.kind === "authorize" &&
            current(history, prior.payload.snapshot.quarter)?.id === x.target,
          "No active authorization for that snapshot",
        );
        payload = { kind: "withdraw", target: x.target };
      } else {
        check(
          allowed && !sandbox && quarters().includes(x.quarter) && mature(x.quarter),
          "Live, authorized data at least 90 days after quarter end required",
        );
        check(!current(history, x.quarter), "Withdraw the existing authorization first");
        const { snapshot } = await this.measure(id, x.quarter, x.category);
        check(snapshot.points.length, "No observations to contribute");
        if (snapshot.digest !== x.digest)
          throw new ConflictException("Data changed. Review the new snapshot.");
        payload = { kind: "authorize", snapshot };
      }
      const event = {
        id: randomUUID(),
        organizationId: id,
        createdAt: new Date().toISOString(),
        actor: user.id,
        sequence: history.length + 1,
        payload,
      };
      await this.db.insertOne("benchmarkEvents", event);
      return { id: event.id };
    });
  }
}

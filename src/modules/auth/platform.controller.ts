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
import { safe } from "../../common/finance";
import { encryptSecret, randomToken, sha256Hex } from "../../common/utils/crypto.util";
import {
  append,
  events,
  command,
  records,
  live,
  permitted,
  statement,
  summary,
  workflows,
  metrics,
  questions,
  catalog,
  destinations,
  type Values,
} from "./platform";

const request = z.object({ revision: z.number().int().nonnegative(), command });
function aggregate(rows: ({ values: Values } & Record<string, unknown>)[], key: string) {
  const groups = new Map<string, Values>();
  for (const row of rows) {
    const name = String(row[key]);
    const values = groups.get(name);
    if (!values) groups.set(name, { ...row.values });
    else for (const m of metrics) values[m] = safe(values[m] + row.values[m]);
  }
  return [...groups].map(([name, values]) => ({ name, values }));
}
@ApiTags("Enterprise platform")
@ApiAuthSecurity()
@Controller("enterprise/group")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class PlatformController {
  constructor(private db: DatabaseService) {}
  private async load(u: User) {
    const id = u.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id });
    if (!org || !permitted(org, u))
      throw new ForbiddenException("Platform, finance and reconciliation access required");
    const sandbox = org.workspaceMode === "SANDBOX";
    const owner = org.ownerUserId === u.id;
    const all = await events(this.db, id);
    const revision = all.filter(
      (x) => !["usage", "token", "delivery"].includes(x.payload.kind),
    ).length;
    const candidates = (
      await this.db.findMany("organizations", { ownerUserId: org.ownerUserId })
    ).filter((o) => permitted(o, u) && (o.workspaceMode === "SANDBOX") === sandbox);
    const mapped = new Map(records(all, "entity").map((x) => [x.payload.id, x.payload]));
    const members = (org.members || [])
      .filter((m) => {
        const rule = org.accessRules?.find((x) => x.userId === m.userId);
        return (
          ["founder", "ca"].includes(m.role) &&
          org.memberIds.includes(m.userId) &&
          (!rule ||
            (rule.approve &&
              rule.write.includes("platform") &&
              ["finance", "reconciliation", "platform"].every((k) => rule.read.includes(k))))
        );
      })
      .map(({ userId, name }) => ({ userId, name }));
    const entities = candidates
      .filter((o) => o.id === id || mapped.get(o.id)?.enabled)
      .map((o) => ({
        id: o.id,
        name: o.name,
        brand: mapped.get(o.id)?.brand || o.name,
        region: mapped.get(o.id)?.region || "India",
        department: mapped.get(o.id)?.department || "General",
        gstin: o.gstin || "Unassigned",
      }));
    check(
      entities.some((x) => x.id === id),
      "Missing parent workspace",
    );
    const self = await summary(this.db, id);
    return { id, org, sandbox, owner, all, revision, candidates, members, entities, self };
  }
  @Get()
  @ApiOperation({
    summary: "Authorized group statements, partner services and platform configuration",
  })
  @ApiOkResponse({ description: "Workspace dashboard and consolidated journal balances in paise" })
  read(@CurrentUser() u: User) {
    return this.db.readSnapshot(async () => {
      const { id, owner, all, revision, candidates, members, entities, self, sandbox } =
        await this.load(u);
      const ids = new Set(entities.map((o) => o.id));
      const regs = new Map(
        records(all, "registration")
          .filter((x) => ids.has(x.payload.entity))
          .map((x) => [JSON.stringify([x.payload.entity, x.payload.gstin]), x.payload]),
      );
      const entries: typeof self.entries = [],
        units: ({ values: Values } & Record<string, unknown>)[] = [],
        brands = [];
      for (const entity of entities) {
        const s = entity.id === id ? self : await summary(this.db, entity.id);
        entries.push(...s.entries);
        brands.push({ ...entity, values: s.values });
        const split = new Map<string, typeof s.entries>();
        for (const x of s.entries) {
          const gstin = x.payload.gstin || entity.gstin;
          if (!split.has(gstin)) split.set(gstin, []);
          split.get(gstin)!.push(x);
        }
        for (const reg of regs.values())
          if (reg.entity === entity.id && !split.has(reg.gstin)) split.set(reg.gstin, []);
        if (!split.has(entity.gstin)) split.set(entity.gstin, []);
        for (const [gstin, rows] of split) {
          const reg = regs.get(JSON.stringify([entity.id, gstin]));
          const { trial, ...values } = statement(rows);
          const claim = gstin === entity.gstin;
          units.push({
            entity: entity.name + " · " + entity.id,
            brand: reg?.brand || entity.brand,
            department: reg?.department || entity.department,
            region: reg?.region || entity.region,
            gstin,
            values: {
              ...values,
              outstanding: claim ? s.values.outstanding : 0,
              recovered: claim ? s.values.recovered : 0,
              writtenOff: claim ? s.values.writtenOff : 0,
            },
          });
        }
      }
      const reports = new Map(records(all, "report").map((x) => [x.payload.name, x.payload]));
      const enabled = live(all),
        usage = records(all, "usage"),
        delivery = records(all, "delivery");
      const settled = new Map(records(all, "settle").map((x) => [x.payload.target, x.payload.ref]));
      const attempts = records(all, "assessment").filter((e) => e.actor === u.id);
      const passed = attempts.find((e) => e.payload.answers.every((a, i) => a === [0, 1, 2, 1][i]));
      const last = <T>(a: T[]) => a.at(-1);
      const service = last(records(all, "service"))?.payload;
      return {
        id,
        user: u.id,
        asOf: today(),
        revision,
        owner,
        sandbox,
        members,
        brands,
        units,
        metrics,
        values: self.values,
        candidates: candidates.map(({ id, name }) => ({ id, name })),
        consolidated: statement(entries),
        reports: [...reports.values()].map((r) => ({ ...r, rows: aggregate(units, r.group) })),
        transfers: records(all, "transfer")
          .filter((e) => ids.has(e.payload.from) && ids.has(e.payload.to))
          .map((e) => ({
            ...e.payload,
            id: e.id,
            settled: settled.has(e.id),
            settlement: settled.get(e.id),
          })),
        flows: workflows(all, self),
        questions,
        attempts: attempts.length,
        certificate: passed ? { id: passed.id, date: passed.createdAt } : null,
        partner: last(records(all, "partner"))?.payload,
        catalog: catalog.map((x) => ({
          ...x,
          setup: last(records(all, "install").filter((y) => y.payload.provider === x.name))
            ?.payload,
        })),
        service,
        environment: {
          region: process.env.PLATFORM_REGION || "Unverified",
          tier: process.env.PLATFORM_TIER || "Unverified",
          worker: process.env.PLATFORM_WORKER === "on",
        },
        ...(owner
          ? {
              destinations: destinations(),
              clients: records(enabled, "client").map((e) => ({
                ...e.payload,
                id: e.id,
                calls: usage.filter((x) => x.payload.client === e.id).length,
                last: last(usage.filter((x) => x.payload.client === e.id))?.createdAt,
              })),
              hooks: records(enabled, "hook").map((e) => ({
                ...e.payload,
                id: e.id,
                last: last(delivery.filter((x) => x.payload.hook === e.id))?.payload.ok,
                attempts: delivery.filter((x) => x.payload.hook === e.id).length,
              })),
            }
          : {}),
        activity: all
          .filter((x) => !["usage", "token"].includes(x.payload.kind))
          .slice(-40)
          .reverse()
          .map((x) => ({
            at: x.createdAt,
            actor: x.actor,
            kind: x.payload.kind,
            id: x.id,
            note: x.payload.kind === "decision" ? x.payload.note : undefined,
          })),
      };
    });
  }
  @Post()
  @ApiOperation({
    summary: "Configure enterprise services or record a versioned workflow decision",
  })
  @ApiOkResponse({ description: "Recorded event and one-time secret when applicable" })
  write(@CurrentUser() u: User, @Body() body: unknown) {
    const parsed = request.safeParse(body);
    check(parsed.success, "Check required fields, amounts and configuration");
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(u.activeOrganizationId);
      const { id, all, owner, revision, entities, candidates, members, self, sandbox } =
        await this.load(u);
      if (revision !== parsed.data.revision)
        throw new ConflictException("Workspace changed. Refresh first.");
      const a = parsed.data.command;
      if (!owner && !["assessment", "decision"].includes(a.kind))
        throw new ForbiddenException("Workspace owner required");
      const enabled = live(all);
      const exists = (key: string) => entities.some((o) => o.id === key);
      const eventId = randomUUID();
      let secret: string | undefined, vault: string | undefined;
      switch (a.kind) {
        case "entity":
          check(
            candidates.some((o) => o.id === a.id) && (a.enabled || a.id !== id),
            "Choose an eligible group workspace",
          );
          break;
        case "registration":
          check(exists(a.entity), "Choose a group workspace");
          break;
        case "transfer":
          check(
            a.from !== a.to &&
              exists(a.from) &&
              exists(a.to) &&
              !records(all, "transfer").some((x) => x.payload.ref === a.ref),
            "Choose distinct group entities and a unique reference",
          );
          break;
        case "settle":
          check(
            records(all, "transfer").some(
              (x) => x.id === a.target && exists(x.payload.from) && exists(x.payload.to),
            ) && !records(all, "settle").some((x) => x.payload.target === a.target),
            "Select an open transfer",
          );
          break;
        case "rule":
          check(
            new Set(a.approvers).size === a.approvers.length &&
              a.approvers.every((v) => members.some((m) => m.userId === v)),
            "Choose distinct authorized approvers",
          );
          break;
        case "decision": {
          const f = workflows(all, self).find((x) => x.id === a.target);
          if (!f || f.version !== a.version)
            throw new ConflictException("Financial inputs changed");
          if (f.next !== u.id || !members.some((m) => m.userId === u.id))
            throw new ForbiddenException("Only the current approver can decide");
          break;
        }
        case "client":
          check(!sandbox || a.sandbox, "Live clients require a live workspace");
          secret = randomToken(32);
          vault = sha256Hex(secret);
          break;
        case "hook":
          check(
            !sandbox && destinations().includes(a.destination),
            "Choose an administrator-approved live HTTPS destination",
          );
          secret = randomToken(32);
          vault = encryptSecret(secret);
          break;
        case "revoke":
          check(
            enabled.some((e) => e.id === a.target && ["client", "hook"].includes(e.payload.kind)),
            "Unknown or revoked credential",
          );
          break;
        case "install":
          check(
            catalog.some((x) => x.name === a.provider),
            "Select a listed integration",
          );
          break;
        case "report":
          check(new Set(a.columns).size === a.columns.length, "Choose unique columns");
          break;
      }
      await append(this.db, id, all.length + 1, u.id, a, vault, eventId);
      return { id: eventId, secret, revision: revision + 1 };
    });
  }
}

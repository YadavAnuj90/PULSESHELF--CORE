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
import { assess, Decision } from "./revenue";
import { readSources } from "./investigation.controller";
import { check, today } from "../tax/finance";

type Snapshot = ReturnType<typeof assess>["summary"];
type Review = Decision & {
  rule: string;
  platform: string;
  po: string;
  reason: string;
  refs: string[];
};
export type RevenueEvent = {
  id: string;
  organizationId: string;
  sequence: number;
  actor: string;
  createdAt: string;
  payload: { kind: "snapshot"; summary: Snapshot } | { kind: "review"; review: Review };
};
const input = z
  .object({
    revision: z.number().int().nonnegative(),
    key: z.string().length(64),
    fingerprint: z.string().length(64),
    status: z.enum(["Open", "Investigating", "Confirmed", "Cleared"]),
    owner: z.string().min(1),
    note: z.string().trim().min(3).max(600),
  })
  .strict();

async function load(db: DatabaseService, organizationId: string, day: string) {
  const org = await db.findOne("organizations", { id: organizationId });
  check(org && org.workspaceMode !== "SANDBOX", "Switch to a live workspace for revenue assurance");
  const members = (org.members ?? [])
    .filter((m) => org.memberIds.includes(m.userId) && ["founder", "ca"].includes(m.role))
    .map(({ userId, name }) => ({ userId, name }));
  const filter = { organizationId },
    order = { sort: { sequence: 1 as const } };
  const history = await db.findMany("revenueEvents", filter, order);
  const reviews = history.flatMap((e) =>
    e.payload.kind === "review" ? [{ ...e.payload.review, actor: e.actor, at: e.createdAt }] : [],
  );
  const trend = history.flatMap((e) => (e.payload.kind === "snapshot" ? [e.payload.summary] : []));
  const report = assess(
    {
      ...(await readSources(db, organizationId)),
      investigations: await db.findMany("investigations", filter, order),
      financeEvents: await db.findMany("financeEvents", filter, { ...order, omit: ["journal"] }),
      supplyEvents: await db.findMany("supplyEvents", filter, order),
    },
    day,
    reviews,
  );
  return { ...report, members, revision: history.length, trend, reviews };
}
export async function dailyRevenue(db: DatabaseService, organizationId: string, day: string) {
  if (day !== today()) return;
  const id = organizationId + "-" + day;
  return db.runTransaction(async () => {
    await db.lockFinance(organizationId);
    if (await db.findOne("revenueEvents", { organizationId, id })) return;
    const { summary, revision } = await load(db, organizationId, day);
    await db.insertOne("revenueEvents", {
      id,
      organizationId,
      sequence: revision + 1,
      actor: "scheduler",
      createdAt: new Date().toISOString(),
      payload: { kind: "snapshot", summary },
    });
  });
}

@ApiTags("Revenue assurance")
@ApiAuthSecurity()
@Controller("revenue")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class RevenueController {
  constructor(private db: DatabaseService) {}
  @Get()
  @ApiOperation({ summary: "Review live exposure, preventive controls and daily history" })
  @ApiOkResponse({ description: "Financial controls in integer paise" })
  read(@CurrentUser() user: User) {
    return this.db.readSnapshot(() => load(this.db, user.activeOrganizationId, today()));
  }
  @Post()
  @ApiOperation({
    summary: "Record an investigation assignment or decision against current evidence",
  })
  @ApiOkResponse({ description: "Review recorded" })
  review(@CurrentUser() user: User, @Body() body: unknown) {
    const result = input.safeParse(body);
    check(result.success, "Provide a valid owner, status and review note");
    const { revision, ...decision } = result.data,
      organizationId = user.activeOrganizationId;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(organizationId);
      const current = await load(this.db, organizationId, today());
      const signal = current.cases.find((x) => x.key === decision.key);
      if (!signal || signal.fingerprint !== decision.fingerprint || current.revision !== revision)
        throw new ConflictException("Evidence or review changed. Refresh before deciding.");
      check(
        current.members.some((x) => x.userId === decision.owner),
        "Choose a current finance member",
      );
      const { platform, po, rule, reason, docs } = signal;
      await this.db.insertOne("revenueEvents", {
        organizationId,
        id: randomUUID(),
        sequence: revision + 1,
        actor: user.id,
        createdAt: new Date().toISOString(),
        payload: {
          kind: "review",
          review: { ...decision, platform, po, rule, reason, refs: docs.map((x) => x.id) },
        },
      });
      return { recorded: true };
    });
  }
}

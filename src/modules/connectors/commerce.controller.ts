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
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { append, check, parseRows } from "../tax/finance";
import { financeSources } from "../tax/finance.controller";
import {
  kinds,
  channels,
  providers,
  custom,
  header,
  submission,
  stage,
  validate,
  journal,
  reconcile,
  type CommerceEvent,
} from "./commerce";
const revision = z.number().int().nonnegative();
const review = { target: z.string().uuid(), note: z.string().trim().min(3).max(300), revision };
const command = z.discriminatedUnion("kind", [
  submission.extend({ kind: z.literal("stage"), revision }),
  z.object({ ...review, kind: z.literal("accept") }),
  z.object({ ...review, kind: z.literal("reject") }),
  z.object({ ...review, kind: z.literal("void") }),
  z.object({ kind: z.literal("post"), key: z.string().length(64), books: revision, revision }),
]);
@ApiTags("India commerce")
@ApiAuthSecurity()
@Controller("commerce")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class CommerceController {
  constructor(private db: DatabaseService) {}
  private async context(u: User) {
    const id = u.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id });
    check(org && org.workspaceMode !== "SANDBOX", "Choose a live workspace to reconcile orders");
    const rule = org.accessRules?.find((x) => x.userId === u.id);
    if (rule && !rule.read.includes("finance"))
      throw new ForbiddenException("Finance access required");
    const events = await journal(this.db, id),
      books = await this.db.findMany(
        "financeEvents",
        { organizationId: id },
        { sort: { sequence: 1 } },
      );
    check(
      books.every((e, i) => e.sequence === i + 1),
      "Finance journal sequence gap",
    );
    return { org, id, events, books, rule };
  }
  @Get()
  @ApiOperation({
    summary: "Reconcile Indian orders, trade deductions, COD, returns and bank allocations",
  })
  @ApiOkResponse({ description: "Review queue and financial amounts in integer paise" })
  read(@CurrentUser() u: User) {
    return this.db.readSnapshot(async () => {
      const { events, books, rule } = await this.context(u);
      return {
        ...reconcile(events, books),
        kinds,
        channels,
        providers,
        custom,
        header,
        posting: !rule || (rule.write.includes("finance") && rule.approve),
      };
    });
  }
  @Post()
  @ApiOperation({
    summary: "Stage or review a commerce file, or post a verified sales invoice to Finance",
  })
  @ApiOkResponse({ description: "Recorded import, review or journal entry" })
  write(@CurrentUser() u: User, @Body() raw: unknown) {
    const result = command.safeParse(raw);
    check(result.success, "Check the batch, revision, columns and required review note");
    const x = result.data;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(u.activeOrganizationId);
      const { org, id, events, books, rule } = await this.context(u);
      if (events.length !== x.revision)
        throw new ConflictException("Commerce data changed. Refresh first.");
      if (x.kind === "stage") return stage(this.db, id, u.id, { csv: x.csv, source: x.source });
      const view = reconcile(events, books);
      if (x.kind === "post") {
        if (rule && (!rule.write.includes("finance") || !rule.approve))
          throw new ForbiddenException("Finance posting rights required");
        if (books.length !== x.books)
          throw new ConflictException("Finance journal changed. Review again.");
        const item = view.orders.find((r) => r.key === x.key);
        const sale = item?.items.find((r) => r.sale)?.sale;
        check(item?.canPost && sale, "Missing invoice data, existing posting or returned order");
        const [row] = parseRows("SALE", sale);
        check(
          !org.lockedTaxPeriods?.some(
            (l) => l.taxPeriod === row.date.slice(0, 7) && l.status === "LOCKED",
          ),
          "Tax period locked",
        );
        append(books, row, await financeSources(this.db, id), u, resolveEffectiveRole(u, org));
        const event = books[books.length - 1];
        await this.db.insertOne("financeEvents", event);
        return { id: event.id, posted: true };
      }
      const batch = view.batches.find((b) => b.id === x.target);
      check(
        batch && batch.status === (x.kind === "void" ? "accept" : "pending"),
        "Batch no longer eligible",
      );
      if (x.kind === "accept")
        validate([
          ...view.batches.filter((b) => b.status === "accept").flatMap((b) => b.rows),
          ...batch.rows,
        ]);
      if (x.kind === "void")
        check(
          !view.orders.some(
            (o) => o.items.some((r) => r.batch === batch.id && r.sale) && o.hasInvoice,
          ),
          "Review or reverse the linked invoice in Finance before voiding",
        );
      const event: CommerceEvent = {
        id: randomUUID(),
        organizationId: id,
        sequence: events.length + 1,
        createdAt: new Date().toISOString(),
        actor: u.id,
        payload: { kind: x.kind, target: x.target, note: x.note },
      };
      await this.db.insertOne("commerceEvents", event);
      return { id: event.id };
    });
  }
}

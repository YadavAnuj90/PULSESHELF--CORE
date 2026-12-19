import { Body, Controller, Get, Post, Query, UseGuards, ConflictException } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import {
  ApiAuthSecurity,
  ApiValidationError,
  ApiZodBody,
} from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { paisa } from "../../common/finance";
import type { User } from "../../database/database.types";
import { DatabaseService } from "../../database/database.service";
import { append, check, norm, parseRows, reportBooks, today, type Sources } from "./finance";
const FinanceWriteSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    kind: z.string(),
    csv: z.string().max(300000),
  })
  .strict();

@ApiTags("Finance Desk")
@ApiAuthSecurity()
@Controller("finance")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class FinanceController {
  constructor(private readonly db: DatabaseService) {}
  private async context(u: User) {
    const organizationId = u.activeOrganizationId,
      org = await this.db.findOne("organizations", { id: organizationId });
    check(org && org.workspaceMode !== "SANDBOX", "Finance desk requires a live workspace");
    const events = await this.db.findMany(
      "financeEvents",
      { organizationId },
      { sort: { sequence: 1 } },
    );
    check(
      events.every((e, i) => e.sequence === i + 1),
      "Journal sequence gap",
    );
    return { org, events, s: await financeSources(this.db, organizationId) };
  }
  @Get()
  @ApiOperation({
    summary:
      "Report live accounting books, TCS/TDS/ITC balances, and bank settlement tie-outs for a YYYY-MM period",
  })
  @ApiQuery({
    name: "period",
    required: false,
    description: "Month in YYYY-MM format",
    example: "2026-10",
  })
  @ApiOkResponse({ description: "Finance desk close summary." })
  async read(@CurrentUser() u: User, @Query("period") period = today().slice(0, 7)) {
    check(
      /^20\d\d-(0[1-9]|1[012])$/.test(period) && period <= today().slice(0, 7),
      "Select a current or past month",
    );
    const { events, s } = await this.context(u);
    return reportBooks(events, s, period);
  }
  @Post()
  @ApiOperation({
    summary:
      "Append optimistic-locked finance ledger CSV rows (enforces locked tax period protection)",
  })
  @ApiZodBody(FinanceWriteSchema)
  @ApiOkResponse({ description: "Posted finance events count and new revision." })
  @ApiValidationError()
  async write(@CurrentUser() u: User, @Body() body: unknown) {
    const data = FinanceWriteSchema.safeParse(body);
    check(data.success, "Provide revision, kind and CSV");
    const { revision, kind, csv } = data.data;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(u.activeOrganizationId);
      const { org, events, s } = await this.context(u);
      if (events.length !== revision)
        throw new ConflictException("Books changed. Reload before posting.");
      const rows = parseRows(kind, csv);
      for (const row of rows) {
        check(
          !org.lockedTaxPeriods?.some(
            (x) => x.taxPeriod === row.date.slice(0, 7) && x.status === "LOCKED",
          ) || ["REVIEW", "LOCK", "REOPEN", "ERP", "CONFIRM", "REMINDER"].includes(kind),
          "Tax period locked",
        );
        append(events, row, s, u, resolveEffectiveRole(u, org));
      }
      await this.db.insertMany("financeEvents", events.slice(revision));
      return { revision: events.length, posted: rows.length };
    });
  }
}

export async function financeSources(
  db: DatabaseService,
  organizationId: string,
): Promise<Sources> {
  const f = { organizationId };
  const invoices = (await db.findMany("investigations", f)).flatMap(({ payload: p }) =>
    p.kind === "source"
      ? p.docs
          .filter((x) => x.kind === "Invoice")
          .map((x) => ({
            id: x.id,
            platform: norm(x.platform),
            po: norm(x.po),
            invoice: norm(x.ref),
            gstin: x.raw?.gstin ? norm(x.raw.gstin) : undefined,
            amount: x.amount,
            date: x.date,
          }))
      : [],
  );
  const payouts = (await db.findMany("payoutRecords", f)).map((x) => ({
    id: x.id,
    platform: norm(x.platform),
    po: norm(x.poNumber),
    sku: norm(x.internalSku),
    date: x.payoutDate,
    amount: paisa(x.netPaidInr),
  }));
  const cases = await db.findMany("reconciliations", f);
  const reserved = new Set(
    cases.flatMap((x) => {
      const ledger = x.allocationLedger ?? [];
      const reversed = new Set(ledger.map((e) => e.reverses));
      return ledger
        .filter((e) => e.entryType === "BANK_UTR" && !reversed.has(e.id))
        .map((e) => norm(e.referenceNumber));
    }),
  );
  const credits = (await db.findMany("bankSettlements", f)).map((x) => ({
    id: x.id,
    platform: norm(x.platform),
    utr: norm(x.utrNumber),
    date: x.settlementDate,
    amount: paisa(x.bankCreditInr),
    claimed: !!x.recoveryClaimId || reserved.has(norm(x.utrNumber)),
  }));
  const recoveries = cases.flatMap((x) =>
    (x.workflow?.verified ?? [])
      .filter(
        (v) =>
          !x.allocationLedger?.some((a) => a.reverses === v.entryId) &&
          credits.some((b) => b.id === v.bankId && b.claimed),
      )
      .map((v) => ({
        id: v.entryId,
        claim: x.id,
        platform: norm(x.platform),
        amount: v.amount,
        utr: norm(v.utr),
        bankId: v.bankId,
        date: credits.find((b) => b.id === v.bankId)!.date,
      })),
  );
  return { invoices, payouts, credits, recoveries, reserved };
}

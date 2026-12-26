import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import {
  ApiAuthSecurity,
  ApiValidationError,
  ApiZodBody,
} from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { DatabaseService } from "../../database/database.service";
import type { User } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { PLAN_CATALOG } from "../billing/billing.service";
import { AssuranceService } from "./assurance.service";
import { claimReport } from "../../database/claim-report";
const areas = [
  "workspace/overview",
  "enterprise",
  "commerce",
  "benchmarks",
  "platform",
  "revenue",
  "success",
  "imports",
  "jobs",
  "skus",
  "connectors",
  "connectors/marketplace",
  "operations",
  "growth",
  "growth/ads",
  "supply",
  "finance",
  "tax",
  "actions",
  "reconciliation",
  "claims",
  "investigations",
  "margins",
  "market",
  "profitability",
  "simulator",
  "rate-cards",
  "audit-logs",
  "notifications",
] as const;
const text = z.string().trim().min(1).max(140);
const reviewSchema = z
  .object({ id: text, fingerprint: z.string().regex(/^[a-f0-9]{64}$/), reference: text })
  .strict();
const command = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("policy"),
    users: z.array(text).min(1).max(100),
    department: text,
    profile: text,
    read: z.array(z.enum(areas)),
    write: z.array(z.enum(areas)),
    approve: z.boolean(),
    reset: z.boolean(),
  }),
  z.object({
    kind: z.literal("create"),
    subject: text,
    details: z.string().trim().min(1).max(3000),
  }),
  z.object({
    kind: z.literal("change"),
    ids: z.array(text).min(1).max(100),
    owner: text,
    status: z.enum(["Open", "Investigating", "Closed"]),
    note: z.string().trim().min(1).max(1000),
  }),
  z.object({ kind: z.literal("retention"), days: z.number().int().min(30).max(3650) }),
  z.object({ kind: z.literal("purge"), confirm: z.literal("DELETE CLOSED TICKETS") }),
]);
export type Ticket = {
  id: string;
  organizationId: string;
  author: string;
  owner: string;
  subject: string;
  details: string;
  createdAt: string;
  updatedAt: string;
  status: string;
  comments: { at: string; author: string; note: string }[];
};
const EnterpriseFiltersSchema = z.object({
  asOf: z.string().date().optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  platform: text.optional(),
  status: text.optional(),
  q: text.optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  sort: z.enum(["amount", "due", "date"]).default("amount"),
});

@ApiTags("Enterprise")
@ApiAuthSecurity()
@Controller("enterprise")
@UseGuards(JwtAuthGuard, RolesGuard)
export class EnterpriseController {
  constructor(
    private db: DatabaseService,
    private audit: AuditService,
    private checks: AssuranceService,
  ) {}
  @Get("checks")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Read the latest twenty financial validation runs" })
  listChecks(@CurrentUser() u: User) {
    return this.checks.list(u);
  }
  @Post("checks")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Validate case history and journal balances without changing entries" })
  runChecks(@CurrentUser() u: User) {
    return this.checks.run(u);
  }
  @Post("checks/review")
  @Roles("ca")
  @ApiOperation({ summary: "Record an independent review of a specific financial check" })
  @ApiZodBody(reviewSchema)
  review(@CurrentUser() u: User, @Body() raw: unknown) {
    const p = reviewSchema.safeParse(raw);
    if (!p.success)
      throw new BadRequestException("Enter a review reference and choose a completed check");
    return this.checks.review(u, p.data.id, p.data.fingerprint, p.data.reference);
  }
  @Get("account")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary: "Fetch active owner status, department access rule, plan limits, and paidUntil",
  })
  @ApiOkResponse({ description: "Account and department policy details." })
  async account(@CurrentUser() u: User) {
    const org = (await this.db.findOne("organizations", { id: u.activeOrganizationId }))!;
    return {
      owner: org.ownerUserId === u.id,
      access: org.accessRules?.find((x) => x.userId === u.id),
      plan: org.plan,
      limits: PLAN_CATALOG[org.plan],
      paidUntil: org.paidUntil,
    };
  }
  @Get()
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Query enterprise financial controls, reconciliation queue, support tickets, and invoices",
  })
  @ApiQuery({ name: "asOf", required: false, description: "End of day in India, YYYY-MM-DD" })
  @ApiQuery({ name: "from", required: false, description: "Start date (YYYY-MM-DD)" })
  @ApiQuery({ name: "to", required: false, description: "End date (YYYY-MM-DD)" })
  @ApiQuery({ name: "platform", required: false })
  @ApiQuery({ name: "status", required: false })
  @ApiQuery({ name: "q", required: false })
  @ApiQuery({ name: "page", required: false, type: Number, example: 1 })
  @ApiQuery({ name: "sort", required: false, enum: ["amount", "due", "date"] })
  @ApiOkResponse({ description: "Enterprise report & governance view." })
  async view(@CurrentUser() u: User, @Query() raw: unknown) {
    const filters = EnterpriseFiltersSchema.safeParse(raw);
    if (!filters.success) throw new BadRequestException("Check report filters");
    const f = filters.data,
      organizationId = u.activeOrganizationId;
    const [org, tickets, invoices] = await Promise.all([
      this.db.findOne("organizations", { id: organizationId }),
      this.db.findMany("tickets", { organizationId }, { sort: { updatedAt: -1 } }),
      this.db.findMany(
        "subscriptionInvoices",
        { organizationId },
        { sort: { issuedAt: -1 }, limit: 5 },
      ),
    ]);
    if (!org || org.workspaceMode === "SANDBOX")
      throw new ForbiddenException("Use a live workspace");
    const result = await claimReport(this.db, organizationId, f);
    const days = org.supportDays ?? 365;
    return {
      ...result,
      members: org.members ?? [],
      areas,
      tickets,
      days,
      eligible: tickets.filter(
        (t) => t.status === "Closed" && Date.parse(t.updatedAt) < Date.now() - days * 86400000,
      ).length,
      policies: org.accessRules ?? [],
      owner: org.ownerUserId,
      invoices: invoices.map((i) => ({
        id: i.invoiceNumber,
        at: i.issuedAt,
        status: i.status,
        amount: i.totalAmountInr,
      })),
    };
  }
  @Post()
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Execute enterprise command (department policy, support ticket create/change, retention, or purge)",
  })
  @ApiZodBody(command)
  @ApiOkResponse({ description: "Command executed and logged to AuditLog." })
  @ApiValidationError()
  async write(@CurrentUser() u: User, @Body() raw: unknown) {
    const p = command.safeParse(raw);
    if (!p.success) throw new BadRequestException("Invalid details or missing confirmation");
    const x = p.data,
      organizationId = u.activeOrganizationId;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(organizationId);
      const org = await this.db.findOne("organizations", { id: organizationId });
      if (!org || org.workspaceMode === "SANDBOX") throw new ForbiddenException();
      const now = new Date().toISOString();
      let ids: string[] = [];
      if (x.kind === "create") {
        const id = randomUUID();
        await this.db.insertOne("tickets", {
          id,
          organizationId,
          createdAt: now,
          updatedAt: now,
          owner: org.ownerUserId,
          author: u.email,
          subject: x.subject,
          details: x.details,
          status: "Open",
          comments: [],
        });
        ids = [id];
      } else if (x.kind === "change") {
        if (
          !org.members?.some(
            (m) =>
              m.userId === x.owner &&
              ["ca", "founder"].includes(m.role) &&
              org.memberIds.includes(m.userId),
          )
        )
          throw new BadRequestException("Choose a finance member");
        for (const id of new Set(x.ids)) {
          const t = await this.db.findOne("tickets", { organizationId, id });
          if (!t) throw new ConflictException("Ticket unavailable");
          await this.db.updateOne(
            "tickets",
            { organizationId, id },
            {
              owner: x.owner,
              status: x.status,
              updatedAt: now,
              comments: [...t.comments, { author: u.email, note: x.note, at: now }],
            },
          );
          ids.push(id);
        }
      } else {
        if (org.ownerUserId !== u.id)
          throw new ForbiddenException("Only the workspace owner may change controls");
        if (x.kind === "policy") {
          const { users, department, profile, read, write, approve } = x;
          if (
            users.some((id) => !org.memberIds.includes(id) || id === u.id) ||
            write.some((a) => !read.includes(a))
          )
            throw new BadRequestException(
              "Choose other members and include read access for every edit permission",
            );
          const rules = (org.accessRules ?? []).filter((a) => !users.includes(a.userId));
          if (!x.reset)
            for (const userId of new Set(users))
              rules.push({ userId, department, profile, read, write, approve });
          await this.db.updateOne("organizations", { id: organizationId }, { accessRules: rules });
          ids = users;
        } else if (x.kind === "retention")
          await this.db.updateOne("organizations", { id: organizationId }, { supportDays: x.days });
        else {
          const cutoff = Date.now() - (org.supportDays ?? 365) * 86400000;
          for (const t of await this.db.findMany("tickets", { organizationId, status: "Closed" })) {
            if (Date.parse(t.updatedAt) >= cutoff) continue;
            await this.db.deleteMany("tickets", { organizationId, id: t.id });
            ids.push(t.id);
          }
        }
      }
      await this.audit.record({
        organizationId,
        actor: u,
        resourceType: x.kind === "policy" ? "access" : "support",
        action: x.kind === "policy" ? "ACCESS_CHANGED" : "SUPPORT_CHANGED",
        details: x.kind === "policy" || x.kind === "retention" ? { ...x } : { kind: x.kind, ids },
      });
      return { ok: true, count: ids.length };
    });
  }
}

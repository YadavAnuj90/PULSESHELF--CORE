import {
  Body,
  Controller,
  Get,
  Post,
  UseGuards,
  ConflictException,
  UnauthorizedException,
  Injectable,
} from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthSecurity, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import type { User } from "../../database/database.types";
import { DatabaseService } from "../../database/database.service";
import { check } from "../tax/finance";
import { feed, receipt, saving, requestAction, append, actions, rows, report } from "./market";
const providerBody = z.union([
  feed,
  receipt,
  saving,
  z.object({ kind: z.literal("pending") }).strict(),
]);
const manual = z
  .object({
    revision: z.number().int().nonnegative(),
    source: z.string().trim().min(2).max(140),
    authorized: z.literal(true),
    data: z.union([feed, requestAction]),
  })
  .strict();
const envelope = z
  .object({
    organizationId: z.string().regex(/^[\w-]+$/),
    timestamp: z.string().regex(/^\d{13}$/),
    content: z.string().max(350000),
    signature: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
function provider(id: string) {
  try {
    const map = JSON.parse(process.env.MARKET_FEEDS_JSON || "{}");
    if (!Object.hasOwn(map, id)) return null;
    return z
      .object({ secret: z.string().min(32), source: z.string().trim().min(2).max(140) })
      .parse(map[id]);
  } catch {
    return null;
  }
}
@Injectable()
export class MarketService {
  constructor(private readonly db: DatabaseService) {}
  async load(organizationId: string) {
    const org = await this.db.findOne("organizations", { id: organizationId });
    check(org && org.workspaceMode !== "SANDBOX", "Market intelligence requires a live workspace");
    const events = await this.db.findMany(
      "marketEvents",
      { organizationId },
      { sort: { sequence: 1 } },
    );
    check(
      events.every((e, i) => e.sequence === i + 1),
      "Incomplete source register",
    );
    return events;
  }
  async save(
    data: Parameters<typeof append>[1],
    ctx: Parameters<typeof append>[2],
    expected?: number,
  ) {
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(ctx.organizationId);
      const events = await this.load(ctx.organizationId);
      if (expected !== undefined && expected !== events.length)
        throw new ConflictException("Observations changed. Reload first.");
      const added = append(events, data, ctx);
      await this.db.insertMany("marketEvents", added);
      return {
        revision: events.length + added.length,
        count: added.length,
        ids: added.map((e) => e.id),
      };
    });
  }
}
@ApiTags("Market Intelligence")
@ApiAuthSecurity()
@Controller("market")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca")
export class MarketController {
  constructor(private readonly service: MarketService) {}
  @Get()
  @ApiOperation({ summary: "Get dark-store shelf availability, pricing, and competitor observations report" })
  @ApiOkResponse({ description: "Market intelligence summary and provider status." })
  async read(@CurrentUser() u: User) {
    const id = u.activeOrganizationId;
    return { ...report(await this.service.load(id)), provider: provider(id)?.source ?? null };
  }
  @Post()
  @ApiOperation({ summary: "Submit authorized shelf feed or campaign action request" })
  @ApiZodBody(manual)
  @ApiOkResponse({ description: "Market event appended." })
  @ApiValidationError()
  async write(@CurrentUser() u: User, @Body() raw: unknown) {
    const r = manual.safeParse(raw);
    check(r.success, "Provide the authorized source, revision and a valid file or action");
    const { source, data, revision } = r.data;
    if (data.kind === "request")
      check(
        provider(u.activeOrganizationId),
        "Configure a signed provider before requesting campaign changes",
      );
    return this.service.save(
      data,
      {
        organizationId: u.activeOrganizationId,
        actor: u.email,
        authorId: u.id,
        source,
        signed: false,
      },
      revision,
    );
  }
}
@ApiTags("Webhooks")
@Controller("market-feed")
export class MarketFeedController {
  constructor(private readonly service: MarketService) {}
  @Post()
  @ApiOperation({ summary: "HMAC-signed external market telemetry & campaign-action pull receiver" })
  @ApiZodBody(envelope)
  @ApiOkResponse({ description: "Telemetry ingested or pending campaign actions returned." })
  async receive(@Body() raw: unknown) {
    const r = envelope.safeParse(raw);
    if (!r.success) throw new UnauthorizedException();
    const { organizationId, timestamp, content, signature } = r.data;
    const p = provider(organizationId);
    if (!p || Math.abs(Date.now() - Number(timestamp)) > 300000) throw new UnauthorizedException();
    const mac = createHmac("sha256", p.secret)
      .update(organizationId + "\n" + timestamp + "\n" + content)
      .digest();
    if (!timingSafeEqual(mac, Buffer.from(signature, "hex"))) throw new UnauthorizedException();
    let decoded: unknown;
    try {
      decoded = JSON.parse(content);
    } catch {
      decoded = null;
    }
    const msg = providerBody.safeParse(decoded);
    check(msg.success, "Invalid provider payload");
    if (msg.data.kind === "pending") {
      const pending = actions(rows(await this.service.load(organizationId))).filter(
        (x) => x.state === "PENDING",
      );
      return {
        pending: pending.map((x) => ({
          request: x.id,
          platform: x.platform,
          campaign: x.campaign,
          action: x.action,
          reason: x.reason,
        })),
      };
    }
    return this.service.save(msg.data, {
      organizationId,
      source: p.source,
      signed: true,
      actor: p.source,
      authorId: "market-feed",
    });
  }
}

import {account,meter,access as billingAccess} from "../billing/policy";
import {
  Controller,
  Get,
  Post,
  Body,
  Headers,
  UnauthorizedException,
  ForbiddenException,
  Injectable,
  Logger,
  Res,
  Query,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiOkResponse } from "@nestjs/swagger";
import type { Response } from "express";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseService } from "../../database/database.service";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { safeFetch } from "../../common/utils/ssrf-guard.util";
import {
  sha256Hex,
  randomToken,
  decryptSecret,
  signDeveloperJwt,
  verifyDeveloperJwt,
} from "../../common/utils/crypto.util";
import {
  append,
  events,
  records,
  live,
  summary,
  destinations,
  permitted,
  workflows,
  type PlatformEvent,
} from "./platform";
import { today, check } from "../tax/finance";
import { z } from "zod";

import { stage } from "../connectors/commerce";
const invalid = () => new UnauthorizedException("Invalid or expired developer credential");
async function eligible(db: DatabaseService, orgId: string, e: PlatformEvent, sandbox: boolean) {
  const org = await db.findOne("organizations", { id: orgId });
  const u = await db.findOne("users", { id: e.actor });
  if (
    !org ||
    org.suspended ||
    !u ||
    org.ownerUserId !== e.actor ||
    !permitted(org, u) ||
    (!sandbox && org.workspaceMode === "SANDBOX") ||
    !billingAccess(await account(db,org)).writable
  )
    throw invalid();
}
async function payload(
  db: DatabaseService,
  orgId: string,
  scope: string,
  sandbox: boolean,
  all: PlatformEvent[],
  before?: string,
) {
  if (scope === "audit") {
    const items = sandbox
      ? []
      : await db.findMany(
          "auditLogs",
          { organizationId: orgId, ...(before ? { createdAt: { $lt: before } } : {}) },
          { sort: { createdAt: -1 }, limit: 101 },
        );
    return {
      sandbox,
      items: items
        .slice(0, 100)
        .map(({ id, createdAt, actorUserId, action, resourceType, entryHash, prevHash }) => ({
          id,
          createdAt,
          actorUserId,
          action,
          resourceType,
          entryHash,
          prevHash,
        })),
      before: items.length > 100 ? items[99].createdAt : null,
    };
  }
  if (sandbox)
    return {
      sandbox: true,
      asOf: today(),
      currency: "INR",
      unit: "paise",
      values: {
        sales: 100000,
        fees: 5000,
        receivables: 30000,
        cash: 65000,
        outstanding: 10000,
        recovered: 2500,
        writtenOff: 0,
      },
      alerts: [],
    };
  const s = await summary(db, orgId);
  return {
    sandbox: false,
    asOf: today(),
    currency: "INR",
    unit: "paise",
    values: s.values,
    alerts: workflows(all, s)
      .filter((x) => x.status === "Pending")
      .map((x) => ({ id: x.id, name: x.rule.name, version: x.version, result: x.result })),
  };
}

@ApiTags("Developer API v1")
@Controller("v1")
export class DeveloperController {
  constructor(private db: DatabaseService) {}
  private async authorize(
    raw: string,
    type: "key" | "token" | "oauth",
    scope?: string,
    before?: string,
    upload?: unknown,
  ) {
    let id = "";
    let ref: Awaited<ReturnType<DatabaseService["findOne"]>> | null = null;
    if (type === "token") {
      const devClaims = verifyDeveloperJwt(raw);
      if (!devClaims?.jti) throw invalid();
      id = devClaims.jti;
      ref = await this.db.findOne("platformEvents", { id });
      if (
        !ref?.vault ||
        ref.payload.kind !== "token" ||
        !timingSafeEqual(Buffer.from(sha256Hex(raw)), Buffer.from(ref.vault))
      ) {
        throw invalid();
      }
    } else {
      const [keyId, secret, ...extra] = raw.split(".");
      if (
        !z.string().uuid().safeParse(keyId).success ||
        !secret ||
        extra.length ||
        !/^[a-f0-9]{64}$/.test(secret)
      ) {
        throw invalid();
      }
      id = keyId;
      ref = await this.db.findOne("platformEvents", { id });
      if (
        !ref?.vault ||
        ref.payload.kind !== "client" ||
        !timingSafeEqual(Buffer.from(sha256Hex(secret)), Buffer.from(ref.vault))
      ) {
        throw invalid();
      }
    }
    const orgId = ref.organizationId;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(orgId);
      const all = await events(this.db, orgId);
      const parent = ref!.payload.kind === "token" ? ref!.payload.client : id;
      const e = records(live(all), "client").find((x) => x.id === parent);
      if (
        !e ||
        e.payload.mode !== (type === "key" ? "key" : "oauth") ||
        (ref!.payload.kind === "token" && ref!.payload.expires <= Date.now())
      )
        throw invalid();
      await eligible(this.db, orgId, e, e.payload.sandbox);
      if (scope !== undefined && scope !== e.payload.scope)
        throw new ForbiddenException("Scope denied");
      if(type!=="oauth"&&!e.payload.sandbox)await meter(this.db,orgId,"api");
      if (type === "oauth") {
        const key = randomUUID();
        const token = signDeveloperJwt(
          {
            sub: parent,
            orgId,
            jti: key,
            scope: e.payload.scope,
          },
          3600,
        );
        await append(
          this.db,
          orgId,
          all.length + 1,
          parent,
          { kind: "token", client: parent, expires: Date.now() + 3600000 },
          sha256Hex(token),
          key,
        );
        return {
          access_token: token,
          token_type: "Bearer",
          expires_in: 3600,
          scope: e.payload.scope,
        };
      }
      if (scope === "commerce:submit") {
        const org = await this.db.findOne("organizations", { id: orgId });
        const rule = org?.accessRules?.find((r) => r.userId === e.actor);
        if (rule && !rule.write.includes("commerce"))
          throw new ForbiddenException("Commerce submission denied");
      }
      const response =
        scope === "commerce:submit"
          ? await stage(this.db, orgId, "client:" + parent, upload, e.payload.sandbox)
          : await payload(this.db, orgId, e.payload.scope, e.payload.sandbox, all, before);
      await append(this.db, orgId, all.length + 1, parent, {
        kind: "usage",
        client: parent,
        scope: e.payload.scope,
      });
      return response;
    });
  }
  @Post("oauth/token")
  @ApiOperation({
    summary: "Exchange client credentials using HTTP Basic and grant_type=client_credentials",
  })
  @ApiOkResponse({ description: "Scoped one-hour bearer token" })
  async token(
    @Headers("authorization") auth: string,
    @Body() input: unknown,
    @Res() res: Response,
  ) {
    const parsed = z
      .object({ grant_type: z.literal("client_credentials"), scope: z.string().optional() })
      .safeParse(input);
    if (!parsed.success) return res.status(400).json({ error: "unsupported_grant_type" });
    try {
      const value = auth?.startsWith("Basic ")
        ? Buffer.from(auth.slice(6), "base64").toString().replace(":", ".")
        : "";
      return res.status(200).json(await this.authorize(value, "oauth", parsed.data.scope));
    } catch (e) {
      if (e instanceof UnauthorizedException)
        return res.set("WWW-Authenticate", "Basic").status(401).json({ error: "invalid_client" });
      if (e instanceof ForbiddenException) return res.status(400).json({ error: "invalid_scope" });
      throw e;
    }
  }
  private access(auth: string, key: string, scope: string, before?: string) {
    return auth?.startsWith("Bearer ")
      ? this.authorize(auth.slice(7), "token", scope, before)
      : this.authorize(key || "", "key", scope, before);
  }
  @Post("commerce")
  @ApiOperation({
    summary: "Submit a normalized India commerce CSV for human review with commerce:submit",
  })
  @ApiOkResponse({ description: "Pending batch ID or sandbox validation only" })
  submit(
    @Headers("authorization") auth: string,
    @Headers("x-api-key") key: string,
    @Body() body: unknown,
  ) {
    return auth?.startsWith("Bearer ")
      ? this.authorize(auth.slice(7), "token", "commerce:submit", undefined, body)
      : this.authorize(key || "", "key", "commerce:submit", undefined, body);
  }
  @Get("summary")
  @ApiOperation({
    summary: "Workspace balances and open rule alerts using X-API-Key or OAuth bearer",
  })
  @ApiOkResponse({ description: "Financial snapshot in integer paise" })
  read(@Headers("authorization") auth: string, @Headers("x-api-key") key: string) {
    return this.access(auth, key, "summary");
  }
  @Get("audit")
  @ApiOperation({ summary: "Export audit metadata newest first, using the before cursor" })
  @ApiOkResponse({ description: "Up to 100 redacted audit entries and an optional cursor" })
  audit(
    @Headers("authorization") auth: string,
    @Headers("x-api-key") key: string,
    @Query("before") before?: string,
  ) {
    check(!before || z.string().datetime().safeParse(before), "Invalid audit cursor");
    return this.access(auth, key, "audit", before);
  }
}
@Injectable()
export class PlatformWorker {
  constructor(
    private db: DatabaseService,
    private controls: PlatformControlsService,
  ) {}
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  onModuleInit() {
    if (process.env.NODE_ENV !== "test" && process.env.PLATFORM_WORKER === "on")
      this.timer = setInterval(
        () => void this.tick().catch(() => Logger.warn("Platform delivery cycle failed")),
        60000,
      );
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (await this.controls.isPaused("pauseOutboundAlerts")) return;
      const configured = destinations();
      if (!configured.length) return;
      const hooks = records(
        await this.db.findMany(
          "platformEvents",
          this.db.driverInfo.mongoConnected ? { "payload.kind": "hook" } : {},
        ),
        "hook",
      );
      for (const hook of hooks) {
        const { organizationId: id, payload: h } = hook;
        if (!configured.includes(h.destination) || !hook.vault) continue;
        try {
          const snapshot = await this.db.readSnapshot(async () => {
            const all = await events(this.db, id);
            if (!live(all).some((e) => e.id === hook.id)) return;
            await eligible(this.db, id, hook, false);
            const data = await payload(this.db, id, h.scope, false, all);
            const digest = sha256Hex(JSON.stringify([hook.id, data]));
            const latest = records(all, "delivery")
              .filter((x) => x.payload.hook === hook.id)
              .at(-1);
            if (latest?.payload.digest === digest && latest.payload.ok) return;
            return { digest, data };
          });
          if (!snapshot) continue;
          const body = JSON.stringify({ id: snapshot.digest, type: h.scope, data: snapshot.data });
          const ts = String(Date.now()),
            sig = createHmac("sha256", decryptSecret(hook.vault))
              .update(ts + "." + body)
              .digest("hex");
          let ok = false;
          try {
            const result = await safeFetch(h.destination, {
              method: "POST",
              body,
              signal: AbortSignal.timeout(8000),
              headers: {
                "content-type": "application/json",
                "x-ps-time": ts,
                "x-ps-signature": sig,
              },
            });
            ok = result.ok;
            await result.body?.cancel();
          } catch {
            ok = false;
          }
          await this.db.runTransaction(async () => {
            await this.db.lockFinance(id);
            const history = await events(this.db, id);
            if (history.some((e) => e.id === hook.id))
              await append(this.db, id, history.length + 1, "worker", {
                kind: "delivery",
                hook: hook.id,
                digest: snapshot.digest,
                ok,
              });
          });
        } catch {
          Logger.warn("Webhook unavailable or no longer authorized");
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

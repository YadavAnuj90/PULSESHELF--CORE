import { reconstructOmsState } from "./oms-enterprise";
import { planning, scenario } from "./planning";
import { Body, Query, Controller, Get, Post, UseGuards, ConflictException } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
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
import type { User } from "../../database/database.types";
import { DatabaseService } from "../../database/database.service";
import { check } from "../tax/finance";
import { action, change, report, revision, type Data } from "./supply";
const SupplyWriteSchema = z.object({ revision: z.string(), action }).strict();

@ApiTags("Supply & Simulator")
@ApiAuthSecurity()
@Controller("supply")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class SupplyController {
  constructor(private readonly db: DatabaseService) {}
  async read(u: User) {
    const f = { organizationId: u.activeOrganizationId };
    const org = await this.db.findOne("organizations", { id: f.organizationId });
    check(org && org.workspaceMode !== "SANDBOX", "Supply desk requires a live workspace");
    const role = resolveEffectiveRole(u, org);
    return {d:await this.load(f.organizationId),role}
  }
  async load(organizationId:string){
    const f={organizationId};
    const oms=await this.db.findMany("operationsEvents",f,{sort:{sequence:1}});
    const state=reconstructOmsState(oms);
    const holds=new Set<string>();
    for(const {payload} of oms){
      if(payload.kind!=="wmsRecall")continue;
      const key=JSON.stringify([payload.recall.sku,payload.recall.batchNumber]);
      if(payload.recall.active)holds.add(key);
      else holds.delete(key);
    }
    const d: Data = {
      oms: {wmsHolds:[...holds],rules:state.rules,meta:[...state.meta.values()],created:oms.flatMap(e=>e.payload.kind==="omsOrderCreated"?[e.payload.poId]:[])},
      supplyEvents: await this.db.findMany("supplyEvents", f, { sort: { sequence: 1 } }),
      inventoryBatches: await this.db.findMany("inventoryBatches", f),
      sorSnapshots: await this.db.findMany("sorSnapshots", f),
      poRecords: await this.db.findMany("poRecords", f),
      grnRecords: await this.db.findMany("grnRecords", f),
      skus: await this.db.findMany("skus", f),
      rateCards: await this.db.findMany("rateCards", f),
      reconciliations: await this.db.findMany("reconciliations", f),
      payoutRecords: await this.db.findMany("payoutRecords", f),
      financeEvents: await this.db.findMany("financeEvents", f, { sort: { sequence: 1 } }),
    };
    check(
      d.supplyEvents.every((e, i) => e.sequence === i + 1),
      "Missing supply journal entry",
    );
    return d;
  }
  @Get("planning")
  @ApiOperation({
    summary: "Forecast demand, simulate replenishment and compare supply performance",
  })
  @ApiOkResponse({
    description: "Read-only recommendations and finance-authorized estimates in paise",
  })
  async planningView(@CurrentUser() u: User, @Query() query: unknown) {
    const params = scenario.safeParse(query);
    check(params.success, "Check horizon, lead delay, demand and carrying rate");
    return this.db.readSnapshot(async () => {
      const { d, role } = await this.read(u);
      const stores = await this.db.findMany("darkStoreStocks", {
        organizationId: u.activeOrganizationId,
      });
      return planning(d, stores, role === "founder" || role === "ca", params.data);
    });
  }
  @Get()
  @ApiOperation({
    summary: "Load supply desk PO/ASN/FEFO/DRR report (costs masked for ops/agency_buyer)",
  })
  @ApiOkResponse({ description: "Live supply desk state." })
  async view(@CurrentUser() u: User) {
    return this.db.runTransaction(async () => {
      const { d, role } = await this.read(u);
      return report(d, role === "founder" || role === "ca");
    });
  }
  @Post()
  @ApiOperation({
    summary:
      "Execute optimistic-locked supply command (accept/reserve/inspect/dispatch/receive/rtv/recall/plan)",
  })
  @ApiZodBody(SupplyWriteSchema)
  @ApiOkResponse({ description: "Supply event persisted and FEFO lot quantities updated." })
  @ApiValidationError()
  async write(@CurrentUser() u: User, @Body() body: unknown) {
    const parsed = SupplyWriteSchema.safeParse(body);
    if (!parsed.success)
      check(
        false,
        "Check " + parsed.error.issues[0].path.join(".") + " · " + parsed.error.issues[0].message,
      );
    return this.db.runTransaction(async () => {
      const organizationId = u.activeOrganizationId;
      await this.db.lockFinance(organizationId);
      const { d, role } = await this.read(u);
      if (parsed.data.revision !== revision(d))
        throw new ConflictException("Workspace changed. Reload before submitting.");
      return this.commit(d,parsed.data.action,u,role);
    });
  }
  async commit(d:Data, input:Parameters<typeof change>[1], u:Pick<User,"activeOrganizationId"|"email"|"id">, role:string,deliveredOn?:string){
      const organizationId=u.activeOrganizationId;
      const { event, bins } = change(d, input, u, role);
      if(input.kind==="deliver"&&event.payload.delivery&&deliveredOn)event.payload.delivery.delivery=deliveredOn;
      for (const id of new Set(event.payload.changes.map((x) => x.after.lot))) {
        const lot = d.inventoryBatches.find((x) => x.id === id)!;
        const qtyAvailable = [...bins.values()]
          .filter((b) => b.lot === id)
          .reduce((n, b) => n + b.free, 0);
        check(Number.isSafeInteger(qtyAvailable), "Invalid stock total");
        const ok = await this.db.updateOne(
          "inventoryBatches",
          { id, organizationId, qtyAvailable: lot.qtyAvailable },
          { qtyAvailable, updatedAt: event.createdAt },
        );
        if (!ok) throw new ConflictException("Stock changed");
      }
      await this.db.insertOne("supplyEvents", event);
      d.supplyEvents.push(event);
      return { id: event.id, asn: event.payload.delivery?.asn };
  }
}

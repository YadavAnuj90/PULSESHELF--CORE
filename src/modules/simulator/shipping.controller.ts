import {account,access as billingAccess} from "../billing/policy";
import { Body, Controller, Post, UnauthorizedException } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";
import { ApiOperation, ApiBody } from "@nestjs/swagger";
import { z } from "zod";
import { DatabaseService } from "../../database/database.service";
import { check } from "../tax/finance";
import { event } from "./operations";
import { SupplyController } from "./supply.controller";
import { project } from "./supply";
const text = z.string().trim().min(1).max(160);
const update = z
  .object({
    id: text,
    asn: text,
    tracking: text,
    status: z.enum(["Picked up", "In transit", "Delayed", "Out for delivery", "Delivered"]),
    at: z.string().datetime({ offset: true }),
    location: text,
    proof: text.optional(),
  })
  .strict();
export type CarrierUpdate = z.infer<typeof update> & { kind: "tracking"; carrier: string };
const body = z
  .object({
    organizationId: text,
    carrier: text,
    timestamp: z.number().int(),
    content: z.string().max(3000),
    signature: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
function config(org: string) {
  try {
    return z
      .array(z.object({ carrier: text, secret: z.string().min(32) }))
      .parse(JSON.parse(process.env.CARRIER_FEEDS_JSON || "{}")[org]);
  } catch {
    return [];
  }
}
export const carriers = (id: string) => config(id).map((c) => c.carrier);
@Controller("shipping")
export class ShippingController {
  constructor(
    private db: DatabaseService,
    private supply: SupplyController,
  ) {}
  @Post("events")
  @ApiOperation({ summary: "Record a signed carrier observation for a dispatched shipment" })
  @ApiBody({
    schema: {
      type: "object",
      required: ["organizationId", "carrier", "timestamp", "content", "signature"],
      properties: {
        organizationId: { type: "string" },
        carrier: { type: "string" },
        timestamp: { type: "integer", description: "Unix milliseconds within five minutes" },
        content: { type: "string", description: "JSON-encoded carrier event with a unique ID" },
        signature: { type: "string", description: "Lowercase hex HMAC-SHA256 of the JSON array [organizationId, carrier, timestamp, content]" },
      },
    },
  })
  async receive(@Body() raw: unknown) {
    const envelope = body.safeParse(raw);
    if (!envelope.success) throw new UnauthorizedException("Invalid shipment update");
    const { organizationId, carrier, timestamp, content, signature } = envelope.data;
    const key = config(organizationId).find((c) => c.carrier === carrier)?.secret;
    if (
      !key ||
      Math.abs(Date.now() - timestamp) > 300000 ||
      !timingSafeEqual(
        Buffer.from(signature, "hex"),
        createHmac("sha256", key)
          .update(JSON.stringify([organizationId, carrier, timestamp, content]))
          .digest(),
      )
    )
      throw new UnauthorizedException("Invalid shipment update");
    let input: unknown;
    try {
      input = JSON.parse(content);
    } catch {
      check(false, "Invalid shipment data");
    }
    const parsed = update.safeParse(input);
    check(
      parsed.success && Date.parse(parsed.data.at) <= Date.now(),
      "Invalid observation or future time",
    );
    const a: CarrierUpdate = { kind: "tracking", carrier, ...parsed.data };
    const actor = {
      activeOrganizationId: organizationId,
      email: carrier,
      id: "carrier:" + carrier,
    };
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(organizationId);
      const f = { organizationId };
      const org = await this.db.findOne("organizations", { id: organizationId });
      check(
        org &&
          !org.suspended &&
          org.workspaceMode !== "SANDBOX" &&
          billingAccess(await account(this.db,org)).writable,
        "Workspace unavailable",
      );
      const history = await this.db.findMany("operationsEvents", f, { sort: { sequence: 1 } });
      const tracking = history.flatMap((e) => (e.payload.kind === "tracking" ? [e.payload] : []));
      const prior = tracking.find((t) => t.carrier === carrier && t.id === a.id);
      if (prior) {
        check(JSON.stringify(prior) === JSON.stringify(a), "Conflicting shipment update");
        return { duplicate: true };
      }
      const latest = tracking.filter((t) => t.asn === a.asn).at(-1);
      const registration = history.find(
        (e) => e.payload.kind === "registerCarrier" && e.payload.asn === a.asn,
      )?.payload;
      check(
        registration?.kind === "registerCarrier" &&
          registration.carrier === carrier &&
          registration.tracking === a.tracking,
        "Tracking number does not match the registered shipment",
      );
      check(!latest || Date.parse(latest.at) < Date.parse(a.at), "Older tracking event");
      const d = await this.supply.load(organizationId);
      const ship = project(d).ships.get(a.asn);
      const sent = d.supplyEvents.find(
        (e) => e.payload.delivery?.asn === a.asn && e.payload.input.kind === "dispatch",
      );
      check(
        ship?.state === "Dispatched" && sent && Date.parse(sent.createdAt) <= Date.parse(a.at),
        "Check dispatch status and observation time",
      );
      if (a.status === "Delivered") {
        check(a.proof, "Delivery evidence required");
        await this.supply.commit(
          d,
          { kind: "deliver", asn: a.asn, evidence: a.proof },
          actor,
          "ops",
          new Date(Date.parse(a.at) + 19800000).toISOString().slice(0, 10),
        );
      }
      await this.db.insertOne("operationsEvents", event(actor, history.length + 1, a));
      return { duplicate: false };
    });
  }
}

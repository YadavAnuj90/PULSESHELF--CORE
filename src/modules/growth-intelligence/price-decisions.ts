import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DatabaseService } from "../../database/database.service";
import type { PricingDashboard } from "./price-intelligence";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const base = { scope: hash, proof: hash };
const money = z.number().int().min(0).max(50000000);
const percent = z.number().int().min(1).max(90);
const model = {
  ...base,
  price: money.min(1),
  cap: percent.optional(),
  cost: money,
  feePct: z.number().int().min(0).max(90),
  marginPct: z.number().int().min(0).max(90),
};
export const PriceCommandSchema = z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("map"), sku: z.string().trim().max(80) }),
  z.object({ ...base, action: z.literal("rule"), cap: percent, undercut: percent, floor: money }),
  z.object({ ...model, action: z.literal("preview") }),
  z.object({ ...model, action: z.literal("plan"), note: z.string().trim().min(2).max(240) }),
  z.object({ ...base, action: z.literal("cancel") }),
  z.object({ ...base, action: z.literal("measure") }),
]);
export type PriceCommand = z.infer<typeof PriceCommandSchema>;
export type PriceEvent = {
  id: string;
  organizationId: string;
  scope: string;
  revision: number;
  payload: {
    action: Exclude<PriceCommand["action"], "preview">;
    by: string;
    at: string;
    proof: string;
    sku?: string;
    cap?: number;
    undercut?: number;
    floor?: number;
    note?: string;
    target?: number;
    baseline?: number;
    observedAt?: string;
    price?: number;
    matched?: boolean;
    pack?: string;
    source?: string;
  };
};
type Row = PricingDashboard["parityMatrix"][number];
export function simulate(
  row: Pick<Row, "ownSellingPricePaisa" | "ownMrpPaisa" | "floor">,
  input: Pick<
    Extract<PriceCommand, { action: "preview" }>,
    "price" | "cost" | "feePct" | "marginPct"
  >,
) {
  const { price, cost, feePct, marginPct } = input;
  if (feePct + marginPct >= 100)
    throw new BadRequestException("Fee and margin percentages must total less than 100.");
  const fee = (p: number) => Math.round((p * feePct) / 100);
  const profit = (p: number) => p - fee(p) - cost;
  const contribution = profit(price);
  const previous = profit(row.ownSellingPricePaisa);
  const minimum = Math.max(row.floor, Math.ceil((cost * 100) / (100 - feePct - marginPct)));
  const reason =
    price > row.ownMrpPaisa
      ? "Above the observed MRP"
      : price < row.floor
        ? "Below the approved price floor"
        : price < minimum || contribution * 100 < price * marginPct
          ? "Below the target contribution margin"
          : contribution <= 0
            ? "No positive contribution"
            : null;
  return {
    price,
    minimum,
    fee: fee(price),
    contribution,
    previous,
    margin: Math.round((contribution * 1000) / price) / 10,
    volumeLiftPct:
      contribution > 0 && previous > 0
        ? Math.max(0, Math.ceil(((previous - contribution) * 1000) / contribution) / 10)
        : null,
    reason,
  };
}
export async function savePriceCommand(
  db: DatabaseService,
  organizationId: string,
  userId: string,
  cmd: PriceCommand,
  dash: PricingDashboard,
) {
  const h = dash.listings.find((l) => l.scope === cmd.scope);
  if (!h) throw new NotFoundException("Listing not found in this workspace.");
  if (h.proof !== cmd.proof)
    throw new ConflictException("The quote or decision changed. Refresh and try again.");
  const row = dash.parityMatrix.find((r) => r.scope === cmd.scope);
  const at = new Date().toISOString();
  const audit = { by: userId, at, proof: h.proof };
  let payload: PriceEvent["payload"];
  if (cmd.action === "map") {
    if (h.own || (cmd.sku && !h.choices.includes(cmd.sku)))
      throw new BadRequestException("Select an own SKU with comparable units in this PIN.");
    payload = { ...audit, action: cmd.action, sku: cmd.sku };
  } else {
    if (!row) throw new BadRequestException("Select an own listing.");
    const open = row.decisions[0]?.action === "plan" ? row.decisions[0] : undefined;
    if (cmd.action === "cancel") {
      if (!open) throw new ConflictException("There is no pending price test.");
      payload = { ...audit, action: "cancel", target: open.target };
    } else if (cmd.action === "rule") {
      if (open) throw new ConflictException("Close the price test before changing rules.");
      if (cmd.floor > row.ownMrpPaisa || row.status === "Conflict")
        throw new BadRequestException("Check the price floor and listing MRP.");
      payload = {
        ...audit,
        action: cmd.action,
        cap: cmd.cap,
        undercut: cmd.undercut,
        floor: cmd.floor,
      };
    } else {
      if (row.status !== "Current")
        throw new BadRequestException("A fresh, available quote without conflicts is required.");
      if (cmd.action === "measure") {
        if (!open || row.observedAt <= open.at || row.packLabel !== open.pack)
          throw new ConflictException(
            "Collect a newer quote for the same pack after recording the test.",
          );
        payload = {
          ...audit,
          action: "measure",
          target: open.target,
          baseline: open.baseline,
          observedAt: row.observedAt,
          price: row.ownSellingPricePaisa,
          matched: open.target === row.ownSellingPricePaisa,
          pack: row.packLabel,
        };
      } else {
        const result = simulate(row, cmd);
        if (cmd.action === "preview") return { ok: true, simulation: result };
        if (open) throw new ConflictException("A price test is already open.");
        if (result.reason) throw new BadRequestException(result.reason);
        payload = {
          ...audit,
          action: "plan",
          floor: row.floor,
          cap: row.cap,
          note: cmd.note,
          target: cmd.price,
          baseline: row.ownSellingPricePaisa,
          observedAt: row.observedAt,
          pack: row.packLabel,
        };
      }
    }
  }
  const revision = h.revision + 1;
  await db.insertOne("growthPriceEvents", {
    id: randomUUID(),
    organizationId,
    scope: h.scope,
    revision,
    payload,
  });
  return { ok: true, revision, action: payload.action };
}

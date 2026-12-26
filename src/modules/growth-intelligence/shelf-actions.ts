import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DatabaseService } from "../../database/database.service";
import type { ShelfCell } from "./digital-shelf";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const transition = { id: z.string().uuid(), revision: z.number().int().positive() };
export const ShelfCommandSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    scope: hash,
    proof: hash,
    owner: z.string().trim().min(1).max(80),
    task: z.string().trim().min(2).max(400),
    due: z.string().date(),
  }),
  z.object({ action: z.literal("apply"), ...transition, proof: hash }),
  z.object({ action: z.literal("measure"), ...transition, proof: hash }),
  z.object({ action: z.literal("dismiss"), ...transition }),
]);
export type ShelfCommand = z.infer<typeof ShelfCommandSchema>;
function snapshot(c: ShelfCell) {
  if (c.organicRank === null || !c.skuCode || c.stale || c.conflicts)
    throw new BadRequestException("A fresh, unambiguous organic rank is required.");
  return {
    skuCode: c.skuCode,
    observedAt: c.observedAt,
    organicRank: c.organicRank,
    proof: c.proof,
    inStock: c.inStock,
  };
}
type Evidence = ReturnType<typeof snapshot>;
type Actor = { at: string; by: string };
export interface ShelfAction {
  id: string;
  organizationId: string;
  scope: string;
  revision: number;
  payload: {
    keyword: string;
    platform: string;
    city: string;
    pinCode: string;
    task: string;
    owner: string;
    due: string;
    status: "OPEN" | "APPLIED" | "MEASURED" | "DISMISSED";
    created: Actor & Evidence;
    applied?: Actor & Evidence;
    measured?: Actor & Evidence & { gain: number };
    dismissed?: Actor;
  };
}
export async function saveShelfAction(
  db: DatabaseService,
  organizationId: string,
  userId: string,
  cmd: ShelfCommand,
  cells: ShelfCell[],
) {
  const existing =
    cmd.action === "create"
      ? null
      : await db.findOne("growthShelfActions", { organizationId, id: cmd.id });
  if (cmd.action !== "create" && !existing) throw new NotFoundException("Action not found.");
  const scope = cmd.action === "create" ? cmd.scope : existing!.scope;
  const cell = cells.find((c) => c.scope === scope);
  const actor = { at: new Date().toISOString(), by: userId };
  if (cmd.action !== "dismiss" && cell?.proof !== cmd.proof)
    throw new ConflictException("Search evidence changed. Refresh before continuing.");
  if (cmd.action === "create") {
    const active = await db.findMany("growthShelfActions", { organizationId, scope });
    if (active.some((a) => ["OPEN", "APPLIED"].includes(a.payload.status)))
      throw new ConflictException("An action is already in progress for this search.");
    const { keyword, platform, city, pinCode } = cell!;
    const action: ShelfAction = {
      id: randomUUID(),
      organizationId,
      scope,
      revision: 1,
      payload: {
        keyword,
        platform,
        city,
        pinCode,
        task: cmd.task,
        owner: cmd.owner,
        due: cmd.due,
        status: "OPEN",
        created: { ...actor, ...snapshot(cell!) },
      },
    };
    await db.insertOne("growthShelfActions", action);
    return action;
  }
  const { payload, revision, id } = existing!;
  if (revision !== cmd.revision || !["OPEN", "APPLIED"].includes(payload.status))
    throw new ConflictException("This action has changed or closed.");
  if (cmd.action === "dismiss") {
    payload.dismissed = actor;
    payload.status = "DISMISSED";
  } else {
    const point = snapshot(cell!);
    if (point.skuCode !== payload.created.skuCode)
      throw new ConflictException("The leading SKU changed. A matched SKU is required.");
    if (cmd.action === "apply" && payload.status === "OPEN") {
      payload.applied = { ...actor, ...point };
      payload.status = "APPLIED";
    } else if (cmd.action === "measure" && payload.status === "APPLIED" && payload.applied) {
      if (point.observedAt <= payload.applied.at)
        throw new ConflictException("Collect a newer search after applying this change.");
      payload.measured = {
        ...actor,
        ...point,
        gain: payload.applied.organicRank - point.organicRank,
      };
      payload.status = "MEASURED";
    } else throw new ConflictException("Invalid action transition.");
  }
  const updated = await db.updateOne(
    "growthShelfActions",
    { id, organizationId, revision },
    { payload, revision: revision + 1 },
  );
  if (!updated) throw new ConflictException("Refresh to see the latest action.");
  return updated;
}

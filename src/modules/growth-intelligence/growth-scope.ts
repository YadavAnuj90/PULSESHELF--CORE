import type { Organization } from "../../database/database.types";
import type { DatabaseService } from "../../database/database.service";
import { BadRequestException } from "@nestjs/common";
import { intelligence } from "../simulator/pin-intelligence";
import { storeReport } from "../simulator/store-intelligence";

// Sandbox and live observations, keywords, ad decisions and fee terms must never share a key.
export const growthScope = (org: Organization) =>
  org.workspaceMode === "SANDBOX" ? org.id + ":growth-sandbox" : org.id;

export function requireGrowthSandbox(org: Organization) {
  if (org.workspaceMode !== "SANDBOX" || process.env.NODE_ENV === "production")
    throw new BadRequestException("Demo feeds require a development sandbox.");
}

export async function availabilityForGrowth(db: DatabaseService, org: Organization) {
  const f = { organizationId: org.id };
  const [monitors, runs, events, stocks, states] = await Promise.all([
    db.findMany("pinCodeMonitors", { ...f, enabled: true }),
    db.findMany("marketplaceRuns", f),
    db.findMany("operationsEvents", f, { sort: { sequence: 1 } }),
    db.findMany("darkStoreStocks", f),
    db.findMany("collectionStates", f),
  ]);
  const now = Date.now(),
    minutes = org.pinSchedule?.minutes || 0;
  return {
    pins: intelligence(monitors, runs, events, minutes, now, 7, false, Object.fromEntries(states.map(s=>[s.platform,s.payload.rules.stock]))),
    stores: storeReport(events, runs, monitors, stocks, now, minutes),
  };
}

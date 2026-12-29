import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../database/database.service";
import type { PlatformControlsRecord } from "../../database/database.types";

export type PlatformEmergencyFlag =
  | "pauseSignups"
  | "pauseOutboundAlerts"
  | "pauseConnectorSyncs";

const CACHE_TTL_MS = 2000;

export function defaultPlatformControls(): PlatformControlsRecord {
  return {
    id: "global",
    pauseSignups: false,
    pauseOutboundAlerts: false,
    pauseConnectorSyncs: false,
    outboundAlertsPausedAt: null,
    outboundAlertsResumedAt: null,
    updatedAt: "",
    updatedBy: "system",
    updatedByEmail: "system",
    reason: "Default operational state",
  };
}

@Injectable()
export class PlatformControlsService {
  private cached: { value: PlatformControlsRecord; expiresAt: number } | null = null;

  constructor(private readonly db: DatabaseService) {}

  invalidateCache(): void {
    this.cached = null;
  }

  async getState(): Promise<PlatformControlsRecord> {
    const useCache = process.env.NODE_ENV !== "test";
    const now = Date.now();
    if (useCache && this.cached && this.cached.expiresAt > now) {
      return this.cached.value;
    }

    const row = await this.db.findOne("platformControls", { id: "global" });
    const state: PlatformControlsRecord = row
      ? {
          id: "global",
          pauseSignups: Boolean(row.pauseSignups),
          pauseOutboundAlerts: Boolean(row.pauseOutboundAlerts),
          pauseConnectorSyncs: Boolean(row.pauseConnectorSyncs),
          outboundAlertsPausedAt: row.outboundAlertsPausedAt ?? null,
          outboundAlertsResumedAt: row.outboundAlertsResumedAt ?? null,
          updatedAt: row.updatedAt ?? "",
          updatedBy: row.updatedBy ?? "system",
          updatedByEmail: row.updatedByEmail ?? "system",
          reason: row.reason ?? "Default operational state",
        }
      : defaultPlatformControls();

    if (useCache) {
      this.cached = { value: state, expiresAt: now + CACHE_TTL_MS };
    }
    return state;
  }

  async isPaused(flag: PlatformEmergencyFlag): Promise<boolean> {
    const state = await this.getState();
    return Boolean(state[flag]);
  }

  async updateState(
    patch: Partial<Pick<PlatformControlsRecord, PlatformEmergencyFlag>>,
    meta: { updatedBy: string; updatedByEmail: string; reason: string },
  ): Promise<{ before: PlatformControlsRecord; after: PlatformControlsRecord }> {
    const existing = await this.db.findOne("platformControls", { id: "global" });
    const before: PlatformControlsRecord = existing
      ? {
          id: "global",
          pauseSignups: Boolean(existing.pauseSignups),
          pauseOutboundAlerts: Boolean(existing.pauseOutboundAlerts),
          pauseConnectorSyncs: Boolean(existing.pauseConnectorSyncs),
          outboundAlertsPausedAt: existing.outboundAlertsPausedAt ?? null,
          outboundAlertsResumedAt: existing.outboundAlertsResumedAt ?? null,
          updatedAt: existing.updatedAt ?? "",
          updatedBy: existing.updatedBy ?? "system",
          updatedByEmail: existing.updatedByEmail ?? "system",
          reason: existing.reason ?? "Default operational state",
        }
      : defaultPlatformControls();

    const nowIso = new Date().toISOString();
    const nextAlertsPaused =
      patch.pauseOutboundAlerts !== undefined
        ? patch.pauseOutboundAlerts
        : before.pauseOutboundAlerts;

    const outboundAlertsPausedAt =
      !before.pauseOutboundAlerts && nextAlertsPaused
        ? nowIso
        : before.outboundAlertsPausedAt ?? null;
    const outboundAlertsResumedAt =
      before.pauseOutboundAlerts && !nextAlertsPaused
        ? nowIso
        : before.outboundAlertsResumedAt ?? null;

    const after: PlatformControlsRecord = {
      id: "global",
      pauseSignups:
        patch.pauseSignups !== undefined ? patch.pauseSignups : before.pauseSignups,
      pauseOutboundAlerts: nextAlertsPaused,
      pauseConnectorSyncs:
        patch.pauseConnectorSyncs !== undefined
          ? patch.pauseConnectorSyncs
          : before.pauseConnectorSyncs,
      outboundAlertsPausedAt,
      outboundAlertsResumedAt,
      updatedAt: nowIso,
      updatedBy: meta.updatedBy,
      updatedByEmail: meta.updatedByEmail,
      reason: meta.reason,
    };

    if (existing) {
      await this.db.updateOne("platformControls", { id: "global" }, after);
    } else {
      await this.db.insertOne("platformControls", after);
    }

    this.invalidateCache();
    return { before, after };
  }
}

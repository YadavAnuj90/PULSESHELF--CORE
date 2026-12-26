import { demandIndex, type ForecastLocation } from "./availability-forecast";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { paisa, safe } from "../../common/finance";
import { storeReport, storeKey } from "./store-intelligence";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import { decryptSecret, encryptSecret, sha256Hex } from "../../common/utils/crypto.util";
import { ENV } from "../../config/env.config";
import type {
  DarkStoreStockRecord,
  PinCodeMonitorRecord,
  QCommPlatform,
  SkuMaster,
} from "../../database/database.types";
import type { FeedRun } from "../connectors/marketplace";
import type { EmailService } from "../email/email.service";
import { check, norm } from "../tax/finance";
import type { OperationsEvent } from "./operations";

export const ALERT_TYPES = [
  "IMMEDIATE_OOS",
  "LOW_STOCK_THRESHOLD",
  "PREDICTED_OOS_6H",
  "PREDICTED_OOS_12H",
  "PREDICTED_OOS_24H",
  "PREDICTED_OOS_48H",
  "PREDICTED_OOS_72H",
  "HIGH_DEMAND_SPIKE",
  "LISTING_DISAPPEARED",
  "UNSERVICEABLE_LOCATION",
  "RESTOCK_CONFIRMED",
  "STALE_DATA",
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

export const ALERT_SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

export const CHANNEL_TYPES = [
  "IN_APP",
  "EMAIL",
  "WHATSAPP",
  "SMS",
  "SLACK",
  "TEAMS",
  "WEBHOOK",
  "WEB_PUSH",
] as const;
export type NotificationChannelType = (typeof CHANNEL_TYPES)[number];

export const ROOT_CAUSE_CODES = [
  "SUPPLIER_DELAY",
  "WAREHOUSE_SHORTAGE",
  "PO_SHORT_FILL",
  "SHELF_LIFE_HOLD",
  "DEMAND_SPIKE",
  "LISTING_ISSUE",
  "DARK_STORE_CAPACITY",
  "DATA_STALE",
  "LOGISTICS_DELAY",
  "OTHER",
] as const;
export type RootCauseCode = (typeof ROOT_CAUSE_CODES)[number];

export const INCIDENT_STATUSES = [
  "OPEN",
  "ACKNOWLEDGED",
  "INVESTIGATING",
  "REPLENISHMENT_ORDERED",
  "AWAITING_RESTOCK",
  "ESCALATED",
  "CLOSED",
  "REOPENED",
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const EVIDENCE_TYPES = [
  "POD_SCAN",
  "QC_PHOTO",
  "PACKING_VIDEO",
  "GRN_DOC",
  "PORTAL_SCREENSHOT",
  "NOTE",
  "OTHER",
] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

export type DeliveryStatus =
  | "SENT_IN_APP"
  | "SENT_EMAIL"
  | "SENT_CLOUD_API"
  | "SENT_PROVIDER"
  | "SENT_WEBHOOK"
  | "SENT_SIMULATED"
  | "NOT_CONFIGURED"
  | "PENDING"
  | "SUPPRESSED_DUPLICATE"
  | "SKIPPED_DISABLED"
  | "FAILED";

export type RegionOwnerRule = {
  match: string; // city, PIN prefix, or platform name (case-insensitive)
  ownerName: string;
  ownerEmail?: string;
};

export type AlertRuleConfig = {
  intervalMinutes?: number;
  lowStockCoverHours: number;
  highDemandSpikePct: number;
  highDemandMinUnitsPerDay: number;
  staleThresholdMinutes: number;
  suppressionCooldownMinutes: number;
  reopenWindowDays: number;
  autoCreateIncidentForStale: boolean;
  slaHours: {
    CRITICAL: number;
    HIGH: number;
    MEDIUM: number;
    LOW: number;
  };
  escalationAfterHours: {
    CRITICAL: number;
    HIGH: number;
    MEDIUM: number;
    LOW: number;
  };
  defaultOwnerName: string;
  defaultOwnerEmail: string;
  escalationContact: string;
  regionOwners: RegionOwnerRule[];
  updatedAt: string;
  updatedBy: string;
};

export const DEFAULT_ALERT_RULES: AlertRuleConfig = {
  intervalMinutes: 0,
  lowStockCoverHours: 96,
  highDemandSpikePct: 40,
  highDemandMinUnitsPerDay: 20,
  staleThresholdMinutes: 1440,
  suppressionCooldownMinutes: 240,
  reopenWindowDays: 7,
  autoCreateIncidentForStale: true,
  slaHours: {
    CRITICAL: 4,
    HIGH: 12,
    MEDIUM: 24,
    LOW: 48,
  },
  escalationAfterHours: {
    CRITICAL: 2,
    HIGH: 6,
    MEDIUM: 12,
    LOW: 24,
  },
  defaultOwnerName: "Supply Operations Lead",
  defaultOwnerEmail: "",
  escalationContact: "",
  regionOwners: [],
  updatedAt: "",
  updatedBy: "system",
};

export type StoredChannelConfig = {
  id: string;
  type: NotificationChannelType;
  label: string;
  enabled: boolean;
  targetMasked: string;
  targetEnc: string;
  signingSecretEnc?: string;
  alertTypes: AlertType[];
  minSeverity: AlertSeverity;
  escalationOnly: boolean;
  createdAt: string;
  updatedAt: string;
};

export type PublicChannelConfig = Omit<StoredChannelConfig, "targetEnc" | "signingSecretEnc"> & {
  hasSigningSecret: boolean;
  providerConfigured: boolean;
};

export type PushSubscriptionRecord = {
  id: string;
  userId: string;
  userEmail: string;
  label: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
};

export type EvidenceAttachment = {
  id: string;
  label: string;
  type: EvidenceType;
  refOrUrl: string;
  notes?: string;
  sha256: string;
  attachedBy: string;
  attachedAt: string;
};

export type IncidentTimelineEntry = {
  at: string;
  actor: string;
  action: string;
  status: IncidentStatus;
  note: string;
};

export type RootCauseRecord = {
  code: RootCauseCode;
  notes: string;
  classifiedBy: string;
  classifiedAt: string;
};

export type StockoutAlertItem = {
  alertKey: string;
  dedupKey: string;
  locationKey: string;
  alertType: AlertType;
  severity: AlertSeverity;
  platform: QCommPlatform;
  sku: string;
  productTitle: string;
  city: string;
  pinCode: string;
  darkStoreCode: string;
  onHandUnits: number | null;
  dailyRunRate: number;
  coverHours: number | null;
  estimatedLostSalesPaisa: number | null;
  estimatedLostSalesInr: number | null;
  recommendedReplenishmentUnits: number;
  assignedOwner: string;
  assignedOwnerEmail: string;
  source: string;
  observedAt: string | null;
  statusRaw: string;
  reason: string;
  formattedMessage: string;
  monitorId?: string;
  previousIncidentId?: string;
};

export type StockoutIncidentRecord = {
  id: string;
  dedupKey: string;
  locationKey: string;
  monitorId?: string;
  alertType: AlertType;
  severity: AlertSeverity;
  status: IncidentStatus;
  platform: QCommPlatform;
  sku: string;
  productTitle: string;
  city: string;
  pinCode: string;
  darkStoreCode: string;
  onHandUnits: number | null;
  dailyRunRate: number;
  coverHours: number | null;
  estimatedLostSalesPaisa: number | null;
  recommendedReplenishmentUnits: number;
  ownerName: string;
  ownerEmail: string;
  openedAt: string;
  lastAlertAt: string;
  dueAt: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  resolvedByObservationAt: string | null;
  closedReason: string | null;
  reopenCount: number;
  reopenedAt: string | null;
  escalationLevel: number;
  lastEscalatedAt: string | null;
  suppressedCount: number;
  lastSuppressedAt: string | null;
  lastAlertByType?: Record<string, string | null>;
  overdue: boolean;
  rootCause: RootCauseRecord | null;
  evidence: EvidenceAttachment[];
  timeline: IncidentTimelineEntry[];
  formattedMessage: string;
  updatedAt: string;
};

export type InAppNotificationRecord = {
  id: string;
  incidentId?: string;
  alertType: AlertType;
  severity: AlertSeverity;
  title: string;
  message: string;
  platform: QCommPlatform;
  sku: string;
  location: string;
  createdAt: string;
  readByUserIds: string[];
};

export type AlertDeliveryLog = {
  id: string;
  incidentId?: string;
  dedupKey: string;
  alertType: AlertType;
  severity: AlertSeverity;
  channelId: string;
  channelType: NotificationChannelType;
  channelLabel: string;
  targetMasked: string;
  status: DeliveryStatus;
  externalRef?: string;
  errorMessage?: string;
  sentAt: string;
};

export type EvaluationSummary = {
  dispatch?: boolean;
  id: string;
  ranAt: string;
  actor: string;
  alertsDetected: number;
  incidentsCreated: number;
  incidentsReopened: number;
  incidentsAutoClosed: number;
  incidentsEscalated: number;
  deliveriesSent: number;
  duplicatesSuppressed: number;
  deliveriesFailed: number;
  deliveriesPending?: number;
};

export type StockoutAutomationEvent =
  | { kind: "saRules"; rules: AlertRuleConfig }
  | { kind: "saChannelSave"; channel: StoredChannelConfig }
  | { kind: "saChannelDelete"; id: string }
  | { kind: "saPushSubscribe"; subscription: PushSubscriptionRecord }
  | { kind: "saPushRemove"; id: string; userId: string }
  | { kind: "saIncidentUpsert"; incident: StockoutIncidentRecord }
  | { kind: "saNotification"; notification: InAppNotificationRecord }
  | { kind: "saNotificationRead"; id: string; userId: string }
  | { kind: "saDelivery"; log: AlertDeliveryLog }
  | { kind: "saEvaluation"; summary: EvaluationSummary };

// === Zod Request Schemas ===

export const AlertRulesSchema = z.object({
  intervalMinutes: z
    .union([z.literal(0), z.literal(15), z.literal(30), z.literal(60), z.literal(180)])
    .default(0),
  lowStockCoverHours: z.number().min(6).max(720),
  highDemandSpikePct: z.number().min(10).max(500),
  highDemandMinUnitsPerDay: z.number().min(1).max(100000),
  staleThresholdMinutes: z.number().int().min(15).max(10080),
  suppressionCooldownMinutes: z.number().int().min(5).max(10080),
  reopenWindowDays: z.number().int().min(1).max(90),
  autoCreateIncidentForStale: z.boolean(),
  slaHours: z.object({
    CRITICAL: z.number().min(0.5).max(168),
    HIGH: z.number().min(1).max(168),
    MEDIUM: z.number().min(1).max(336),
    LOW: z.number().min(1).max(720),
  }),
  escalationAfterHours: z.object({
    CRITICAL: z.number().min(0.25).max(168),
    HIGH: z.number().min(0.5).max(168),
    MEDIUM: z.number().min(1).max(336),
    LOW: z.number().min(1).max(720),
  }),
  defaultOwnerName: z.string().trim().min(2).max(120),
  defaultOwnerEmail: z.string().trim().email().or(z.literal("")),
  escalationContact: z.string().trim().max(160).default(""),
  regionOwners: z
    .array(
      z.object({
        match: z.string().trim().min(2).max(80),
        ownerName: z.string().trim().min(2).max(120),
        ownerEmail: z.string().trim().email().or(z.literal("")).optional(),
      }),
    )
    .max(50)
    .default([]),
});

export const ChannelUpsertSchema = z.object({
  id: z.string().trim().min(3).max(80).optional(),
  type: z.enum(CHANNEL_TYPES),
  label: z.string().trim().min(2).max(80),
  enabled: z.boolean().default(true),
  target: z.string().trim().max(500).default(""),
  signingSecret: z.string().trim().max(200).optional(),
  alertTypes: z
    .array(z.enum(ALERT_TYPES))
    .min(1)
    .max(ALERT_TYPES.length)
    .default([...ALERT_TYPES]),
  minSeverity: z.enum(ALERT_SEVERITIES).default("MEDIUM"),
  escalationOnly: z.boolean().default(false),
});

export const PushSubscribeSchema = z.object({
  label: z.string().trim().min(2).max(80).default("Browser notifications"),
  endpoint: z.string().trim().url().max(600),
  p256dh: z.string().trim().min(8).max(300),
  auth: z.string().trim().min(4).max(200),
});

export const AssignIncidentSchema = z.object({
  ownerName: z.string().trim().min(2).max(120),
  ownerEmail: z.string().trim().email().or(z.literal("")).optional(),
  dueAt: z.string().datetime().optional(),
  note: z.string().trim().max(400).optional(),
});

export const ProgressIncidentSchema = z.object({
  status: z.enum([
    "ACKNOWLEDGED",
    "INVESTIGATING",
    "REPLENISHMENT_ORDERED",
    "AWAITING_RESTOCK",
    "ESCALATED",
    "CLOSED",
  ]),
  note: z.string().trim().min(2).max(500),
});

export const EscalateIncidentSchema = z.object({
  reason: z.string().trim().min(3).max(400),
});

export const RootCauseSchema = z.object({
  code: z.enum(ROOT_CAUSE_CODES),
  notes: z.string().trim().min(3).max(500),
});

export const EvidenceSchema = z.object({
  label: z.string().trim().min(2).max(120),
  type: z.enum(EVIDENCE_TYPES),
  refOrUrl: z.string().trim().min(2).max(500),
  notes: z.string().trim().max(400).optional(),
});

export const ReopenIncidentSchema = z.object({
  reason: z.string().trim().min(3).max(400),
});

export const EvaluateRequestSchema = z.object({
  dispatch: z.boolean().optional(),
});

// === Helper Functions ===

export function severityRank(sev: AlertSeverity): number {
  return SEVERITY_RANK[sev];
}

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
  INFO: 0,
};

const SEVERITY_EMOJI: Record<AlertSeverity, string> = {
  CRITICAL: "🔴",
  HIGH: "🟠",
  MEDIUM: "🟡",
  LOW: "🔵",
  INFO: "🟢",
};

export function alertTitle(type: AlertType): string {
  switch (type) {
    case "IMMEDIATE_OOS":
      return "Critical stockout";
    case "PREDICTED_OOS_6H":
      return "Predicted stockout (6h)";
    case "PREDICTED_OOS_12H":
      return "Predicted stockout (12h)";
    case "PREDICTED_OOS_24H":
      return "Predicted stockout (24h)";
    case "PREDICTED_OOS_48H":
      return "Predicted stockout (48h)";
    case "PREDICTED_OOS_72H":
      return "Predicted stockout (72h)";
    case "LOW_STOCK_THRESHOLD":
      return "Low stock alert";
    case "HIGH_DEMAND_SPIKE":
      return "High-demand velocity spike";
    case "LISTING_DISAPPEARED":
      return "Listing disappeared";
    case "UNSERVICEABLE_LOCATION":
      return "Unserviceable location";
    case "RESTOCK_CONFIRMED":
      return "Restock confirmed";
    case "STALE_DATA":
      return "Stale availability data";
  }
}

export function formatInrWhole(paisaAmount: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(Math.round(paisaAmount / 100));
}

export function formatStockoutAlertMessage(
  alert: Pick<
    StockoutAlertItem,
    | "alertType"
    | "severity"
    | "platform"
    | "productTitle"
    | "sku"
    | "city"
    | "pinCode"
    | "darkStoreCode"
    | "onHandUnits"
    | "estimatedLostSalesPaisa"
    | "recommendedReplenishmentUnits"
    | "assignedOwner"
    | "coverHours"
  >,
  includeFinance = true,
): string {
  const emoji = SEVERITY_EMOJI[alert.severity];
  const locParts = [alert.city, alert.pinCode, alert.darkStoreCode].filter(Boolean);
  const location = locParts.length ? locParts.join(", ") : alert.darkStoreCode;
  const stockLine =
    alert.onHandUnits === null
      ? "Unknown (stale / missing)"
      : `${alert.onHandUnits} unit${alert.onHandUnits === 1 ? "" : "s"}${
          alert.coverHours !== null && alert.onHandUnits > 0
            ? ` (~${Math.round(alert.coverHours)}h cover)`
            : ""
        }`;
  const lossLine =
    includeFinance && alert.estimatedLostSalesPaisa !== null
      ? `${formatInrWhole(alert.estimatedLostSalesPaisa)}/day`
      : includeFinance
        ? "Unavailable"
        : "Restricted";
  return [
    `${emoji} ${alertTitle(alert.alertType)} — ${alert.platform}`,
    `Product: ${alert.productTitle || alert.sku}`,
    `Location: ${location}`,
    `Stock: ${stockLine}`,
    `Estimated lost sales: ${lossLine}`,
    `Recommended replenishment: ${alert.recommendedReplenishmentUnits} units`,
    `Assigned to: ${alert.assignedOwner}`,
  ].join("\n");
}

function isPrivateIpOrHost(hostname: string): boolean {
  const h = hostname.toLowerCase().trim();
  if (h === "localhost" || h === "0.0.0.0" || h === "::1" || h.endsWith(".local")) return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^(fc|fd|fe80):/i.test(h)) return true;
  return false;
}

export function validateWebhookUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Enter a valid HTTPS webhook URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Webhook URLs must use HTTPS.");
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.hostname.includes(":") ||
    isPrivateIpOrHost(parsed.hostname.replace(/\.$/, ""))
  ) {
    throw new Error("Private, loopback, and link-local webhook URLs are blocked.");
  }
  return parsed.toString();
}

export function validateEvidenceRef(refOrUrl: string): string {
  const trimmed = refOrUrl.trim();
  if (/^(javascript|data|vbscript):/i.test(trimmed)) {
    throw new Error("Unsafe evidence link scheme rejected.");
  }
  return trimmed;
}

export function maskTarget(type: NotificationChannelType, raw: string): string {
  const t = raw.trim();
  if (!t)
    return type === "IN_APP"
      ? "Workspace alert inbox"
      : type === "WEB_PUSH"
        ? "Subscribed browsers"
        : "Unconfigured";
  if (type === "EMAIL") {
    const [local, domain] = t.split("@");
    if (!domain) return "***";
    return `${local.slice(0, 2)}***@${domain}`;
  }
  if (type === "WHATSAPP" || type === "SMS") {
    const digits = t.replace(/\D/g, "");
    return digits.length >= 4 ? `***${digits.slice(-4)}` : "***";
  }
  if (type === "SLACK" || type === "TEAMS" || type === "WEBHOOK" || type === "WEB_PUSH") {
    try {
      const u = new URL(t);
      return `${u.origin}/***`;
    } catch {
      return "***";
    }
  }
  return t.slice(0, 24);
}

export function isChannelProviderConfigured(
  type: NotificationChannelType,
  targetRaw: string,
): boolean {
  switch (type) {
    case "IN_APP":
      return true;
    case "EMAIL":
      return Boolean(ENV.resendApiKey);
    case "WHATSAPP":
      return Boolean(ENV.whatsappToken && ENV.whatsappPhoneId);
    case "SMS":
      return Boolean(process.env.SMS_API_URL);
    case "SLACK":
    case "TEAMS":
    case "WEBHOOK":
      return Boolean(targetRaw);
    case "WEB_PUSH":
      return Boolean(process.env.WEB_PUSH_RELAY_URL);
  }
}

export function toPublicChannel(ch: StoredChannelConfig): PublicChannelConfig {
  const { targetEnc, signingSecretEnc, ...rest } = ch;
  let targetRaw = "";
  try {
    targetRaw = targetEnc ? decryptSecret(targetEnc) : "";
  } catch {
    targetRaw = "";
  }
  return {
    ...rest,
    hasSigningSecret: Boolean(signingSecretEnc),
    providerConfigured: isChannelProviderConfigured(ch.type, targetRaw),
  };
}

export function safeDecryptChannelSecret(cipher?: string): string {
  if (!cipher) return "";
  try {
    return decryptSecret(cipher);
  } catch {
    return "";
  }
}

export function encryptChannelTarget(raw: string): string {
  return raw ? encryptSecret(raw) : "";
}

export function resolveOwnerForLocation(
  rules: AlertRuleConfig,
  input: { city: string; pinCode: string; platform: string; darkStoreCode: string },
): { ownerName: string; ownerEmail: string } {
  const haystack = [input.city, input.pinCode, input.platform, input.darkStoreCode].map((v) =>
    v.toLowerCase(),
  );
  for (const rule of rules.regionOwners) {
    const m = rule.match.toLowerCase();
    if (haystack.some((h) => h === m || h.startsWith(m) || h.includes(m))) {
      return {
        ownerName: rule.ownerName,
        ownerEmail: rule.ownerEmail || rules.defaultOwnerEmail || "",
      };
    }
  }
  return {
    ownerName: rules.defaultOwnerName || "Supply Operations Lead",
    ownerEmail: rules.defaultOwnerEmail || "",
  };
}

export function reconstructAutomationState(history: OperationsEvent[]) {
  let rules: AlertRuleConfig = { ...DEFAULT_ALERT_RULES };
  const channels = new Map<string, StoredChannelConfig>();
  const pushSubs = new Map<string, PushSubscriptionRecord>();
  const incidents = new Map<string, StockoutIncidentRecord>();
  const notifications = new Map<string, InAppNotificationRecord>();
  const deliveries = new Map<string, AlertDeliveryLog>();
  const evaluations = new Map<string, EvaluationSummary>();

  for (const e of history) {
    const p = e.payload;
    if (p.kind === "saRules") rules = p.rules;
    else if (p.kind === "saChannelSave") channels.set(p.channel.id, p.channel);
    else if (p.kind === "saChannelDelete") channels.delete(p.id);
    else if (p.kind === "saPushSubscribe") pushSubs.set(p.subscription.id, p.subscription);
    else if (p.kind === "saPushRemove") {
      const existing = pushSubs.get(p.id);
      if (existing && existing.userId === p.userId) pushSubs.delete(p.id);
    } else if (p.kind === "saIncidentUpsert") {
      const i = p.incident;
      const locationKey = alertLocation(i.platform, i.pinCode, i.darkStoreCode, i.sku);
      incidents.set(i.id, { ...i, locationKey, dedupKey: locationKey + "|" + i.alertType });
    } else if (p.kind === "saNotification") {
      notifications.set(p.notification.id, structuredClone(p.notification));
    } else if (p.kind === "saNotificationRead") {
      if (p.id === "all") {
        for (const n of notifications.values()) {
          if (!n.readByUserIds.includes(p.userId)) {
            notifications.set(n.id, { ...n, readByUserIds: [...n.readByUserIds, p.userId] });
          }
        }
      } else {
        const n = notifications.get(p.id);
        if (n && !n.readByUserIds.includes(p.userId)) {
          notifications.set(n.id, { ...n, readByUserIds: [...n.readByUserIds, p.userId] });
        }
      }
    } else if (p.kind === "saDelivery") {
      deliveries.set(p.log.id, p.log);
    } else if (p.kind === "saEvaluation") {
      evaluations.set(p.summary.id, p.summary);
    }
  }

  return {
    rules,
    channels: [...channels.values()],
    pushSubscriptions: [...pushSubs.values()],
    incidents: [...incidents.values()],
    notifications: [...notifications.values()].reverse(),
    deliveries: [...deliveries.values()].reverse(),
    evaluations: [...evaluations.values()].reverse(),
  };
}

function classifyPredictedHorizon(coverHours: number): AlertType | null {
  if (coverHours <= 6) return "PREDICTED_OOS_6H";
  if (coverHours <= 12) return "PREDICTED_OOS_12H";
  if (coverHours <= 24) return "PREDICTED_OOS_24H";
  if (coverHours <= 48) return "PREDICTED_OOS_48H";
  if (coverHours <= 72) return "PREDICTED_OOS_72H";
  return null;
}

function severityForAlertType(type: AlertType): AlertSeverity {
  switch (type) {
    case "IMMEDIATE_OOS":
    case "PREDICTED_OOS_6H":
    case "PREDICTED_OOS_12H":
    case "LISTING_DISAPPEARED":
      return "CRITICAL";
    case "PREDICTED_OOS_24H":
    case "PREDICTED_OOS_48H":
    case "UNSERVICEABLE_LOCATION":
      return "HIGH";
    case "PREDICTED_OOS_72H":
    case "LOW_STOCK_THRESHOLD":
    case "HIGH_DEMAND_SPIKE":
      return "MEDIUM";
    case "STALE_DATA":
      return "LOW";
    case "RESTOCK_CONFIRMED":
      return "INFO";
  }
}

function alertLocation(platform: string, pin: string, store: string, sku: string) {
  return [platform, pin || "-", norm(sku), norm(store)].map(encodeURIComponent).join("|");
}

export function evaluateStockoutAlerts(input: {
  monitors: PinCodeMonitorRecord[];
  darkStoreStocks: DarkStoreStockRecord[];
  skus: SkuMaster[];
  runs: FeedRun[];
  history: OperationsEvent[];
  existingIncidents: StockoutIncidentRecord[];
  rules: AlertRuleConfig;
  now?: number;
  includeFinance?: boolean;
  freshness?: Partial<Record<QCommPlatform, number>>;
  monitorMinutes?: number;
}): {
  projections: ForecastLocation[];
  demand: ReturnType<typeof demandIndex>;
  alerts: StockoutAlertItem[];
  verifiedRestocks: Map<string, { observedAt: string; qty: number; source: string }>;
} {
  const now = input.now ?? Date.now();
  const includeFinance = input.includeFinance ?? true;
  const demand = demandIndex(input.history, now);
  const projections: ForecastLocation[] = [];
  const projectionByLocation = new Map<string, ForecastLocation>();
  const skuMap = new Map(input.skus.map((s) => [norm(s.internalSku), s]));
  const staleMs = input.rules.staleThresholdMinutes * 60_000;
  const alerts: StockoutAlertItem[] = [];
  const verifiedRestocks = new Map<string, { observedAt: string; qty: number; source: string }>();

  // Track latest baseline daily run rate from darkStoreStocks per (platform|store|sku)
  const stockByStoreSku = new Map<string, DarkStoreStockRecord>();
  const avgRunRateBySku = new Map<string, number>();
  const rateCounts = new Map<string, { sum: number; count: number }>();
  for (const s of input.darkStoreStocks) {
    const k = `${s.platform}|${norm(s.darkStoreCode)}|${norm(s.internalSku)}`;
    stockByStoreSku.set(k, s);
    if (
      s.dailyRunRate > 0 &&
      s.observationSource &&
      Date.parse(s.lastSyncedAt) <= now &&
      now - Date.parse(s.lastSyncedAt) <= staleMs
    ) {
      const skuKey = norm(s.internalSku);
      const c = rateCounts.get(skuKey) ?? { sum: 0, count: 0 };
      rateCounts.set(skuKey, { sum: c.sum + s.dailyRunRate, count: c.count + 1 });
    }
  }
  for (const [skuKey, c] of rateCounts.entries()) {
    avgRunRateBySku.set(skuKey, c.sum / c.count);
  }

  // Track previously observed statuses per monitor from operationsEvents
  const prevEventsByMonitor = new Map<string, Array<{ status: string; at: string; qty: number }>>();
  for (const e of input.history) {
    if (e.payload.kind === "stock") {
      const arr = prevEventsByMonitor.get(e.payload.monitor) ?? [];
      arr.push({ status: e.payload.status, at: e.payload.at, qty: e.payload.qty });
      prevEventsByMonitor.set(e.payload.monitor, arr);
    }
  }

  // Index open/reopened incidents by locationKey
  const activeIncidentByLoc = new Map<string, StockoutIncidentRecord>();
  for (const inc of input.existingIncidents) {
    if (inc.status !== "CLOSED") activeIncidentByLoc.set(inc.locationKey, inc);
  }

  // Track latest marketplace run lines for DELISTED / NON_SERVICEABLE / disappeared SKUs
  const report = storeReport(
    input.history,
    input.runs,
    input.monitors.filter((m) => m.enabled),
    input.darkStoreStocks,
    now,
  );
  const registered = new Map(report.stores.filter((s) => s.profile).map((s) => [s.id, s]));
  const proposal = new Map(report.priorities.map((p) => [p.id + "/" + p.sku, p]));
  const counted = new Set<string>();

  const pushAlert = (params: {
    alertType: AlertType;
    platform: QCommPlatform;
    sku: string;
    city: string;
    pinCode: string;
    darkStoreCode: string;
    onHandUnits: number | null;
    dailyRunRate: number;
    safetyStockDays: number;
    source: string;
    observedAt: string | null;
    statusRaw: string;
    reason: string;
    monitorId?: string;
    coverHoursOverride?: number | null;
  }) => {
    const skuKey = norm(params.sku);
    const skuObj = skuMap.get(skuKey);
    const productTitle = skuObj?.title || params.sku;
    const locationKey = alertLocation(
      params.platform,
      params.pinCode,
      params.darkStoreCode,
      skuKey,
    );
    const dedupKey = `${locationKey}|${params.alertType}`;
    const coverHours =
      params.coverHoursOverride !== undefined
        ? params.coverHoursOverride
        : params.onHandUnits !== null && params.dailyRunRate > 0
          ? Math.round((params.onHandUnits / params.dailyRunRate) * 240) / 10
          : null;
    const mrpPaisa = skuObj?.mrp ? paisa(skuObj.mrp) : null;
    const id = storeKey(params.platform, params.darkStoreCode);
    const key = id + "/" + skuKey;
    const inventoryRisk =
      params.alertType === "IMMEDIATE_OOS" ||
      params.alertType.startsWith("PREDICTED_OOS") ||
      params.alertType === "LOW_STOCK_THRESHOLD";
    const estimatedLostSalesPaisa =
      inventoryRisk && !counted.has(key) && mrpPaisa !== null && params.dailyRunRate > 0
        ? safe(Math.round(mrpPaisa * params.dailyRunRate))
        : null;
    const plan = proposal.get(key);
    const first = inventoryRisk && !counted.has(key);
    if (first) counted.add(key);
    const forecast = projectionByLocation.get(locationKey);
    const recommendedReplenishmentUnits = first ? (forecast?.recommend ?? 0) : 0;
    const guidance = !inventoryRisk
      ? ""
      : !first
        ? " Shared stock already counted for this store and SKU."
        : plan
          ? " Store allocation limit " +
            plan.allowed +
            " units. Check transfer and procurement splits before dispatch."
          : registered.has(id)
            ? " Check verified store balances and inbound supply before dispatch."
            : "";
    const owner = resolveOwnerForLocation(input.rules, {
      city: params.city,
      pinCode: params.pinCode,
      platform: params.platform,
      darkStoreCode: params.darkStoreCode,
    });
    const severity = severityForAlertType(params.alertType);
    const baseItem: Omit<StockoutAlertItem, "formattedMessage"> = {
      alertKey: `${dedupKey}|${params.observedAt ?? "none"}`,
      dedupKey,
      locationKey,
      alertType: params.alertType,
      severity,
      platform: params.platform,
      sku: skuKey,
      productTitle,
      city: params.city,
      pinCode: params.pinCode,
      darkStoreCode: params.darkStoreCode,
      onHandUnits: params.onHandUnits,
      dailyRunRate: params.dailyRunRate,
      coverHours,
      estimatedLostSalesPaisa: includeFinance ? estimatedLostSalesPaisa : null,
      estimatedLostSalesInr:
        includeFinance && estimatedLostSalesPaisa !== null ? estimatedLostSalesPaisa / 100 : null,
      recommendedReplenishmentUnits,
      assignedOwner: owner.ownerName,
      assignedOwnerEmail: owner.ownerEmail,
      source: params.source,
      observedAt: params.observedAt,
      statusRaw: params.statusRaw,
      reason: params.reason + guidance,
      ...(params.monitorId ? { monitorId: params.monitorId } : {}),
    };
    alerts.push({
      ...baseItem,
      formattedMessage: formatStockoutAlertMessage(baseItem, includeFinance),
    });
  };

  // Reconcile observations by measurement time, independent of file arrival order.
  type Point = Omit<PinCodeMonitorRecord, "lastStatus"> & { lastStatus?: string };
  const points = new Map<string, Point>();
  const idx = (m: Point) => alertLocation(m.platform, m.pinCode, m.darkStoreCode, m.internalSku);
  const at = (m: Point) => Date.parse(m.lastCheckedAt || "") || 0;
  function merge(m: Point) {
    const key = idx(m);
    const prev = points.get(key);
    if (!prev) {
      points.set(key, m);
      return;
    }
    if (at(m) > now || (at(m) < at(prev) && at(prev) <= now)) return;
    const conflict =
      at(prev) === at(m) &&
      (prev.lastStatus !== m.lastStatus ||
        (prev.lastOnHandEstimate != null &&
          m.lastOnHandEstimate != null &&
          prev.lastOnHandEstimate !== m.lastOnHandEstimate));
    points.set(key, {
      ...m,
      id: prev.id,
      city: prev.city || m.city,
      dailyRunRate: prev.dailyRunRate || m.dailyRunRate,
      safetyStockDays: prev.safetyStockDays,
      lastOnHandEstimate: conflict
        ? undefined
        : (m.lastOnHandEstimate ?? (at(prev) === at(m) ? prev.lastOnHandEstimate : undefined)),
      lastStatus: conflict ? "UNKNOWN" : m.lastStatus,
      observationSource: conflict ? "Conflicting readings" : m.observationSource,
    });
  }
  const coveredStores = new Set<string>();
  const storeSku = (m: Point) => storeKey(m.platform, m.darkStoreCode) + "/" + norm(m.internalSku);
  for (const m of input.monitors)
    if (m.enabled) {
      merge({ ...m });
      coveredStores.add(storeSku(m));
    }
  for (const run of input.runs) {
    if (run.payload.status !== "Success") continue;
    for (const l of run.payload.lines) {
      if (!l.sku || !l.store || (!l.pin && l.status === "UNKNOWN")) continue;
      const baseline = stockByStoreSku.get(run.platform + "|" + norm(l.store) + "|" + norm(l.sku));
      const row: Point = {
        platform: run.platform,
        pinCode: l.pin || "",
        darkStoreCode: l.store,
        internalSku: l.sku,
        city: baseline?.city || "",
        id: "",
        organizationId: run.organizationId,
        enabled: true,
        createdAt: run.createdAt,
        lastStatus: l.status,
        lastOnHandEstimate: l.qty,
        lastCheckedAt: l.observed,
        dailyRunRate: baseline?.dailyRunRate ?? 0,
        dailyAdSpendInr: 0,
        safetyStockDays: baseline?.safetyStockDays ?? 7,
        observationSource: run.source + " · " + run.id,
      };
      merge(row);
      if (l.pin) coveredStores.add(storeSku(row));
    }
  }
  for (const s of input.darkStoreStocks) {
    const key = storeKey(s.platform, s.darkStoreCode) + "/" + norm(s.internalSku);
    if (
      coveredStores.has(key) &&
      !activeIncidentByLoc.has(alertLocation(s.platform, "", s.darkStoreCode, s.internalSku))
    )
      continue;
    merge({
      ...s,
      id: "",
      enabled: true,
      pinCode: "",
      lastStatus: s.onHandUnits ? "IN_STOCK" : "OOS",
      lastOnHandEstimate: s.onHandUnits,
      lastCheckedAt: s.lastSyncedAt,
    });
  }
  for (const m of [...points.values()].sort(
    (x, y) =>
      Number(y.lastStatus === "OOS") - Number(x.lastStatus === "OOS") ||
      idx(x).localeCompare(idx(y)),
  )) {
    const skuKey = norm(m.internalSku);
    const locationKey = idx(m);
    const site = registered.get(storeKey(m.platform, m.darkStoreCode));
    if (site?.profile?.active === false) continue;
    if (site) m.city = site.city;
    const balance = site?.lines.find((l) => l.sku === skuKey);
    const hold =
      balance?.status === "Expiry hold" ||
      balance?.status === "Stale" ||
      balance?.source === "Conflicting evidence";
    const observedMs = m.lastCheckedAt ? Date.parse(m.lastCheckedAt) : NaN;
    const ageMs = Number.isFinite(observedMs) ? now - observedMs : Infinity;
    const effectiveTtl = Math.min(
      staleMs,
      (input.freshness?.[m.platform] ?? 1440) * 60000,
      (m.id && input.monitorMinutes ? input.monitorMinutes : 1440) * 60000,
    );
    const isFresh =
      !hold &&
      m.lastStatus !== "UNKNOWN" &&
      Boolean(m.observationSource) &&
      ageMs >= 0 &&
      ageMs <= effectiveTtl &&
      Boolean(m.lastStatus);
    const storeRow = stockByStoreSku.get(`${m.platform}|${norm(m.darkStoreCode)}|${skuKey}`);
    const qty = m.lastOnHandEstimate ?? null;
    const fallback = m.dailyRunRate > 0 ? m.dailyRunRate : (storeRow?.dailyRunRate ?? 0);
    const stockKnown = isFresh && ["OOS", "IN_STOCK", "LOW_STOCK"].includes(m.lastStatus ?? "");
    const allocation = proposal.get(storeSku(m));
    const available = stockKnown ? (m.lastStatus === "OOS" ? 0 : qty) : null;
    const forecast = demand.forecast({
      platform: m.platform,
      store: m.darkStoreCode,
      sku: skuKey,
      qty: available,
      rate: fallback,
      lead: site?.profile?.leadDays ?? 0,
      safety: site?.profile?.safetyDays ?? m.safetyStockDays,
      inbound: balance?.reportCurrent ? (balance.inbound ?? 0) : 0,
      cap: site ? (allocation?.allowed ?? 0) : null,
    });
    const point: ForecastLocation = {
      ...forecast,
      locationKey,
      platform: m.platform,
      city: m.city,
      store: m.darkStoreCode,
      pin: m.pinCode,
      sku: skuKey,
      status: isFresh ? m.lastStatus! : "UNKNOWN",
      qty: available,
      observed: m.lastCheckedAt ?? null,
      reason: hold
        ? "Store balance on hold"
        : !isFresh
          ? "Refresh stock evidence"
          : !stockKnown
            ? "Check listing or serviceability"
            : available === null
              ? "Quantity missing"
              : forecast.normal === null
                ? "Add daily demand"
                : forecast.cap !== null && forecast.need !== null && forecast.cap < forecast.need
                  ? "Store allocation limited"
                  : "",
    };
    projections.push(point);
    projectionByLocation.set(locationKey, point);
    const rate = forecast.week === null ? fallback : forecast.week / 7;

    if (!isFresh) {
      pushAlert({
        alertType: "STALE_DATA",
        platform: m.platform,
        sku: skuKey,
        city: m.city,
        pinCode: m.pinCode,
        darkStoreCode: m.darkStoreCode,
        onHandUnits: null,
        dailyRunRate: rate,
        safetyStockDays: m.safetyStockDays,
        source: m.observationSource || "No reading yet",
        observedAt: m.lastCheckedAt ?? null,
        statusRaw: "STALE",
        reason: hold
          ? "Store balance is on hold. Refresh stock and check expiry."
          : m.lastStatus === "UNKNOWN"
            ? "Missing or conflicting availability evidence."
            : ageMs < 0
              ? "A future observation cannot verify stock."
              : m.lastCheckedAt
                ? `Last verified reading is ${Math.round(ageMs / 60_000)}m old (SLA: ${effectiveTtl / 60000}m).`
                : "Monitor has no verified observation yet.",
        monitorId: m.id,
        coverHoursOverride: null,
      });
      continue;
    }

    const status: string = m.lastStatus!;
    if (status === "DELISTED") {
      pushAlert({
        alertType: "LISTING_DISAPPEARED",
        platform: m.platform,
        sku: skuKey,
        city: m.city,
        pinCode: m.pinCode,
        darkStoreCode: m.darkStoreCode,
        onHandUnits: qty ?? 0,
        dailyRunRate: rate,
        safetyStockDays: m.safetyStockDays,
        source: m.observationSource || "Monitor",
        observedAt: m.lastCheckedAt ?? null,
        statusRaw: status,
        reason: "SKU listing disappeared / reported DELISTED at this fulfilment location.",
        monitorId: m.id,
      });
      continue;
    }
    if (status === "NON_SERVICEABLE") {
      pushAlert({
        alertType: "UNSERVICEABLE_LOCATION",
        platform: m.platform,
        sku: skuKey,
        city: m.city,
        pinCode: m.pinCode,
        darkStoreCode: m.darkStoreCode,
        onHandUnits: qty,
        dailyRunRate: rate,
        safetyStockDays: m.safetyStockDays,
        source: m.observationSource || "Monitor",
        observedAt: m.lastCheckedAt ?? null,
        statusRaw: status,
        reason: "Location / PIN marked NON_SERVICEABLE for this SKU.",
        monitorId: m.id,
      });
      continue;
    }

    if (status === "OOS" || qty === 0) {
      pushAlert({
        alertType: "IMMEDIATE_OOS",
        platform: m.platform,
        sku: skuKey,
        city: m.city,
        pinCode: m.pinCode,
        darkStoreCode: m.darkStoreCode,
        onHandUnits: 0,
        dailyRunRate: rate,
        safetyStockDays: m.safetyStockDays,
        source: m.observationSource || "Monitor",
        observedAt: m.lastCheckedAt ?? null,
        statusRaw: status,
        reason: "Immediate out-of-stock detected (0 available units).",
        monitorId: m.id,
        coverHoursOverride: 0,
      });
      continue;
    }

    // Verified fresh IN_STOCK or LOW_STOCK with qty > 0
    if (qty !== null && qty > 0 && status === "IN_STOCK" && site?.profile?.verified !== false) {
      verifiedRestocks.set(locationKey, {
        observedAt: m.lastCheckedAt!,
        qty,
        source: m.observationSource || "PIN monitor",
      });
      const prevHist = prevEventsByMonitor.get(m.id) ?? [];
      const priorNonStock = [...prevHist].reverse().find((x) => x.status !== "IN_STOCK");
      const openInc = activeIncidentByLoc.get(locationKey);
      if (
        (openInc &&
          Date.parse(m.lastCheckedAt!) > Date.parse(openInc.reopenedAt ?? openInc.openedAt)) ||
        (priorNonStock && Date.parse(m.lastCheckedAt!) > Date.parse(priorNonStock.at))
      ) {
        pushAlert({
          alertType: "RESTOCK_CONFIRMED",
          platform: m.platform,
          sku: skuKey,
          city: m.city,
          pinCode: m.pinCode,
          darkStoreCode: m.darkStoreCode,
          onHandUnits: qty,
          dailyRunRate: rate,
          safetyStockDays: m.safetyStockDays,
          source: m.observationSource || "Monitor",
          observedAt: m.lastCheckedAt ?? null,
          statusRaw: status,
          reason: `Verified restock confirmed (${qty} units available).`,
          monitorId: m.id,
        });
      }
    }

    const coverHours = forecast.cover;
    if (coverHours !== null) {
      const predicted = classifyPredictedHorizon(coverHours);
      if (predicted) {
        pushAlert({
          alertType: predicted,
          platform: m.platform,
          sku: skuKey,
          city: m.city,
          pinCode: m.pinCode,
          darkStoreCode: m.darkStoreCode,
          onHandUnits: qty,
          dailyRunRate: rate,
          safetyStockDays: m.safetyStockDays,
          source: m.observationSource || "Monitor",
          observedAt: m.lastCheckedAt ?? null,
          statusRaw: status,
          reason: `${forecast.model} · ${qty} units cover ~${Math.round(coverHours)}h. ${forecast.confidence} confidence.`,
          monitorId: m.id,
          coverHoursOverride: Math.round(coverHours * 10) / 10,
        });
      } else if (
        status === "LOW_STOCK" ||
        coverHours <= input.rules.lowStockCoverHours ||
        (forecast.orderBy !== null && forecast.orderBy <= now)
      ) {
        pushAlert({
          alertType: "LOW_STOCK_THRESHOLD",
          platform: m.platform,
          sku: skuKey,
          city: m.city,
          pinCode: m.pinCode,
          darkStoreCode: m.darkStoreCode,
          onHandUnits: qty,
          dailyRunRate: rate,
          safetyStockDays: m.safetyStockDays,
          source: m.observationSource || "Monitor",
          observedAt: m.lastCheckedAt ?? null,
          statusRaw: status,
          reason: `Review stock cover (${Math.round(coverHours)}h), threshold (${input.rules.lowStockCoverHours}h) and lead time (${forecast.lead} days).`,
          monitorId: m.id,
          coverHoursOverride: Math.round(coverHours * 10) / 10,
        });
      }
    } else if (status === "LOW_STOCK") {
      pushAlert({
        alertType: "LOW_STOCK_THRESHOLD",
        platform: m.platform,
        sku: skuKey,
        city: m.city,
        pinCode: m.pinCode,
        darkStoreCode: m.darkStoreCode,
        onHandUnits: qty,
        dailyRunRate: rate,
        safetyStockDays: m.safetyStockDays,
        source: m.observationSource || "Monitor",
        observedAt: m.lastCheckedAt ?? null,
        statusRaw: status,
        reason: "Location reported LOW_STOCK.",
        monitorId: m.id,
      });
    }

    // High-demand spike detection (compared to network SKU average run rate)
    const baseline = avgRunRateBySku.get(skuKey);
    if (
      rate >= input.rules.highDemandMinUnitsPerDay &&
      baseline &&
      baseline > 0 &&
      ((rate - baseline) / baseline) * 100 >= input.rules.highDemandSpikePct
    ) {
      pushAlert({
        alertType: "HIGH_DEMAND_SPIKE",
        platform: m.platform,
        sku: skuKey,
        city: m.city,
        pinCode: m.pinCode,
        darkStoreCode: m.darkStoreCode,
        onHandUnits: qty,
        dailyRunRate: rate,
        safetyStockDays: m.safetyStockDays,
        source: m.observationSource || "Monitor",
        observedAt: m.lastCheckedAt ?? null,
        statusRaw: status,
        reason: `Daily demand (${rate.toFixed(1)}/d) is +${Math.round(
          ((rate - baseline) / baseline) * 100,
        )}% above SKU average (${baseline.toFixed(1)}/d).`,
        monitorId: m.id,
      });
    }
  }

  // A positive reading cannot resolve an active shortage at the same location.
  for (const a of alerts) {
    if (a.alertType !== "RESTOCK_CONFIRMED" && a.alertType !== "HIGH_DEMAND_SPIKE")
      verifiedRestocks.delete(a.locationKey);
  }
  for (let i = alerts.length - 1; i >= 0; i--) {
    const item = alerts[i];
    if (item.alertType === "RESTOCK_CONFIRMED" && !verifiedRestocks.has(item.locationKey))
      alerts.splice(i, 1);
  }
  // Sort highest severity first, then highest daily revenue risk
  alerts.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      (b.estimatedLostSalesPaisa ?? 0) - (a.estimatedLostSalesPaisa ?? 0),
  );

  return { alerts, verifiedRestocks, projections, demand };
}

export function computeDueAt(
  openedMs: number,
  severity: AlertSeverity,
  rules: AlertRuleConfig,
): string {
  const hours =
    severity === "CRITICAL"
      ? rules.slaHours.CRITICAL
      : severity === "HIGH"
        ? rules.slaHours.HIGH
        : severity === "MEDIUM"
          ? rules.slaHours.MEDIUM
          : rules.slaHours.LOW;
  return new Date(openedMs + hours * 3_600_000).toISOString();
}

export function shouldAutoEscalate(
  inc: StockoutIncidentRecord,
  rules: AlertRuleConfig,
  now: number,
): boolean {
  if (inc.status === "CLOSED") return false;
  if (inc.escalationLevel >= 3) return false;
  const openedMs = Date.parse(inc.reopenedAt ?? inc.openedAt);
  const dueMs = Date.parse(inc.dueAt);
  const hoursOpen = (now - openedMs) / 3_600_000;
  const escalateAfter =
    inc.severity === "CRITICAL"
      ? rules.escalationAfterHours.CRITICAL
      : inc.severity === "HIGH"
        ? rules.escalationAfterHours.HIGH
        : inc.severity === "MEDIUM"
          ? rules.escalationAfterHours.MEDIUM
          : rules.escalationAfterHours.LOW;
  if (
    now > dueMs &&
    inc.escalationLevel < 2 &&
    (!inc.lastEscalatedAt || Date.parse(inc.lastEscalatedAt) < dueMs)
  )
    return true;
  if (!inc.acknowledgedAt && hoursOpen >= escalateAfter && inc.escalationLevel < 1) return true;
  if (
    inc.lastEscalatedAt &&
    now > dueMs &&
    now - Date.parse(inc.lastEscalatedAt) > 4 * 3_600_000 &&
    inc.escalationLevel < 3
  ) {
    return true;
  }
  return false;
}

export function channelMatchesAlert(
  ch: StoredChannelConfig,
  alertType: AlertType,
  severity: AlertSeverity,
  isEscalation: boolean,
): boolean {
  if (!ch.enabled) return false;
  if (ch.escalationOnly && !isEscalation) return false;
  if (!ch.alertTypes.includes(alertType)) return false;
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[ch.minSeverity];
}

export async function dispatchChannelAlert(params: {
  channel: StoredChannelConfig;
  alertType: AlertType;
  severity: AlertSeverity;
  dedupKey: string;
  incidentId?: string;
  title: string;
  messageText: string;
  emailService: EmailService;
  pushSubscriptions: PushSubscriptionRecord[];
  orgId: string;
  actor: string;
}): Promise<{
  log: AlertDeliveryLog;
  inAppNotification?: InAppNotificationRecord;
}> {
  const { channel, alertType, severity, dedupKey, incidentId, title, messageText } = params;
  const nowIso = new Date().toISOString();
  const targetRaw = safeDecryptChannelSecret(channel.targetEnc);
  const signingSecret = safeDecryptChannelSecret(channel.signingSecretEnc);
  let status: DeliveryStatus = "NOT_CONFIGURED";
  let externalRef: string | undefined;
  let errorMessage: string | undefined;
  let inAppNotification: InAppNotificationRecord | undefined;

  try {
    if (channel.signingSecretEnc && !signingSecret)
      throw new Error("Channel signing secret unavailable");
    if (channel.type === "IN_APP") {
      const notifId = `ntf_${randomUUID().slice(0, 12)}`;
      inAppNotification = {
        id: notifId,
        ...(incidentId ? { incidentId } : {}),
        alertType,
        severity,
        title,
        message: messageText,
        platform: (dedupKey.split("|")[0] as QCommPlatform) || "Blinkit",
        sku: decodeURIComponent(dedupKey.split("|")[2] || ""),
        location: decodeURIComponent(
          [dedupKey.split("|")[1], dedupKey.split("|")[3]]
            .filter((v) => v && v !== "-" && v !== "TEST")
            .join(" · "),
        ),
        createdAt: nowIso,
        readByUserIds: [],
      };
      status = "SENT_IN_APP";
      externalRef = notifId;
    } else if (!isChannelProviderConfigured(channel.type, targetRaw)) {
      errorMessage = "Provider is not configured. No message was sent.";
    } else if (channel.type === "EMAIL") {
      if (!targetRaw) throw new Error("Email recipient missing.");
      const mailRes = await params.emailService.sendTransactional({
        to: targetRaw,
        subject: title,
        text: messageText,
      });
      status = mailRes.delivered ? "SENT_EMAIL" : "FAILED";
      externalRef = mailRes.messageId;
      errorMessage = mailRes.error;
    } else if (channel.type === "WHATSAPP") {
      if (ENV.whatsappToken && ENV.whatsappPhoneId && targetRaw) {
        const digits = targetRaw.replace(/\D/g, "");
        const to = digits.length === 10 ? `91${digits}` : digits;
        const resp = await fetch(
          `https://graph.facebook.com/v20.0/${ENV.whatsappPhoneId}/messages`,
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(8000),
            headers: {
              Authorization: `Bearer ${ENV.whatsappToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              messaging_product: "whatsapp",
              to,
              type: "text",
              text: { body: messageText },
            }),
          },
        );
        const json = (await resp.json().catch(() => ({}))) as {
          messages?: Array<{ id?: string }>;
          error?: { message?: string };
        };
        if (resp.ok && json.messages?.[0]?.id) {
          status = "SENT_CLOUD_API";
          externalRef = json.messages[0].id;
        } else {
          status = "FAILED";
          errorMessage = json.error?.message || `WhatsApp HTTP ${resp.status}`;
        }
      } else {
        status = "NOT_CONFIGURED";
      }
    } else if (channel.type === "SMS") {
      const smsUrl = process.env.SMS_API_URL;
      if (smsUrl && targetRaw) {
        validateWebhookUrl(smsUrl);
        const resp = await fetch(smsUrl, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(8000),
          headers: {
            "Content-Type": "application/json",
            ...(process.env.SMS_API_KEY
              ? { Authorization: `Bearer ${process.env.SMS_API_KEY}` }
              : {}),
          },
          body: JSON.stringify({
            to: targetRaw,
            message: messageText,
            organizationId: params.orgId,
          }),
        });
        if (resp.ok) {
          status = "SENT_PROVIDER";
          externalRef = `sms_${resp.status}`;
        } else {
          status = "FAILED";
          errorMessage = `SMS provider HTTP ${resp.status}`;
        }
      } else {
        status = "NOT_CONFIGURED";
      }
    } else if (channel.type === "SLACK") {
      const url = validateWebhookUrl(targetRaw);
      const resp = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: `${title}\n${messageText}`,
          blocks: [
            { type: "header", text: { type: "plain_text", text: title.slice(0, 150) } },
            { type: "section", text: { type: "mrkdwn", text: "```" + messageText + "```" } },
          ],
        }),
      });
      if (resp.ok) {
        status = "SENT_WEBHOOK";
        externalRef = `slack_${resp.status}`;
      } else {
        status = "FAILED";
        errorMessage = `Slack webhook HTTP ${resp.status}`;
      }
    } else if (channel.type === "TEAMS") {
      const url = validateWebhookUrl(targetRaw);
      const resp = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          "@type": "MessageCard",
          "@context": "http://schema.org/extensions",
          themeColor:
            severity === "CRITICAL" ? "BE123C" : severity === "HIGH" ? "B45309" : "059669",
          summary: title,
          title,
          text: messageText.replace(/\n/g, "<br/>"),
        }),
      });
      if (resp.ok) {
        status = "SENT_WEBHOOK";
        externalRef = `teams_${resp.status}`;
      } else {
        status = "FAILED";
        errorMessage = `Teams webhook HTTP ${resp.status}`;
      }
    } else if (channel.type === "WEBHOOK") {
      const url = validateWebhookUrl(targetRaw);
      const payloadJson = JSON.stringify({
        event: "stockout.alert",
        organizationId: params.orgId,
        incidentId,
        alertType,
        severity,
        dedupKey,
        title,
        message: messageText,
        sentAt: nowIso,
      });
      const sig = signingSecret
        ? createHmac("sha256", signingSecret).update(payloadJson).digest("hex")
        : "";
      const resp = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          "Content-Type": "application/json",
          "X-PulseShelf-Event": "stockout.alert",
          ...(sig ? { "X-PulseShelf-Signature": `sha256=${sig}` } : {}),
        },
        body: payloadJson,
      });
      if (resp.ok) {
        status = "SENT_WEBHOOK";
        externalRef = `wh_${resp.status}`;
      } else {
        status = "FAILED";
        errorMessage = `Webhook HTTP ${resp.status}`;
      }
    } else if (channel.type === "WEB_PUSH") {
      const relayUrl = process.env.WEB_PUSH_RELAY_URL;
      if (relayUrl && params.pushSubscriptions.length > 0) {
        validateWebhookUrl(relayUrl);
        const resp = await fetch(relayUrl, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(8000),
          headers: {
            "Content-Type": "application/json",
            ...(process.env.WEB_PUSH_RELAY_KEY
              ? { Authorization: `Bearer ${process.env.WEB_PUSH_RELAY_KEY}` }
              : {}),
          },
          body: JSON.stringify({
            title,
            body: messageText,
            subscriptions: params.pushSubscriptions.map((s) => ({
              endpoint: s.endpoint,
              keys: { p256dh: s.p256dh, auth: s.auth },
            })),
          }),
        });
        if (resp.ok) {
          status = "SENT_PROVIDER";
          externalRef = `push_${params.pushSubscriptions.length}`;
        } else {
          status = "FAILED";
          errorMessage = `Push relay HTTP ${resp.status}`;
        }
      } else {
        status = "NOT_CONFIGURED";
        externalRef = `push_subs_${params.pushSubscriptions.length}`;
      }
    }
  } catch (err) {
    status = "FAILED";
    errorMessage = (err as Error).message || "Dispatch failed";
  }

  return {
    log: {
      id: `dlv_${randomUUID().slice(0, 12)}`,
      ...(incidentId ? { incidentId } : {}),
      dedupKey,
      alertType,
      severity,
      channelId: channel.id,
      channelType: channel.type,
      channelLabel: channel.label,
      targetMasked: channel.targetMasked,
      status,
      ...(externalRef ? { externalRef } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      sentAt: nowIso,
    },
    inAppNotification,
  };
}

export function buildEvidenceAttachment(
  input: z.infer<typeof EvidenceSchema>,
  actor: string,
): EvidenceAttachment {
  const safeRef = validateEvidenceRef(input.refOrUrl);
  const nowIso = new Date().toISOString();
  return {
    id: `evd_${randomUUID().slice(0, 10)}`,
    label: input.label,
    type: input.type,
    refOrUrl: safeRef,
    ...(input.notes ? { notes: input.notes } : {}),
    sha256: sha256Hex(`${input.type}|${input.label}|${safeRef}|${nowIso}`),
    attachedBy: actor,
    attachedAt: nowIso,
  };
}

export function assertVerifiedClosure(
  incident: StockoutIncidentRecord,
  verifiedRestocks: Map<string, { observedAt: string; qty: number; source: string }>,
) {
  const restock = verifiedRestocks.get(incident.locationKey);
  check(
    Boolean(
      restock &&
      restock.qty > 0 &&
      Date.parse(restock.observedAt) > Date.parse(incident.reopenedAt ?? incident.openedAt),
    ),
    "Incident can only close after a verified fresh restock reading (>0 units observed after incident opened).",
  );
  return restock!;
}

export function buildStockoutExportCsv(
  type: "alerts" | "incidents" | "deliveries",
  data: {
    alerts: StockoutAlertItem[];
    incidents: StockoutIncidentRecord[];
    deliveries: AlertDeliveryLog[];
  },
  includeFinance: boolean,
): { fileName: string; csv: string } {
  const row = toSafeCsvRow;
  if (type === "incidents") {
    const header = [
      "Incident ID",
      "Status",
      "Severity",
      "Alert Type",
      "Platform",
      "SKU",
      "Product",
      "City",
      "PIN",
      "Store Code",
      "On Hand",
      "Daily Run Rate",
      ...(includeFinance ? ["Est. Lost Sales / Day (INR)"] : []),
      "Replenish Units",
      "Owner",
      "Escalation Level",
      "Reopen Count",
      "Suppressed Duplicates",
      "Root Cause",
      "Opened At",
      "Due At",
      "Resolved At",
      "Overdue",
    ];
    const lines = data.incidents.map((i) =>
      row([
        i.id,
        i.status,
        i.severity,
        i.alertType,
        i.platform,
        i.sku,
        i.productTitle,
        i.city,
        i.pinCode,
        i.darkStoreCode,
        i.onHandUnits ?? "UNKNOWN",
        i.dailyRunRate,
        ...(includeFinance
          ? [i.estimatedLostSalesPaisa !== null ? (i.estimatedLostSalesPaisa / 100).toFixed(2) : ""]
          : []),
        i.recommendedReplenishmentUnits,
        i.ownerName,
        i.escalationLevel,
        i.reopenCount,
        i.suppressedCount,
        i.rootCause?.code ?? "",
        i.openedAt,
        i.dueAt,
        i.resolvedAt ?? "",
        i.overdue ? "YES" : "NO",
      ]),
    );
    return {
      fileName: `pulseshelf-stockout-incidents.csv`,
      csv: [row(header), ...lines].join("\n"),
    };
  }
  if (type === "deliveries") {
    const header = [
      "Delivery ID",
      "Incident ID",
      "Channel Type",
      "Channel Label",
      "Target",
      "Alert Type",
      "Severity",
      "Status",
      "External Ref",
      "Error",
      "Sent At",
    ];
    const lines = data.deliveries.map((d) =>
      row([
        d.id,
        d.incidentId ?? "",
        d.channelType,
        d.channelLabel,
        d.targetMasked,
        d.alertType,
        d.severity,
        d.status,
        d.externalRef ?? "",
        d.errorMessage ?? "",
        d.sentAt,
      ]),
    );
    return {
      fileName: `pulseshelf-alert-deliveries.csv`,
      csv: [row(header), ...lines].join("\n"),
    };
  }
  const header = [
    "Alert Type",
    "Severity",
    "Platform",
    "SKU",
    "Product",
    "City",
    "PIN",
    "Store Code",
    "On Hand",
    "Cover Hours",
    "Daily Run Rate",
    ...(includeFinance ? ["Est. Lost Sales / Day (INR)"] : []),
    "Recommended Replenish Units",
    "Assigned Owner",
    "Reason",
    "Observed At",
  ];
  const lines = data.alerts.map((a) =>
    row([
      a.alertType,
      a.severity,
      a.platform,
      a.sku,
      a.productTitle,
      a.city,
      a.pinCode,
      a.darkStoreCode,
      a.onHandUnits ?? "UNKNOWN",
      a.coverHours ?? "",
      a.dailyRunRate,
      ...(includeFinance
        ? [a.estimatedLostSalesInr !== null ? a.estimatedLostSalesInr.toFixed(2) : ""]
        : []),
      a.recommendedReplenishmentUnits,
      a.assignedOwner,
      a.reason,
      a.observedAt ?? "",
    ]),
  );
  return {
    fileName: `pulseshelf-stockout-alerts.csv`,
    csv: [row(header), ...lines].join("\n"),
  };
}

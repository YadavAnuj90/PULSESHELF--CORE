import { WeeklyService } from "./weekly.service";
import { briefText, deliveryDue, weekStart } from "./weekly";
import { growthScope } from "../growth-intelligence/growth-scope";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { BadRequestException } from "@nestjs/common";
import { growthOverview } from "../growth-intelligence/growth-overview";
import { report, open, hours } from "../../common/finance";
import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { ENV } from "../../config/env.config";
import { randomToken } from "../../common/utils/crypto.util";
import { DatabaseService } from "../../database/database.service";
import type { BriefLog, User } from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { EmailService } from "../email/email.service";

@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationsService.name);
  private schedulerHandle: NodeJS.Timeout | null = null;
  private lastWeeklyRunKey = "";

  constructor(
    private readonly db: DatabaseService,
    private readonly email: EmailService,
    private readonly audit: AuditService,
    private readonly weekly: WeeklyService,
    @Optional() private readonly controls?: PlatformControlsService,
  ) {}

  onModuleInit() {
    if (ENV.nodeEnv === "test" || process.env.JEST_WORKER_ID) return;
    const tick = () => {
      const now = Date.now();
      const key = this.getIsoWeekKey(new Date(now));
      if (!deliveryDue(now) || key === this.lastWeeklyRunKey) return;
      this.lastWeeklyRunKey = key;
      void this.runScheduledDispatch()
        .then((res) => {
          if (res && "paused" in res && res.paused) {
            this.lastWeeklyRunKey = "";
          }
        })
        .catch(() => {
          this.lastWeeklyRunKey = "";
          this.logger.warn("Weekly delivery sweep interrupted.");
        });
    };
    this.schedulerHandle = setInterval(tick, 60000);
    tick();
  }

  onModuleDestroy() {
    if (this.schedulerHandle) clearInterval(this.schedulerHandle);
  }

  private formatInr(n: number): string {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 2,
    }).format(n);
  }

  private normalizeWhatsappPhone(raw: string): string {
    const digits = raw.replace(/\D/g, "");
    if (digits.length === 10) return `91${digits}`;
    return digits;
  }

  private async composeBriefForOrg(organizationId: string) {
    const org = await this.db.findOne("organizations", { id: organizationId });
    if (!org) throw new NotFoundException("Workspace not found.");
    organizationId = growthScope(org);
    const [recs, pos, darkStores, logs] = await Promise.all([
      this.db.findMany("reconciliations", { organizationId }),
      this.db.findMany("poRecords", { organizationId }),
      this.db.findMany("darkStoreStocks", { organizationId }),
      this.db.findMany("briefLogs", { organizationId }, { sort: { sentAt: -1 }, limit: 8 }),
    ]);
    if (!org) throw new NotFoundException("Workspace not found.");

    const openRecs = recs.filter((r) => open(r) > 0);
    const { outstanding: recoverableInr, recovered: recoveredInr } = report(recs);
    const urgentCount = openRecs.filter((r) => hours(r) <= 24).length;
    const topLeak = openRecs.sort((a, b) => open(b) - open(a))[0];
    const urgentPo = pos.slice().sort((a, b) => a.expiryDaysLeft - b.expiryDaysLeft)[0];

    let dailyAdBleedInr = 0;
    let trippedStores = 0;
    for (const ds of darkStores) {
      const doh = ds.dailyRunRate > 0 ? ds.onHandUnits / ds.dailyRunRate : 99;
      if (ds.onHandUnits <= 0) {
        trippedStores++;
        dailyAdBleedInr += Math.round(ds.dailyAdSpendInr);
      } else if (doh < ds.safetyStockDays) {
        trippedStores++;
        dailyAdBleedInr += Math.round(ds.dailyAdSpendInr * 0.5);
      }
    }

    const growth = await growthOverview(this.db, org, "founder");
    const { pins, search, pricing, ads, tasks } = growth;
    const lines = [
      "PulseShelf Monday 9:00 AM Brief — " +
        org.name +
        (org.workspaceMode === "SANDBOX" ? " (sandbox)" : ""),
      "Growth priorities",
      ...(growth.dataHealth &&
      (growth.dataHealth.gaps || growth.dataHealth.stale || growth.dataHealth.failed)
        ? [
            "Data check · " +
              growth.dataHealth.gaps +
              " coverage gaps · " +
              growth.dataHealth.stale +
              " stale datasets · " +
              growth.dataHealth.failed +
              " syncs need attention. Review Data collection before acting.",
          ]
        : []),
      pins?.known
        ? "Availability " +
          pins.availability +
          "% · " +
          pins.outages +
          " out of stock across " +
          pins.known +
          " known PIN listings"
        : "No current PIN readings",
      search.latest
        ? "Top 10 shelf share " +
          (search.share == null ? "unavailable" : search.share + "%") +
          " · " +
          search.drops +
          " rank drops · latest " +
          search.latest.slice(0, 10)
        : "Add keyword and rank observations",
      pricing.latest
        ? pricing.alerts +
          " pricing alerts · " +
          pricing.undercuts +
          " undercuts · latest " +
          pricing.latest.slice(0, 10)
        : "Add competitor prices",
      ads.end
        ? "ROAS " +
          (ads.roas === null ? "unavailable" : ads.roas + "×") +
          " · " +
          ads.start +
          " to " +
          ads.end +
          " · " +
          ads.open +
          " ad recommendations"
        : "Import an ad report to measure ROAS",
      ...tasks.map((t) => "- " + t.title + " · " + t.detail),
      "Finance and orders",
      `1. Cash Status: ${this.formatInr(recoveredInr)} recovered · ${this.formatInr(recoverableInr)} open claims`,
      `2. Expiring Disputes: ${urgentCount} urgent (<24h)${topLeak ? ` · Top leak: ${topLeak.platform} ${topLeak.poNumber} (${this.formatInr(open(topLeak))})` : ""}`,
      `3. Open PO Risk: ${pos.length} open POs${urgentPo ? ` · Closest expiry: ${urgentPo.platform} ${urgentPo.poNumber} in ${urgentPo.expiryDaysLeft}d (${urgentPo.fillRatePenaltyPct}% penalty)` : ""}`,
      `4. CA Books: Section 52 TCS & Claims Suspense ready for Tally/Zoho export`,
    ];
    if (trippedStores > 0) {
      lines.push(
        `5. Ad-Waste Circuit Breaker: ${trippedStores} dark-store clusters out of stock or low on cover. Estimated spend at risk ${this.formatInr(dailyAdBleedInr)}/day. Verify current stock before changing bids.`,
      );
    }

    return {
      org,
      urgentCount,
      previewText: lines.join("\n"),
      logs,
    };
  }

  async getBriefPreview(user: User) {
    const { org, previewText, logs } = await this.composeBriefForOrg(user.activeOrganizationId);

    if (resolveEffectiveRole(user, org) === "ops")
      return {
        ok: true,
        whatsappNumber: "",
        mondayBriefEnabled: org.mondayBriefEnabled ?? true,
        whatsappCloudConfigured: false,
        emailConfigured: false,
        previewText: previewText.split("\nFinance and orders")[0],
        logs: [],
      };
    return {
      ok: true,
      whatsappNumber: org.whatsappNumber ?? "",
      mondayBriefEnabled: org.mondayBriefEnabled ?? true,
      whatsappCloudConfigured: Boolean(ENV.whatsappToken && ENV.whatsappPhoneId),
      emailConfigured: Boolean(ENV.resendApiKey),
      previewText,
      logs,
    };
  }

  async dispatchMessage(
    organizationId: string,
    recipient: string,
    messageText: string,
    isoWeek?: string,
    reserved?: BriefLog,
  ): Promise<BriefLog> {
    if (this.controls && (await this.controls.isPaused("pauseOutboundAlerts"))) {
      throw new ServiceUnavailableException(
        "Outbound alerts are temporarily paused by platform administration.",
      );
    }
    const isEmail = recipient.includes("@");
    let status: BriefLog["status"] = "SENT_SIMULATED";
    let externalMessageId: string | undefined;
    let errorMessage: string | undefined;

    const configured = isEmail ? !!ENV.resendApiKey : !!(ENV.whatsappToken && ENV.whatsappPhoneId);
    if (!isEmail && !/^\d{10,15}$/.test(this.normalizeWhatsappPhone(recipient))) {
      status = "FAILED";
      errorMessage = "Invalid WhatsApp number.";
    } else if (!configured && ENV.nodeEnv === "production") {
      status = "FAILED";
      errorMessage = "Delivery provider is not configured.";
    } else if (isEmail) {
      const mailRes = await this.email.sendTransactional({
        to: recipient,
        idempotencyKey: reserved
          ? "brief_" + reserved.organizationId + "_" + reserved.reportFrom + "_" + reserved.channel
          : undefined,
        signal: AbortSignal.timeout(15000),
        subject: messageText.split("\n")[0] || "PulseShelf Weekly Growth Brief",
        text: messageText,
      });
      status =
        mailRes.delivered && mailRes.messageId
          ? "SENT_EMAIL"
          : mailRes.driver === "simulated_dev" && !mailRes.error
            ? "SENT_SIMULATED"
            : "FAILED";
      externalMessageId = mailRes.messageId;
      errorMessage = mailRes.error;
    } else if (ENV.whatsappToken && ENV.whatsappPhoneId) {
      const to = this.normalizeWhatsappPhone(recipient);
      try {
        const body = ENV.whatsappTemplateName
          ? {
              messaging_product: "whatsapp",
              to,
              type: "template",
              template: {
                name: ENV.whatsappTemplateName,
                language: { code: "en" },
                components: [
                  {
                    type: "body",
                    parameters: [{ type: "text", text: messageText.slice(0, 900) }],
                  },
                ],
              },
            }
          : {
              messaging_product: "whatsapp",
              to,
              type: "text",
              text: { body: messageText },
            };

        const resp = await fetch(
          `https://graph.facebook.com/v20.0/${ENV.whatsappPhoneId}/messages`,
          {
            method: "POST",
            signal: AbortSignal.timeout(15000),
            headers: {
              Authorization: `Bearer ${ENV.whatsappToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          },
        );
        const json = (await resp.json().catch(() => ({}))) as {
          messages?: Array<{ id?: string }>;
          error?: { message?: string };
        };
        if (resp.ok && json.messages?.[0]?.id) {
          status = "SENT_CLOUD_API";
          externalMessageId = json.messages[0].id;
        } else {
          status = "FAILED";
          errorMessage = json.error?.message ?? `Meta Graph HTTP ${resp.status}`;
        }
      } catch (err) {
        status = "FAILED";
        errorMessage = (err as Error).message;
      }
    }

    const log: BriefLog = {
      ...(reserved ?? {}),
      id: reserved?.id ?? `brf_${randomToken(6)}`,
      organizationId,
      channel: isEmail ? "email" : "whatsapp",
      recipient,
      messageText,
      status,
      ...(externalMessageId ? { externalMessageId } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(isoWeek ? { isoWeek } : {}),
      sentAt: new Date().toISOString(),
    };

    if (reserved) {
      const saved = await this.db.updateOne(
        "briefLogs",
        { organizationId, id: reserved.id, status: "SENDING" },
        log,
      );
      if (!saved) throw new Error("Check the reserved delivery.");
    } else await this.db.insertOne("briefLogs", log, { prepend: true });
    return log;
  }

  async sendTestBrief(user: User, recipientOverride?: string) {
    if (this.controls && (await this.controls.isPaused("pauseOutboundAlerts"))) {
      throw new ServiceUnavailableException(
        "Outbound alerts are temporarily paused by platform administration.",
      );
    }
    const { org, previewText } = await this.composeBriefForOrg(user.activeOrganizationId);
    if (org.workspaceMode === "SANDBOX")
      throw new BadRequestException("Sandbox reports are preview only.");
    const recipient = recipientOverride?.trim() || org.whatsappNumber || user.email;

    const log = await this.dispatchMessage(user.activeOrganizationId, recipient, previewText);

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "BRIEF_DISPATCHED",
      resourceType: "brief_log",
      resourceId: log.id,
      details: { channel: log.channel, status: log.status, recipient },
    });

    return { ok: log.status !== "FAILED", log };
  }

  getIsoWeekKey(date = new Date()): string {
    date = new Date(date.getTime() + 19800000);
    const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
  }

  async runScheduledDispatch(
    orgId?: string,
    opts?: { force?: boolean; isoWeek?: string; from?: string },
  ) {
    if (this.controls && (await this.controls.isPaused("pauseOutboundAlerts"))) {
      return {
        ok: true,
        paused: true,
        isoWeek: this.getIsoWeekKey(),
        dispatched: 0,
        skippedDuplicateCount: 0,
        failedCount: 0,
        logs: [] as BriefLog[],
      };
    }
    const isoWeek = this.getIsoWeekKey();
    const from = weekStart();
    if (opts?.from && opts.from !== from)
      throw new BadRequestException("The reporting week changed. Refresh before dispatching.");
    const orgs = await this.db.findMany("organizations", orgId ? { id: orgId } : {});
    const logs: BriefLog[] = [];
    let skippedDuplicateCount = 0,
      failedCount = 0;
    for (const org of orgs) {
      if (org.mondayBriefEnabled === false || org.workspaceMode === "SANDBOX") continue;
      try {
        const { report } = await this.weekly.capture(org, from);
        const owner = await this.db.findOne("users", { id: org.ownerUserId });
        const recipient = org.whatsappNumber?.trim() || owner?.email;
        if (!recipient) {
          failedCount++;
          continue;
        }
        const channel = recipient.includes("@") ? "email" : "whatsapp";
        const url = ENV.appPublicUrl.replace(/\/$/, "") + "/growth/weekly?from=" + from;
        const body = briefText(report);
        const compact = body.replace(/\s*\n\s*/g, " · ");
        const max = Math.max(0, 890 - url.length);
        const messageText =
          channel === "whatsapp"
            ? (compact.length > max ? compact.slice(0, max) + "…" : compact) + " · " + url
            : body + "\n\nOpen your weekly report\n" + url;
        const configured =
          channel === "email" ? !!ENV.resendApiKey : !!(ENV.whatsappToken && ENV.whatsappPhoneId);
        // Commit a unique reservation before contacting providers. Never resend an ambiguous attempt.
        const reserved = await this.db.runTransaction(async () => {
          if (this.db.driverInfo.transactionsEnabled) await this.db.lockFinance(org.id);
          const live = await this.db.findOne("organizations", { id: org.id });
          if (
            !live ||
            live.workspaceMode === "SANDBOX" ||
            live.mondayBriefEnabled === false ||
            live.whatsappNumber !== org.whatsappNumber ||
            live.ownerUserId !== org.ownerUserId
          )
            return null;
          const history = (
            await this.db.findMany("briefLogs", {
              organizationId: org.id,
              channel,
            })
          ).filter((l) => l.reportFrom === from || (!l.reportFrom && l.isoWeek === isoWeek));
          if (
            history.some(
              (l) =>
                l.status === "SENDING" ||
                l.status === "SENT_EMAIL" ||
                l.status === "SENT_CLOUD_API" ||
                (!configured && l.status === "SENT_SIMULATED"),
            )
          )
            return null;
          if (!orgId && history.some((l) => l.status === "FAILED")) return null;
          const attempt = history.length + 1;
          const item: BriefLog = {
            id: ["weekly", org.id, from, channel, attempt].join("_"),
            organizationId: org.id,
            isoWeek,
            channel,
            recipient,
            messageText,
            reportFrom: from,
            attempt,
            status: "SENDING",
            sentAt: new Date().toISOString(),
          };
          return this.db.insertOne("briefLogs", item, { prepend: true });
        });
        if (!reserved) {
          skippedDuplicateCount++;
          continue;
        }
        const log = await this.dispatchMessage(org.id, recipient, messageText, isoWeek, reserved);
        if (log.status === "FAILED") failedCount++;
        logs.push(log);
      } catch (e) {
        if ((e as { code?: number }).code === 11000) skippedDuplicateCount++;
        else {
          failedCount++;
          this.logger.warn("Weekly report generation or delivery requires review for " + org.id);
        }
      }
    }
    return {
      ok: failedCount === 0,
      isoWeek,
      failedCount,
      dispatchedCount: logs.filter((l) => l.status !== "FAILED").length,
      deliveredCount: logs.filter((l) => l.status === "SENT_EMAIL" || l.status === "SENT_CLOUD_API")
        .length,
      simulatedCount: logs.filter((l) => l.status === "SENT_SIMULATED").length,
      skippedDuplicate: !logs.length && skippedDuplicateCount > 0,
      skippedDuplicateCount,
      logs,
    };
  }
}

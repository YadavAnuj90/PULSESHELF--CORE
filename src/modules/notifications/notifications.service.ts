import {growthOverview} from "../growth-intelligence/growth-overview";
import { report, open, hours } from "../../common/finance";
import {
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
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
  ) {}

  onModuleInit() {
    if (ENV.nodeEnv === "test" || process.env.JEST_WORKER_ID) return;
    // Check every 15 minutes for Monday 9:00 AM IST brief dispatch
    this.schedulerHandle = setInterval(
      () => {
        const nowIst = new Date(Date.now() + 330 * 60 * 1000);
        const isMonday = nowIst.getUTCDay() === 1;
        const hourIst = nowIst.getUTCHours();
        const dateKey = nowIst.toISOString().slice(0, 10);
        if (isMonday && hourIst === 9 && this.lastWeeklyRunKey !== dateKey) {
          this.lastWeeklyRunKey = dateKey;
          void this.runScheduledDispatch().catch((err) => {
            this.logger.warn(`Scheduled brief dispatch failed: ${(err as Error).message}`);
          });
        }
      },
      15 * 60 * 1000,
    );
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
    const [org, recs, pos, darkStores, logs] = await Promise.all([
      this.db.findOne("organizations", { id: organizationId }),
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

    const growth=await growthOverview(this.db,org,"founder");
    const {pins,search,pricing,ads,tasks}=growth;
    const lines = [
      "PulseShelf Monday 9:00 AM Brief — "+org.name+(org.workspaceMode==="SANDBOX"?" (sandbox)":""),
      "Growth priorities",
      ...(growth.dataHealth && (growth.dataHealth.gaps||growth.dataHealth.stale||growth.dataHealth.failed)
        ? ["Data check · "+growth.dataHealth.gaps+" coverage gaps · "+growth.dataHealth.stale+" stale datasets · "+growth.dataHealth.failed+" syncs need attention. Review Data collection before acting."] : []),
      pins?.known ? "Availability "+pins.availability+"% · "+pins.outages+" out of stock across "+pins.known+" known PIN listings" : "No current PIN readings",
      search.latest ? "Top 10 shelf share "+search.share+"% · "+search.drops+" rank drops · latest "+search.latest.slice(0,10) : "Add keyword and rank observations",
      pricing.latest ? pricing.alerts+" pricing alerts · "+pricing.undercuts+" undercuts · latest "+pricing.latest.slice(0,10) : "Add competitor prices",
      ads.end ? "ROAS "+(ads.roas===null?"unavailable":ads.roas+"×")+" · "+ads.start+" to "+ads.end+" · "+ads.open+" ad recommendations" : "Import an ad report to measure ROAS",
      ...tasks.map(t=>"- "+t.title+" · "+t.detail),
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
  ): Promise<BriefLog> {
    const isEmail = recipient.includes("@");
    let status: BriefLog["status"] = "SENT_SIMULATED";
    let externalMessageId: string | undefined;
    let errorMessage: string | undefined;

    if (isEmail) {
      const mailRes = await this.email.sendTransactional({
        to: recipient,
        subject: messageText.split("\n")[0] || "PulseShelf Weekly Growth Brief",
        text: messageText,
      });
      status = mailRes.delivered ? "SENT_EMAIL" : mailRes.error ? "FAILED" : "SENT_SIMULATED";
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
      id: `brf_${randomToken(6)}`,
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

    await this.db.insertOne("briefLogs", log, { prepend: true });
    return log;
  }

  async sendTestBrief(user: User, recipientOverride?: string) {
    const { org, previewText } = await this.composeBriefForOrg(user.activeOrganizationId);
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

    return { ok: true, log };
  }

  getIsoWeekKey(date = new Date()): string {
    const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
  }

  async runScheduledDispatch(
    onlyUrgentOrEnabledForOrgId?: string,
    opts?: { force?: boolean; isoWeek?: string },
  ) {
    const isoWeek = opts?.isoWeek?.trim() || this.getIsoWeekKey();
    const orgs = onlyUrgentOrEnabledForOrgId
      ? await this.db.findMany("organizations", { id: onlyUrgentOrEnabledForOrgId })
      : await this.db.findMany("organizations", {});

    const dispatched: BriefLog[] = [];
    let skippedDuplicateCount = 0;

    for (const org of orgs) {
      if (org.mondayBriefEnabled === false || org.workspaceMode==="SANDBOX") continue;
      const { urgentCount, previewText, logs } = await this.composeBriefForOrg(org.id);
      const owner = await this.db.findOne("users", { id: org.ownerUserId });
      const target = org.whatsappNumber || owner?.email;
      if (!target) continue;

      const channel: "email" | "whatsapp" = target.includes("@") ? "email" : "whatsapp";

      if (!opts?.force) {
        const alreadySentThisWeek = logs.some(
          (l) => l.isoWeek === isoWeek && l.channel === channel && l.status !== "FAILED",
        );
        if (alreadySentThisWeek) {
          skippedDuplicateCount++;
          continue;
        }
      }

      if (onlyUrgentOrEnabledForOrgId || urgentCount > 0 || org.mondayBriefEnabled) {
        const log = await this.dispatchMessage(org.id, target, previewText, isoWeek);
        dispatched.push(log);
      }
    }

    return {
      ok: true,
      isoWeek,
      dispatchedCount: dispatched.length,
      skippedDuplicate: dispatched.length === 0 && skippedDuplicateCount > 0,
      skippedDuplicateCount,
      logs: dispatched,
    };
  }
}

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from "@nestjs/common";
import { DatabaseService } from "../../database/database.service";
import type { User, ErpConnectionRecord as Connection } from "../../database/database.types";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { decryptSecret, encryptSecret, randomToken } from "../../common/utils/crypto.util";
import { ReconciliationService } from "../reconciliation/reconciliation.service";
import { IngestionService } from "../ingestion/ingestion.service";
import { readCatalog } from "./catalog";
import { ConnectorsService } from "./connectors.service";
import { documents } from "./documents";
import {
  catalogProviders,
  Credentials,
  isInbox,
  markets,
  ProviderError,
  tokens,
} from "./providers";
import { ScheduleSchema } from "./dto/connectors.dto";
import type { z } from "zod";

const iso = (time = Date.now()) => new Date(time).toISOString();
const available = () => ({
  $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lte: iso() } }],
});
@Injectable()
export class AutomationService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;
  constructor(
    private db: DatabaseService,
    private connectors: ConnectorsService,
    private ingestion: IngestionService,
    private recon: ReconciliationService,
  ) {}
  onModuleInit() {
    if (process.env.NODE_ENV !== "test" && process.env.CONNECTOR_SCHEDULER !== "off") {
      this.timer = setInterval(
        () => void this.tick().catch(() => Logger.error("Connector scheduler tick failed")),
        60000,
      );
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.db.findMany(
        "erpConnections",
        { autoSync: true, nextSyncAt: { $lte: iso() }, ...available() },
        { sort: { nextSyncAt: 1 }, limit: 25 },
      );
      for (const c of due) {
        const user = await this.db.findOne("users", { id: c.syncOwner });
        const org = await this.db.findOne("organizations", { id: c.organizationId });
        if (
          !user ||
          !org ||
          org.workspaceMode === "SANDBOX" ||
          !org.memberIds.includes(user.id) ||
          !["founder", "ca"].includes(resolveEffectiveRole(user, org))
        ) {
          await this.db.updateOne(
            "erpConnections",
            { id: c.id, organizationId: c.organizationId, syncOwner: c.syncOwner },
            { autoSync: false, lastError: "Schedule paused. Workspace authorization changed." },
          );
          continue;
        }
        try {
          await this.run(
            { ...user, activeOrganizationId: c.organizationId },
            c.id,
            undefined,
            true,
          );
        } catch {
          /* failure recorded by run */
        }
      }
    } finally {
      this.running = false;
    }
  }
  async schedule(user: User, id: string, dto: z.infer<typeof ScheduleSchema>) {
    const organizationId = user.activeOrganizationId;
    const c = await this.db.findOne("erpConnections", { id, organizationId });
    if (!c) throw new NotFoundException("Source not found");
    if (["ZOHO_BOOKS", "TALLY_PRIME"].includes(c.provider))
      throw new BadRequestException("Voucher posting requires manual review");
    const updated = await this.db.updateOne(
      "erpConnections",
      { id, organizationId, ...available() },
      {
        autoSync: dto.enabled,
        syncOwner: user.id,
        syncIntervalMinutes: dto.minutes,
        nextSyncAt: iso(),
        expectedReports: dto.expectedReports || [],
        updatedAt: iso(),
      },
    );
    if (!updated) throw new ConflictException("Source busy");
    return { ok: true, enabled: dto.enabled };
  }
  private async access(c: Connection) {
    const secret = JSON.parse(decryptSecret(c.encryptedConfig)) as Credentials;
    if (!secret.secretToken) throw new ProviderError("Missing credentials");
    const provider = c.provider;
    if (!isInbox(provider) || !secret.expires || secret.expires > Date.now() + 120000)
      return secret.secretToken;
    if (!secret.refreshToken) throw new ProviderError("Authorization expired. Reconnect.");
    return this.connectors.refreshOAuthTokenSingleFlight(c.organizationId, provider, async () => {
      const credentials = await tokens(provider, {
        refresh_token: secret.refreshToken!,
        grant_type: "refresh_token",
      });
      if (
        !(await this.db.updateOne(
          "erpConnections",
          {
            id: c.id,
            organizationId: c.organizationId,
            runId: c.runId,
            encryptedConfig: c.encryptedConfig,
          },
          {
            encryptedConfig: encryptSecret(JSON.stringify(credentials)),
            maskedSecret: "••••" + credentials.secretToken.slice(-4),
          },
        ))
      )
        throw new ProviderError("Connection changed");
      return credentials.secretToken;
    });
  }
  async run(user: User, id: string, days?: number, scheduled = false) {
    const organizationId = user.activeOrganizationId,
      runId = randomToken(16),
      started = Date.now(),
      to = iso(started);
    const filter = { id, organizationId };
    const org = await this.db.findOne("organizations", { id: organizationId });
    if (!org || org.workspaceMode === "SANDBOX")
      throw new BadRequestException("Switch to a live workspace to sync");
    const original = await this.db.findOne("erpConnections", filter);
    if (!original) throw new NotFoundException("Connection not found");
    const catalog = catalogProviders.includes(original.provider);
    if (!catalog && !isInbox(original.provider) && !(original.provider in markets))
      throw new BadRequestException("This connector cannot pull reports");
    const c = await this.db.updateOne(
      "erpConnections",
      {
        ...filter,
        ...available(),
        ...(scheduled ? { autoSync: true, nextSyncAt: { $lte: to }, syncOwner: user.id } : {}),
      },
      { runId, lockUntil: iso(started + 900000), lastAttemptAt: to },
    );
    if (!c) throw new ConflictException("Sync already running or schedule changed");
    const from =
      (!days && c.retryFrom) ||
      iso(
        days
          ? started - days * 86400000
          : c.cursorAt
            ? Date.parse(c.cursorAt) - 300000
            : started - 7 * 86400000,
      );
    const imported: string[] = [],
      seen = new Set<string>();
    let unmapped = 0,
      rows = 0,
      skippedRows = 0,
      duplicates = 0,
      received = 0,
      matched = 0,
      records = 0;
    const syncType = catalog ? "CATALOG_PULL" : isInbox(c.provider) ? "INBOX_PULL" : "REPORT_PULL";
    const finish = async (error: string) => {
      const missing = (c.expectedReports || []).filter((t) => !seen.has(t));
      const failures = error ? (c.failures || 0) + 1 : 0;
      const nextSyncAt = iso(
        Date.now() +
          60000 *
            (error
              ? Math.min(360, 5 * 2 ** Math.min(failures - 1, 7))
              : c.syncIntervalMinutes || 60),
      );
      const summary = {
        from,
        to,
        scheduled,
        unmapped,
        rows,
        skippedRows,
        received,
        duplicates,
        missing,
        matched,
        batches: imported.slice(0, 100),
        error,
      };
      await this.db.runTransaction(async () => {
        if (
          !(await this.db.updateOne(
            "erpConnections",
            { ...filter, runId },
            {
              lockUntil: "",
              runId: "",
              retryFrom: error ? from : "",
              failures,
              lastError: error,
              nextSyncAt,
              ...(!error ? { lastSyncedAt: iso(), cursorAt: to } : {}),
            },
          ))
        )
          throw new ConflictException("Sync lease changed");
        await this.db.insertOne("erpSyncLogs", {
          id: "sync_" + runId,
          organizationId,
          connectionId: id,
          provider: c.provider,
          syncType,
          status: error ? "FAILED" : "PUSHED_LIVE",
          recordsAffected: records,
          createdAt: iso(),
          payloadSummary: summary,
        });
      });
      return summary;
    };
    try {
      if (catalog) {
        const items = await readCatalog(c);
        received = items.length;
        await this.db.runTransaction(async () => {
          await this.db.lockFinance(organizationId);
          if (
            !(await this.db.findOne("erpConnections", {
              ...filter,
              runId,
              lockUntil: { $gt: iso() },
            }))
          )
            throw new ProviderError("Sync lease expired");
          for (const { internalSku, title, mrp } of items) {
            const changed = await this.db.updateOne(
              "skus",
              { organizationId, internalSku },
              { title, mrp, updatedAt: to },
            );
            if (!changed)
              throw new ProviderError(
                "Map all SKUs with verified cost and tax data before syncing.",
              );
          }
        });
        records = items.length;
      } else {
        const token = await this.access(c);
        for await (const file of documents(c, token, from, to)) {
          if (++received > 250 || Date.now() - started > 720000)
            throw new ProviderError("Sync limit reached. Use a smaller range.");
          if (
            !(await this.db.findOne("erpConnections", {
              ...filter,
              runId,
              lockUntil: { $gt: iso() },
            }))
          )
            throw new ProviderError("Sync lease expired");
          const out = await this.ingestion.uploadFile(
            user,
            {
              platform: file.platform,
              docType: file.docType,
              fileName: file.name,
              content: "",
              sheetName: file.sheetName || (/\.xlsx$/i.test(file.name) ? "*" : undefined),
            },
            {
              originalname: file.name,
              buffer: file.bytes,
              mimetype: file.name.endsWith(".pdf")
                ? "application/pdf"
                : file.name.endsWith(".xlsx")
                  ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  : "text/csv",
            } as Express.Multer.File,
          );
          seen.add(file.docType);
          if (out.deduplicated) duplicates++;
          else {
            unmapped += out.newUnmappedCount;
            rows += out.batch.rowCount;
            skippedRows += out.skippedDuplicateRows;
            imported.push(out.batch.batchId);
            records++;
          }
        }
        if (received) matched = (await this.recon.runCrossBatchMatch(user)).matchedExceptions;
      }
    } catch (e) {
      const error =
        e instanceof ProviderError
          ? e.message
          : "Sync incomplete. Check provider access, file format and failed batches. Retry to resume.";
      await finish(error);
      throw new ServiceUnavailableException(error);
    }
    return {
      ok: true,
      provider: c.provider,
      status: "PUSHED_LIVE",
      ingestedCount: records,
      ...(await finish("")),
    };
  }
}

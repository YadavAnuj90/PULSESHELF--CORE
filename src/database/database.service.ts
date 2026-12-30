import {CollectionStateModel,MarketplaceRunModel,OperationsEventModel,CommerceEventModel,BenchmarkEventModel,PlatformEventModel,RevenueEventModel,SuccessEventModel,FinancialCheckModel,TicketModel,AiDecisionModel,GrowthKeywordModel,GrowthRankObservationModel,GrowthPriceObservationModel,GrowthAdUploadModel,GrowthAdRecordModel,GrowthAdPlanModel,GrowthPriceEventModel,GrowthShelfActionModel,GrowthAdActionModel,GrowthManagedAdsConfigModel} from "./mongo.schemas"
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import mongoose, { type ClientSession, type Model } from "mongoose";
import { IdReads } from "./id-reads";
import { ENV } from "../config/env.config";
import type { DatabaseSchema } from "./database.types";
import {
  AuditLogModel,
  BankSettlementModel,
  BillingSequenceModel,
  BriefLogModel, WeeklyReportModel, GrowthDeskModel,
  ColumnMappingModel,
  ContactMessageModel,
  CreditNoteModel,
  DarkStoreStockModel,
  PinCodeMonitorModel,
  AdGuardrailRuleModel,
  AdExecutionLogModel,
  DebitNoteModel,
  ErpConnectionModel,
  ActionEventModel,
  MarketEventModel,
  SupplyEventModel,
  MarginEventModel,
  FinanceEventModel,
  InvestigationModel,
  ErpSyncLogModel,
  GrnRecordModel,
  ImportBatchModel,
  InventoryBatchModel,
  JobModel,
  LeakageScanModel,
  OrganizationModel,
  PayoutRecordModel,
  PilotLeadModel,
  PlatformInviteModel,
  PlatformMfaChallengeModel,
  PlatformSessionModel,
  PlatformUserModel,
  PlatformControlsModel,
  PoRecordModel,
  PromoEventModel,
  RateCardModel,
  ReconciliationModel,
  ResetTokenModel,
  SkuMasterModel,
  SorStockModel,
  StatutoryFilingModel,
  SubscriptionInvoiceModel,
  TeamInviteModel,
  UnmappedItemModel,
  UserModel,
} from "./mongo.schemas";
import {
  buildStarterDarkStoreStocks,
  buildStarterInventoryBatches,
  buildStarterLedgerData,
  buildStarterRateCards,
  buildStarterReconciliations,
  buildStarterSkus,
  buildStarterStatutoryFilings,
  buildStarterUnmapped,
  DEFAULT_EXCEPTIONS,
} from "./sandbox.seed";

export {
  buildStarterLedgerData,
  buildStarterRateCards,
  buildStarterReconciliations,
  buildStarterSkus,
  buildStarterUnmapped,
  DEFAULT_EXCEPTIONS,
};

export type CollectionKey = keyof DatabaseSchema;

const EMPTY_DB: DatabaseSchema = {
  users: [],
  organizations: [],
  resetTokens: [],
  skus: [],
  rateCards: [],
  unmappedItems: [],
  importBatches: [],
  columnMappings: [],
  poRecords: [],
  grnRecords: [],
  debitNotes: [],
  creditNotes: [],
  payoutRecords: [],
  bankSettlements: [],
  sorSnapshots: [],
  inventoryBatches: [],
  darkStoreStocks: [],
  pinCodeMonitors: [],
  adGuardrailRules: [],
  adExecutionLogs: [],
  statutoryFilings: [],
  erpConnections: [],
  aiDecisions: [],
  financialChecks:[],tickets:[],platformEvents:[],benchmarkEvents:[],marketplaceRuns:[],collectionStates:[],commerceEvents:[],revenueEvents:[],successEvents:[],actionEvents: [],
  marketEvents: [],
  operationsEvents: [],
  supplyEvents: [],
  marginEvents: [],
  financeEvents: [],
  investigations: [],
  erpSyncLogs: [],
  promoEvents: [],
  reconciliations: [],
  teamInvites: [],
  weeklyReports: [],
  growthDesk: [],
  briefLogs: [],
  subscriptionInvoices: [],
  billingSequences: [],
  jobs: [],
  pilotLeads: [],
  contactMessages: [],
  scans: [],
  auditLogs: [],
  platformUsers: [],
  platformInvites: [],
  platformSessions: [],
  platformMfaChallenges: [],
  platformControls: [],
  growthKeywords: [],
  growthRankObservations: [],
  growthPriceObservations: [],
  growthAdUploads: [],
  growthAdRecords: [],
  growthAdPlans: [],
  growthPriceEvents: [],
  growthShelfActions: [],
  growthAdActions: [],
  growthManagedAdsConfigs: [],
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const MODEL_MAP: Record<CollectionKey, Model<any>> = {
  users: UserModel,
  organizations: OrganizationModel,
  resetTokens: ResetTokenModel,
  skus: SkuMasterModel,
  rateCards: RateCardModel,
  unmappedItems: UnmappedItemModel,
  importBatches: ImportBatchModel,
  columnMappings: ColumnMappingModel,
  poRecords: PoRecordModel,
  grnRecords: GrnRecordModel,
  debitNotes: DebitNoteModel,
  creditNotes: CreditNoteModel,
  payoutRecords: PayoutRecordModel,
  bankSettlements: BankSettlementModel,
  sorSnapshots: SorStockModel,
  inventoryBatches: InventoryBatchModel,
  darkStoreStocks: DarkStoreStockModel,
  pinCodeMonitors: PinCodeMonitorModel,
  adGuardrailRules: AdGuardrailRuleModel,
  adExecutionLogs: AdExecutionLogModel,
  statutoryFilings: StatutoryFilingModel,
  erpConnections: ErpConnectionModel,
  aiDecisions: AiDecisionModel,
  growthKeywords: GrowthKeywordModel,
  growthRankObservations: GrowthRankObservationModel,
  growthPriceObservations: GrowthPriceObservationModel,
  growthAdUploads: GrowthAdUploadModel,
  growthAdRecords: GrowthAdRecordModel,
  growthAdPlans: GrowthAdPlanModel,
  growthPriceEvents: GrowthPriceEventModel,
  growthShelfActions: GrowthShelfActionModel,
  growthAdActions: GrowthAdActionModel,
  growthManagedAdsConfigs: GrowthManagedAdsConfigModel,
  financialChecks:FinancialCheckModel,tickets:TicketModel,platformEvents:PlatformEventModel,benchmarkEvents:BenchmarkEventModel,marketplaceRuns:MarketplaceRunModel,collectionStates:CollectionStateModel,commerceEvents:CommerceEventModel,revenueEvents:RevenueEventModel,successEvents:SuccessEventModel,actionEvents: ActionEventModel,
  marketEvents: MarketEventModel,
  operationsEvents: OperationsEventModel,
  supplyEvents: SupplyEventModel,
  marginEvents: MarginEventModel,
  financeEvents: FinanceEventModel,
  investigations: InvestigationModel,
  erpSyncLogs: ErpSyncLogModel,
  promoEvents: PromoEventModel,
  reconciliations: ReconciliationModel,
  teamInvites: TeamInviteModel,
  weeklyReports: WeeklyReportModel,
  growthDesk: GrowthDeskModel,
  briefLogs: BriefLogModel,
  subscriptionInvoices: SubscriptionInvoiceModel,
  billingSequences: BillingSequenceModel,
  jobs: JobModel,
  pilotLeads: PilotLeadModel,
  contactMessages: ContactMessageModel,
  scans: LeakageScanModel,
  auditLogs: AuditLogModel,
  platformUsers: PlatformUserModel,
  platformInvites: PlatformInviteModel,
  platformSessions: PlatformSessionModel,
  platformMfaChallenges: PlatformMfaChallengeModel,
  platformControls: PlatformControlsModel,
};

function stripMongoInternal<T>(doc: Record<string, unknown> | null | undefined): T | null {
  if (!doc) return null;
  const { _id: _omit, ...rest } = doc;
  return rest as T;
}

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition instanceof RegExp) {
    return typeof value === "string" && condition.test(value);
  }
  if (condition !== null && typeof condition === "object" && !Array.isArray(condition)) {
    const ops = condition as Record<string, unknown>;
    if ("$exists" in ops && (value !== undefined) !== ops.$exists) return false;
    if ("$in" in ops && Array.isArray(ops.$in)) {
      if (Array.isArray(value)) {
        if (!value.some((v) => (ops.$in as unknown[]).includes(v))) return false;
      } else if (!(ops.$in as unknown[]).includes(value)) {
        return false;
      }
    }
    if ("$nin" in ops && Array.isArray(ops.$nin)) {
      if ((ops.$nin as unknown[]).includes(value)) return false;
    }
    if ("$ne" in ops && value === ops.$ne) return false;
    if ("$gt" in ops && !((value as number | string) > (ops.$gt as number | string))) return false;
    if ("$gte" in ops && !((value as number | string) >= (ops.$gte as number | string)))
      return false;
    if ("$lt" in ops && !((value as number | string) < (ops.$lt as number | string))) return false;
    if ("$lte" in ops && !((value as number | string) <= (ops.$lte as number | string)))
      return false;
    if ("$regex" in ops && ops.$regex instanceof RegExp) {
      if (typeof value !== "string" || !ops.$regex.test(value)) return false;
    }
    return true;
  }

  if (Array.isArray(value) && !Array.isArray(condition)) {
    return value.includes(condition);
  }
  return value === condition;
}

function matchesFilter(doc: Record<string, unknown>, filter?: Record<string, unknown>): boolean {
  if (!filter) return true;
  for (const [key, condition] of Object.entries(filter)) {
    if (key === "$or" && Array.isArray(condition)) {
      const anyMatched = (condition as Record<string, unknown>[]).some((sub) =>
        matchesFilter(doc, sub),
      );
      if (!anyMatched) return false;
      continue;
    }
    if (!matchesCondition(doc[key], condition)) {
      return false;
    }
  }
  return true;
}

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly txSession = new AsyncLocalStorage<ClientSession | null>();
  private readonly jsonTxActive = new AsyncLocalStorage<DatabaseSchema | null>();
  private jsonMutex: Promise<void> = Promise.resolve();
  private mongoConnected = false;
  private transactionsSupported = true;
  private listenersAttached = false;
  private readonly idReads = {
    users: new IdReads(ids => this.findMany("users", { id: { $in: ids } })),
    organizations: new IdReads(ids => this.findMany("organizations", { id: { $in: ids } })),
  };

  isReady(): boolean {
    if (!this.mongoConnected) return true;
    return mongoose.connection.readyState === 1;
  }

  get driverInfo(): {
    activeDriver: "mongodb" | "json";
    mongoConnected: boolean;
    transactionsEnabled: boolean;
  } {
    return {
      activeDriver: this.mongoConnected ? "mongodb" : "json",
      mongoConnected: this.mongoConnected && mongoose.connection.readyState === 1,
      transactionsEnabled:
        this.mongoConnected &&
        mongoose.connection.readyState === 1 &&
        this.transactionsSupported,
    };
  }

  async onModuleInit() {
    if (ENV.mongodbUri && ENV.dbDriver !== "json") {
      try {
        if (!this.listenersAttached) {
          this.listenersAttached = true;
          mongoose.connection.on("disconnected", () => {
            this.logger.warn("MongoDB connection lost; background schedulers paused until reconnected.");
          });
          mongoose.connection.on("reconnected", () => {
            this.logger.log("MongoDB connection restored.");
          });
          mongoose.connection.on("error", (connErr) => {
            this.logger.warn(`MongoDB connection error: ${(connErr as Error)?.message ?? String(connErr)}`);
          });
        }
        await mongoose.connect(ENV.mongodbUri, {
          serverSelectionTimeoutMS: 8000,
          socketTimeoutMS: 45000,
          heartbeatFrequencyMS: 10000,
        });
        await Promise.all(Object.values(MODEL_MAP).map((m) => m.createIndexes()));
        this.mongoConnected = true;
        if (ENV.nodeEnv !== "production") await this.migrateLocalJsonOnceIfEmpty();
        this.logger.log(
          "Connected to MongoDB with native per-collection repositories & ACID transactions.",
        );
        return;
      } catch (err) {
        if (ENV.nodeEnv === "production" || ENV.dbDriver === "mongodb") throw err;
        this.logger.warn(
          `MongoDB connection unavailable (${(err as Error).message}). Falling back to local JSON store.`,
        );
      }
    }

    await this.ensureDbFile();
    this.logger.log(
      `Using local repository JSON store at ${ENV.dataFile} (set MONGODB_URI for MongoDB).`,
    );
  }

  async onModuleDestroy() {
    if (this.mongoConnected) {
      await mongoose.disconnect();
    }
  }

  private async ensureDbFile(): Promise<void> {
    await fs.mkdir(path.dirname(ENV.dataFile), { recursive: true });
    try {
      await fs.access(ENV.dataFile);
    } catch {
      await fs.writeFile(ENV.dataFile, JSON.stringify(EMPTY_DB, null, 2), "utf8");
    }
  }

  private async readJsonStore(): Promise<DatabaseSchema> {
    const activeTxStore = this.jsonTxActive.getStore();
    if (activeTxStore) return activeTxStore;

    await this.ensureDbFile();
    const raw = await fs.readFile(ENV.dataFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<DatabaseSchema>;
    return {
      users: parsed.users ?? [],
      organizations: parsed.organizations ?? [],
      resetTokens: parsed.resetTokens ?? [],
      skus: parsed.skus ?? [],
      rateCards: parsed.rateCards ?? [],
      unmappedItems: parsed.unmappedItems ?? [],
      importBatches: parsed.importBatches ?? [],
      columnMappings: parsed.columnMappings ?? [],
      poRecords: parsed.poRecords ?? [],
      grnRecords: parsed.grnRecords ?? [],
      debitNotes: parsed.debitNotes ?? [],
      creditNotes: parsed.creditNotes ?? [],
      payoutRecords: parsed.payoutRecords ?? [],
      bankSettlements: parsed.bankSettlements ?? [],
      sorSnapshots: parsed.sorSnapshots ?? [],
      inventoryBatches: parsed.inventoryBatches ?? [],
      darkStoreStocks: parsed.darkStoreStocks ?? [],
      pinCodeMonitors: parsed.pinCodeMonitors ?? [],
      adGuardrailRules: parsed.adGuardrailRules ?? [],
      adExecutionLogs: parsed.adExecutionLogs ?? [],
      statutoryFilings: parsed.statutoryFilings ?? [],
      erpConnections: parsed.erpConnections ?? [],
      financialChecks:parsed.financialChecks??[],tickets:parsed.tickets??[],platformEvents:parsed.platformEvents??[],benchmarkEvents:parsed.benchmarkEvents??[],marketplaceRuns:parsed.marketplaceRuns??[],collectionStates:parsed.collectionStates??[],commerceEvents:parsed.commerceEvents??[],revenueEvents:parsed.revenueEvents??[],successEvents:parsed.successEvents??[],actionEvents: parsed.actionEvents ?? [],
      marketEvents: parsed.marketEvents ?? [],
      operationsEvents: parsed.operationsEvents ?? [],
      supplyEvents: parsed.supplyEvents ?? [],
      marginEvents: parsed.marginEvents ?? [],
      financeEvents: parsed.financeEvents ?? [],
      investigations: parsed.investigations ?? [],
      erpSyncLogs: parsed.erpSyncLogs ?? [],
      promoEvents: parsed.promoEvents ?? [],
      reconciliations: parsed.reconciliations ?? [],
      teamInvites: parsed.teamInvites ?? [],
      weeklyReports: parsed.weeklyReports ?? [],
      growthDesk: parsed.growthDesk ?? [],
      briefLogs: parsed.briefLogs ?? [],
      subscriptionInvoices: parsed.subscriptionInvoices ?? [],
      billingSequences: parsed.billingSequences ?? [],
      jobs: parsed.jobs ?? [],
      pilotLeads: parsed.pilotLeads ?? [],
      contactMessages: parsed.contactMessages ?? [],
      scans: parsed.scans ?? [],
      auditLogs: parsed.auditLogs ?? [],
      aiDecisions: parsed.aiDecisions ?? [],
      platformUsers: parsed.platformUsers ?? [],
      platformInvites: parsed.platformInvites ?? [],
      platformSessions: parsed.platformSessions ?? [],
      platformMfaChallenges: parsed.platformMfaChallenges ?? [],
      platformControls: parsed.platformControls ?? [],
      growthKeywords: parsed.growthKeywords ?? [],
      growthRankObservations: parsed.growthRankObservations ?? [],
      growthPriceObservations: parsed.growthPriceObservations ?? [],
      growthAdUploads: parsed.growthAdUploads ?? [],
      growthAdRecords: parsed.growthAdRecords ?? [],
      growthAdPlans: parsed.growthAdPlans ?? [],
      growthPriceEvents: parsed.growthPriceEvents ?? [],
      growthShelfActions: parsed.growthShelfActions ?? [],
      growthAdActions: parsed.growthAdActions ?? [],
      growthManagedAdsConfigs: parsed.growthManagedAdsConfigs ?? [],
    };
  }

  private async writeJsonStore(db: DatabaseSchema): Promise<void> {
    if (this.jsonTxActive.getStore()) {
      // Deferred until transaction commits
      return;
    }
    const tmp = `${ENV.dataFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.mkdir(path.dirname(ENV.dataFile), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(db, null, 2), "utf8");
    // Windows readers can briefly block an atomic replace. Retry only the rename,
    // never the transaction callback, and preserve the previous file on failure.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tmp, ENV.dataFile);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 6 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
          await fs.unlink(tmp).catch(() => undefined);
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt));
      }
    }
  }

  private async migrateLocalJsonOnceIfEmpty(): Promise<void> {
    if (!this.mongoConnected) return;
    try {
      await fs.access(ENV.dataFile);
    } catch {
      return;
    }
    const mongoUserCount = await UserModel.countDocuments();
    if (mongoUserCount > 0) return;

    const raw = await fs.readFile(ENV.dataFile, "utf8");
    const localDb = JSON.parse(raw) as Partial<DatabaseSchema>;
    if (!localDb.users || localDb.users.length === 0) return;

    await Promise.all(
      (Object.keys(MODEL_MAP) as CollectionKey[]).map(async (key) => {
        const docs = (localDb[key] ?? []) as Array<{ id: string }>;
        if (docs.length === 0) return;
        await MODEL_MAP[key].bulkWrite(
          docs.map((doc) => ({
            updateOne: {
              filter: { id: doc.id },
              update: { $set: doc },
              upsert: true,
            },
          })),
        );
      }),
    );
    this.logger.log("One-time migration from db.json into native MongoDB collections completed.");
  }

  // A real write serializes imports and matching on the same tenant under Mongo snapshot isolation.
  async lockFinance(organizationId: string) {
    if (!this.mongoConnected) return;
    const session = this.txSession.getStore();
    if (!session) throw new Error("Finance processing requires a Mongo replica set");
    await OrganizationModel.updateOne(
      { id: organizationId },
      { $inc: { financeRevision: 1 } },
      { session },
    );
  }

  // Serialize hash-chain appends without changing the finance review revision.
  async lockAudit(organizationId:string){
    const session=this.txSession.getStore();
    if(!this.mongoConnected || !session)return;
    await OrganizationModel.updateOne({id:organizationId},{$inc:{auditRevision:1}},{session});
  }

  // Atomic per-FY GST invoice / credit note sequence generator (CGST Rule 46(b)).
  async nextSequence(key: string): Promise<number> {
    const now = new Date().toISOString();
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      const doc = (await BillingSequenceModel.findOneAndUpdate(
        { id: key },
        { $inc: { seq: 1 }, $set: { updatedAt: now } },
        { upsert: true, returnDocument: "after", session },
      ).lean()) as { seq: number } | null;
      return doc?.seq ?? 1;
    }

    return this.runTransaction(async () => {
      const store = this.jsonTxActive.getStore();
      if (!store) throw new Error("Sequence transaction unavailable");
      if (!Array.isArray(store.billingSequences)) store.billingSequences = [];
      let entry = store.billingSequences.find((s) => s.id === key);
      if (!entry) {
        entry = { id: key, seq: 0, updatedAt: now };
        store.billingSequences.push(entry);
      }
      entry.seq += 1;
      entry.updatedAt = now;
      return entry.seq;
    });
  }

  // Long-running read-only checks share a point in time without holding a write transaction.
  async readSnapshot<T>(fn:()=>Promise<T>):Promise<T>{
    if(!this.mongoConnected)return this.jsonTxActive.run(await this.readJsonStore(),fn);
    const session=await mongoose.startSession({snapshot:true});
    try{return await this.txSession.run(session,fn)}
    finally{await session.endSession()}
  }
  async runTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.mongoConnected) {
      const existingSession = this.txSession.getStore();
      if (existingSession) {
        return fn();
      }
      if (!this.transactionsSupported) {
        return fn();
      }

      const session = await mongoose.startSession();
      try {
        let output!: T;
        await session.withTransaction(async () => {
          output = await this.txSession.run(session, fn);
        });
        return output;
      } catch (err) {
        const msg = (err as Error)?.message ?? "";
        if (
          msg.includes("Transaction numbers are only allowed") ||
          msg.includes("IllegalOperation") ||
          msg.includes("replica set")
        ) {
          if (ENV.nodeEnv === "production") throw err;
          this.transactionsSupported = false;
          this.logger.warn(
            "MongoDB topology does not support replica-set transactions; running atomic per-doc ops.",
          );
          return fn();
        }
        throw err;
      } finally {
        await session.endSession();
      }
    }

    // Re-entrant JSON transaction support for tests & offline mode
    const existingStore = this.jsonTxActive.getStore();
    if (existingStore) {
      return fn();
    }

    let output!: T;
    let capturedErr: unknown;
    this.jsonMutex = this.jsonMutex.then(async () => {
      const snapshot = await this.readJsonStore();
      const txCopy = structuredClone(snapshot);
      try {
        output = await this.jsonTxActive.run(txCopy, fn);
        await this.writeJsonStore(txCopy);
      } catch (err) {
        capturedErr = err;
      }
    });
    await this.jsonMutex;
    if (capturedErr !== undefined) throw capturedErr;
    return output;
  }

  // Coverage needs only the newest verified timestamp for each monitored dimension.
  // Group inside Mongo to avoid transferring an entire observation history on every refresh.
  async coverageEvidence(organizationId:string, now:number,scopes?: { market:string; detailed:string[] }[]) {
    const f={organizationId};
    if(!this.mongoConnected){
      return {ranks:await this.findMany("growthRankObservations",f),prices:await this.findMany("growthPriceObservations",f),ads:await this.findMany("growthAdRecords",f)};
    }
    const latest = async (collection:"growthRankObservations"|"growthPriceObservations"|"growthAdRecords")=>{
      const ad=collection==="growthAdRecords", rank=collection==="growthRankObservations";
      const time=ad?"date":"observedAt";
      const keys=["platform","city",...(ad?[]:["pinCode"]),rank?"keyword":"skuCode"];
      const group=Object.fromEntries(keys.map(k=>[k,"$"+k]));
      const projection=Object.fromEntries(keys.map(k=>[k,"$_id."+k]));
      const session = this.txSession.getStore();
      const kind = ad ? "ads" : rank ? "rank" : "price";
      const filter = {
        ...f,
        [time]: { $lte: ad ? new Date(now + 19800000).toISOString().slice(0,10) : new Date(now).toISOString() },
        [ad ? "sourceKind" : "provider"]: { $ne: ad ? "DEMO_SANDBOX_SEED" : "NICHE_SANDBOX_DEMO" },
      };
      const detailed = scopes?.filter(s => s.detailed.includes(kind)).map(s => s.market);
      const rows = [];
      for (const scope of scopes ?? []) {
        if (scope.detailed.includes(kind)) continue;
        const latestQuery = MODEL_MAP[collection].aggregate([
          { $match: { ...filter, platform: scope.market } },
          { $sort: { [time]: -1 } }, { $limit: 1 },
          { $project: { _id: 0, ...Object.fromEntries(keys.map(k => [k,1])), [time]: 1 } },
        ]);
        if (session) latestQuery.session(session);
        rows.push(...await latestQuery.exec());
      }
      if (detailed?.length === 0) return rows;
      const query = MODEL_MAP[collection].aggregate([
        { $match: { ...filter, ...(detailed ? { platform: { $in: detailed } } : {}) } },
        { $group: { _id: group, [time]: { $max: "$"+time } } },
        { $project: { _id: 0, ...projection, [time]: 1 } },
      ]);
      if (session) query.session(session);
      return rows.concat(await query.exec());
    };
    return {ranks:await latest("growthRankObservations"),prices:await latest("growthPriceObservations"),ads:await latest("growthAdRecords")};
  }

  async findMany<K extends CollectionKey>(
    collection: K,
    filter: Record<string, unknown> = {},
    opts?: { sort?: Record<string, 1 | -1>; limit?: number; omit?: string[] },
  ): Promise<DatabaseSchema[K]> {
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      let query = MODEL_MAP[collection].find(filter, { _id: 0, ...Object.fromEntries((opts?.omit??[]).map(field=>[field,0])) }).session(session ?? null);
      if (opts?.sort) query = query.sort(opts.sort);
      if (opts?.limit && opts.limit > 0) query = query.limit(opts.limit);
      const docs = (await query.lean()) as Array<Record<string, unknown>>;
      return docs.map((d) => stripMongoInternal(d)!) as DatabaseSchema[K];
    }

    const db = await this.readJsonStore();
    let list = (db[collection] as unknown as Array<Record<string, unknown>>).filter((doc) =>
      matchesFilter(doc, filter),
    );
    if (opts?.sort) {
      const sortEntries = Object.entries(opts.sort);
      list = [...list].sort((a, b) => {
        for (const [field, dir] of sortEntries) {
          const av = a[field] as string | number;
          const bv = b[field] as string | number;
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    if (opts?.limit && opts.limit > 0) {
      list = list.slice(0, opts.limit);
    }
    return structuredClone(list) as unknown as DatabaseSchema[K];
  }

  async findOne<K extends CollectionKey>(
    collection: K,
    filter: Record<string, unknown>,
  ): Promise<DatabaseSchema[K][number] | null> {
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      // Only independent primary-key lookups may share a query. Transactions,
      // snapshots and filters with additional constraints retain their own reads.
      if (
        !session && (collection === "users" || collection === "organizations") &&
        Object.keys(filter).length === 1 && Object.hasOwn(filter, "id") &&
        typeof filter.id === "string"
      ) {
        const reader = collection === "users" ? this.idReads.users : this.idReads.organizations;
        return reader.get(filter.id) as Promise<DatabaseSchema[K][number] | null>;
      }
      const doc = (await MODEL_MAP[collection]
        .findOne(filter, { _id: 0 })
        .session(session ?? null)
        .lean()) as Record<string, unknown> | null;
      return stripMongoInternal<DatabaseSchema[K][number]>(doc);
    }

    const db = await this.readJsonStore();
    const found = (db[collection] as unknown as Array<Record<string, unknown>>).find((doc) =>
      matchesFilter(doc, filter),
    );
    return found ? (structuredClone(found) as unknown as DatabaseSchema[K][number]) : null;
  }

  async count<K extends CollectionKey>(
    collection: K,
    filter: Record<string, unknown> = {},
  ): Promise<number> {
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      return MODEL_MAP[collection].countDocuments(filter, { session });
    }
    const db = await this.readJsonStore();
    return (db[collection] as unknown as Array<Record<string, unknown>>).filter((doc) =>
      matchesFilter(doc, filter),
    ).length;
  }

  async insertOne<K extends CollectionKey>(
    collection: K,
    doc: DatabaseSchema[K][number],
    opts?: { prepend?: boolean },
  ): Promise<DatabaseSchema[K][number]> {
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      await MODEL_MAP[collection].create([doc], { session });
      return structuredClone(doc);
    }

    const execute = async (db: DatabaseSchema) => {
      const list = db[collection] as Array<DatabaseSchema[K][number]>;
      const copy = structuredClone(doc);
      if (opts?.prepend) list.unshift(copy);
      else list.push(copy);
      return structuredClone(copy);
    };

    if (this.jsonTxActive.getStore()) {
      return execute(this.jsonTxActive.getStore()!);
    }
    return this.runTransaction(async () => execute(this.jsonTxActive.getStore()!));
  }

  async insertMany<K extends CollectionKey>(collection: K, docs: DatabaseSchema[K]): Promise<void> {
    if (docs.length === 0) return;
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      await MODEL_MAP[collection].insertMany(docs, { session });
      return;
    }

    const execute = async (db: DatabaseSchema) => {
      const list = db[collection] as Array<DatabaseSchema[K][number]>;
      for (const d of docs) {
        list.push(structuredClone(d));
      }
    };

    if (this.jsonTxActive.getStore()) {
      await execute(this.jsonTxActive.getStore()!);
      return;
    }
    await this.runTransaction(async () => execute(this.jsonTxActive.getStore()!));
  }

  async upsertOne<K extends CollectionKey>(
    collection: K,
    filter: Record<string, unknown>,
    doc: DatabaseSchema[K][number],
  ): Promise<DatabaseSchema[K][number]> {
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      const saved = (await MODEL_MAP[collection]
        .findOneAndUpdate(
          filter,
          { $set: doc },
          { upsert: true, returnDocument: "after", session, projection: { _id: 0 } },
        )
        .lean()) as Record<string, unknown> | null;
      return (stripMongoInternal<DatabaseSchema[K][number]>(saved) ??
        structuredClone(doc)) as DatabaseSchema[K][number];
    }

    const execute = async (db: DatabaseSchema) => {
      const list = db[collection] as unknown as Array<Record<string, unknown>>;
      const idx = list.findIndex((item) => matchesFilter(item, filter));
      const copy = structuredClone(doc);
      if (idx >= 0) {
        list[idx] = copy as unknown as Record<string, unknown>;
      } else {
        list.push(copy as unknown as Record<string, unknown>);
      }
      return structuredClone(copy);
    };

    if (this.jsonTxActive.getStore()) {
      return execute(this.jsonTxActive.getStore()!);
    }
    return this.runTransaction(async () => execute(this.jsonTxActive.getStore()!));
  }

  async updateOne<K extends CollectionKey>(
    collection: K,
    filter: Record<string, unknown>,
    patch: Partial<DatabaseSchema[K][number]>,
  ): Promise<DatabaseSchema[K][number] | null> {
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      const updated = (await MODEL_MAP[collection]
        .findOneAndUpdate(filter, { $set: patch }, { returnDocument: "after", session, projection: { _id: 0 } })
        .lean()) as Record<string, unknown> | null;
      return stripMongoInternal<DatabaseSchema[K][number]>(updated);
    }

    const execute = async (db: DatabaseSchema) => {
      const list = db[collection] as unknown as Array<Record<string, unknown>>;
      const found = list.find((item) => matchesFilter(item, filter));
      if (!found) return null;
      Object.assign(found, structuredClone(patch));
      return structuredClone(found) as unknown as DatabaseSchema[K][number];
    };

    if (this.jsonTxActive.getStore()) {
      return execute(this.jsonTxActive.getStore()!);
    }
    return this.runTransaction(async () => execute(this.jsonTxActive.getStore()!));
  }

  async deleteMany<K extends CollectionKey>(
    collection: K,
    filter: Record<string, unknown>,
  ): Promise<number> {
    if (this.mongoConnected) {
      const session = this.txSession.getStore() ?? undefined;
      const res = await MODEL_MAP[collection].deleteMany(filter, { session });
      return res.deletedCount ?? 0;
    }

    const execute = async (db: DatabaseSchema) => {
      const list = db[collection] as unknown as Array<Record<string, unknown>>;
      const before = list.length;
      const kept = list.filter((item) => !matchesFilter(item, filter));
      (db[collection] as unknown) = kept;
      return before - kept.length;
    };

    if (this.jsonTxActive.getStore()) {
      return execute(this.jsonTxActive.getStore()!);
    }
    return this.runTransaction(async () => execute(this.jsonTxActive.getStore()!));
  }

  async loadSandboxForOrg(organizationId: string): Promise<void> {
    await this.runTransaction(async () => {
      const org = await this.findOne("organizations", { id: organizationId });
      if (!org) return;

      const existingSeedSkus = await this.count("skus", {
        organizationId,
        id: { $regex: /^sku_seed_/ },
      });
      if (existingSeedSkus === 0) {
        await this.insertMany("skus", buildStarterSkus(organizationId));
      }

      const existingRateCards = await this.count("rateCards", { organizationId });
      if (existingRateCards === 0) {
        await this.insertMany("rateCards", buildStarterRateCards(organizationId));
      }

      const existingSeedUnmapped = await this.count("unmappedItems", {
        organizationId,
        seenInBatchId: { $regex: /^bch_seed_/ },
      });
      if (existingSeedUnmapped === 0) {
        await this.insertMany("unmappedItems", buildStarterUnmapped(organizationId));
      }

      const existingSeedRecs = await this.count("reconciliations", {
        organizationId,
        batchId: { $regex: /^bch_seed_/ },
      });
      if (existingSeedRecs === 0) {
        await this.insertMany("reconciliations", buildStarterReconciliations(organizationId));
      }

      const existingSeedPos = await this.count("poRecords", {
        organizationId,
        batchId: { $regex: /^bch_seed_/ },
      });
      if (existingSeedPos === 0) {
        const ledger = buildStarterLedgerData(organizationId);
        await this.insertMany("poRecords", ledger.poRecords);
        await this.insertMany("grnRecords", ledger.grnRecords);
        await this.insertMany("debitNotes", ledger.debitNotes);
        await this.insertMany("payoutRecords", ledger.payoutRecords);
        await this.insertMany("sorSnapshots", ledger.sorSnapshots);
      }

      const existingSeedBatches = await this.count("inventoryBatches", {
        organizationId,
        id: { $regex: /^lot_seed_/ },
      });
      if (existingSeedBatches === 0) {
        await this.insertMany("inventoryBatches", buildStarterInventoryBatches(organizationId));
      }

      const existingSeedStores = await this.count("darkStoreStocks", {
        organizationId,
        id: { $regex: /^ds_seed_/ },
      });
      if (existingSeedStores === 0) {
        await this.insertMany("darkStoreStocks", buildStarterDarkStoreStocks(organizationId));
      }

      const existingSeedFilings = await this.count("statutoryFilings", {
        organizationId,
        id: { $regex: /^tax_seed_/ },
      });
      if (existingSeedFilings === 0) {
        await this.insertMany("statutoryFilings", buildStarterStatutoryFilings(organizationId));
      }

      await this.updateOne("organizations", { id: organizationId }, { workspaceMode: "SANDBOX" });
    });
  }

  async clearSandboxForOrg(organizationId: string): Promise<void> {
    await this.runTransaction(async () => {
      // The MongoDB driver requires operations in one transaction to run sequentially.
      await this.deleteMany("skus", { organizationId, id: { $regex: /^sku_seed_/ } });
      await this.deleteMany("rateCards", { organizationId, id: { $regex: /^rc_seed_/ } });
      await this.deleteMany("unmappedItems", {
          organizationId,
          seenInBatchId: { $regex: /^bch_seed_/ },
        });
      await this.deleteMany("reconciliations", {
          organizationId,
          batchId: { $regex: /^bch_seed_/ },
        });
      await this.deleteMany("poRecords", { organizationId, batchId: { $regex: /^bch_seed_/ } });
      await this.deleteMany("grnRecords", { organizationId, batchId: { $regex: /^bch_seed_/ } });
      await this.deleteMany("debitNotes", { organizationId, batchId: { $regex: /^bch_seed_/ } });
      await this.deleteMany("creditNotes", { organizationId, batchId: { $regex: /^bch_seed_/ } });
      await this.deleteMany("payoutRecords", { organizationId, batchId: { $regex: /^bch_seed_/ } });
      await this.deleteMany("bankSettlements", { organizationId, batchId: { $regex: /^bch_seed_/ } });
      await this.deleteMany("sorSnapshots", { organizationId, batchId: { $regex: /^bch_seed_/ } });
      await this.deleteMany("inventoryBatches", { organizationId, id: { $regex: /^lot_seed_/ } });
      await this.deleteMany("darkStoreStocks", { organizationId, id: { $regex: /^ds_seed_/ } });
      await this.deleteMany("statutoryFilings", { organizationId, id: { $regex: /^tax_seed_/ } });

      await this.updateOne("organizations", { id: organizationId }, { workspaceMode: "LIVE" });
    });
  }
}

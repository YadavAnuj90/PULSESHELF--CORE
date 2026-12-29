import {capacity} from "../billing/policy";
import { ReconciliationService } from "../reconciliation/reconciliation.service";
import { senderPlatform, classify, decode } from "../connectors/documents";
import { initialized, paisa, variance } from "../../common/finance";
import type {} from "multer";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { toSafeCsvRow } from "../../common/utils/csv-sanitize.util";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import {
  assertRowCountWithinBounds,
  TerminalIngestionError,
  validateUploadedFileBuffer,
} from "../../common/utils/file-validation.util";
import { DatabaseService } from "../../database/database.service";
import type {
  DatabaseSchema,
  QCommPlatform,
  ReconciliationItem,
  User,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { QueueService } from "../queue/queue.service";
import { RateCardsService } from "../rate-cards/rate-cards.service";
import { StorageService } from "../storage/storage.service";
import type { InboundEmailWebhookDto, UploadPortalFileDto } from "./dto/ingestion.dto";
import {
  CANONICAL_FIELDS,
  type ParsedReconciliationItem,
  PortalParserService,
} from "./parsers/portal-parser.service";

const PARSER_VERSIONS: Record<string, string> = {
  Blinkit_PO: "blinkit_po_v2.2",
  Blinkit_GRN: "blinkit_grn_v2.2",
  Blinkit_DEBIT_NOTE: "blinkit_dn_v2.2",
  Blinkit_PAYOUT: "blinkit_payout_v2.2",
  Blinkit_SOR_STOCK: "blinkit_sor_v2.2",
  Zepto_PO: "zepto_po_v2.4",
  Zepto_GRN: "zepto_grn_v2.4",
  Zepto_DEBIT_NOTE: "zepto_dn_v2.4",
  Zepto_PAYOUT: "zepto_payout_v2.4",
  Instamart_DEBIT_NOTE: "instamart_dn_v2.1",
  Instamart_GRN: "instamart_grn_v2.1",
  Minutes_GRN: "minutes_grn_v2.0",
};

function stripMeta(items: ParsedReconciliationItem[]): ReconciliationItem[] {
  return items.map(
    ({
      _metaLinkedDebit: _ld,
      _metaCreditRef: _cn,
      _metaCreditDays: _c,
      _metaCommissionInr: _com,
      _metaAdSpendInr: _ad,
      _metaDebitReason: _dr,
      ...clean
    }) => clean,
  );
}

function computeLineItemHash(params: {
  organizationId: string;
  mode: string;
  platform: string;
  docType: string;
  poNumber: string;
  sku: string;
  refNo: string;
  amountPaisa: number;
  qty: number;
}): string {
  const norm = (s: string) => s.trim().toUpperCase().replace(/\s+/g, " ");
  return sha256Hex(
    [
      params.organizationId,
      params.mode,
      norm(params.platform),
      norm(params.docType),
      norm(params.poNumber),
      norm(params.sku),
      norm(params.refNo),
      String(params.amountPaisa),
      String(params.qty),
    ].join("|"),
  );
}

const PERSIST_CHUNK_SIZE = 500;

@Injectable()
export class IngestionService {
  constructor(
    private readonly reconciliation: ReconciliationService,
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly queue: QueueService,
    private readonly parser: PortalParserService,
    private readonly rateCards: RateCardsService,
    private readonly audit: AuditService,
  ) {}

  private async insertInChunks<K extends keyof DatabaseSchema>(
    collection: K,
    items: DatabaseSchema[K],
  ): Promise<void> {
    if (items.length === 0) return;
    for (let i = 0; i < items.length; i += PERSIST_CHUNK_SIZE) {
      const chunk = items.slice(i, i + PERSIST_CHUNK_SIZE) as DatabaseSchema[K];
      await this.db.insertMany(collection, chunk);
    }
  }

  async listImports(user: User) {
    const orgId = user.activeOrganizationId;
    const [org, batches, jobs, mappingTemplates] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("importBatches", { organizationId: orgId }, { sort: { createdAt: -1 } }),
      this.db.findMany("jobs", { organizationId: orgId }, { sort: { createdAt: -1 }, limit: 10 }),
      this.db.findMany("columnMappings", { organizationId: orgId }),
    ]);

    return {
      ok: true,
      ingestEmail: org?.ingestEmail ?? "",
      batches,
      jobs,
      mappingTemplates,
    };
  }

  async previewFile(
    user: User,
    params: {
      fileName: string;
      buffer: Buffer;
      platform: QCommPlatform;
      docType: string;
      sheetName?: string;
    },
  ) {
    const { cleanBuffer } = validateUploadedFileBuffer(params.fileName, params.buffer);
    const parsed = await this.parser.parseRawBuffer(
      params.fileName,
      cleanBuffer,
      params.sheetName,
      params.platform,
    );
    assertRowCountWithinBounds(parsed.rows.length);
    const [saved, activeRateCard] = await Promise.all([
      this.db.findOne("columnMappings", {
        organizationId: user.activeOrganizationId,
        platform: params.platform,
        docType: params.docType,
      }),
      this.rateCards.resolveForPlatform(user.activeOrganizationId, params.platform),
    ]);

    const suggestedMapping = this.parser.suggestColumnMapping(
      parsed.headers,
      saved?.mapping,
      params.platform,
    );
    const confidencePct = this.parser.computeMappingConfidence(suggestedMapping);

    return {
      ok: true,
      fileName: params.fileName,
      sizeBytes: params.buffer.length,
      format: parsed.format,
      adapterVersion: parsed.adapterVersion,
      sheetNames: parsed.sheetNames,
      selectedSheet: parsed.selectedSheet,
      headers: parsed.headers,
      sampleRows: parsed.rows.slice(0, 5),
      totalRowsDetected: parsed.rows.length,
      suggestedMapping,
      mappingConfidencePct: confidencePct,
      activeRateCard,
      canonicalFields: CANONICAL_FIELDS,
      hasSavedTemplate: Boolean(saved),
      rawTextPreview: parsed.rawTextPreview,
    };
  }

  private parseMappingInput(
    raw?: string | Record<string, string>,
  ): Record<string, string> | undefined {
    if (!raw) return undefined;
    if (typeof raw === "object") return raw;
    try {
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      return undefined;
    }
  }

  async uploadFile(user: User, dto: UploadPortalFileDto, file?: Express.Multer.File, guardLayout?:LayoutGuard) {
    const buffer =
      file?.buffer && file.buffer.length > 0
        ? file.buffer
        : dto.content
          ? Buffer.from(dto.content, "utf8")
          : null;

    if (!buffer || buffer.length === 0) {
      throw new BadRequestException("Attach a CSV, XLSX, or PDF file (or provide content).");
    }

    const fileName = file?.originalname ?? dto.fileName ?? "portal_upload.csv";
    const mimeType = file?.mimetype ?? "text/csv";
    const { cleanBuffer } = validateUploadedFileBuffer(fileName, buffer);
    const providedMapping = this.parseMappingInput(dto.columnMapping);

    const out = await this.processIngestionForOrg({
      organizationId: user.activeOrganizationId,
      uploadedByUserId: user.id,
      platform: dto.platform,
      docType: dto.docType,
      fileName,
      mimeType,
      rawBuffer: cleanBuffer,
      sheetName: dto.sheetName,
      providedMapping,guardLayout,
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "IMPORT_UPLOADED",
      resourceType: "import_batch",
      resourceId: out.batch.batchId,
      details: {
        platform: dto.platform,
        docType: dto.docType,
        fileName,
        matchedExceptions: out.matchedExceptions,
      },
    });

    if (dto.autoReconcile === "true") await this.reconciliation.runCrossBatchMatch(user);
    return out;
  }
  private async processIngestionForOrg(params: {
    organizationId: string;
    uploadedByUserId: string;
    platform: QCommPlatform;
    docType: "PO" | "GRN" | "DEBIT_NOTE" | "CREDIT_NOTE" | "PAYOUT" | "BANK_UTR" | "SOR_STOCK";
    fileName: string;
    mimeType: string;
    rawBuffer: Buffer;
    sheetName?: string;
    guardLayout?:LayoutGuard;
    providedMapping?: Record<string, string>;
  }) {
    const parserVersion =
      PARSER_VERSIONS[`${params.platform}_${params.docType}`] ??
      `${params.platform.toLowerCase()}_adapter_v2.0`;

    const { batch, deduplicated } = await this.storage.archiveRawFile({
      organizationId: params.organizationId,
      platform: params.platform,
      fileName: params.fileName,
      mimeType: params.mimeType,
      buffer: params.rawBuffer,
      selectedSheet: /[.]xlsx$/i.test(params.fileName) ? params.sheetName : undefined,
      docType: params.docType,
      parserVersion,
      uploadedByUserId: params.uploadedByUserId,
    });

    if (deduplicated && batch.status === "COMPLETED" && batch.sourceHashes) {
      return {
        ok: true,
        deduplicated,
        batch,
        matchedExceptions: 0,
        skippedDuplicateRows: batch.rowCount,
        newUnmappedCount: 0,
      };
    }

    const { job, result } = await this.queue.runJob(
      params.organizationId,
      "PORTAL_RECONCILE",
      {
        batchId: batch.batchId,
        platform: params.platform,
        docType: params.docType,
        deduplicated,
      },
      async () => {
        await this.storage.updateBatchStatus(batch.batchId, {
          status: "PROCESSING",
        });

        try {
          const parsed = await this.parser.parseRawBuffer(
            params.fileName,
            params.rawBuffer,
            params.sheetName,
            params.platform,
          );
          assertRowCountWithinBounds(parsed.rows.length);
          if (!parsed.rows.length) throw new TerminalIngestionError("No data rows in report");

          return await this.db.runTransaction(async () => {
            await this.db.lockFinance(params.organizationId);
            const completed = await this.db.findOne("importBatches", { batchId: batch.batchId });
            if (completed?.sourceHashes) {
              await this.storage.updateBatchStatus(batch.batchId, { status: "COMPLETED" });
              return {
                format: parsed.format,
                adapterVersion: parsed.adapterVersion,
                matchedExceptions: 0,
                skippedDuplicateRows: parsed.rows.length,
                newUnmappedCount: 0,
              };
            }
            const [org, savedTemplate, orgSkus, existingUnmapped, orgRateCards, existingRecs] = [
              await this.db.findOne("organizations", { id: params.organizationId }),
              await this.db.findOne("columnMappings", {
                organizationId: params.organizationId,
                platform: params.platform,
                docType: params.docType,
              }),
              await this.db.findMany("skus", { organizationId: params.organizationId }),
              await this.db.findMany("unmappedItems", {
                organizationId: params.organizationId,
              }),
              await this.db.findMany("rateCards", {
                organizationId: params.organizationId,
              }),
              await this.db.findMany("reconciliations", {
                organizationId: params.organizationId,
              }),
            ] as const;

            const workspaceMode = org?.workspaceMode ?? "LIVE";
            if (process.env.NODE_ENV === "production" && workspaceMode === "SANDBOX")
              throw new TerminalIngestionError("Cannot import into sandbox");

            const activeMapping =
              params.providedMapping && Object.keys(params.providedMapping).length > 0
                ? params.providedMapping
                : this.parser.suggestColumnMapping(
                    parsed.headers,
                    savedTemplate?.mapping,
                    params.platform,
                  );

            if(params.guardLayout){
              try{params.guardLayout({...parsed,totalRowsDetected:parsed.rows.length,suggestedMapping:activeMapping});}
              catch{throw new TerminalIngestionError("Automated report layout requires review");}
            }
            const { reconciliations: rawParsedRecs, newUnmapped } =
              this.parser.buildReconciliations({
                organizationId: params.organizationId,
                batchId: batch.batchId,
                platform: params.platform,
                docType: params.docType,
                parserVersion,
                rows: parsed.rows,
                mapping: activeMapping,
                skus: orgSkus,
                existingUnmapped,
                rateCards: orgRateCards,
              });

            const previous = await this.db.findMany("importBatches", {
              organizationId: params.organizationId,
              platform: params.platform,
              docType: params.docType,
            });
            const existingHashes = new Set(previous.flatMap((b) => b.sourceHashes ?? []));
            for (const er of existingRecs) {
              if (er.batchId === batch.batchId) continue;
              if (er.lineItemHash) {
                existingHashes.add(er.lineItemHash);
              }
            }

            const seenInFile = new Set<string>();
            const parsedRecs: ParsedReconciliationItem[] = [];
            let skippedDuplicateRows = 0;

            for (const rec of rawParsedRecs) {
              const source = parsed.rows[rec.sourceRowNumber - 2];
              const identity = Object.entries(source)
                .filter(([k]) =>
                  /^(grn(date|id|number)|payout(date|id)|settlement(date|id)|docdate|utr|invoicenumber|lineid|reference)$/i.test(
                    k.replace(/[^a-z0-9]/gi, ""),
                  ),
                )
                .sort();
              const lineHash = computeLineItemHash({
                organizationId: params.organizationId,
                mode: workspaceMode,
                platform: rec.platform,
                docType: params.docType,
                poNumber: rec.poNumber,
                sku: rec.internalSku || rec.sku,
                refNo: JSON.stringify([
                  rec.debitNoteNumber,
                  ...(rec._metaCreditRef || rec._metaLinkedDebit
                    ? [rec._metaCreditRef, rec._metaLinkedDebit]
                    : []),
                  rec.invoicedQty,
                  rec.grnAcceptedQty,
                  rec.expectedPayoutInr,
                  rec.actualPayoutInr,
                  rec.soldUnits,
                  rec.closingStock,
                  rec._metaCommissionInr,
                  rec._metaAdSpendInr,
                  identity,
                ]),
                amountPaisa: Math.round(rec.amountInr * 100),
                qty: rec.poQty || rec.grnAcceptedQty || 0,
              });
              if (existingHashes.has(lineHash) || seenInFile.has(lineHash)) {
                skippedDuplicateRows++;
                continue;
              }
              seenInFile.add(lineHash);
              rec.lineItemHash = lineHash;
              parsedRecs.push(rec);
            }

            const cleanRecs = stripMeta(parsedRecs)
              .filter((rec) => rec.amountInr > 0 && !["PO", "CREDIT_NOTE"].includes(params.docType))
              .map((rec) => initialized(rec, params.uploadedByUserId));
            const now = new Date().toISOString();

            await this.db.runTransaction(async () => {
              await this.db.upsertOne(
                "columnMappings",
                {
                  organizationId: params.organizationId,
                  platform: params.platform,
                  docType: params.docType,
                },
                {
                  id: savedTemplate?.id ?? `map_${randomToken(6)}`,
                  organizationId: params.organizationId,
                  platform: params.platform,
                  docType: params.docType,
                  mapping: activeMapping,
                  updatedAt: now,
                },
              );

              if (existingRecs.some((r) => r.batchId === batch.batchId))
                throw new TerminalIngestionError(
                  "Legacy import already exists. Review before reprocessing.",
                );
              await this.db.lockFinance(params.organizationId);
              await capacity(this.db,params.organizationId,{records:cleanRecs.length,orders:params.docType==="PO"?parsedRecs.length:0});
              if (cleanRecs.length > 0) {
                await this.insertInChunks("reconciliations", cleanRecs);
              }

              if (params.docType === "PO") {
                await this.db.deleteMany("poRecords", {
                  organizationId: params.organizationId,
                  batchId: batch.batchId,
                });
                await this.insertInChunks(
                  "poRecords",
                  parsedRecs.map((rec) => ({
                    id: `po_${randomToken(6)}`,
                    organizationId: params.organizationId,
                    batchId: batch.batchId,
                    platform: rec.platform,
                    poNumber: rec.poNumber,
                    internalSku: rec.internalSku,
                    skuTitle: rec.sku,
                    supplyModel: rec.model,
                    poQty: rec.poQty,
                    unitLandingPriceInr: rec.poQty
                      ? Math.round(paisa(rec.expectedPayoutInr) / rec.poQty) / 100
                      : 0,
                    fillRatePenaltyPct: 0,
                    expiryDaysLeft: Math.max(1, Math.round(rec.deadlineHours / 24)),
                    creditDays: rec._metaCreditDays ?? 15,
                    status: "OPEN",
                    createdAt: now,
                  })),
                );
              } else if (params.docType === "GRN") {
                await this.db.deleteMany("grnRecords", {
                  organizationId: params.organizationId,
                  batchId: batch.batchId,
                });
                await this.insertInChunks(
                  "grnRecords",
                  parsedRecs.map((rec) => ({
                    id: `grn_${randomToken(6)}`,
                    organizationId: params.organizationId,
                    batchId: batch.batchId,
                    platform: rec.platform,
                    poNumber: rec.poNumber,
                    internalSku: rec.internalSku,
                    grnDate: rec.docDate ?? now.slice(0, 10),
                    invoicedQty: rec.invoicedQty,
                    grnAcceptedQty: rec.grnAcceptedQty,
                    grnRejectedQty: Math.max(0, rec.invoicedQty - rec.grnAcceptedQty),
                    createdAt: now,
                  })),
                );
              } else if (params.docType === "DEBIT_NOTE") {
                await this.db.deleteMany("debitNotes", {
                  organizationId: params.organizationId,
                  batchId: batch.batchId,
                });
                await this.insertInChunks(
                  "debitNotes",
                  parsedRecs.map((rec) => ({
                    id: `dn_${randomToken(6)}`,
                    organizationId: params.organizationId,
                    batchId: batch.batchId,
                    platform: rec.platform,
                    poNumber: rec.poNumber,
                    debitNoteNumber: rec.debitNoteNumber ?? `DN-${rec.poNumber}`,
                    internalSku: rec.internalSku,
                    reason: rec._metaDebitReason ?? "RTV",
                    qtyDeducted: Math.max(1, rec.poQty - rec.grnAcceptedQty),
                    amountInr: rec.amountInr,
                    createdAt: now,
                  })),
                );
              } else if (params.docType === "PAYOUT") {
                await this.db.deleteMany("payoutRecords", {
                  organizationId: params.organizationId,
                  batchId: batch.batchId,
                });
                await this.insertInChunks(
                  "payoutRecords",
                  parsedRecs.map((rec) => ({
                    id: `pay_${randomToken(6)}`,
                    organizationId: params.organizationId,
                    batchId: batch.batchId,
                    platform: rec.platform,
                    poNumber: rec.poNumber,
                    internalSku: rec.internalSku,
                    grossSalesInr: rec.expectedPayoutInr,
                    commissionInr: rec._metaCommissionInr ?? 0,
                    adSpendInr: rec._metaAdSpendInr ?? 0,
                    expectedNetInr: rec.expectedPayoutInr,
                    netPaidInr: rec.actualPayoutInr,
                    payoutDate: rec.docDate ?? now.slice(0, 10),
                    createdAt: now,
                  })),
                );
              } else if (params.docType === "CREDIT_NOTE") {
                await this.db.deleteMany("creditNotes", {
                  organizationId: params.organizationId,
                  batchId: batch.batchId,
                });
                await this.insertInChunks(
                  "creditNotes",
                  parsedRecs.map((rec) => ({
                    id: `cn_${randomToken(6)}`,
                    organizationId: params.organizationId,
                    batchId: batch.batchId,
                    platform: rec.platform,
                    poNumber: rec.poNumber,
                    creditNoteNumber:
                      rec._metaCreditRef || rec.debitNoteNumber || `CN-${rec.poNumber}`,
                    linkedDebitNoteNumber: rec._metaLinkedDebit || undefined,
                    internalSku: rec.internalSku,
                    amountInr: rec.amountInr,
                    issueDate: rec.docDate || now.slice(0, 10),
                    createdAt: now,
                  })),
                );
              } else if (params.docType === "BANK_UTR") {
                await this.db.deleteMany("bankSettlements", {
                  organizationId: params.organizationId,
                  batchId: batch.batchId,
                });
                await this.insertInChunks(
                  "bankSettlements",
                  parsedRecs.map((rec) => ({
                    id: `utr_${randomToken(6)}`,
                    organizationId: params.organizationId,
                    batchId: batch.batchId,
                    platform: rec.platform,
                    utrNumber: rec.debitNoteNumber ?? `UTR-${rec.poNumber}`,
                    settlementDate: rec.docDate ?? now.slice(0, 10),
                    bankCreditInr: rec.actualPayoutInr,
                    expectedSettlementInr: rec.expectedPayoutInr,
                    matchedPoNumbers: [rec.poNumber],
                    discrepancyInr: variance(rec.expectedPayoutInr, rec.actualPayoutInr),
                    status:
                      rec.expectedPayoutInr <= 0 || rec.expectedPayoutInr < rec.actualPayoutInr
                        ? "UNMATCHED"
                        : rec.expectedPayoutInr > rec.actualPayoutInr
                          ? "SHORT_SETTLED"
                          : "MATCHED",
                    createdAt: now,
                  })),
                );
              } else if (params.docType === "SOR_STOCK") {
                await this.db.deleteMany("sorSnapshots", {
                  organizationId: params.organizationId,
                  batchId: batch.batchId,
                });
                await this.insertInChunks(
                  "sorSnapshots",
                  parsedRecs.map((rec) => ({
                    id: `sor_${randomToken(6)}`,
                    organizationId: params.organizationId,
                    batchId: batch.batchId,
                    platform: rec.platform,
                    poNumber: rec.poNumber,
                    internalSku: rec.internalSku,
                    reportDate: rec.docDate?.slice(0, 10),
                    openingStock: rec.poQty,
                    grnIn: 0,
                    soldUnits: rec.soldUnits ?? 0,
                    rtvUnits: 0,
                    reportedClosingStock: rec.closingStock ?? 0,
                    unitValueInr: rec.poQty
                      ? Math.round(paisa(rec.expectedPayoutInr) / rec.poQty) / 100
                      : 0,
                    createdAt: now,
                  })),
                );
              }

              if (newUnmapped.length > 0) {
                await this.insertInChunks("unmappedItems", newUnmapped);
              }
            });

            await this.storage.updateBatchStatus(batch.batchId, {
              status: "COMPLETED",
              rowCount: parsedRecs.length,
              sourceHashes: [...seenInFile],
              skippedDuplicateRows,
              sheetNames: parsed.sheetNames,
              columnMappingUsed: activeMapping,
              completedAt: now,
            });

            return {
              format: parsed.format,
              adapterVersion: parsed.adapterVersion,
              matchedExceptions: cleanRecs.length,
              skippedDuplicateRows,
              newUnmappedCount: newUnmapped.length,
            };
          });
        } catch (err) {
          const isTerm = err instanceof TerminalIngestionError;
          await this.storage.updateBatchStatus(batch.batchId, {
            status: "FAILED",
            errorCategory: isTerm ? "TERMINAL" : "RETRYABLE",
            errorMessage: (err as Error).message,
            failureReason: (err as Error).message,
          });
          throw err;
        }
      },
      { jobId: `ingest:${params.organizationId}:${batch.batchId}` },
    );

    const updatedBatch =
      (await this.db.findOne("importBatches", { batchId: batch.batchId })) ?? batch;

    return {
      ok: true,
      deduplicated,
      batch: updatedBatch,
      job,
      ...result,
    };
  }

  async reparseBatch(user: User, batchId: string) {
    const batch = await this.db.findOne("importBatches", {
      batchId,
      organizationId: user.activeOrganizationId,
    });
    if (!batch) {
      throw new NotFoundException("Import batch not found.");
    }

    const rawBuffer = await this.storage.readRawFile(batch);
    const bumpedVersion = batch.parserVersion.replace(
      /_v(\d+)\.(\d+)$/,
      (_m, maj, min) => `_v${maj}.${Number(min) + 1}`,
    );

    const platform = (
      batch.platform === "SKU_MASTER" ? "Blinkit" : batch.platform
    ) as QCommPlatform;

    const { job, result } = await this.queue.runJob(
      user.activeOrganizationId,
      "BATCH_REPARSE",
      {
        batchId,
        previousVersion: batch.parserVersion,
        newVersion: bumpedVersion,
      },
      async () => {
        const parsed = await this.parser.parseRawBuffer(
          batch.fileName,
          rawBuffer,
          batch.selectedSheet || batch.sheetNames?.[0],
          platform,
        );
        const [orgSkus, existingUnmapped, orgRateCards] = await Promise.all([
          this.db.findMany("skus", { organizationId: user.activeOrganizationId }),
          this.db.findMany("unmappedItems", {
            organizationId: user.activeOrganizationId,
          }),
          this.db.findMany("rateCards", {
            organizationId: user.activeOrganizationId,
          }),
        ]);

        const activeMapping =
          batch.columnMappingUsed ??
          this.parser.suggestColumnMapping(parsed.headers, undefined, platform);

        const { reconciliations: parsedRecs } = this.parser.buildReconciliations({
          organizationId: user.activeOrganizationId,
          batchId: batch.batchId,
          platform,
          docType: batch.docType ?? "GRN",
          parserVersion: bumpedVersion,
          rows: parsed.rows,
          mapping: activeMapping,
          skus: orgSkus,
          existingUnmapped,
          rateCards: orgRateCards,
        });

        // Reparse is a review pass. The immutable source batch and posted cases remain intact.
        const prior = await this.db.findMany("reconciliations", {
          organizationId: user.activeOrganizationId,
          batchId,
        });
        const proposed = stripMeta(parsedRecs).filter(
          (r) => r.amountInr > 0 && batch.docType !== "CREDIT_NOTE" && batch.docType !== "PO",
        );
        const differences = proposed.filter(
          (r) =>
            !prior.some(
              (p) =>
                p.sourceRowNumber === r.sourceRowNumber &&
                p.amountInr === r.amountInr &&
                p.internalSku === r.internalSku,
            ),
        );
        return {
          reParsedBatchId: batchId,
          parserVersion: bumpedVersion,
          rebuiltRows: parsedRecs.length,
          reviewOnly: true,
          differences,
        };
      },
      { jobId: `reparse:${user.activeOrganizationId}:${batch.batchId}` },
    );

    return { ok: true, batchId, job, ...result };
  }

  async getVaultDownloadUrl(user: User, batchId: string) {
    const batch = await this.db.findOne("importBatches", {
      batchId,
      organizationId: user.activeOrganizationId,
    });
    if (!batch) throw new NotFoundException("Import batch not found.");

    const signed = await this.storage.getPresignedDownloadUrl(batch, 300);

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "VAULT_FILE_ACCESSED",
      resourceType: "import_batch",
      resourceId: batch.batchId,
      details: { fileName: batch.fileName, driver: signed.driver },
    });

    return {
      ok: true,
      batchId: batch.batchId,
      fileName: batch.fileName,
      sha256: batch.sha256,
      ...signed,
    };
  }

  async downloadVaultFile(batchId: string, opts: { user?: User; exp?: string; sig?: string }) {
    const batch = await this.db.findOne("importBatches", { batchId });
    if (!batch) throw new NotFoundException("Import batch not found.");

    const hasSignedToken = this.storage.verifyLocalDownloadToken(
      batch.batchId,
      batch.organizationId,
      opts.exp,
      opts.sig,
    );

    let hasUserAccess = false;
    if (opts.user && opts.user.activeOrganizationId === batch.organizationId) {
      const org = await this.db.findOne("organizations", { id: batch.organizationId });
      if (org && !org.suspended && org.memberIds.includes(opts.user.id)) {
        try {
          const effectiveRole = resolveEffectiveRole(opts.user, org);
          hasUserAccess = ["founder", "ca", "ops"].includes(effectiveRole);
        } catch {
          hasUserAccess = false;
        }
      }
    }

    if (!hasUserAccess && !hasSignedToken) {
      throw new ForbiddenException("Invalid or expired download authorization.");
    }

    const buffer = await this.storage.readRawFile(batch);
    return { batch, buffer };
  }

  async retryJob(user: User, jobId: string) {
    const job = await this.queue.getJob(jobId, user.activeOrganizationId);
    if (!job) throw new NotFoundException("Background job not found.");

    const batchId = job.payload?.batchId as string | undefined;
    if (!batchId) {
      throw new BadRequestException("This job type cannot be retried automatically.");
    }
    return this.reparseBatch(user, batchId);
  }

  private extractEmailAddress(raw: string): string {
    const match = raw.match(/<([^>]+)>/);
    const candidate = (match?.[1] ?? raw.split(",")[0] ?? raw).trim().toLowerCase();
    return candidate;
  }

  async processInboundEmail(dto: InboundEmailWebhookDto) {
    const targetEmail = this.extractEmailAddress(dto.to);
    const org = await this.db.findOne("organizations", {
      ingestEmail: targetEmail,
    });
    if (!org) {
      throw new NotFoundException(`No organization matched ingest email ${targetEmail}`);
    }

    const guessedPlatform = senderPlatform(dto.from);
    if (!guessedPlatform || (dto.platform && dto.platform !== guessedPlatform))
      throw new BadRequestException("Unrecognized or mismatched sender");
    const files = dto.attachments.filter((a) => /\.(csv|pdf|xlsx)$/i.test(a.name));
    if (!files.length || files.length > 25)
      throw new BadRequestException("Provide 1 to 25 supported attachments.");
    const results = [];
    for (const attachment of files) {
      let guessedDocType, buffer;
      try {
        guessedDocType = dto.docType ?? classify(attachment.name, dto.subject || "");
        buffer = validateUploadedFileBuffer(
          attachment.name,
          decode(attachment.contentBase64),
        ).cleanBuffer;
      } catch {
        throw new BadRequestException("Check attachment format and document type");
      }
      const out = await this.processIngestionForOrg({
        organizationId: org.id,
        uploadedByUserId: "webhook:inbound-email",
        platform: guessedPlatform,
        docType: guessedDocType,
        fileName: attachment.name,
        mimeType: attachment.contentType,
        rawBuffer: buffer,
        sheetName: /\.xlsx$/i.test(attachment.name) ? "*" : undefined,
      });

      await this.audit.record({
        organizationId: org.id,
        actor: { id: "webhook:inbound-email", email: dto.from, role: "system" },
        action: "INBOUND_EMAIL_INGESTED",
        resourceType: "import_batch",
        resourceId: out.batch.batchId,
        details: {
          from: dto.from,
          subject: dto.subject,
          platform: guessedPlatform,
          docType: guessedDocType,
        },
      });

      results.push(out);
    }
    await this.reconciliation.runCrossBatchMatch({
      activeOrganizationId: org.id,
      id: "webhook:inbound-email",
      email: org.ingestEmail,
      role: "system",
    });
    return { ...results[0], batches: results.map((o) => o.batch) };
  }
  async simulateInboundEmail(user: User) {
    if (process.env.NODE_ENV !== "test")
      throw new BadRequestException("Simulation is disabled in production");
    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    if (!org) throw new NotFoundException("Workspace not found.");

    const sampleCsv = [
      "PO Number,Item Code,Item Name,PO Qty,Invoiced Qty,GRN Accepted Qty,Debit Amount",
      "BL-PO-99401,BL-104921,Protein Crunch Bar 60g (Pack of 6),600,600,540,28400",
      "BL-PO-99405,BL-209441,Matcha Ceremonial Tin 50g,250,250,235,16200",
    ].join("\n");

    return this.processInboundEmail({
      to: org.ingestEmail,
      from: "vendor-settlements@blinkit.com",
      subject: "Blinkit GRN & Debit Note Summary - Today",
      platform: "Blinkit",
      docType: "DEBIT_NOTE",
      attachments: [
        {
          name: `Blinkit_AutoForward_${Date.now().toString().slice(-4)}.csv`,
          contentType: "text/csv",
          contentBase64: Buffer.from(sampleCsv, "utf8").toString("base64"),
        },
      ],
    });
  }

  async getInboundWebhookStatus(user: User) {
    const orgId = user.activeOrganizationId;
    const [org, recentAudits, recentBatches] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany(
        "auditLogs",
        { organizationId: orgId, action: "INBOUND_EMAIL_INGESTED" },
        { sort: { createdAt: -1 }, limit: 10 },
      ),
      this.db.findMany(
        "importBatches",
        { organizationId: orgId, uploadedByUserId: "webhook:inbound-email" },
        { sort: { createdAt: -1 }, limit: 5 },
      ),
    ]);
    if (!org) throw new NotFoundException("Workspace not found.");

    return {
      ok: true,
      ingestEmail: org.ingestEmail,
      hmacVerificationEnabled: Boolean(process.env.INBOUND_WEBHOOK_SECRET),
      endpoints: {
        generic: "/api/webhooks/inbound-email",
        postmark: "/api/webhooks/inbound-email/postmark",
        sendgrid: "/api/webhooks/inbound-email/sendgrid",
      },
      recentEvents: recentAudits,
      recentEmailBatches: recentBatches,
    };
  }

  async getBatchDiagnostics(user: User, batchId: string) {
    const orgId = user.activeOrganizationId;
    const batch = await this.db.findOne("importBatches", {
      batchId,
      organizationId: orgId,
    });
    if (!batch) throw new NotFoundException("Import batch not found.");

    const [unmappedItems, batchRecs] = await Promise.all([
      this.db.findMany("unmappedItems", {
        organizationId: orgId,
        platform: batch.platform,
      }),
      this.db.findMany("reconciliations", {
        organizationId: orgId,
        batchId,
      }),
    ]);

    const issues: Array<{
      rowNumber: number;
      severity: "ERROR" | "WARNING";
      code: string;
      identifier: string;
      reason: string;
      suggestedFix: string;
    }> = [];

    if (batch.errorMessage) {
      issues.push({
        rowNumber: 0,
        severity: "ERROR",
        code: "BATCH_PARSE_ERROR",
        identifier: batch.fileName,
        reason: batch.errorMessage,
        suggestedFix:
          "Verify file format (CSV/XLSX/PDF) and column headers, then click Re-parse Batch.",
      });
    }

    unmappedItems.forEach((item, idx) => {
      issues.push({
        rowNumber: idx + 1,
        severity: "WARNING",
        code: "UNMAPPED_PLATFORM_SKU",
        identifier: item.platformSkuId,
        reason: `Platform SKU "${item.platformSkuId}" (${item.platformTitle}) is not linked to an Internal SKU.`,
        suggestedFix: "Link this SKU in SKU Master (COGS & GST slab required for accurate P&L).",
      });
    });

    return {
      ok: true,
      batch,
      matchedCount: batchRecs.length,
      issueCount: issues.length,
      issues,
    };
  }

  async exportFailedRowsCsv(user: User, batchId: string) {
    const diag = await this.getBatchDiagnostics(user, batchId);
    const header = [
      "Batch ID",
      "File Name",
      "Platform",
      "Row / Index",
      "Severity",
      "Error Code",
      "Identifier",
      "Diagnostic Reason",
      "Suggested Fix",
    ];
    const rows =
      diag.issues.length > 0
        ? diag.issues.map((i) => [
            diag.batch.batchId,
            diag.batch.fileName,
            diag.batch.platform,
            String(i.rowNumber),
            i.severity,
            i.code,
            i.identifier,
            i.reason,
            i.suggestedFix,
          ])
        : [
            [
              diag.batch.batchId,
              diag.batch.fileName,
              diag.batch.platform,
              "0",
              "OK",
              "ZERO_FAILED_ROWS",
              diag.batch.sha256.slice(0, 12),
              "All rows in this batch parsed cleanly with 0 quarantined errors.",
              "No action required.",
            ],
          ];

    const csv = [header, ...rows].map((line) => toSafeCsvRow(line)).join("\n");

    return {
      fileName: `PulseShelf_Failed_Rows_${diag.batch.batchId}.csv`,
      csv,
    };
  }
}

type LayoutGuard=(layout:Pick<Awaited<ReturnType<IngestionService["previewFile"]>>, "headers"|"format"|"adapterVersion"|"totalRowsDetected"|"suggestedMapping">)=>void;

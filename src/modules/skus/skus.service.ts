import {limits,account} from "../billing/policy";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomToken } from "../../common/utils/crypto.util";
import { canRoleViewCogs, resolveEffectiveRole } from "../../common/utils/rbac.util";
import { DatabaseService } from "../../database/database.service";
import type {
  GstSlab,
  PlatformSkuMapping,
  QCommPlatform,
  SkuMaster,
  SupplyModel,
  User,
} from "../../database/database.types";
import { AuditService } from "../audit/audit.service";
import { QueueService } from "../queue/queue.service";
import { StorageService } from "../storage/storage.service";
import type {
  BulkImportSkusDto,
  CreateSkuDto,
  ResolveUnmappedDto,
  UpdateSkuDto,
} from "./dto/skus.dto";

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]/g, "");
}

@Injectable()
export class SkusService {
  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly queue: QueueService,
    private readonly audit: AuditService
  ) {}

  private presentSku(sku: SkuMaster, showCogs: boolean) {
    return {
      ...sku,
      baseCogs: showCogs ? sku.baseCogs : null,
      cogsMasked: !showCogs,
    };
  }

  private async resolveCogsPermission(user: User): Promise<boolean> {
    const org = await this.db.findOne("organizations", {
      id: user.activeOrganizationId,
    });
    const effectiveRole = resolveEffectiveRole(user, org);
    return canRoleViewCogs(effectiveRole, org);
  }

  async list(
    user: User,
    filters: { search?: string; supplyModel?: string; platform?: string }
  ) {
    const orgId = user.activeOrganizationId;
    const [org, allOrgSkus, unmapped, allBatches] = await Promise.all([
      this.db.findOne("organizations", { id: orgId }),
      this.db.findMany("skus", { organizationId: orgId }, { sort: { createdAt: -1 } }),
      this.db.findMany("unmappedItems", { organizationId: orgId, status: "PENDING" }),
      this.db.findMany(
        "importBatches",
        { organizationId: orgId, platform: "SKU_MASTER" },
        { sort: { createdAt: -1 } }
      ),
    ]);

    const showCogs = canRoleViewCogs(resolveEffectiveRole(user, org), org);
    let items = allOrgSkus;

    if (filters.supplyModel === "OUTRIGHT" || filters.supplyModel === "SOR") {
      items = items.filter((s) => s.supplyModel === filters.supplyModel);
    }

    if (filters.platform && filters.platform !== "ALL") {
      items = items.filter((s) =>
        s.platformMappings.some((m) => m.platform === filters.platform)
      );
    }

    if (filters.search?.trim()) {
      const q = filters.search.trim().toLowerCase();
      items = items.filter(
        (s) =>
          s.internalSku.toLowerCase().includes(q) ||
          s.title.toLowerCase().includes(q) ||
          s.hsnCode.toLowerCase().includes(q) ||
          s.platformMappings.some((m) =>
            m.platformSkuId.toLowerCase().includes(q)
          )
      );
    }

    return {
      ok: true,
      canViewCogs: showCogs,
      summary: {
        totalSkus: allOrgSkus.length,
        outrightCount: allOrgSkus.filter((s) => s.supplyModel === "OUTRIGHT").length,
        sorCount: allOrgSkus.filter((s) => s.supplyModel === "SOR").length,
        unmappedCount: unmapped.length,
        archivedBatchesCount: allBatches.length,
      },
      skus: items.map((s) => this.presentSku(s, showCogs)),
      unmappedItems: unmapped,
      recentBatches: allBatches.slice(0, 5),
    };
  }

  private async capacity(organizationId:string){
    await this.db.lockFinance(organizationId)
    const org=await this.db.findOne("organizations",{id:organizationId})
    if(!org||await this.db.count("skus",{organizationId})>=limits(await account(this.db,org)).skus)throw new BadRequestException("SKU plan limit reached")
  }
  async create(user: User, dto: CreateSkuDto) {
    const orgId = user.activeOrganizationId;
    const internalSku = dto.internalSku.toUpperCase();
    const dup = await this.db.findOne("skus", {
      organizationId: orgId,
      internalSku,
    });
    if (dup) {
      throw new ConflictException({
        message: `SKU ${dto.internalSku} already exists in this workspace.`,
        fieldErrors: { internalSku: "SKU code already exists." },
      });
    }

    const now = new Date().toISOString();
    const sku: SkuMaster = {
      id: `sku_${randomToken(6)}`,
      organizationId: orgId,
      internalSku,
      title: dto.title,
      mrp: dto.mrp,
      baseCogs: dto.baseCogs,
      hsnCode: dto.hsnCode,
      gstSlab: dto.gstSlab as GstSlab,
      shelfLifeDays: dto.shelfLifeDays,
      supplyModel: dto.supplyModel,
      ...(dto.ean13Barcode ? { ean13Barcode: dto.ean13Barcode } : {}),
      ...(dto.fssaiLicense ? { fssaiLicense: dto.fssaiLicense } : {}),
      ...(dto.unitsPerCarton ? { unitsPerCarton: dto.unitsPerCarton } : {}),
      platformMappings: dto.platformMappings ?? [],
      createdAt: now,
      updatedAt: now,
    };

    await this.db.runTransaction(async()=>{await this.capacity(orgId);await this.db.insertOne("skus", sku, { prepend: true })});
    await this.audit.record({
      organizationId: orgId,
      actor: user,
      action: "SKU_CREATED",
      resourceType: "sku",
      resourceId: sku.id,
      details: { internalSku: sku.internalSku, supplyModel: sku.supplyModel },
    });

    const showCogs = await this.resolveCogsPermission(user);
    return { ok: true, sku: this.presentSku(sku, showCogs) };
  }

  async update(user: User, id: string, dto: UpdateSkuDto) {
    const showCogs = await this.resolveCogsPermission(user);
    if (dto.baseCogs !== undefined && !showCogs) {
      throw new ForbiddenException("Your role cannot modify SKU COGS.");
    }

    const patch: Partial<SkuMaster> = {
      updatedAt: new Date().toISOString(),
    };
    if (dto.internalSku) patch.internalSku = dto.internalSku.toUpperCase();
    if (dto.title !== undefined) patch.title = dto.title;
    if (dto.mrp !== undefined) patch.mrp = dto.mrp;
    if (dto.baseCogs !== undefined) patch.baseCogs = dto.baseCogs;
    if (dto.hsnCode !== undefined) patch.hsnCode = dto.hsnCode;
    if (dto.gstSlab !== undefined) patch.gstSlab = dto.gstSlab as GstSlab;
    if (dto.shelfLifeDays !== undefined) patch.shelfLifeDays = dto.shelfLifeDays;
    if (dto.supplyModel !== undefined) patch.supplyModel = dto.supplyModel;
    if (dto.ean13Barcode !== undefined) {
      patch.ean13Barcode = dto.ean13Barcode || undefined;
    }
    if (dto.fssaiLicense !== undefined) {
      patch.fssaiLicense = dto.fssaiLicense || undefined;
    }
    if (dto.unitsPerCarton !== undefined) {
      patch.unitsPerCarton = dto.unitsPerCarton;
    }
    if (dto.platformMappings !== undefined) patch.platformMappings = dto.platformMappings;

    const updated = await this.db.updateOne(
      "skus",
      { id, organizationId: user.activeOrganizationId },
      patch
    );
    if (!updated) throw new NotFoundException("SKU not found.");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "SKU_UPDATED",
      resourceType: "sku",
      resourceId: updated.id,
      details: {
        internalSku: updated.internalSku,
        cogsModified: dto.baseCogs !== undefined,
      },
    });

    return { ok: true, sku: this.presentSku(updated, showCogs) };
  }

  async remove(user: User, id: string) {
    const deleted = await this.db.deleteMany("skus", {
      id,
      organizationId: user.activeOrganizationId,
    });
    if (deleted === 0) throw new NotFoundException("SKU not found.");

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "SKU_DELETED",
      resourceType: "sku",
      resourceId: id,
    });

    return { ok: true };
  }

  async bulkImportCsv(user: User, dto: BulkImportSkusDto) {
    const lines = dto.csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (lines.length < 2) {
      throw new BadRequestException(
        "CSV must include a header row and at least one SKU row."
      );
    }

    const { batch, deduplicated } = await this.storage.archiveRawFile({
      organizationId: user.activeOrganizationId,
      platform: "SKU_MASTER",
      fileName: dto.fileName,
      mimeType: "text/csv",
      buffer: Buffer.from(dto.csvText, "utf8"),
      parserVersion: "sku_master_csv_v1.0",
      uploadedByUserId: user.id,
    });

    const { job, result } = await this.queue.runJob(
      user.activeOrganizationId,
      "SKU_CSV_IMPORT",
      { batchId: batch.batchId, fileName: batch.fileName, deduplicated },
      async () => {
        await this.storage.updateBatchStatus(batch.batchId, { status: "PROCESSING" });

        const headers = parseCsvLine(lines[0]).map(normalizeHeader);
        const colIdx = (candidates: string[]) =>
          headers.findIndex((h) => candidates.includes(h));

        const iSku = colIdx(["internalsku", "sku", "skucode", "code"]);
        const iTitle = colIdx(["title", "name", "productname", "skuname"]);
        const iMrp = colIdx(["mrp", "price"]);
        const iCogs = colIdx(["basecogs", "cogs", "cost"]);
        const iHsn = colIdx(["hsn", "hsncode"]);
        const iGst = colIdx(["gst", "gstslab", "gstrate", "tax"]);
        const iShelf = colIdx(["shelflifedays", "shelflife"]);
        const iModel = colIdx(["supplymodel", "model", "contract"]);
        const iBlinkit = colIdx(["blinkitid", "blinkitsku", "blinkit"]);
        const iZepto = colIdx(["zeptoid", "zeptosku", "zepto"]);
        const iInstamart = colIdx(["instamartid", "instamartsku", "instamart"]);
        const iBigBasket=colIdx(["bbsku","bbitemid","bigbasketid","bigbasket"]);
 const iMinutes = colIdx(["minutesid", "flipkartminutesid", "minutes"]);

        if (iSku === -1 || iTitle === -1) {
          await this.storage.updateBatchStatus(batch.batchId, {
            status: "FAILED",
            errorMessage: "CSV must have internalSku (or sku) and title (or name) columns.",
          });
          throw new BadRequestException(
            "CSV must include `internalSku` (or `sku`) and `title` (or `name`) columns."
          );
        }

        let createdCount = 0;
        let updatedCount = 0;
        let skippedCount = 0;
        const now = new Date().toISOString();

        await this.db.runTransaction(async () => {
          for (let r = 1; r < lines.length; r++) {
            const cols = parseCsvLine(lines[r]);
            const internalSku = (cols[iSku] ?? "").trim().toUpperCase();
            const title = (cols[iTitle] ?? "").trim();
            if (!internalSku || !title) {
              skippedCount++;
              continue;
            }

            const mrp = iMrp >= 0 ? Number(cols[iMrp]) || 0 : 0;
            const baseCogs = iCogs >= 0 ? Number(cols[iCogs]) || 0 : 0;
            const hsnCode = (iHsn >= 0 ? cols[iHsn] : "") || "21069099";
            const rawGst = iGst >= 0 ? Number(cols[iGst]) : 18;
            const gstSlab = ([0, 5, 12, 18, 28].includes(rawGst)
              ? rawGst
              : 18) as GstSlab;
            const shelfLifeDays = iShelf >= 0 ? Number(cols[iShelf]) || 180 : 180;
            const rawModel = (iModel >= 0 ? cols[iModel] : "OUTRIGHT")
              .trim()
              .toUpperCase();
            const supplyModel: SupplyModel =
              rawModel === "SOR" ? "SOR" : "OUTRIGHT";

            const mappings: PlatformSkuMapping[] = [];
            const pushMap = (platform: QCommPlatform, idx: number) => {
              const val = idx >= 0 ? (cols[idx] ?? "").trim() : "";
              if (val) mappings.push({ platform, platformSkuId: val });
            };
            pushMap("Blinkit", iBlinkit);
            pushMap("Zepto", iZepto);
            pushMap("Instamart", iInstamart);
            pushMap("Minutes", iMinutes);pushMap("BigBasket",iBigBasket);

            const existing = await this.db.findOne("skus", {
              organizationId: user.activeOrganizationId,
              internalSku,
            });

            if (existing) {
              const mergedMappings = [...existing.platformMappings];
              for (const m of mappings) {
                const prev = mergedMappings.find((x) => x.platform === m.platform);
                if (prev) prev.platformSkuId = m.platformSkuId;
                else mergedMappings.push(m);
              }
              await this.db.updateOne(
                "skus",
                { id: existing.id, organizationId: user.activeOrganizationId },
                {
                  title,
                  mrp: mrp > 0 ? mrp : existing.mrp,
                  baseCogs: baseCogs >= 0 && iCogs >= 0 ? baseCogs : existing.baseCogs,
                  hsnCode,
                  gstSlab,
                  shelfLifeDays,
                  supplyModel,
                  platformMappings: mergedMappings,
                  updatedAt: now,
                }
              );
              updatedCount++;
            } else {
              await this.capacity(user.activeOrganizationId)
              await this.db.insertOne(
                "skus",
                {
                  id: `sku_${randomToken(6)}`,
                  organizationId: user.activeOrganizationId,
                  internalSku,
                  title,
                  mrp,
                  baseCogs,
                  hsnCode,
                  gstSlab,
                  shelfLifeDays,
                  supplyModel,
                  platformMappings: mappings,
                  createdAt: now,
                  updatedAt: now,
                },
                { prepend: true }
              );
              createdCount++;
            }
          }
        });

        await this.storage.updateBatchStatus(batch.batchId, {
          status: "COMPLETED",
          rowCount: createdCount + updatedCount,
          completedAt: new Date().toISOString(),
        });

        return { createdCount, updatedCount, skippedCount };
      }
    );

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "SKU_BULK_IMPORTED",
      resourceType: "import_batch",
      resourceId: batch.batchId,
      details: result,
    });

    const batches = await this.storage.listBatches(user.activeOrganizationId);
    const updatedBatch = batches.find((b) => b.batchId === batch.batchId) ?? batch;

    return {
      ok: true,
      deduplicated,
      batch: updatedBatch,
      job,
      ...result,
    };
  }

  async resolveUnmapped(
    user: User,
    unmappedId: string,
    dto: ResolveUnmappedDto
  ) {
    const resolved = await this.db.runTransaction(async () => {
      const item = await this.db.findOne("unmappedItems", {
        id: unmappedId,
        organizationId: user.activeOrganizationId,
      });
      if (!item) throw new NotFoundException("Unmapped item not found.");

      const sku = await this.db.findOne("skus", {
        id: dto.skuId,
        organizationId: user.activeOrganizationId,
      });
      if (!sku) throw new NotFoundException("Target SKU not found.");

      const updatedMappings = [...sku.platformMappings];
      const existingMap = updatedMappings.find((m) => m.platform === item.platform);
      if (existingMap) {
        existingMap.platformSkuId = item.platformSkuId;
        existingMap.platformTitle = item.platformTitle;
      } else {
        updatedMappings.push({
          platform: item.platform,
          platformSkuId: item.platformSkuId,
          platformTitle: item.platformTitle,
        });
      }

      const updatedSku =
        (await this.db.updateOne(
          "skus",
          { id: sku.id, organizationId: user.activeOrganizationId },
          {
            platformMappings: updatedMappings,
            updatedAt: new Date().toISOString(),
          }
        )) ?? sku;

      const updatedItem =
        (await this.db.updateOne(
          "unmappedItems",
          { id: item.id, organizationId: user.activeOrganizationId },
          { status: "RESOLVED", resolvedSkuId: sku.id }
        )) ?? item;

      return { item: updatedItem, sku: updatedSku };
    });

    await this.audit.record({
      organizationId: user.activeOrganizationId,
      actor: user,
      action: "UNMAPPED_SKU_RESOLVED",
      resourceType: "unmapped_item",
      resourceId: unmappedId,
      details: { targetSkuId: dto.skuId },
    });

    const showCogs = await this.resolveCogsPermission(user);
    return {
      ok: true,
      item: resolved.item,
      sku: this.presentSku(resolved.sku, showCogs),
    };
  }
}

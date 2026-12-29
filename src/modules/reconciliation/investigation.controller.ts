import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import pdf from "pdf-parse";
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthSecurity, ApiMultipartBody, ApiValidationError, ApiZodBody } from "../../common/swagger/zod-openapi.util";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { DatabaseService } from "../../database/database.service";
import type { User, InvestigationEvent as Event } from "../../database/database.types";
import {
  charges,
  agreement,
  EventData,
  extract,
  parseSource,
  platforms,
  policies,
  scope,
  Sources,
} from "./intelligence";
import { investigate } from "./investigate";

const id = z.string().trim().min(1).max(200);
const action = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["approve", "reject"]), target: id }),
  z.object({
    kind: z.literal("match"),
    ids: z.array(id).min(1).max(200),
    mode: z.enum(["link", "unlink", "reset"]),
    po: z.string().trim().max(160).default(""),
    sku: z.string().trim().max(160).default(""),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    kind: z.literal("review"),
    keys: z.array(z.string().max(1000)).min(1).max(200),
    state: z.enum(["Open", "Reviewed"]),
    note: z.string().trim().min(3).max(500),
  }),
]);
const DraftInvestigationSchema = z.object({
  revision: z.number().int().nonnegative(),
  policy: agreement,
});

const ActionInvestigationSchema = z.object({
  revision: z.number().int().nonnegative(),
  command: action,
  fingerprints: z.record(z.string(), z.string()).optional(),
});

const upload = FileInterceptor("file", { limits: { fileSize: 1024 * 1024 } });
@ApiTags("Investigations")
@ApiAuthSecurity()
@Controller("investigations")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("founder", "ca", "ops")
export class InvestigationController {
  constructor(private db: DatabaseService) {}
  private events(organizationId: string) {
    return this.db.findMany("investigations", { organizationId }, { sort: { sequence: 1 } });
  }
  private async append(
    user: User,
    revision: number,
    make: (events: Event[], id: string) => Promise<EventData>,
  ) {
    const organizationId = user.activeOrganizationId;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(organizationId);
      const tenant = await this.db.findOne("organizations", { id: organizationId });
      if (!tenant || tenant.workspaceMode === "SANDBOX")
        throw new BadRequestException(
          "Switch to a live workspace before recording investigation evidence",
        );
      const events = await this.events(organizationId);
      if (events.length !== revision)
        throw new ConflictException("Investigation changed. Refresh and retry.");
      const id = "inv_" + randomToken(12);
      const payload = await make(events, id);
      await this.db.insertOne("investigations", {
        id,
        organizationId,
        actor: user.email,
        authorId: user.id,
        sequence: events.length + 1,
        createdAt: new Date().toISOString(),
        payload,
      });
      return { ok: true, id };
    });
  }
  @Get()
  @ApiOperation({ summary: "Load investigation workbench rows, commercial agreement versions, and revision history" })
  @ApiOkResponse({ description: "Investigation state and computed variance rows." })
  list(@CurrentUser() u: User) {
    return this.read(u);
  }
  private read(u: User, target?: string) {
    const org = u.activeOrganizationId;
    return this.db.runTransaction(async () => {
      const events = await this.events(org),
        src = await readSources(this.db, org);
      const today = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
      const versions = policies(events),
        preview = versions.find((d) => d.id === target && d.decision === "pending");
      if (target && !preview) throw new NotFoundException("Draft unavailable");
      const rows = investigate(src, events, today, preview);
      const baseline = preview
        ? new Map(investigate(src, events, today).map((r) => [r.key, r.fingerprint]))
        : null;
      const history = events.map(({ payload: p, id, actor, createdAt, sequence }) => ({
        id,
        actor,
        createdAt,
        sequence,
        kind: p.kind,
        detail:
          p.kind === "source"
            ? p.fileName + " · " + p.docs.length + " rows"
            : p.kind === "draft"
              ? p.policy.name + " v" + p.version
              : p.kind === "match"
                ? p.mode + " · " + p.reason
                : p.kind === "review"
                  ? p.state + " · " + p.note
                  : p.target,
        targets: p.kind === "match" ? p.ids : p.kind === "review" ? p.keys : [],
      }));
      return {
        revision: events.length,
        history,
        charges,
        rows: rows.map((r) => ({
          ...r,
          changed: !!baseline && baseline.get(r.key) !== r.fingerprint,
        })),
        agreements: versions.map((d) => {
          const { text, ...p } = d.payload.policy;
          return {
            ...p,
            id: d.id,
            version: d.payload.version,
            decision: d.decision,
            author: d.actor,
            mine: d.authorId === u.id,
            daysLeft: (Date.parse(p.end) - Date.parse(today)) / 86400000,
          };
        }),
      };
    });
  }
  @Get("preview/:id")
  @ApiOperation({ summary: "What-if preview of a pending agreement draft across historical rows" })
  @ApiParam({ name: "id", description: "Pending agreement draft ID" })
  @ApiOkResponse({ description: "Simulated variance deltas under candidate draft." })
  preview(@CurrentUser() u: User, @Param("id") id: string) {
    return this.read(u, id);
  }
  @Get("agreement/:id")
  @ApiOperation({ summary: "Read extracted agreement clauses and hash for a draft" })
  @ApiParam({ name: "id", description: "Agreement draft ID" })
  @ApiOkResponse({ description: "Stored commercial agreement policy." })
  async evidence(@CurrentUser() u: User, @Param("id") id: string) {
    const e = await this.db.findOne("investigations", {
      organizationId: u.activeOrganizationId,
      id,
    });
    if (!e || e.payload.kind !== "draft") throw new NotFoundException();
    return e.payload.policy;
  }
  @Post("source")
  @ApiOperation({ summary: "Upload UTF-8 CSV source ledger evidence into the investigation journal" })
  @ApiMultipartBody({
    description: "Multipart UTF-8 CSV source file + platform + optimistic revision",
    fileRequired: true,
    fileDescription: "UTF-8 CSV file (<= 1 MB)",
    properties: {
      platform: {
        type: "string",
        enum: ["Blinkit", "Zepto", "Minutes", "Instamart", "BigBasket"],
      },
      revision: { type: "integer", minimum: 0, example: 0 },
    },
    required: ["platform", "revision"],
  })
  @ApiOkResponse({ description: "Source evidence appended to investigation log." })
  @ApiValidationError()
  @UseInterceptors(upload)
  source(
    @CurrentUser() u: User,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: Record<string, string>,
  ) {
    const platform = platforms.safeParse(body.platform);
    if (
      !file ||
      !platform.success ||
      !file.originalname.toLowerCase().endsWith(".csv") ||
      file.buffer.includes(0)
    )
      throw new BadRequestException("Provide a UTF-8 CSV and marketplace");
    const hash = sha256Hex(file.buffer);
    return this.append(u, Number(body.revision), async (events, id) => {
      const docs = parseSource(file.buffer.toString("utf8"), platform.data, id);
      const key = (d: (typeof docs)[number]) =>
        JSON.stringify([d.platform, d.kind, d.po, d.sku, d.ref, d.raw?.gstin?.trim().toUpperCase() || "", d.raw?.lineId?.trim() || ""]);
      const keys = new Set(docs.map(key));
      for (const { payload: p } of events)
        if (p.kind === "source" && p.docs.some((d) => keys.has(key(d))))
          throw new ConflictException(
            "Duplicate reference. Use unique line IDs for split documents.",
          );
      return { kind: "source", docs, hash, fileName: file.originalname };
    });
  }
  @Post("extract")
  @ApiOperation({ summary: "Extract commercial rate-card clauses from TXT or searchable PDF agreement" })
  @ApiMultipartBody({
    description: "TXT or searchable PDF commercial agreement (<= 1 MB)",
    fileRequired: true,
    fileDescription: "Commercial contract .txt or .pdf file",
  })
  @ApiOkResponse({ description: "Extracted text, SHA-256 hash, and suggested fee rules." })
  @ApiValidationError()
  @UseInterceptors(upload)
  async extract(@UploadedFile() f: Express.Multer.File) {
    if (!f || !/[.](txt|pdf)$/i.test(f.originalname))
      throw new BadRequestException("Select TXT or searchable PDF");
    let text = "";
    try {
      text = (
        /\.pdf$/i.test(f.originalname) ? (await pdf(f.buffer)).text : f.buffer.toString("utf8")
      ).trim();
    } catch {
      throw new BadRequestException("PDF unreadable");
    }
    if (text.length < 3 || text.length > 250000 || text.includes("\0"))
      throw new BadRequestException("Provide searchable text up to 250,000 characters");
    return { fileName: f.originalname, text, hash: sha256Hex(text), ...extract(text) };
  }
  @Post("draft")
  @ApiOperation({ summary: "Save a versioned commercial agreement draft against extracted PDF text hash" })
  @ApiZodBody(DraftInvestigationSchema)
  @ApiOkResponse({ description: "Draft saved for Maker-Checker review." })
  @ApiValidationError()
  async draft(@CurrentUser() u: User, @Body() body: { revision: number; policy: unknown }) {
    const result = agreement.safeParse(body?.policy);
    if (!result.success) throw new BadRequestException(result.error.issues[0].message);
    const policy = result.data;
    if (sha256Hex(policy.text) !== policy.hash)
      throw new BadRequestException("Agreement text changed. Extract again.");
    return this.append(u, body.revision, async (events) => ({
      kind: "draft",
      policy,
      version: 1 + policies(events).filter((d) => scope(d.payload.policy) === scope(policy)).length,
    }));
  }
  @Post("action")
  @Roles("founder", "ca")
  @ApiOperation({ summary: "Approve/reject draft agreement or manually match/review investigation lines" })
  @ApiZodBody(ActionInvestigationSchema)
  @ApiOkResponse({ description: "Investigation action recorded." })
  @ApiValidationError()
  async change(
    @CurrentUser() u: User,
    @Body() body: { revision: number; command: unknown; fingerprints?: Record<string, string> },
  ) {
    const parsed = action.safeParse(body?.command);
    if (!parsed.success) throw new BadRequestException("Select valid rows and supply a reason");
    const command = parsed.data;
    return this.append(u, body.revision, async (events) => {
      if (command.kind === "match" || command.kind === "review") {
        const rows = investigate(
          await readSources(this.db, u.activeOrganizationId),
          events,
          new Date(Date.now() + 19800000).toISOString().slice(0, 10),
        );
        if (command.kind === "review") {
          const selected = rows.filter((r) => command.keys.includes(r.key));
          if (
            selected.length !== command.keys.length ||
            selected.some((r) => body.fingerprints?.[r.key] !== r.fingerprint)
          )
            throw new ConflictException("Source evidence changed. Reload before review.");
          return {
            ...command,
            fingerprints: Object.fromEntries(selected.map((r) => [r.key, r.fingerprint])),
          };
        }
        const selected = rows.flatMap((r) => r.docs).filter((d) => command.ids.includes(d.id));
        if (
          new Set(selected.map((d) => d.id)).size !== command.ids.length ||
          new Set(selected.map((d) => d.platform)).size !== 1
        )
          throw new BadRequestException("Choose documents in one marketplace");
        if (
          command.mode === "link" &&
          !rows.some(
            (r) =>
              r.platform === selected[0].platform &&
              r.po === command.po &&
              r.sku === command.sku &&
              r.po !== "Unmatched" &&
              r.sku,
          )
        )
          throw new BadRequestException("Choose an existing PO and SKU group");
        return command;
      }
      const drafts = policies(events);
      const d = drafts.find((p) => p.id === command.target);
      if (!d || d.decision !== "pending") throw new ConflictException("No pending version");
      if (d.authorId === u.id)
        throw new BadRequestException("A different founder or CA must decide");
      if (
        command.kind === "approve" &&
        drafts.some(
          (v) =>
            v.decision === "approve" &&
            scope(v.payload.policy) === scope(d.payload.policy) &&
            v.payload.version > d.payload.version,
        )
      )
        throw new ConflictException("A newer version is active");
      return command;
    });
  }
}

export async function readSources(db: DatabaseService, organizationId: string) {
  const read = <K extends keyof Sources>(name: K) => db.findMany(name, { organizationId });
  return {
    poRecords: await read("poRecords"),
    grnRecords: await read("grnRecords"),
    payoutRecords: await read("payoutRecords"),
    debitNotes: await read("debitNotes"),
    creditNotes: await read("creditNotes"),
    sorSnapshots: await read("sorSnapshots"),
    bankSettlements: await read("bankSettlements"),
    rateCards: await read("rateCards"),
    reconciliations: await read("reconciliations"),
  };
}

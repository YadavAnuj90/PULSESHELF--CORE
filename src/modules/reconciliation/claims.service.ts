import { active,norm } from "../tax/finance";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import JSZip from "jszip";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ENV } from "../../config/env.config";
import { DatabaseService } from "../../database/database.service";
import { StorageService } from "../storage/storage.service";
import type {
  ReconciliationItem as Case,
  User,
  AllocationLedgerEntry,
} from "../../database/database.types";
import { PlatformControlsService } from "../../common/services/platform-controls.service";
import { safeFetch } from "../../common/utils/ssrf-guard.util";
import { randomToken, sha256Hex } from "../../common/utils/crypto.util";
import { balance, hours, openingEntries, paisa, posting, saveCase } from "../../common/finance";
import { resolveEffectiveRole } from "../../common/utils/rbac.util";
import { investigate } from "./investigate";
import { readSources } from "./investigation.controller";
import {
  Action,
  log,
  members,
  metrics,
  Packet,
  remind,
  requirements,
  route,
  verified,
  Workflow,
} from "./claims";
const iso = () => new Date().toISOString();
function ensure(value: unknown, msg: string): asserts value {
  if (!value) throw new BadRequestException(msg);
}
export const ClaimEventSchema = z.object({
  organizationId: z.string().min(1),
  caseId: z.string().min(1),
  receipt: z.string().min(1),
  eventId: z.string().min(1).max(200),
  type: z.enum(["delivered", "bounce", "reply", "acknowledge", "accept", "reject"]),
  message: z.string().trim().min(1).max(6000),
});
const events = ClaimEventSchema;
const time = (c: Case) =>
  c.slaExpiresAt || new Date(Date.parse(c.createdAt) + c.deadlineHours * 3600000).toISOString();
const available = (c: Case) => !c.inactive && balance(c).outstandingPaisa > 0;
const MAX_CLAIM_DELIVERIES_PER_TICK = 10;

@Injectable()
export class ClaimsService {
  private timer?: NodeJS.Timeout;
  private busy = false;
  constructor(
    private db: DatabaseService,
    private storage: StorageService,
    private controls: PlatformControlsService,
  ) {}
  onModuleInit() {
    if (process.env.NODE_ENV !== "test" && process.env.CLAIM_SCHEDULER !== "off") {
      this.timer = setInterval(
        () =>
          void this.tick().catch((err) =>
            Logger.error(
              `Claims queue unavailable: ${err instanceof Error ? err.message : String(err)}`,
            ),
          ),
        62000,
      );
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  private async get(organizationId: string, id: string) {
    const c = await this.db.findOne("reconciliations", { organizationId, id });
    if (!c || c.inactive) throw new NotFoundException("Active discrepancy not found");
    return c;
  }
  async evidence(c: Case) {
    const org = c.organizationId;
    const src = await readSources(this.db, org);
    const events = await this.db.findMany(
      "investigations",
      { organizationId: org },
      { sort: { sequence: 1 } },
    );
    const groups = investigate(src, events, iso().slice(0, 10));
    const group = groups.find((g) => g.cases.some((v) => v.id === c.id));
    const bank =
      c.internalSku === "BANK-UTR-BATCH"
        ? groups.find(
            (g) =>
              g.platform === c.platform &&
              g.docs.some((d) => d.kind === "Bank" && d.ref === c.debitNoteNumber),
          )
        : undefined;
    const evidence = bank || group;
    const docs = (evidence?.docs || []).filter((d) => d.kind !== "ERP");
    const clauses = (evidence?.checks || [])
      .filter((v) => v.source && v.clause)
      .map((v) => ({
        source: v.source,
        clause: v.clause,
        formula: v.formula,
        expected: v.expected,
        actual: v.actual,
      }));
    const attachments = (c.evidenceAttachments || []).map(
      ({ id, label, kind, fileName, sha256, videoUrl }) => ({
        id,
        label,
        kind,
        fileName,
        sha256,
        videoUrl,
      }),
    );
    const included = [
      ...new Set([
        ...docs.map((d) => d.kind),
        ...attachments.map((a) => a.kind),
        ...(clauses.some((a) => a.source.startsWith("inv_")) ? ["Agreement"] : []),
      ]),
    ];
    const required = requirements(c),
      missing = required.filter((r) => !included.includes(r));
    const manifest = {
      claim: c.claimTicketId,
      platform: c.platform,
      po: c.poNumber,
      sku: c.internalSku,
      reason: c.issueType,
      outstandingPaisa: balance(c).outstandingPaisa,
      docs,
      clauses,
      attachments,
      required,
    };
    return {
      manifest,
      missing,
      included,
      score: Math.round((100 * (required.length - missing.length)) / required.length),
      fingerprint: sha256Hex(JSON.stringify(manifest)),
    };
  }
  async list(u: User) {
    const organizationId = u.activeOrganizationId;
    const org = await this.db.findOne("organizations", { id: organizationId });
    if (!org) throw new NotFoundException();
    const all = await this.db.findMany("reconciliations", { organizationId });
    return {
      metrics: metrics(all),
      members: members(org),
      rows: all
        .filter((c) => !c.inactive && (c.workflow || available(c) || balance(c).recoveredPaisa > 0))
        .map((c) => ({
          id: c.id,
          ticket: c.claimTicketId,
          po: c.poNumber,
          platform: c.platform,
          reason: c.issueType,
          sku: c.internalSku,
          deadline: time(c),
          taskOwner: c.workflow?.taskOwner,
          owner: c.workflow?.owner,
          stage: c.workflow?.stage,
          priority: c.workflow?.priority,
          next: c.workflow?.nextReminder,
          verified: verified(c),
          ...balance(c),
        })),
    };
  }
  private async reservedCredits(organizationId:string){
    return new Set(active(await this.db.findMany("financeEvents",{organizationId})).filter(x=>["BANK","RECOVERY"].includes(x.payload.kind)).map(x=>x.payload.utr))
  }
  async detail(u: User, id: string) {
    const c = await this.get(u.activeOrganizationId, id);
    const booked=await this.reservedCredits(c.organizationId);
    const credits = await this.db.findMany("bankSettlements", {
      organizationId: c.organizationId,
      platform: c.platform,
      status: "UNMATCHED",
    });
    return {
      revision: c.revision || 0,
      workflow: c.workflow,
      route: route(c),
      evidence: await this.evidence(c),
      entries: c.allocationLedger || [],
      credits: credits
        .filter(
          (b) =>
            !booked.has(norm(b.utrNumber)) && !b.recoveryClaimId && !b.matchedPoNumbers.length && b.batchId.startsWith("bch_stmt_"),
        )
        .map((b) => ({
          id: b.id,
          utr: b.utrNumber,
          amount: paisa(b.bankCreditInr),
          date: b.settlementDate,
        })),
    };
  }
  private async binary(p: Packet) {
    const bytes = await this.storage.readBinary(p.storageKey, p.storageDriver);
    ensure(sha256Hex(bytes) === p.sha256, "Evidence hash mismatch");
    return bytes;
  }
  async download(u: User, id: string, version: number) {
    const c = await this.get(u.activeOrganizationId, id);
    const p = c.workflow?.packages.find((p) => p.version === version);
    if (!p) throw new NotFoundException();
    return this.binary(p);
  }
  private async pack(c: Case, w: Workflow, u: User, a: Extract<Action, { kind: "prepare" }>) {
    const e = await this.evidence(c);
    ensure(!e.missing.length, "Missing evidence · " + e.missing.join(", "));
    const destination = route(c)[a.channel];
    ensure(destination, "Configure this marketplace delivery route first");
    const zip = new JSZip(),
      version = w.packages.length + 1;
    zip.file("claim.json", JSON.stringify({ ...e.manifest, version, statement: a.note }, null, 2));
    let size = 0;
    for (const file of c.evidenceAttachments || []) {
      if (file.videoUrl) {
        ensure(file.videoUrl.startsWith("https://"), "Use secure video links");
        continue;
      }
      ensure(file.storageKey && file.storageDriver && file.sha256, "Missing proof metadata");
      size += file.sizeBytes || 0;
      ensure(size <= 10 * 1024 * 1024, "Proof exceeds 10 MB");
      const b = await this.storage.readBinary(file.storageKey, file.storageDriver);
      ensure(sha256Hex(b) === file.sha256, "Proof hash mismatch");
      const valid =
        file.kind === "PACKING_VIDEO"
          ? b.subarray(4, 8).toString() === "ftyp"
          : b.subarray(0, 5).toString() === "%PDF-" ||
            b.subarray(0, 3).toString("hex") === "ffd8ff" ||
            b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
      ensure(valid, "Use PDF, JPEG, PNG or MP4 evidence");
      zip.file(
        "proof/" + file.id + "_" + (file.fileName || "proof").replace(/[^a-zA-Z0-9._-]/g, "_"),
        b,
      );
    }
    const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    ensure(bytes.length <= 12 * 1024 * 1024, "Package too large");
    const stored = await this.storage.storeBinary(
      "claims/" + c.organizationId + "/" + c.id + "/" + randomToken(14) + ".zip",
      bytes,
      "application/zip",
    );
    w.packages.push({
      ...stored,
      version,
      maker: u.id,
      channel: a.channel,
      destination,
      amount: balance(c).outstandingPaisa,
      note: a.note,
      createdAt: iso(),
      included: e.included,
      fingerprint: e.fingerprint,
    });
    w.stage = "Pending";
  }
  async change(u: User, id: string, revision: number, a: Action, queueOnly=false) {
    const organizationId = u.activeOrganizationId;
    const result = await this.db.runTransaction(async () => {
      await this.db.lockFinance(organizationId);
      const org = await this.db.findOne("organizations", { id: organizationId });
      ensure(org && org.workspaceMode !== "SANDBOX", "Claims require a live workspace");
      const c = await this.get(organizationId, id);
      if ((c.revision || 0) !== revision)
        throw new ConflictException("Claim changed. Refresh before continuing.");
      const finance = ["founder", "ca"].includes(resolveEffectiveRole(u, org));
      if (!["create", "comment", "prepare", "followedUp"].includes(a.kind))
        ensure(finance, "Founder or CA required");
      const patch: Partial<Case> = {};
      let w = c.workflow ? structuredClone(c.workflow) : undefined;
      let message: string = a.kind;
      if (a.kind === "create" || a.kind === "assign") {
        const staff = members(org);
        ensure(
          [a.owner, a.escalateTo].every((id) => staff.some((m) => m.id === id)),
          "Select active workspace members",
        );
        const { owner, priority, days, escalateTo } = a;
        if (a.kind === "create") {
          ensure(
            !w && balance(c).amountPaisa > 0 && balance(c).writtenOffPaisa === 0,
            "Already managed or not recoverable",
          );
          patch.claimTicketId = c.claimTicketId || "PS-" + randomToken(8).toUpperCase();
          w = {
            owner,
            priority,
            days,
            escalateTo,
            stage: "Draft",
            openedAt: iso(),
            timeline: [],
            packages: [],
            sends: [],
            verified: [],
            reminded: [],
          };
        } else {
          ensure(w, "Create claim first");
          Object.assign(w, { owner, priority, days, escalateTo });
          remind(w);
        }
        message =
          a.kind +
          " · " +
          staff.find((m) => m.id === owner)!.name +
          " · " +
          priority +
          " · reminders " +
          days.join(", ") +
          " · escalate to " +
          staff.find((m) => m.id === escalateTo)!.name;
      }
      ensure(w, "Create claim first");
      const p = w.packages.at(-1);
      if (w.stage === "Sending") throw new ConflictException("Delivery in progress");
      switch (a.kind) {
        case "followedUp":
          ensure(
            w.taskOwner && (finance || u.id === w.taskOwner || u.id === w.owner),
            "No assigned follow-up",
          );
          w.taskOwner = "";
          message = "Follow-up completed · " + a.note;
          break;
        case "comment":
          message = "Internal · " + a.note;
          break;
        case "prepare":
          ensure(w.stage === "Draft" && available(c), "Reopen or return to draft before preparing");
          await this.pack(c, w, u, a);
          message = "Prepared v" + w.packages.length + " for review";
          break;
        case "approve":
          ensure(
            w.stage === "Pending" && p && p.maker !== u.id,
            "A different founder or CA must approve the pending version",
          );
          ensure(
            p.fingerprint === (await this.evidence(c)).fingerprint,
            "Evidence changed. Return to draft.",
          );
          p.approver = u.id;
          p.approvedAt = iso();
          w.stage = "Approved";
          message = "Approved v" + p.version;
          break;
        case "submit": {
          ensure(w.stage === "Approved" && p?.approver && available(c), "Approval required");
          ensure(hours(c) > 0, "Submission deadline expired");
          ensure(
            p.destination === route(c)[p.channel] &&
              p.fingerprint === (await this.evidence(c)).fingerprint,
            "Route or evidence changed. Return to draft.",
          );
          ensure(
            p.channel === "email" ? !!ENV.resendApiKey : !!process.env.CLAIM_TICKET_TOKEN,
            "Provider credentials missing",
          );
          w.stage = "Sending";
          w.reminded = [];
          w.taskOwner = "";
          w.nextReminder = "";
          w.sends.push({
            id: "send_" + randomToken(14),
            version: p.version,
            initiated: iso(),
            userId: u.id,
            attempts: 0,
            next: iso(),
            state: "Queued",
          });
          message = "Submission queued · v" + p.version;
          break;
        }
        case "accept":
        case "acknowledge":
        case "reject": {
          ensure(
            ["Submitted", "Acknowledged"].includes(w.stage) ||
              (a.kind === "reject" && ["Pending", "Approved"].includes(w.stage)),
            "Invalid decision for current stage",
          );
          w.stage =
            a.kind === "accept" ? "Accepted" : a.kind === "reject" ? "Rejected" : "Acknowledged";
          if (w.stage === "Accepted") w.acceptedAt = iso();
          remind(w);
          message = a.kind + " · " + a.note;
          break;
        }
        case "reopen":
          ensure(
            !["Closed", "Draft"].includes(w.stage) && available(c),
            "Reverse a verified credit before reopening a closed claim",
          );
          w.stage = "Draft";
          w.taskOwner = "";
          w.nextReminder = "";
          message = "Reopened · " + a.note;
          break;
        case "verify":
        case "reverse":
          ensure(
            !["Pending", "Approved"].includes(w.stage),
            "Return approved evidence to draft before changing the recovery",
          );
          Object.assign(patch, await this.recover(c, w, u, a));
          message = a.kind + " · " + a.note;
          break;
      }
      log(w, u.email, message);
      const item = await saveCase(this.db, c, { ...patch, workflow: w }, u.email, message);
      return { ok: true, revision: item.revision, stage: w.stage };
    });
    if (a.kind === "submit" && !queueOnly) return this.deliver(organizationId, id);
    return result;
  }
  private async recover(
    c: Case,
    w: Workflow,
    u: User,
    a: Extract<Action, { kind: "verify" | "reverse" }>,
  ) {
    const organizationId = c.organizationId;
    const entries = openingEntries(c);
    const base = {
      id: "alloc_" + randomToken(10),
      recordedAt: iso(),
      recordedByEmail: u.email,
      recordedByUserId: u.id,
      note: a.note,
    };
    const active = (e: AllocationLedgerEntry) => !entries.some((x) => x.reverses === e.id);
    if (a.kind === "reverse") {
      const proof = w.verified.find((v) => v.entryId === a.entryId);
      const target = entries.find((e) => e.id === a.entryId && active(e));
      ensure(proof && target, "Verified entry missing or already reversed");
      ensure(!(await this.reservedCredits(organizationId)).has(norm(proof.utr)),"Void the finance journal before releasing this recovery");
      entries.push({
        ...base,
        entryType: "REVERSAL",
        amountPaisa: -target.amountPaisa,
        reverses: target.id,
        referenceNumber: proof.utr,
      });
      ensure(
        await this.db.updateOne(
          "bankSettlements",
          { organizationId, id: proof.bankId, recoveryClaimId: c.id },
          { recoveryClaimId: "" },
        ),
        "Credit already released",
      );
      w.closedAt = "";
      w.stage = "Draft";
      w.taskOwner = "";
      w.nextReminder = "";
    } else {
      const b = await this.db.findOne("bankSettlements", {
        organizationId,
        id: a.bankId,
        platform: c.platform,
      });
      ensure(
        b &&
          !b.recoveryClaimId &&
          b.status === "UNMATCHED" &&
          !b.matchedPoNumbers.length &&
          b.batchId.startsWith("bch_stmt_"),
        "Choose an unassigned bank statement credit on this marketplace",
      );
      const ref = b.utrNumber.trim().toUpperCase(),
        amount = paisa(b.bankCreditInr);
      ensure(
        ref &&
          amount > 0 &&
          z.string().date().safeParse(b.settlementDate).success &&
          b.settlementDate <= new Date(Date.now() + 19800000).toISOString().slice(0, 10) &&
          b.settlementDate >= (c.docDate || c.createdAt).slice(0, 10),
        "Check credit amount and settlement date",
      );
      ensure(!(await this.reservedCredits(organizationId)).has(ref),"Credit reserved in finance desk");
      const bank = await this.db.findMany("bankSettlements", { organizationId });
      ensure(
        bank.filter((x) => x.utrNumber.trim().toUpperCase() === ref).length === 1,
        "Duplicate UTR in bank data",
      );
      const all = await this.db.findMany("reconciliations", { organizationId });
      for (const r of all) {
        const ledger = openingEntries(r);
        ensure(
          !ledger.some(
            (e) =>
              e.entryType !== "REVERSAL" &&
              e.referenceNumber.trim().toUpperCase() === ref &&
              !ledger.some((v) => v.reverses === e.id) &&
              !(r.id === c.id && a.entryId === e.id),
          ),
          "Credit reference already posted",
        );
      }
      if (a.entryId) {
        const entry = entries.find((e) => e.id === a.entryId);
        ensure(
          entry &&
            active(entry) &&
            !entry.writeOff &&
            ["BANK_UTR", "PARTIAL_SETTLEMENT"].includes(entry.entryType) &&
            entry.amountPaisa === amount &&
            entry.referenceNumber.trim().toUpperCase() === ref,
          "Existing posting must match the amount and UTR exactly",
        );
      } else {
        ensure(amount <= balance(c).outstandingPaisa, "Credit exceeds outstanding balance");
        entries.push({
          ...base,
          entryType: "BANK_UTR",
          amountPaisa: amount,
          referenceNumber: b.utrNumber,
        });
      }
      ensure(
        await this.db.updateOne(
          "bankSettlements",
          {
            organizationId,
            id: b.id,
            status: "UNMATCHED",
            $or: [{ recoveryClaimId: { $exists: false } }, { recoveryClaimId: "" }],
          },
          { recoveryClaimId: c.id },
        ),
        "Credit already claimed",
      );
      w.verified.push({
        entryId: a.entryId || base.id,
        bankId: b.id,
        amount,
        utr: b.utrNumber,
        at: iso(),
      });
    }
    const patch = posting(entries, c.amountInr);
    if (verified({ ...c, ...patch, workflow: w }) === balance(c).amountPaisa) {
      w.closedAt = iso();
      w.stage = "Closed";
      w.taskOwner = "";
      w.nextReminder = "";
    }
    return patch;
  }
  async deliver(organizationId: string, id: string) {
    if (await this.controls.isPaused("pauseOutboundAlerts")) {
      throw new ServiceUnavailableException(
        "Outbound alerts are temporarily paused by platform administration.",
      );
    }
    const c = await this.get(organizationId, id),
      w = c.workflow;
    const job = w?.sends.at(-1),
      p = w?.packages.at(-1);
    ensure(
      w && w.stage === "Sending" && job && p && p.version === job.version && job.next <= iso(),
      "Submission not due",
    );
    job.state = "Sending";
    job.attempts++;
    job.next = new Date(Date.now() + 120000).toISOString();
    log(w, "queue", "Attempt " + job.attempts + " · " + job.id);
    await saveCase(this.db, c, { workflow: w }, "queue", "Delivery attempt");
    let receipt = "",
      retry = false,
      uncertain = false,
      error = "";
    try {
      const org = await this.db.findOne("organizations", { id: organizationId });
      const sender = await this.db.findOne("users", { id: job.userId });
      const checker = await this.db.findOne("users", { id: p.approver });
      ensure(
        org &&
          org.workspaceMode !== "SANDBOX" &&
          [sender, checker].every(
            (u) =>
              u &&
              org.memberIds.includes(u.id) &&
              ["founder", "ca"].includes(resolveEffectiveRole(u, org)),
          ),
        "Authorization changed",
      );
      ensure(
        hours(c) > 0 &&
          available(c) &&
          Date.now() - Date.parse(job.initiated) < 23 * 3600000 &&
          route(c)[p.channel] === p.destination,
        "Route or deadline changed",
      );
      const email = p.channel === "email";
      const token = email ? ENV.resendApiKey : process.env.CLAIM_TICKET_TOKEN;
      ensure(token, "Missing credentials");
      const zip = (await this.binary(p)).toString("base64");
      const subject =
        "[" + c.claimTicketId + "] " + c.platform + " · " + c.poNumber.replace(/[\r\n]/g, " ");
      const text = p.note + "\nClaim " + c.claimTicketId + " · INR " + (p.amount / 100).toFixed(2);
      const body = email
        ? {
            from: ENV.emailFrom,
            to: [p.destination],
            subject,
            text,
            attachments: [{ filename: "claim-v" + p.version + ".zip", content: zip }],
          }
        : {
            claimId: c.claimTicketId,
            caseId: id,
            organizationId,
            version: p.version,
            subject,
            text,
            amountPaisa: p.amount,
            packageBase64: zip,
            sha256: p.sha256,
          };
      uncertain = true;
      retry = true;
      const fetchOpts: RequestInit = {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + token,
          "Idempotency-Key": job.id,
        },
        body: JSON.stringify(body),
      };
      const response = email
        ? await fetch("https://api.resend.com/emails", fetchOpts)
        : await safeFetch(p.destination, fetchOpts);
      if (!response.ok) {
        retry = response.status >= 500 || response.status === 429 || response.status === 408;
        uncertain = retry || response.status === 409;
        error = "Provider HTTP " + response.status;
      } else {
        const data = (await response.json()) as { id?: unknown; ticketId?: unknown };
        const value = email ? data.id : data.ticketId;
        if (typeof value === "string" && value.trim() && value.length <= 256)
          receipt = value.trim();
        else error = "Missing provider receipt";
      }
    } catch {
      error = uncertain
        ? "Provider did not confirm submission"
        : "Check route, authorization, deadline or package integrity";
    }
    const latest = await this.get(organizationId, id),
      current = latest.workflow!,
      last = current.sends.at(-1)!;
    if (last.id !== job.id || last.attempts !== job.attempts || last.state !== "Sending")
      throw new ConflictException("Delivery attempt changed");
    const patch: Partial<Case> = {};
    if (receipt) {
      last.receipt = receipt;
      last.state = "Submitted";
      last.submittedAt = iso();
      last.next = new Date(Date.now() + 300000).toISOString();
      last.error = "";
      current.stage = "Submitted";
      remind(current);
      if (latest.status !== "PARTIAL_RECOVERED") patch.status = "DISPUTE_SUBMITTED";
      patch.submittedAt = latest.submittedAt || last.submittedAt;
      patch.submittedByUserId = job.userId;
      if (p.channel === "ticket") patch.portalTicketId = receipt;
    } else {
      last.error = error;
      if (retry && last.attempts < 4) {
        last.state = "Retry";
        last.next = new Date(Date.now() + [1, 5, 30][last.attempts - 1] * 60000).toISOString();
      } else {
        last.state = uncertain ? "Unconfirmed" : "Failed";
        current.stage = "Failed";
      }
    }
    log(current, "queue", last.state + " · " + (receipt || error));
    await saveCase(this.db, latest, { ...patch, workflow: current }, "queue", last.state);
    if (!receipt)
      throw new ServiceUnavailableException(
        error +
          (last.state === "Retry"
            ? ". Retry scheduled."
            : ". Check the provider before resubmission."),
      );
    return { ok: true, stage: current.stage, receipt };
  }
  async tick() {
    if (this.busy || !this.db.isReady()) return;
    this.busy = true;
    try {
      const rows = await this.db.findMany("reconciliations", {
        workflow: { $exists: true },
        inactive: { $ne: true },
      });
      const alertsPaused = await this.controls.isPaused("pauseOutboundAlerts");
      let deliveredInTick = 0;
      for (const c of rows) {
        const w = c.workflow!,
          job = w.sends.at(-1);
        try {
          if (w.stage === "Sending" && job && job.next <= iso()) {
            if (alertsPaused || deliveredInTick >= MAX_CLAIM_DELIVERIES_PER_TICK) continue;
            await this.deliver(c.organizationId, c.id);
            deliveredInTick += 1;
            continue;
          }
          if (
            job?.state === "Submitted" &&
            job.receipt &&
            w.packages.at(-1)?.channel === "email" &&
            job.next <= iso() &&
            ENV.resendApiKey &&
            Date.now() - Date.parse(job.submittedAt!) < 7 * 86400000
          ) {
            await this.poll(c);
            continue;
          }
          if (!available(c) || !w.nextReminder || w.nextReminder > iso()) continue;
          const day = w.days.find((d) => !w.reminded.includes(d))!;
          w.reminded.push(day);
          const owner = day >= 7 || w.reminded.length > 1 ? w.escalateTo : w.owner;
          w.taskOwner = owner;
          log(w, "scheduler", "D+" + day + " · follow up assigned to " + owner);
          remind(w);
          await saveCase(this.db, c, { workflow: w }, "scheduler", "Follow-up due");
        } catch (e) {
          if (!(e instanceof ConflictException || e instanceof ServiceUnavailableException))
            Logger.error("Claim queue item failed");
        }
      }
    } finally {
      this.busy = false;
    }
  }
  private async poll(c: Case) {
    const w = c.workflow!,
      s = w.sends.at(-1)!;
    s.next = new Date(Date.now() + 1800000).toISOString();
    let event = "";
    try {
      const response = await fetch(
        "https://api.resend.com/emails/" + encodeURIComponent(s.receipt!),
        {
          headers: { Authorization: "Bearer " + ENV.resendApiKey },
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        },
      );
      if (response.ok) {
        const data = (await response.json()) as { id?: string; last_event?: string };
        if (data.id === s.receipt) event = data.last_event || "";
      }
    } catch {
      /* retry on next poll */
    }
    if (["delivered", "opened", "clicked"].includes(event)) {
      s.state = "Delivered";
      s.deliveredAt = iso();
      s.error = "";
    } else if (["bounced", "failed", "suppressed"].includes(event)) {
      s.state = event === "bounced" ? "Bounced" : "Failed";
      s.error = event;
      if (["Submitted", "Acknowledged"].includes(w.stage)) w.stage = "Failed";
      remind(w);
    } else {
      await this.db.updateOne(
        "reconciliations",
        { id: c.id, organizationId: c.organizationId, revision: c.revision },
        { workflow: w },
      );
      return;
    }
    log(w, "resend", s.state + " · v" + s.version);
    await saveCase(this.db, c, { workflow: w }, "resend", s.state);
  }
  async receive(body: unknown, timestamp: string, signature: string) {
    const secret = process.env.CLAIM_EVENT_SECRET;
    if (
      !secret ||
      secret.length < 32 ||
      !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      !/^[a-f0-9]{64}$/.test(signature)
    )
      throw new UnauthorizedException();
    const expected = createHmac("sha256", secret)
      .update(timestamp + "." + JSON.stringify(body))
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
      throw new UnauthorizedException();
    const result = events.safeParse(body);
    ensure(result.success, "Invalid event");
    const e = result.data;
    return this.db.runTransaction(async () => {
      await this.db.lockFinance(e.organizationId);
      const c = await this.get(e.organizationId, e.caseId),
        w = c.workflow;
      const send = w?.sends.find((s) => s.receipt === e.receipt);
      ensure(w && send, "Unknown provider receipt");
      if (w.timeline.some((t) => t.eventId === e.eventId)) return { ok: true, duplicate: true };
      const live = w.sends.at(-1) === send && ["Submitted", "Acknowledged"].includes(w.stage);
      if (e.type === "delivered" && send.state === "Submitted") {
        send.state = "Delivered";
        send.deliveredAt ||= iso();
      }
      if (e.type === "bounce") {
        send.state = "Bounced";
        if (live) w.stage = "Failed";
      }
      if (live) {
        if (e.type === "accept") {
          w.stage = "Accepted";
          w.acceptedAt = iso();
        }
        if (e.type === "reject") w.stage = "Rejected";
        if (e.type === "acknowledge") w.stage = "Acknowledged";
      }
      remind(w);
      log(w, "gateway", e.type + " · v" + send.version + " · " + e.message, e.eventId);
      await saveCase(this.db, c, { workflow: w }, "gateway", e.type);
      return { ok: true };
    });
  }
}

import { drawPulseShelfLogo } from "../../common/brand/logo";
import { hours, open } from "../../common/finance";
import { Injectable } from "@nestjs/common";
import JSZip from "jszip";
import PDFDocument from "pdfkit";
import { sha256Hex } from "../../common/utils/crypto.util";
import type {
  ImportBatch,
  Organization,
  RateCard,
  ReconciliationItem,
} from "../../database/database.types";

function inr(n: number): string {
  return `Rs. ${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(n)}`;
}

@Injectable()
export class EvidenceService {
  buildCsvBuffer(item: ReconciliationItem): Buffer {
    const rows = [
      ["PulseShelf Dispute Evidence Packet", "CA-Grade Audit Export"],
      ["PO Number", item.poNumber],
      ["Platform", item.platform],
      ["Supply Model", item.model],
      ["Internal SKU", item.internalSku],
      ["SKU Title", item.sku],
      ["Debit Note Ref", item.debitNoteNumber ?? "N/A"],
      ["Exception Type", item.issueType],
      ["PO Qty", String(item.poQty)],
      ["Invoiced Qty", String(item.invoicedQty)],
      ["GRN Accepted Qty", String(item.grnAcceptedQty)],
      ["Expected Payout (INR)", String(item.expectedPayoutInr)],
      ["Actual Payout (INR)", String(item.actualPayoutInr)],
      ["Recoverable Claim (INR)", String(open(item))],
      ["Dispute Window Remaining (Hours)", String(hours(item))],
      ["Archive Batch ID", item.batchId],
      ["Source Row Number", String(item.sourceRowNumber)],
      ["Parser Version", item.parserVersion],
      ["Claim Status", item.status],
      ["Claim ID", item.id],
      ["Exported At (UTC)", new Date().toISOString()],
      ["Dispute Deadline (UTC)", item.slaExpiresAt ?? new Date(Date.parse(item.createdAt) + item.deadlineHours * 3600000).toISOString()],
    ];
    const csv = rows
      .map((r) => r.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","))
      .join("\n");
    return Buffer.from(csv, "utf8");
  }

  async buildCoverPdfBuffer(params: {
    item: ReconciliationItem;
    org: Organization | null;
    batch: ImportBatch | null;
    rateCard: RateCard | null;
  }): Promise<Buffer> {
    const { item, org, batch, rateCard } = params;

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: "A4", margin: 48 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      // Header Banner
      doc.rect(0, 0, doc.page.width, 92).fill("#0d1522");
      drawPulseShelfLogo(doc, 48, 20, 88);
      doc
        .fillColor("#4ef0b0")
        .fontSize(10)
        .font("Helvetica-Bold")
        .text("COMMERCIAL DISPUTE DOSSIER", 146, 28);
      doc
        .fillColor("#ffffff")
        .fontSize(18)
        .font("Helvetica-Bold")
        .text(`Claim Reference: ${item.poNumber}`, 48, 46);
      doc
        .fillColor("#9aa7b8")
        .fontSize(9)
        .font("Helvetica")
        .text(`Generated ${new Date().toISOString()} · Status: ${item.status}`, 48, 70);

      doc.moveDown(3);
      doc.fillColor("#111827");

      // Section 1: Parties & Claim Summary
      doc.font("Helvetica-Bold").fontSize(12).text("1. Commercial Claim Summary", 48, 114);
      doc.moveTo(48, 131).lineTo(547, 131).strokeColor("#e5e7eb").stroke();

      const kv = [
        [
          "Claimant Organization",
          `${org?.name ?? "PulseShelf Brand"}${org?.gstin ? ` (GSTIN: ${org.gstin})` : ""}`,
        ],
        ["Counterparty Platform", `${item.platform} (${item.model} Supply Track)`],
        ["PO / Reference Number", item.poNumber],
        ["Debit / Credit Note Ref", item.debitNoteNumber ?? "N/A"],
        ["SKU Code & Description", `${item.internalSku} — ${item.sku}`],
        ["Discrepancy Classified", item.issueType],
        ["Recoverable Claim Value", inr(open(item))],
        ["SLA Dispute Window Left", `${hours(item)} hours remaining`],
      ];

      let y = 144;
      for (const [k, v] of kv) {
        doc
          .font("Helvetica-Bold")
          .fontSize(9.5)
          .fillColor("#4b5563")
          .text(k, 48, y, { width: 170 });
        doc.font("Helvetica").fontSize(9.5).fillColor("#111827").text(v, 224, y, { width: 320 });
        y += 20;
      }

      // Section 2: Quantitative 3-Way Match Breakdown
      y += 10;
      doc
        .font("Helvetica-Bold")
        .fontSize(12)
        .fillColor("#111827")
        .text("2. 3-Way Quantitative & Financial Reconciliation", 48, y);
      y += 17;
      doc.moveTo(48, y).lineTo(547, y).strokeColor("#e5e7eb").stroke();
      y += 12;

      const quantRows = [
        ["PO Ordered Quantity", `${item.poQty} units`],
        ["Brand Invoiced Quantity", `${item.invoicedQty} units`],
        ["Dark-Store GRN Accepted Qty", `${item.grnAcceptedQty} units`],
        ...(item.model === "SOR"
          ? [
              ["SOR Reported Units Sold", `${item.soldUnits ?? 0} units`],
              ["SOR Reported Closing Stock", `${item.closingStock ?? 0} units`],
            ]
          : []),
        ["Expected Net Payout", inr(item.expectedPayoutInr)],
        ["Actual Remittance / Net Paid", inr(item.actualPayoutInr)],
        ["Net Shortfall / Claimable Variance", inr(open(item))],
      ];

      for (const [k, v] of quantRows) {
        doc
          .font("Helvetica-Bold")
          .fontSize(9.5)
          .fillColor("#4b5563")
          .text(k, 48, y, { width: 220 });
        doc.font("Helvetica").fontSize(9.5).fillColor("#111827").text(v, 274, y, { width: 270 });
        y += 19;
      }

      // Section 3: Rate Card & Chain of Custody
      y += 10;
      doc
        .font("Helvetica-Bold")
        .fontSize(12)
        .fillColor("#111827")
        .text("3. Contracted Rate Card & Cryptographic Chain of Custody", 48, y);
      y += 17;
      doc.moveTo(48, y).lineTo(547, y).strokeColor("#e5e7eb").stroke();
      y += 12;

      const auditRows = [
        [
          "Contracted Rate Card",
          rateCard
            ? `${rateCard.commissionPct}% commission · ${rateCard.creditDays}d credit · ${rateCard.disputeWindowDays}d dispute SLA`
            : "Standard portal baseline (no custom Rate Card override)",
        ],
        ["Parser Version & Source Row", `${item.parserVersion} (Row #${item.sourceRowNumber})`],
        ["Raw Vault Batch ID", item.batchId],
        [
          "Archived Source File",
          batch
            ? `${batch.fileName} (${batch.storageDriver})`
            : "Sandbox / Synthetic Ledger Record",
        ],
        ["Source File SHA-256", batch?.sha256 ?? "N/A (Sandbox demonstration dataset)"],
      ];

      for (const [k, v] of auditRows) {
        doc
          .font("Helvetica-Bold")
          .fontSize(9.5)
          .fillColor("#4b5563")
          .text(k, 48, y, { width: 180 });
        doc.font("Helvetica").fontSize(9).fillColor("#111827").text(v, 234, y, { width: 310 });
        y += 20;
      }

      doc
        .fontSize(8)
        .fillColor("#6b7280")
        .text(
          "This automated dispute dossier was compiled by PulseShelf Financial Reconciliation Engine. Attach alongside portal ticket or KAM escalation.",
          48,
          755,
          { width: 499 },
        );

      doc.end();
    });
  }

  async buildEvidenceZipBuffer(params: {
    item: ReconciliationItem;
    org: Organization | null;
    batch: ImportBatch | null;
    rawFileBuffer: Buffer | null;
    rateCard: RateCard | null;
    extraFiles?: Array<{ name: string; buffer: Buffer; kind: string; label: string }>;
    videoLinks?: Array<{ label: string; url: string; uploadedAt: string }>;
  }): Promise<Buffer> {
    const csvBuf = this.buildCsvBuffer(params.item);
    const pdfBuf = await this.buildCoverPdfBuffer(params);

    const pdfName = `01_Claim_Cover_Sheet_${params.item.poNumber}.pdf`;
    const csvName = `02_Line_Item_Reconciliation_${params.item.poNumber}.csv`;
    const srcName = params.batch
      ? `03_Source_Archive_${params.batch.fileName}`
      : `03_Source_Archive_Notice.txt`;
    const srcBuf =
      params.rawFileBuffer ??
      Buffer.from(
        `No binary vault attachment on disk for batch ${params.item.batchId} (${params.batch ? "file unavailable" : "sandbox/cross-batch record"}).\n`,
        "utf8",
      );

    const extraFiles = params.extraFiles ?? [];
    const videoLinks = params.videoLinks ?? [];

    const manifestLines = [
      "PulseShelf Evidence Pack — SHA-256 Chain of Custody",
      `Generated At: ${new Date().toISOString()}`,
      `Organization: ${params.org?.name ?? params.item.organizationId}`,
      `PO Number: ${params.item.poNumber}`,
      `Claim Amount: INR ${open(params.item)}`,
      "",
      `${pdfName}: sha256=${sha256Hex(pdfBuf)}`,
      `${csvName}: sha256=${sha256Hex(csvBuf)}`,
      `${srcName}: sha256=${sha256Hex(srcBuf)}`,
    ];

    const zip = new JSZip();
    zip.file(pdfName, pdfBuf);
    zip.file(csvName, csvBuf);
    zip.file(srcName, srcBuf);

    for (let i = 0; i < extraFiles.length; i++) {
      const f = extraFiles[i];
      const safeZipPath = `proof_attachments/${String(i + 1).padStart(2, "0")}_${f.kind}_${f.name}`;
      zip.file(safeZipPath, f.buffer);
      manifestLines.push(`${safeZipPath} (${f.label}): sha256=${sha256Hex(f.buffer)}`);
    }

    if (videoLinks.length > 0) {
      const videoDoc = [
        "PulseShelf Warehouse Packing Video & Dispatch Proof Links",
        `PO Number: ${params.item.poNumber}`,
        "",
        ...videoLinks.map(
          (v, idx) => `${idx + 1}. [${v.label}] ${v.url} (Logged: ${v.uploadedAt})`,
        ),
        "",
      ].join("\n");
      const videoBuf = Buffer.from(videoDoc, "utf8");
      zip.file("05_Packing_Video_Proof_Links.txt", videoBuf);
      manifestLines.push(`05_Packing_Video_Proof_Links.txt: sha256=${sha256Hex(videoBuf)}`);
    }

    zip.file("04_SHA256_Chain_Of_Custody.txt", Buffer.from(manifestLines.join("\n"), "utf8"));

    return zip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
      compressionOptions: { level: 9 },
    });
  }
}

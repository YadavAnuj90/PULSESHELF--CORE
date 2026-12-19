import PDFDocument from "pdfkit";
import { sha256Hex } from "../../common/utils/crypto.util";
import type {
  InvoiceTaxSnapshot,
  Organization,
  SubscriptionInvoice,
} from "../../database/database.types";
import { PLAN_CATALOG } from "./catalog";
import { credits } from "./management";
import { paise } from "./policy";

const IST_OFFSET_MS = 19800000;

export function indianFinancialYearShort(isoOrDate?: string | Date): string {
  const ms =
    isoOrDate instanceof Date
      ? isoOrDate.getTime()
      : isoOrDate
        ? Date.parse(isoOrDate)
        : Date.now();
  const ist = new Date((Number.isFinite(ms) ? ms : Date.now()) + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth(); // 0-11 (3 = April)
  const startYear = month >= 3 ? year : year - 1;
  return `${String(startYear % 100).padStart(2, "0")}-${String((startYear + 1) % 100).padStart(2, "0")}`;
}

export function indianFinancialYearLabel(isoOrDate?: string | Date): string {
  const short = indianFinancialYearShort(isoOrDate);
  const startYy = Number(short.slice(0, 2));
  const fullStart = 2000 + startYy;
  return `${fullStart}-${short.slice(3, 5)}`;
}

export function formatSequentialInvoiceNumber(fyShort: string, seq: number): string {
  return `PS/${fyShort}/${String(seq).padStart(5, "0")}`;
}

export function formatSequentialCreditNoteNumber(fyShort: string, seq: number): string {
  return `CN/${fyShort}/${String(seq).padStart(5, "0")}`;
}

export function safeInvoiceFileToken(invoiceNumber: string): string {
  return invoiceNumber.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "invoice";
}

export function buildImmutableTaxSnapshot(params: {
  inv: SubscriptionInvoice;
  org: Organization | null;
  supplier: string;
  registration: string;
  supplierAddress?: string;
  capturedAt: string;
}): InvoiceTaxSnapshot {
  const { inv, org, supplier, registration, supplierAddress, capturedAt } = params;
  const buyerGstin = inv.terms?.gstin ?? (inv.gstin || org?.gstin || undefined);
  const buyerStateCode = (
    inv.terms?.state ||
    org?.billingProfile?.state ||
    (buyerGstin ? buyerGstin.slice(0, 2) : "") ||
    ""
  ).slice(0, 2);
  const supplierStateCode = (registration?.slice(0, 2) || "27").slice(0, 2);
  const isInterState = Boolean(buyerStateCode && buyerStateCode !== supplierStateCode);

  const taxablePaisa = paise(inv.baseAmountInr);
  const totalGstPaisa = paise(inv.gstAmountInr);
  const totalPaisa = paise(inv.totalAmountInr);
  const cgstPaisa = isInterState ? 0 : Math.floor(totalGstPaisa / 2);
  const sgstPaisa = isInterState ? 0 : totalGstPaisa - cgstPaisa;
  const igstPaisa = isInterState ? totalGstPaisa : 0;

  const core = {
    capturedAt,
    supplierName: supplier || "PulseShelf Technologies",
    supplierGstin: registration || "",
    supplierAddress: supplierAddress || undefined,
    supplierStateCode,
    buyerLegalName: inv.terms?.buyer ?? org?.name ?? "Customer Workspace",
    buyerGstin: buyerGstin || undefined,
    buyerAddress: inv.terms?.address ?? org?.billingProfile?.address ?? undefined,
    buyerStateCode: buyerStateCode || supplierStateCode,
    buyerEmail: org?.billingProfile?.email ?? undefined,
    sacCode: "998314" as const,
    gstRatePct: 18 as const,
    isInterState,
    taxablePaisa,
    cgstPaisa,
    sgstPaisa,
    igstPaisa,
    totalPaisa,
  };

  return {
    ...core,
    snapshotHash: sha256Hex(JSON.stringify([inv.invoiceNumber, core])),
  };
}

export const INDIA_STATE_NAMES: Record<string, string> = {
  "01": "Jammu & Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Odisha",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "26": "Dadra & Nagar Haveli and Daman & Diu",
  "27": "Maharashtra",
  "28": "Andhra Pradesh",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman & Nicobar Islands",
  "36": "Telangana",
  "37": "Andhra Pradesh (New)",
  "38": "Ladakh",
};

const ONES = [
  "",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
];
const TENS = [
  "",
  "",
  "Twenty",
  "Thirty",
  "Forty",
  "Fifty",
  "Sixty",
  "Seventy",
  "Eighty",
  "Ninety",
];

function twoDigitsToWords(n: number): string {
  if (n < 20) return ONES[n];
  const t = Math.floor(n / 10);
  const o = n % 10;
  return o === 0 ? TENS[t] : `${TENS[t]}-${ONES[o]}`;
}

function intToIndianWords(num: number): string {
  if (num <= 0) return "";
  const parts: string[] = [];
  const crore = Math.floor(num / 10_000_000);
  let rem = num % 10_000_000;
  const lakh = Math.floor(rem / 100_000);
  rem %= 100_000;
  const thousand = Math.floor(rem / 1000);
  rem %= 1000;
  const hundred = Math.floor(rem / 100);
  rem %= 100;

  if (crore > 0) parts.push(`${intToIndianWords(crore)} Crore`);
  if (lakh > 0) parts.push(`${twoDigitsToWords(lakh)} Lakh`);
  if (thousand > 0) parts.push(`${twoDigitsToWords(thousand)} Thousand`);
  if (hundred > 0) parts.push(`${ONES[hundred]} Hundred`);
  if (rem > 0) parts.push(twoDigitsToWords(rem));

  return parts.join(" ");
}

export function inrAmountInWords(amountInr: number): string {
  const safe = Math.max(0, Math.round(amountInr * 100));
  const rupees = Math.floor(safe / 100);
  const paisePart = safe % 100;
  if (rupees === 0 && paisePart === 0) return "Rupees Zero Only";
  const rupeeText = rupees > 0 ? intToIndianWords(rupees) : "Zero";
  if (paisePart === 0) {
    return `Rupees ${rupeeText} Only`;
  }
  return `Rupees ${rupeeText} and ${twoDigitsToWords(paisePart)} Paise Only`;
}

function formatInrPlain(n: number): string {
  return `Rs. ${new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n)}`;
}

function formatIst(iso: string): string {
  return (
    new Date(iso).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }) + " IST"
  );
}

function formatStateLabel(code?: string): string {
  if (!code) return "Not specified";
  const clean = code.slice(0, 2);
  const name = INDIA_STATE_NAMES[clean];
  return name ? `${clean} - ${name}` : clean;
}

export interface InvoicePdfParams {
  inv: SubscriptionInvoice;
  org: Organization | null;
  supplier: string;
  registration: string;
  supplierAddress?: string;
}

function formatShortDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function drawHeaderGrid(doc: PDFKit.PDFDocument, pageW: number, height: number, accentHex: string) {
  doc.save();
  doc.strokeColor(accentHex).strokeOpacity(0.1).lineWidth(0.6);
  for (let gx = pageW - 210; gx < pageW + 20; gx += 22) {
    doc.moveTo(gx, 4).lineTo(gx, height).stroke();
  }
  for (let gy = 20; gy < height; gy += 22) {
    doc.moveTo(pageW - 220, gy).lineTo(pageW, gy).stroke();
  }
  doc.restore();
}

function drawPulseShelfMark(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  accentHex = "#10B981",
) {
  // Vector rounded emblem with crisp pulse waveform
  doc.save();
  doc.roundedRect(x, y, 30, 30, 7).fill(accentHex);
  doc.roundedRect(x + 2, y + 2, 26, 26, 5).strokeColor("#FFFFFF").strokeOpacity(0.28).lineWidth(0.8).stroke();
  doc
    .strokeColor("#FFFFFF")
    .strokeOpacity(1)
    .lineWidth(2.1)
    .lineCap("round")
    .lineJoin("round")
    .moveTo(x + 6, y + 15.5)
    .lineTo(x + 10.5, y + 15.5)
    .lineTo(x + 13, y + 9.5)
    .lineTo(x + 16.5, y + 21)
    .lineTo(x + 19.5, y + 13)
    .lineTo(x + 21.5, y + 15.5)
    .lineTo(x + 24, y + 15.5)
    .stroke();
  doc.restore();

  doc
    .fillColor("#FFFFFF")
    .font("Helvetica-Bold")
    .fontSize(14.5)
    .text("PULSESHELF", x + 39, y + 2, { lineBreak: false });
  doc
    .fillColor("#94A3B8")
    .font("Helvetica")
    .fontSize(6.5)
    .text("QUICK-COMMERCE FINANCIAL OS", x + 39, y + 19, {
      characterSpacing: 0.9,
      lineBreak: false,
    });
}

function drawTestWatermark(doc: PDFKit.PDFDocument, pageW: number, pageH: number) {
  doc.save();
  doc.rotate(-30, { origin: [pageW / 2, pageH / 2] });
  doc
    .fillColor("#94A3B8")
    .fillOpacity(0.055)
    .font("Helvetica-Bold")
    .fontSize(52)
    .text("SANDBOX · TEST", pageW / 2 - 220, pageH / 2 - 26, {
      width: 440,
      align: "center",
      lineBreak: false,
    });
  doc.restore();
}

function drawVerificationSeal(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  opts: {
    badge: string;
    supplierName: string;
    note: string;
    hash?: string;
    accentHex: string;
    tintHex: string;
  },
) {
  doc.roundedRect(x, y, w, h, 6).fillAndStroke(opts.tintHex, "#CBD5E1");

  // Vector shield-check icon
  const sx = x + 12;
  const sy = y + 11;
  doc.save();
  doc
    .moveTo(sx + 8, sy)
    .lineTo(sx + 15.5, sy + 2.5)
    .lineTo(sx + 15.5, sy + 8.5)
    .quadraticCurveTo(sx + 15.5, sy + 14.5, sx + 8, sy + 18)
    .quadraticCurveTo(sx + 0.5, sy + 14.5, sx + 0.5, sy + 8.5)
    .lineTo(sx + 0.5, sy + 2.5)
    .closePath()
    .fill(opts.accentHex);
  doc
    .strokeColor("#FFFFFF")
    .lineWidth(1.6)
    .lineCap("round")
    .lineJoin("round")
    .moveTo(sx + 4.5, sy + 9)
    .lineTo(sx + 7, sy + 11.8)
    .lineTo(sx + 11.8, sy + 6.5)
    .stroke();
  doc.restore();

  doc
    .fillColor("#0F172A")
    .font("Helvetica-Bold")
    .fontSize(7)
    .text(opts.badge, sx + 22, y + 12, { width: w - 42, lineBreak: false });
  doc
    .fillColor("#334155")
    .font("Helvetica-Bold")
    .fontSize(7.5)
    .text(`For ${opts.supplierName}`, sx + 22, y + 23, {
      width: w - 42,
      ellipsis: true,
      lineBreak: false,
    });

  doc
    .strokeColor("#E2E8F0")
    .lineWidth(0.5)
    .moveTo(x + 12, y + 40)
    .lineTo(x + w - 12, y + 40)
    .stroke();

  doc
    .fillColor("#475569")
    .font("Helvetica")
    .fontSize(6.8)
    .text(opts.note, x + 12, y + 47, { width: w - 24 });

  if (opts.hash) {
    doc
      .fillColor("#64748B")
      .font("Helvetica-Bold")
      .fontSize(6)
      .text("SNAPSHOT SHA-256", x + 12, y + h - 24, { lineBreak: false });
    doc
      .fillColor("#0F172A")
      .font("Courier")
      .fontSize(6.2)
      .text(`${opts.hash.slice(0, 28)}…`, x + 12, y + h - 14, {
        width: w - 24,
        lineBreak: false,
      });
  }
}

function drawPageFooter(
  doc: PDFKit.PDFDocument,
  pageW: number,
  contentX: number,
  contentW: number,
  leftText: string,
  centerText: string,
) {
  doc
    .strokeColor("#E2E8F0")
    .lineWidth(0.6)
    .moveTo(contentX, 782)
    .lineTo(contentX + contentW, 782)
    .stroke();
  doc.fillColor("#64748B").font("Helvetica").fontSize(7);
  doc.text(leftText, contentX, 790, { width: contentW * 0.36, lineBreak: false });
  doc.text(centerText, contentX + contentW * 0.32, 790, {
    width: contentW * 0.42,
    align: "center",
    lineBreak: false,
  });
  doc
    .fillColor("#334155")
    .font("Helvetica-Bold")
    .text("Page 1 of 1", contentX + contentW - 65, 790, {
      width: 65,
      align: "right",
      lineBreak: false,
    });
  void pageW;
}

export async function renderTaxInvoicePdf(params: InvoicePdfParams): Promise<Buffer> {
  const { inv, org, supplier, registration, supplierAddress } = params;
  const snap = inv.taxSnapshot;
  const displaySupplier = snap?.supplierName ?? (supplier || "PulseShelf Technologies");
  const displayReg = snap?.supplierGstin ?? registration;
  const displaySupplierAddress = snap?.supplierAddress ?? supplierAddress;
  const buyerName = snap?.buyerLegalName ?? inv.terms?.buyer ?? org?.name ?? "Customer Workspace";
  const buyerGstin = snap?.buyerGstin ?? inv.terms?.gstin ?? (inv.gstin || org?.gstin || "");
  const buyerAddress = snap?.buyerAddress ?? inv.terms?.address ?? org?.billingProfile?.address;
  const buyerEmail = snap?.buyerEmail ?? org?.billingProfile?.email;
  const buyerStateCode = (
    snap?.buyerStateCode ||
    inv.terms?.state ||
    buyerGstin.slice(0, 2) ||
    ""
  ).slice(0, 2);
  const supplierStateCode = (snap?.supplierStateCode || displayReg?.slice(0, 2) || "27").slice(
    0,
    2,
  );
  const isInterState =
    snap?.isInterState ?? Boolean(buyerStateCode && buyerStateCode !== supplierStateCode);

  const totalGstPaisa = paise(inv.gstAmountInr);
  const cgstPaisa = snap?.cgstPaisa ?? (isInterState ? 0 : Math.floor(totalGstPaisa / 2));
  const sgstPaisa = snap?.sgstPaisa ?? (isInterState ? 0 : totalGstPaisa - cgstPaisa);
  const igstPaisa = snap?.igstPaisa ?? (isInterState ? totalGstPaisa : 0);

  const listInr = inv.terms ? inv.terms.list / 100 : inv.baseAmountInr;
  const creditInr = inv.terms ? inv.terms.credit / 100 : 0;
  const discountInr = inv.terms ? inv.terms.discount / 100 : 0;
  const processedRefunds = credits(inv);
  const creditedTotalInr = processedRefunds.reduce((sum, r) => sum + r.amount, 0) / 100;
  const isTestPayment = inv.liveCapture === false;
  const creditNoteLabel = inv.creditNoteNumber || `CN-${inv.invoiceNumber}`;
  const fyShort = indianFinancialYearShort(inv.paidAt ?? inv.issuedAt);
  const supplyClass = `${buyerGstin ? "B2B" : "B2C"} · ${isInterState ? "Inter-State (IGST)" : "Intra-State (CGST+SGST)"}`;

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 24, autoFirstPage: true });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const contentX = 36;
    const contentW = pageW - 72;

    // Header band (4pt Emerald rule + Obsidian canvas + architectural grid)
    doc.rect(0, 0, pageW, 4).fill("#10B981");
    doc.rect(0, 4, pageW, 102).fill("#0B1220");
    drawHeaderGrid(doc, pageW, 106, "#10B981");

    // Subtle test watermark behind page body when sandbox/test
    if (isTestPayment) {
      drawTestWatermark(doc, pageW, pageH);
    }

    drawPulseShelfMark(doc, contentX, 24, "#10B981");
    doc
      .roundedRect(contentX, 68, 178, 17, 3)
      .fillAndStroke("#112233", "#1E3A34");
    doc
      .fillColor("#34D399")
      .font("Helvetica-Bold")
      .fontSize(6.6)
      .text("TAX INVOICE  ·  RULE 46 CGST  ·  SAC 998314", contentX + 7, 73.5, {
        lineBreak: false,
      });

    // Header right block
    const badgeFill =
      inv.status === "REFUNDED"
        ? "#B45309"
        : isTestPayment
          ? "#D97706"
          : "#059669";
    const badgeText = isTestPayment ? `${inv.status} · TEST` : inv.status;
    doc.roundedRect(pageW - 148, 22, 112, 20, 4).fill(badgeFill);
    doc
      .fillColor("#FFFFFF")
      .font("Helvetica-Bold")
      .fontSize(7.8)
      .text(badgeText, pageW - 148, 28.5, { width: 112, align: "center", lineBreak: false });

    doc
      .fillColor("#FFFFFF")
      .font("Helvetica-Bold")
      .fontSize(15.5)
      .text(inv.invoiceNumber, pageW - 260, 49, {
        width: 224,
        align: "right",
        lineBreak: false,
      });
    doc
      .fillColor("#94A3B8")
      .font("Helvetica")
      .fontSize(7.2)
      .text(`FY ${fyShort}  ·  INR  ·  Reverse Charge: No`, pageW - 260, 71, {
        width: 224,
        align: "right",
        lineBreak: false,
      });

    let y = 118;

    // Optional Sandbox warning strip
    if (isTestPayment) {
      doc.roundedRect(contentX, y, contentW, 20, 4).fillAndStroke("#FFFBEB", "#F59E0B");
      doc
        .fillColor("#92400E")
        .font("Helvetica-Bold")
        .fontSize(7.2)
        .text(
          "SANDBOX / TEST PAYMENT RECORD  —  Generated in development mode. Not valid for GST Input Tax Credit (ITC) claims.",
          contentX + 8,
          y + 6.5,
          { width: contentW - 16, align: "center", lineBreak: false },
        );
      y += 30;
    }

    // 4-Cell Executive KPI Strip
    const kpiH = 44;
    doc.roundedRect(contentX, y, contentW, kpiH, 6).fillAndStroke("#FFFFFF", "#E2E8F0");
    const cellW = contentW / 4;
    doc
      .save()
      .roundedRect(contentX + cellW * 3, y, cellW, kpiH, 6)
      .clip();
    doc.rect(contentX + cellW * 3, y, cellW, kpiH).fill("#ECFDF5");
    doc.restore();
    // Square inner left edge of emerald cell
    doc.rect(contentX + cellW * 3, y + 0.5, 8, kpiH - 1).fill("#ECFDF5");
    doc.strokeColor("#E2E8F0").lineWidth(0.6);
    for (let i = 1; i <= 3; i += 1) {
      doc.moveTo(contentX + cellW * i, y + 8).lineTo(contentX + cellW * i, y + kpiH - 8).stroke();
    }

    const periodText = inv.terms
      ? `${formatShortDate(inv.terms.start)} - ${formatShortDate(inv.terms.end)}`
      : `${inv.billingCycle.toUpperCase()} TERM`;

    const kpis = [
      { label: "INVOICE NUMBER", val: inv.invoiceNumber, mono: true, color: "#0F172A" },
      { label: inv.paidAt ? "PAID DATE (IST)" : "ISSUED DATE (IST)", val: formatShortDate(inv.paidAt ?? inv.issuedAt), mono: false, color: "#0F172A" },
      { label: "SERVICE PERIOD", val: periodText, mono: false, color: "#334155" },
      { label: "TOTAL PAID (INCL. GST)", val: formatInrPlain(inv.totalAmountInr), mono: true, color: "#065F46" },
    ];
    kpis.forEach((k, idx) => {
      const cx = contentX + cellW * idx + 10;
      doc
        .fillColor(idx === 3 ? "#047857" : "#64748B")
        .font("Helvetica-Bold")
        .fontSize(6.2)
        .text(k.label, cx, y + 9, { width: cellW - 20, lineBreak: false });
      doc
        .fillColor(k.color)
        .font(k.mono ? "Courier-Bold" : "Helvetica-Bold")
        .fontSize(idx === 3 ? 10.5 : 8.5)
        .text(k.val, cx, y + 22, { width: cellW - 18, lineBreak: false });
    });

    y += kpiH + 14;

    // 2-Column Supplier & Recipient Cards
    const colGap = 14;
    const colW = (contentW - colGap) / 2;
    const boxH = 104;

    // Left Card: Supplier
    doc.roundedRect(contentX, y, colW, boxH, 6).fillAndStroke("#F8FAFC", "#E2E8F0");
    doc.rect(contentX + 0.5, y + 0.5, colW - 1, 3).fill("#10B981");
    doc
      .fillColor("#64748B")
      .font("Helvetica-Bold")
      .fontSize(6.8)
      .text("SUPPLIER (FROM)", contentX + 12, y + 11, { lineBreak: false });
    doc
      .fillColor("#0F172A")
      .font("Helvetica-Bold")
      .fontSize(10.5)
      .text(displaySupplier, contentX + 12, y + 24, { width: colW - 24, ellipsis: true, lineBreak: false });
    doc.fillColor("#334155").font("Helvetica").fontSize(7.8);
    doc.text("GSTIN: ", contentX + 12, y + 42, { continued: true }).font("Courier-Bold").text(displayReg || "Not configured");
    doc.font("Helvetica").text(`State: ${formatStateLabel(supplierStateCode)}`, contentX + 12, y + 55);
    doc.text("SAC Code: 998314 (Cloud SaaS / IT Services)", contentX + 12, y + 68);
    if (displaySupplierAddress) {
      doc.fillColor("#64748B").fontSize(7.1).text(displaySupplierAddress, contentX + 12, y + 81, {
        width: colW - 24,
        ellipsis: true,
        height: 18,
      });
    } else {
      doc.fillColor("#64748B").fontSize(7.1).text("PulseShelf Finance Desk · India", contentX + 12, y + 81);
    }

    // Right Card: Recipient
    const rightX = contentX + colW + colGap;
    doc.roundedRect(rightX, y, colW, boxH, 6).fillAndStroke("#F8FAFC", "#E2E8F0");
    doc.rect(rightX + 0.5, y + 0.5, colW - 1, 3).fill("#334155");
    doc
      .fillColor("#64748B")
      .font("Helvetica-Bold")
      .fontSize(6.8)
      .text("BILLED TO (RECIPIENT)", rightX + 12, y + 11, { lineBreak: false });
    doc
      .fillColor("#0F172A")
      .font("Helvetica-Bold")
      .fontSize(10.5)
      .text(buyerName, rightX + 12, y + 24, { width: colW - 24, ellipsis: true, lineBreak: false });
    doc.fillColor("#334155").font("Helvetica").fontSize(7.8);
    doc.text("GSTIN: ", rightX + 12, y + 42, { continued: true }).font("Courier-Bold").text(buyerGstin || "Unregistered / B2C");
    doc.font("Helvetica").text(`Place of Supply: ${formatStateLabel(buyerStateCode || supplierStateCode)}`, rightX + 12, y + 55);
    doc.fillColor("#047857").font("Helvetica-Bold").fontSize(7.2).text(`Supply: ${supplyClass}`, rightX + 12, y + 68);
    if (buyerAddress) {
      doc.fillColor("#64748B").font("Helvetica").fontSize(7.1).text(buyerAddress, rightX + 12, y + 81, {
        width: colW - 24,
        ellipsis: true,
        height: 18,
      });
    } else if (buyerEmail) {
      doc.fillColor("#64748B").font("Helvetica").fontSize(7.1).text(`Email: ${buyerEmail}`, rightX + 12, y + 81, {
        width: colW - 24,
        ellipsis: true,
        lineBreak: false,
      });
    }

    y += boxH + 16;

    // Itemized Line-Item Table
    doc.roundedRect(contentX, y, contentW, 24, 3).fill("#0F172A");
    doc.fillColor("#F8FAFC").font("Helvetica-Bold").fontSize(7.2);
    doc.text("#", contentX + 10, y + 8.5, { width: 20, lineBreak: false });
    doc.text("DESCRIPTION", contentX + 34, y + 8.5, { width: 245, lineBreak: false });
    doc.text("SAC", contentX + 286, y + 8.5, { width: 52, align: "center", lineBreak: false });
    doc.text("CYCLE / QTY", contentX + 346, y + 8.5, { width: 70, align: "center", lineBreak: false });
    doc.text("AMOUNT (INR)", contentX + 422, y + 8.5, { width: contentW - 432, align: "right", lineBreak: false });
    y += 24;

    const drawLineItem = (
      num: string,
      title: string,
      subtitle: string,
      sac: string,
      cycleText: string,
      amount: string,
      opts?: { bg?: string; color?: string },
    ) => {
      const h = 38;
      if (opts?.bg) {
        doc.rect(contentX, y, contentW, h).fill(opts.bg);
      }
      doc.strokeColor("#E2E8F0").lineWidth(0.5).moveTo(contentX, y + h).lineTo(contentX + contentW, y + h).stroke();
      doc.fillColor("#64748B").font("Courier-Bold").fontSize(8).text(num, contentX + 10, y + 11, { width: 20, lineBreak: false });
      doc.fillColor(opts?.color ?? "#0F172A").font("Helvetica-Bold").fontSize(8.8).text(title, contentX + 34, y + 9, { width: 248, lineBreak: false });
      doc.fillColor("#64748B").font("Helvetica").fontSize(7.3).text(subtitle, contentX + 34, y + 22, { width: 248, lineBreak: false });
      doc.fillColor("#334155").font("Courier").fontSize(8).text(sac, contentX + 286, y + 13, { width: 52, align: "center", lineBreak: false });
      doc.fillColor("#334155").font("Helvetica").fontSize(7.8).text(cycleText, contentX + 346, y + 13, { width: 70, align: "center", lineBreak: false });
      doc.fillColor(opts?.color ?? "#0F172A").font("Courier-Bold").fontSize(8.6).text(amount, contentX + 422, y + 13, { width: contentW - 432, align: "right", lineBreak: false });
      y += h;
    };

    const planLabel = PLAN_CATALOG[inv.plan]?.label ?? inv.plan.toUpperCase();
    const serviceSub = inv.terms
      ? `Service Window: ${formatShortDate(inv.terms.start)} to ${formatShortDate(inv.terms.end)}`
      : `PulseShelf B2B Quick-Commerce SaaS Subscription`;
    let rowIdx = 1;
    drawLineItem(
      String(rowIdx).padStart(2, "0"),
      `PulseShelf ${planLabel}`,
      serviceSub,
      "998314",
      `${inv.billingCycle.toUpperCase()} · 1`,
      formatInrPlain(listInr),
    );
    rowIdx += 1;

    if (creditInr > 0) {
      drawLineItem(
        String(rowIdx).padStart(2, "0"),
        "Less: Unused Term Proration Credit",
        "Pro-rata adjustment from prior active paid subscription",
        "998314",
        "CREDIT",
        `-${formatInrPlain(creditInr)}`,
        { bg: "#F8FAFC", color: "#047857" },
      );
      rowIdx += 1;
    }
    if (discountInr > 0) {
      drawLineItem(
        String(rowIdx).padStart(2, "0"),
        `Less: Promotional Discount${inv.terms?.coupon ? ` (${inv.terms.coupon})` : ""}`,
        "Applied to taxable value prior to 18% GST",
        "998314",
        "OFFER",
        `-${formatInrPlain(discountInr)}`,
        { bg: "#F8FAFC", color: "#047857" },
      );
    }

    y += 16;

    // 2-Column Lower Financial Split
    const leftColW = Math.floor(contentW * 0.52);
    const splitGap = 16;
    const rightColX = contentX + leftColW + splitGap;
    const rightColW = contentW - leftColW - splitGap;
    const splitTopY = y;

    // LEFT 1: GST / SAC Tax Summary Table (CA-ready GSTR-2B breakdown)
    const taxBoxH = 66;
    doc.roundedRect(contentX, y, leftColW, taxBoxH, 5).fillAndStroke("#FFFFFF", "#E2E8F0");
    doc.rect(contentX + 0.5, y + 0.5, leftColW - 1, 19).fill("#F1F5F9");
    doc.fillColor("#334155").font("Helvetica-Bold").fontSize(6.6);
    doc.text("SAC / GST TAX SUMMARY", contentX + 10, y + 7, { lineBreak: false });
    doc.text("TAXABLE", contentX + 110, y + 7, { width: 58, align: "right", lineBreak: false });
    if (isInterState) {
      doc.text("IGST 18%", contentX + 174, y + 7, { width: 52, align: "right", lineBreak: false });
    } else {
      doc.text("CGST 9%", contentX + 168, y + 7, { width: 44, align: "right", lineBreak: false });
      doc.text("SGST 9%", contentX + 214, y + 7, { width: 44, align: "right", lineBreak: false });
    }
    doc.fillColor("#0F172A").font("Courier-Bold").fontSize(7.4);
    doc.text("998314", contentX + 10, y + 29, { lineBreak: false });
    doc.font("Courier").text(inv.baseAmountInr.toFixed(2), contentX + 106, y + 29, { width: 60, align: "right", lineBreak: false });
    if (isInterState) {
      doc.text((igstPaisa / 100).toFixed(2), contentX + 172, y + 29, { width: 54, align: "right", lineBreak: false });
    } else {
      doc.text((cgstPaisa / 100).toFixed(2), contentX + 168, y + 29, { width: 44, align: "right", lineBreak: false });
      doc.text((sgstPaisa / 100).toFixed(2), contentX + 214, y + 29, { width: 44, align: "right", lineBreak: false });
    }
    doc.strokeColor("#E2E8F0").lineWidth(0.5).moveTo(contentX + 8, y + 46).lineTo(contentX + leftColW - 8, y + 46).stroke();
    doc.fillColor("#475569").font("Helvetica-Bold").fontSize(6.6).text("Total Tax (18% GST)", contentX + 10, y + 52, { lineBreak: false });
    doc.fillColor("#0F172A").font("Courier-Bold").fontSize(7.5).text(formatInrPlain(inv.gstAmountInr), contentX + leftColW - 102, y + 51.5, { width: 92, align: "right", lineBreak: false });

    // LEFT 2: Amount in Words
    const wordsY = y + taxBoxH + 10;
    const wordsH = 44;
    doc.roundedRect(contentX, wordsY, leftColW, wordsH, 5).fillAndStroke("#F8FAFC", "#E2E8F0");
    doc.fillColor("#64748B").font("Helvetica-Bold").fontSize(6.3).text("AMOUNT IN WORDS (INR)", contentX + 10, wordsY + 8, { lineBreak: false });
    doc.fillColor("#0F172A").font("Helvetica-Bold").fontSize(7.8).text(inrAmountInWords(inv.totalAmountInr), contentX + 10, wordsY + 20, { width: leftColW - 20 });

    // RIGHT: Totals Waterfall Card
    let ry = splitTopY;
    const wfRows: Array<{ label: string; value: string; color?: string; bold?: boolean }> = [
      { label: "Subtotal", value: formatInrPlain(listInr) },
    ];
    if (creditInr > 0) {
      wfRows.push({ label: "Proration Credit", value: `-${formatInrPlain(creditInr)}`, color: "#047857" });
    }
    if (discountInr > 0) {
      wfRows.push({ label: "Promo Discount", value: `-${formatInrPlain(discountInr)}`, color: "#047857" });
    }
    wfRows.push({ label: "Net Taxable Value", value: formatInrPlain(inv.baseAmountInr), bold: true });
    if (isInterState) {
      wfRows.push({ label: "IGST (18.0%)", value: formatInrPlain(igstPaisa / 100) });
    } else {
      wfRows.push({ label: "CGST (9.0%)", value: formatInrPlain(cgstPaisa / 100) });
      wfRows.push({ label: "SGST (9.0%)", value: formatInrPlain(sgstPaisa / 100) });
    }

    const rowH = 18;
    const wfBodyH = wfRows.length * rowH + 10;
    const wfTotalBarH = 30;
    doc.roundedRect(rightColX, ry, rightColW, wfBodyH + wfTotalBarH, 6).fillAndStroke("#FFFFFF", "#CBD5E1");
    ry += 6;
    wfRows.forEach((r) => {
      doc.fillColor(r.color ?? (r.bold ? "#0F172A" : "#475569")).font(r.bold ? "Helvetica-Bold" : "Helvetica").fontSize(8).text(r.label, rightColX + 12, ry + 4, { width: rightColW - 115, lineBreak: false });
      doc.fillColor(r.color ?? "#0F172A").font(r.bold ? "Courier-Bold" : "Courier").fontSize(8.1).text(r.value, rightColX + rightColW - 108, ry + 4, { width: 96, align: "right", lineBreak: false });
      ry += rowH;
    });
    const totalBarY = splitTopY + wfBodyH;
    doc.save().roundedRect(rightColX, totalBarY, rightColW, wfTotalBarH, 6).clip();
    doc.rect(rightColX, totalBarY, rightColW, wfTotalBarH).fill("#0B1220");
    doc.restore();
    doc.rect(rightColX, totalBarY, rightColW, 6).fill("#0B1220");
    doc.fillColor("#CBD5E1").font("Helvetica-Bold").fontSize(7.6).text("TOTAL PAID (INR)", rightColX + 12, totalBarY + 11, { lineBreak: false });
    doc.fillColor("#34D399").font("Courier-Bold").fontSize(10.5).text(formatInrPlain(inv.totalAmountInr), rightColX + rightColW - 118, totalBarY + 9.5, { width: 106, align: "right", lineBreak: false });

    y = Math.max(wordsY + wordsH, totalBarY + wfTotalBarH) + 18;

    // Settlement & Cryptographic Verification Panel (2-Column)
    const sealW = Math.floor(contentW * 0.37);
    const payW = contentW - sealW - 12;
    const extraLine = creditedTotalInr > 0 || Boolean(inv.tdsDeductedInr && inv.tdsDeductedInr > 0);
    const panelH = extraLine ? 108 : 96;

    doc.roundedRect(contentX, y, payW, panelH, 6).fillAndStroke("#F8FAFC", "#CBD5E1");
    doc
      .fillColor("#0F172A")
      .font("Helvetica-Bold")
      .fontSize(7.2)
      .text("PAYMENT SETTLEMENT & GATEWAY VERIFICATION", contentX + 12, y + 10, { lineBreak: false });
    doc.strokeColor("#E2E8F0").lineWidth(0.5).moveTo(contentX + 12, y + 23).lineTo(contentX + payW - 12, y + 23).stroke();

    const drawMetaPair = (label: string, value: string, mx: number, my: number, width: number, mono = false) => {
      doc.fillColor("#64748B").font("Helvetica-Bold").fontSize(6.2).text(label, mx, my, { lineBreak: false });
      doc.fillColor("#0F172A").font(mono ? "Courier-Bold" : "Helvetica").fontSize(7.6).text(value, mx, my + 10, { width, ellipsis: true, lineBreak: false });
    };

    const halfPay = (payW - 28) / 2;
    drawMetaPair("STATUS", inv.status, contentX + 12, y + 31, halfPay);
    drawMetaPair("CONFIRMED (IST)", inv.paidAt ? formatIst(inv.paidAt) : "Pending", contentX + 16 + halfPay, y + 31, halfPay);
    drawMetaPair("METHOD", inv.paymentMethod ?? (isTestPayment ? "SANDBOX" : "RAZORPAY"), contentX + 12, y + 58, halfPay);
    drawMetaPair(
      inv.utrNumber ? "BANK UTR REFERENCE" : "RAZORPAY PAYMENT ID",
      inv.utrNumber ?? inv.razorpayPaymentId ?? "—",
      contentX + 16 + halfPay,
      y + 58,
      halfPay,
      true,
    );
    if (creditedTotalInr > 0) {
      doc.fillColor("#92400E").font("Helvetica-Bold").fontSize(6.8).text(
        `Credit Notes Issued: ${formatInrPlain(creditedTotalInr)} (Ref #${creditNoteLabel})`,
        contentX + 12,
        y + 88,
        { width: payW - 24, lineBreak: false },
      );
    } else if (inv.tdsDeductedInr && inv.tdsDeductedInr > 0) {
      doc.fillColor("#0F766E").font("Helvetica-Bold").fontSize(6.8).text(
        `TDS u/s 194J/194C (Self-Reported): ${formatInrPlain(inv.tdsDeductedInr)}`,
        contentX + 12,
        y + 88,
        { width: payW - 24, lineBreak: false },
      );
    } else {
      doc.fillColor("#64748B").font("Courier").fontSize(6.6).text(
        `Order Ref: ${inv.razorpayOrderId}`,
        contentX + 12,
        y + 81,
        { width: payW - 24, ellipsis: true, lineBreak: false },
      );
    }

    drawVerificationSeal(doc, contentX + payW + 12, y, sealW, panelH, {
      badge: isTestPayment ? "SANDBOX ATTESTATION" : "RULE 46 CGST VERIFIED",
      supplierName: displaySupplier,
      note: "Electronically generated tax invoice under Rule 46, CGST Rules 2017. No physical signature required.",
      hash: snap?.snapshotHash,
      accentHex: isTestPayment ? "#D97706" : "#059669",
      tintHex: isTestPayment ? "#FFFBEB" : "#F0FDF4",
    });

    y += panelH + 14;

    // Brief billing note
    doc
      .fillColor("#64748B")
      .font("Helvetica")
      .fontSize(6.8)
      .text(
        "Billing Inquiries & GST Corrections: Reference the Invoice Number above when contacting PulseShelf Finance Desk. " +
          (isTestPayment
            ? "This sandbox copy is strictly for development and QA preview."
            : "This invoice is eligible for 18% GST Input Tax Credit (ITC) subject to GSTR-2B reflection and recipient eligibility."),
        contentX,
        y,
        { width: contentW, align: "center" },
      );

    drawPageFooter(
      doc,
      pageW,
      contentX,
      contentW,
      `${displaySupplier} · Finance Desk`,
      "Rule 46 CGST Rules, 2017 · SAC 998314",
    );

    doc.end();
  });
}

export async function renderCreditNotePdf(params: InvoicePdfParams): Promise<Buffer> {
  const { inv, org, supplier, registration, supplierAddress } = params;
  const snap = inv.taxSnapshot;
  const displaySupplier = snap?.supplierName ?? (supplier || "PulseShelf Technologies");
  const displayReg = snap?.supplierGstin ?? registration;
  const displaySupplierAddress = snap?.supplierAddress ?? supplierAddress;
  const buyerName = snap?.buyerLegalName ?? inv.terms?.buyer ?? org?.name ?? "Customer Workspace";
  const buyerEmail = snap?.buyerEmail ?? org?.billingProfile?.email;
  const processedRefunds = credits(inv);
  const totalRefundPaisa =
    processedRefunds.length > 0
      ? processedRefunds.reduce((sum, r) => sum + r.amount, 0)
      : paise(inv.totalAmountInr);
  const gstRefundPaisa =
    processedRefunds.length > 0
      ? processedRefunds.reduce((sum, r) => sum + r.tax, 0)
      : paise(inv.gstAmountInr);
  const baseRefundPaisa = Math.max(0, totalRefundPaisa - gstRefundPaisa);

  const buyerGstin = snap?.buyerGstin ?? inv.terms?.gstin ?? (inv.gstin || org?.gstin || "");
  const buyerStateCode = (
    snap?.buyerStateCode ||
    inv.terms?.state ||
    buyerGstin.slice(0, 2) ||
    ""
  ).slice(0, 2);
  const supplierStateCode = (snap?.supplierStateCode || displayReg?.slice(0, 2) || "27").slice(
    0,
    2,
  );
  const isInterState =
    snap?.isInterState ?? Boolean(buyerStateCode && buyerStateCode !== supplierStateCode);

  const cgstPaisa = isInterState ? 0 : Math.floor(gstRefundPaisa / 2);
  const sgstPaisa = isInterState ? 0 : gstRefundPaisa - cgstPaisa;
  const igstPaisa = isInterState ? gstRefundPaisa : 0;

  const creditNoteNo = inv.creditNoteNumber || `CN-${inv.invoiceNumber}`;
  const issuedIso = inv.refundedAt ?? processedRefunds.at(-1)?.at ?? new Date().toISOString();
  const isTestPayment = inv.liveCapture === false;
  const reasonText =
    processedRefunds
      .map((r) => r.reason)
      .filter(Boolean)
      .join("; ") ||
    inv.refundReason ||
    "Subscription refund / commercial adjustment";

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 24, autoFirstPage: true });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const contentX = 36;
    const contentW = pageW - 72;

    doc.rect(0, 0, pageW, 4).fill("#F59E0B");
    doc.rect(0, 4, pageW, 102).fill("#0B1220");
    drawHeaderGrid(doc, pageW, 106, "#F59E0B");

    if (isTestPayment) {
      drawTestWatermark(doc, pageW, pageH);
    }

    drawPulseShelfMark(doc, contentX, 24, "#F59E0B");
    doc.roundedRect(contentX, 68, 200, 17, 3).fillAndStroke("#261E0D", "#78350F");
    doc
      .fillColor("#FCD34D")
      .font("Helvetica-Bold")
      .fontSize(6.6)
      .text("GST CREDIT NOTE  ·  SECTION 34 CGST  ·  SAC 998314", contentX + 7, 73.5, {
        lineBreak: false,
      });

    doc.roundedRect(pageW - 148, 22, 112, 20, 4).fill("#B45309");
    doc
      .fillColor("#FFFFFF")
      .font("Helvetica-Bold")
      .fontSize(7.8)
      .text(isTestPayment ? "CREDITED · TEST" : "CREDITED", pageW - 148, 28.5, {
        width: 112,
        align: "center",
        lineBreak: false,
      });
    doc
      .fillColor("#FFFFFF")
      .font("Helvetica-Bold")
      .fontSize(15.5)
      .text(creditNoteNo, pageW - 260, 49, { width: 224, align: "right", lineBreak: false });
    doc
      .fillColor("#94A3B8")
      .font("Helvetica")
      .fontSize(7.2)
      .text(`Ref Invoice: ${inv.invoiceNumber}  ·  Currency: INR`, pageW - 260, 71, {
        width: 224,
        align: "right",
        lineBreak: false,
      });

    let y = 120;

    // 4-Cell Credit KPI Strip
    const kpiH = 44;
    doc.roundedRect(contentX, y, contentW, kpiH, 6).fillAndStroke("#FFFFFF", "#E2E8F0");
    const cellW = contentW / 4;
    doc.save().roundedRect(contentX + cellW * 3, y, cellW, kpiH, 6).clip();
    doc.rect(contentX + cellW * 3, y, cellW, kpiH).fill("#FFFBEB");
    doc.restore();
    doc.rect(contentX + cellW * 3, y + 0.5, 8, kpiH - 1).fill("#FFFBEB");
    doc.strokeColor("#E2E8F0").lineWidth(0.6);
    for (let i = 1; i <= 3; i += 1) {
      doc.moveTo(contentX + cellW * i, y + 8).lineTo(contentX + cellW * i, y + kpiH - 8).stroke();
    }

    const kpis = [
      { label: "CREDIT NOTE NO", val: creditNoteNo, mono: true, color: "#0F172A" },
      { label: "REF TAX INVOICE", val: inv.invoiceNumber, mono: true, color: "#334155" },
      { label: "ISSUED DATE (IST)", val: formatShortDate(issuedIso), mono: false, color: "#0F172A" },
      { label: "TOTAL CREDIT (INCL. GST)", val: `-${formatInrPlain(totalRefundPaisa / 100)}`, mono: true, color: "#92400E" },
    ];
    kpis.forEach((k, idx) => {
      const cx = contentX + cellW * idx + 10;
      doc
        .fillColor(idx === 3 ? "#B45309" : "#64748B")
        .font("Helvetica-Bold")
        .fontSize(6.2)
        .text(k.label, cx, y + 9, { width: cellW - 20, lineBreak: false });
      doc
        .fillColor(k.color)
        .font(k.mono ? "Courier-Bold" : "Helvetica-Bold")
        .fontSize(idx === 3 ? 9.8 : 8.2)
        .text(k.val, cx, y + 22, { width: cellW - 18, lineBreak: false });
    });

    y += kpiH + 14;

    // Supplier & Recipient Cards
    const colGap = 14;
    const colW = (contentW - colGap) / 2;
    const boxH = 96;

    doc.roundedRect(contentX, y, colW, boxH, 6).fillAndStroke("#F8FAFC", "#E2E8F0");
    doc.rect(contentX + 0.5, y + 0.5, colW - 1, 3).fill("#F59E0B");
    doc.fillColor("#64748B").font("Helvetica-Bold").fontSize(6.8).text("SUPPLIER (ISSUER)", contentX + 12, y + 11, { lineBreak: false });
    doc.fillColor("#0F172A").font("Helvetica-Bold").fontSize(10.5).text(displaySupplier, contentX + 12, y + 24, { width: colW - 24, ellipsis: true, lineBreak: false });
    doc.fillColor("#334155").font("Helvetica").fontSize(7.8).text("GSTIN: ", contentX + 12, y + 42, { continued: true }).font("Courier-Bold").text(displayReg || "Not configured");
    doc.font("Helvetica").text(`State: ${formatStateLabel(supplierStateCode)}`, contentX + 12, y + 55);
    if (displaySupplierAddress) {
      doc.fillColor("#64748B").fontSize(7.1).text(displaySupplierAddress, contentX + 12, y + 70, { width: colW - 24, ellipsis: true, height: 18 });
    }

    const rightX = contentX + colW + colGap;
    doc.roundedRect(rightX, y, colW, boxH, 6).fillAndStroke("#F8FAFC", "#E2E8F0");
    doc.rect(rightX + 0.5, y + 0.5, colW - 1, 3).fill("#334155");
    doc.fillColor("#64748B").font("Helvetica-Bold").fontSize(6.8).text("RECIPIENT (CREDIT TO)", rightX + 12, y + 11, { lineBreak: false });
    doc.fillColor("#0F172A").font("Helvetica-Bold").fontSize(10.5).text(buyerName, rightX + 12, y + 24, { width: colW - 24, ellipsis: true, lineBreak: false });
    doc.fillColor("#334155").font("Helvetica").fontSize(7.8).text("GSTIN: ", rightX + 12, y + 42, { continued: true }).font("Courier-Bold").text(buyerGstin || "Unregistered / B2C");
    doc.font("Helvetica").text(`Place of Supply: ${formatStateLabel(buyerStateCode || supplierStateCode)}`, rightX + 12, y + 55);
    if (buyerEmail) {
      doc.fillColor("#64748B").fontSize(7.1).text(`Email: ${buyerEmail}`, rightX + 12, y + 70, { width: colW - 24, ellipsis: true, lineBreak: false });
    }

    y += boxH + 12;

    // Reason Banner
    doc.roundedRect(contentX, y, contentW, 28, 5).fillAndStroke("#FFFBEB", "#FDE68A");
    doc.fillColor("#92400E").font("Helvetica-Bold").fontSize(7.2).text("REASON FOR CREDIT NOTE: ", contentX + 12, y + 10, { continued: true });
    doc.font("Helvetica").text(reasonText.slice(0, 125), { width: contentW - 24 });

    y += 40;

    // Itemized Reversal Table
    doc.roundedRect(contentX, y, contentW, 24, 3).fill("#0F172A");
    doc.fillColor("#F8FAFC").font("Helvetica-Bold").fontSize(7.2);
    doc.text("#", contentX + 10, y + 8.5, { width: 20, lineBreak: false });
    doc.text("REVERSAL DESCRIPTION", contentX + 34, y + 8.5, { width: 295, lineBreak: false });
    doc.text("SAC", contentX + 335, y + 8.5, { width: 55, align: "center", lineBreak: false });
    doc.text("CREDIT (INR)", contentX + 400, y + 8.5, { width: contentW - 410, align: "right", lineBreak: false });
    y += 24;

    const planLabel = PLAN_CATALOG[inv.plan]?.label ?? inv.plan.toUpperCase();
    doc.strokeColor("#E2E8F0").lineWidth(0.5).moveTo(contentX, y + 38).lineTo(contentX + contentW, y + 38).stroke();
    doc.fillColor("#64748B").font("Courier-Bold").fontSize(8).text("01", contentX + 10, y + 12, { width: 20, lineBreak: false });
    doc.fillColor("#0F172A").font("Helvetica-Bold").fontSize(8.8).text(`Taxable Value Reversal — PulseShelf ${planLabel}`, contentX + 34, y + 9, { width: 295, lineBreak: false });
    doc.fillColor("#64748B").font("Helvetica").fontSize(7.3).text(`Linked to Tax Invoice #${inv.invoiceNumber} (${inv.billingCycle.toUpperCase()})`, contentX + 34, y + 22, { width: 295, lineBreak: false });
    doc.fillColor("#334155").font("Courier").fontSize(8).text("998314", contentX + 335, y + 13, { width: 55, align: "center", lineBreak: false });
    doc.fillColor("#92400E").font("Courier-Bold").fontSize(8.6).text(`-${formatInrPlain(baseRefundPaisa / 100)}`, contentX + 400, y + 13, { width: contentW - 410, align: "right", lineBreak: false });
    y += 54;

    // 2-Column Split
    const leftColW = Math.floor(contentW * 0.52);
    const rightColX = contentX + leftColW + 16;
    const rightColW = contentW - leftColW - 16;

    doc.roundedRect(contentX, y, leftColW, 44, 5).fillAndStroke("#F8FAFC", "#E2E8F0");
    doc.fillColor("#64748B").font("Helvetica-Bold").fontSize(6.3).text("CREDIT AMOUNT IN WORDS (INR)", contentX + 10, y + 8, { lineBreak: false });
    doc.fillColor("#0F172A").font("Helvetica-Bold").fontSize(7.8).text(inrAmountInWords(totalRefundPaisa / 100), contentX + 10, y + 20, { width: leftColW - 20 });

    let ry = y;
    const cnRows = [
      { label: "Taxable Reversal", value: `-${formatInrPlain(baseRefundPaisa / 100)}`, bold: true },
      ...(isInterState
        ? [{ label: "IGST Reversal (18.0%)", value: `-${formatInrPlain(igstPaisa / 100)}` }]
        : [
            { label: "CGST Reversal (9.0%)", value: `-${formatInrPlain(cgstPaisa / 100)}` },
            { label: "SGST Reversal (9.0%)", value: `-${formatInrPlain(sgstPaisa / 100)}` },
          ]),
    ];
    const bodyH = cnRows.length * 18 + 10;
    const barH = 30;
    doc.roundedRect(rightColX, ry, rightColW, bodyH + barH, 6).fillAndStroke("#FFFFFF", "#FDE68A");
    ry += 6;
    cnRows.forEach((r) => {
      doc.fillColor(r.bold ? "#0F172A" : "#475569").font(r.bold ? "Helvetica-Bold" : "Helvetica").fontSize(8).text(r.label, rightColX + 12, ry + 4, { lineBreak: false });
      doc.fillColor("#92400E").font(r.bold ? "Courier-Bold" : "Courier").fontSize(8.1).text(r.value, rightColX + rightColW - 110, ry + 4, { width: 98, align: "right", lineBreak: false });
      ry += 18;
    });
    const tBarY = y + bodyH;
    doc.save().roundedRect(rightColX, tBarY, rightColW, barH, 6).clip();
    doc.rect(rightColX, tBarY, rightColW, barH).fill("#78350F");
    doc.restore();
    doc.rect(rightColX, tBarY, rightColW, 6).fill("#78350F");
    doc.fillColor("#FEF3C7").font("Helvetica-Bold").fontSize(7.4).text("TOTAL CREDIT", rightColX + 12, tBarY + 11, { lineBreak: false });
    doc.fillColor("#FFFFFF").font("Courier-Bold").fontSize(10.2).text(`-${formatInrPlain(totalRefundPaisa / 100)}`, rightColX + rightColW - 122, tBarY + 9.5, { width: 110, align: "right", lineBreak: false });

    y = Math.max(y + 44, tBarY + barH) + 20;

    drawVerificationSeal(doc, contentX, y, contentW, 82, {
      badge: "SECTION 34 CGST CREDIT NOTE ATTESTATION",
      supplierName: displaySupplier,
      note: `Computer-generated GST Credit Note issued electronically under Section 34 of the CGST Act, 2017 against Tax Invoice #${inv.invoiceNumber}. Recipient ITC should be reversed proportionately in GSTR-3B where previously availed.`,
      hash: snap?.snapshotHash,
      accentHex: "#B45309",
      tintHex: "#FFFBEB",
    });

    drawPageFooter(
      doc,
      pageW,
      contentX,
      contentW,
      `${displaySupplier} · Finance Desk`,
      "Section 34 CGST Act, 2017 · SAC 998314",
    );

    doc.end();
  });
}

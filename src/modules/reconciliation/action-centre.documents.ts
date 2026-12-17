import { z } from "zod";
import Papa from "papaparse";
import { pdfPages, ocrPages } from "../ingestion/pages";
import { createHash } from "node:crypto";
import { check, norm } from "../tax/finance";
import { extract, platforms } from "./intelligence";
import { providerJson } from "../connectors/providers";
import type { SkuMaster } from "../../database/database.types";
import { classify } from "./action-centre";

export const upload = z
  .object({
    file: z.string().min(1).max(180),
    platform: platforms,
    base64: z.string().min(1).max(1800000),
    ocr: z.boolean(),
  })
  .strict();
const names: Record<string, string[]> = {
  invoice: ["invoice", "invoiceid", "invoiceno", "invoicenumber", "billno", "ref"],
  po: ["po", "pono", "ponumber", "purchaseorder", "purchaseordernumber"],
  sku: [
    "sku",
    "itemcode",
    "internalsku",
    "productid",
    "platformsku",
    "platformskuid",
    "seller sku",
    "ean",
    "ean13",
    "barcode",
  ],
  title: ["title", "item", "description", "productname", "skutitle"],
  qty: ["units", "qty", "quantity", "poqty", "invoicedqty"],
  date: ["date", "invoicedate", "docdate"],
  amount: [
    "amount",
    "amountinr",
    "gross",
    "grosssalesinr",
    "total",
    "invoiceamount",
    "totalamount",
    "deductionamount",
  ],
  reason: ["reason", "deduction", "issuetype", "reasoncode", "particulars"],
  gstin: ["gstin", "suppliergstin"],
  accepted: ["acceptedqty", "grnacceptedqty"],
  payout: ["netpaidinr", "payout", "settlementamount"],
  debit: ["debitnote", "debitnotenumber"],
};
const clean = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
function pick(text: string, re: RegExp) {
  return re.exec(text)?.[1]?.trim() || "";
}
export async function analyze(input: z.infer<typeof upload>, skus: SkuMaster[]) {
  const buffer = Buffer.from(input.base64, "base64"),
    ext = input.file.split(".").at(-1)!.toLowerCase();
  check(
    buffer.length > 0 &&
      buffer.length <= 1300000 &&
      ["pdf", "png", "jpg", "jpeg", "txt", "csv"].includes(ext),
    "Use TXT, CSV, PDF, PNG or JPEG up to 1.3 MB",
  );
  const hash = createHash("sha256").update(buffer).digest("hex");
  let pages: string[] = [],
    lowConfidence = false;
  let source = "Text",
    body = "";
  if (ext === "pdf") {
    check(buffer.subarray(0, 5).toString() === "%PDF-", "Invalid PDF");
    try {
      pages = await pdfPages(buffer);
      body = pages.join("\n");
      source = "PDF text";
    } catch {
      body = "";
    }
  } else if (ext === "txt" || ext === "csv") body = buffer.toString("utf8").replace(/^\uFEFF/, "");
  else
    check(
      ext === "png"
        ? buffer.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
        : buffer.subarray(0, 3).toString("hex") === "ffd8ff",
      "Image format mismatch",
    );
  if (!body.trim() && ext !== "txt" && ext !== "csv") {
    const endpoint = process.env.OCR_ENDPOINT,
      token = process.env.OCR_TOKEN;
    check(
      input.ocr && endpoint?.startsWith("https://") && token,
      "No selectable text. Enable configured OCR or provide extracted text.",
    );
    const result = await providerJson(
      endpoint!,
      {
        method: "POST",
        headers: {
          "Content-Type":
            ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : "image/jpeg",
          Authorization: "Bearer " + token,
        },
        body: new Uint8Array(buffer),
      },
      false,
    ).catch(() => null);
    const decoded = ocrPages(result);
    pages = decoded.map((p) => p.text);
    lowConfidence = decoded.some((p) => (p.confidence ?? 1) < 0.9);
    body = pages.join("\n");
    source = "OCR";
  }
  check(
    body.trim().length && body.length <= 100000,
    "Use a nonempty document under 100,000 characters",
  );
  const issues: string[] = [],
    mapping: Record<string, string> = {};
  let rows: Record<string, string>[] = [];
  if (ext === "csv") {
    const parsed = Papa.parse<string[]>(body.trim(), { skipEmptyLines: "greedy" });
    const headers = parsed.data.shift() ?? [];
    check(
      !parsed.errors.length &&
        headers.length > 0 &&
        headers.length <= 50 &&
        parsed.data.length > 0 &&
        parsed.data.length <= 200 &&
        parsed.data.every((a) => a.length === headers.length),
      "Check CSV format, maximum 200 rows and 50 columns",
    );
    const columns = headers.map((h, i) => {
      const key = Object.keys(names).find((k) => names[k].some((a) => clean(a) === clean(h)));
      if (!key || Object.values(mapping).includes(key)) {
        issues.push("Review column " + h);
        return "column" + i;
      }
      mapping[i + 1 + " · " + h.replace(/[.$]/g, " ")] = key;
      return key;
    });
    rows = parsed.data.map((a) => Object.fromEntries(columns.map((k, i) => [k, a[i].trim()])));
  } else {
    if (lowConfidence) issues.push("Low OCR confidence. Check the source image.");
    const separate =
      pages.length > 1 && pages.every((p) => /\b(?:invoice|bill)\s*(?:number|id|no\.?|#)/i.test(p));
    if (pages.length > 1)
      issues.push(
        "Review all " + pages.length + " pages. Verify invoice totals and repeated headers.",
      );
    rows = (separate ? pages : [body]).map((body) => ({
      invoice: pick(body, /\b(?:invoice|bill)\s*(?:number|id|no\.?|#)\s*[:#-]?\s*([\w/-]+)/i),
      po: pick(body, /\b(?:po|purchase order)\b\s*(?:number|no\.?|#)?\s*[:#-]?\s*([\w/-]+)/i),
      sku: pick(body, /\b(?:SKU|item code|EAN)\s*[:#-]?\s*([\w/-]+)/i),
      qty: pick(body, /\b(?:qty|quantity)\s*[:#-]?\s*(\d+)/i),
      amount: pick(
        body,
        /(?:grand total|invoice amount|total amount|amount due)\s*[:=-]?\s*(?:INR|₹|Rs\.?)?\s*([\d,.]+)/i,
      ).replace(/,/g, ""),
      date: pick(body, /(?:date)\s*[:=-]?\s*(\d{4}-\d\d-\d\d|\d\d[/-]\d\d[/-]\d{4})/i),
      gstin: pick(body, /\bGSTIN\s*[:=-]?\s*(\w{15})/i),
    }));
    if ((body.match(/\b(?:sku|item code)\s*[:#-]/gi) ?? []).length > rows.length)
      issues.push("Multiple products detected. Verify each line against the source or upload CSV.");
  }
  const sample = ext === "csv" ? Object.values(mapping).join(" ") : body;
  const kind = /agreement|contract|terms and conditions/i.test(sample)
    ? "Agreement"
    : /debit|deduction|reason/i.test(sample)
      ? "Deduction"
      : /goods received|grn|accepted/i.test(sample)
        ? "GRN"
        : /settlement|payout/i.test(sample)
          ? "Settlement"
          : /invoice|bill no/i.test(sample)
            ? "Invoice"
            : /purchase order|\bpo\b/i.test(sample)
              ? "PO"
              : "Unknown";
  if (kind === "Unknown") issues.push("Confirm document type");
  const lines = rows.map((r, index) => {
    const id = norm(r.sku || ""),
      title = norm(r.title || "");
    const matches = skus.filter(
      (s) =>
        (!!id &&
          (norm(s.internalSku) === id ||
            s.ean13Barcode === id ||
            s.platformMappings?.some(
              (m) => m.platform === input.platform && norm(m.platformSkuId) === id,
            ))) ||
        (!id && !!title && norm(s.title) === title),
    );
    const match = matches.length === 1 ? matches[0] : null;
    if (!match && kind !== "Agreement")
      issues.push(
        "Line " + (index + 1) + " · " + (matches.length ? "Ambiguous SKU" : "SKU unresolved"),
      );
    if (kind === "Invoice" && (!r.invoice || !/^\d+(\.\d{1,2})?$/.test(r.amount || "")))
      issues.push("Line " + (index + 1) + " · check invoice and amount");
    return {
      ...r,
      matchedSku: match?.internalSku ?? "",
      skuRecord: match?.id ?? "",
      deduction: kind === "Deduction" ? classify(r.reason || body) : "",
    };
  });
  return {
    file: input.file,
    platform: input.platform,
    hash,
    source,
    kind,
    mapping,
    lines,
    issues,
    agreement: kind === "Agreement" ? extract(body) : null,
    text: body,
  };
}
export type Analysis = Awaited<ReturnType<typeof analyze>>;

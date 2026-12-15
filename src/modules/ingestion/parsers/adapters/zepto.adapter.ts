import {
  extractPdfLinesWithPatterns,
  type PortalDocumentAdapter,
} from "./portal-adapter.interface";

export const ZEPTO_ADAPTER: PortalDocumentAdapter = {
  platform: "Zepto",
  adapterVersion: "zepto_adapter_v2.4",
  synonyms: {
    poNumber: ["zeptoponumber", "poreference", "ponumber", "pono", "po"],
    internalSku: ["materialcode", "eancode", "zeptoskuid", "skuid", "internalsku", "sku"],
    skuTitle: ["materialdescription", "skuname", "productname", "itemname", "title"],
    poQty: ["orderedunits", "poqty", "orderedqty"],
    invoicedQty: ["invoicedunits", "billedqty", "invoicedqty"],
    grnAcceptedQty: ["grnunits", "acceptedqty", "grnacceptedqty", "receivedqty"],
    commissionInr: ["marketplacefee", "commissioninr", "platformfee", "commission"],
    adSpendInr: ["adspend", "addeduction", "campaignfee", "promo"],
    varianceInr: [
      "claimamount",
      "debitamount",
      "shortagevalue",
      "varianceinr",
      "deduction",
      "amount",
    ],
    expectedPayoutInr: ["grossgmv", "grosssales", "expectedpayout", "invoicevalue"],
    actualPayoutInr: ["netremittance", "actualpayout", "settledamount", "netpaid"],
    debitNoteNumber: ["debitnoteid", "dnid", "dnnumber", "debitnotenumber"],
    reasonCode: ["reason", "deductiontype", "category", "remark"],
    supplyModel: ["supplymodel", "model", "track"],
    soldUnits: ["soldunits", "unitsold"],
    closingStock: ["closingstock", "darkstoreclosing"],
  },
  extractPdfLines(fileName: string, rawText: string) {
    return extractPdfLinesWithPatterns({
      fileName,
      rawText,
      poPatterns: [/\bZP[-_]?PO[-_]?\d{4,10}\b/i, /\bPO[-_]?\d{5,12}\b/i],
      dnPatterns: [/\bDN[-_]?ZP[-_]?[A-Z0-9-]{3,12}\b/i, /\b(?:DN|CN)[-/]?[A-Z0-9-]{4,14}\b/i],
      skuCodePattern: /\b(?:ZP-\d{4,10}|NP-[A-Z0-9-]+)\b/i,
      defaultReasonHint: "SHORT_RECEIPT",
    });
  },
};

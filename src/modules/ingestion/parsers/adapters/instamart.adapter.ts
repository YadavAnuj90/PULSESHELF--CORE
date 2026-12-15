import {
  extractPdfLinesWithPatterns,
  type PortalDocumentAdapter,
} from "./portal-adapter.interface";

export const INSTMART_ADAPTER: PortalDocumentAdapter = {
  platform: "Instamart",
  adapterVersion: "instamart_adapter_v2.1",
  synonyms: {
    poNumber: ["swiggypoid", "podid", "ponumber", "pono", "po"],
    internalSku: ["itemcode", "fsnsku", "instamartsku", "internalsku", "sku"],
    skuTitle: ["itemdescription", "skuname", "productname", "itemname", "title"],
    poQty: ["orderedunits", "poqty", "orderedqty"],
    invoicedQty: ["invoicedunits", "billedunits", "invoicedqty"],
    grnAcceptedQty: ["acceptedunits", "grnacceptedqty", "receivedqty"],
    commissionInr: ["swiggycommission", "commissioninr", "commission", "handlingcharge"],
    adSpendInr: ["adspend", "sponsoredads", "marketingrecovery"],
    varianceInr: ["claimvalue", "debitamount", "varianceinr", "deduction", "amount"],
    expectedPayoutInr: ["grossbillvalue", "grosssales", "expectedpayout", "invoicevalue"],
    actualPayoutInr: ["netpayable", "actualpayout", "netpaid", "settledamount"],
    debitNoteNumber: ["cndnno", "dnnumber", "debitnotenumber", "dnno"],
    reasonCode: ["rejectionreason", "reasoncode", "remark"],
    supplyModel: ["supplymodel", "model"],
    soldUnits: ["soldunits", "qtysold"],
    closingStock: ["closingstock", "closingqty"],
  },
  extractPdfLines(fileName: string, rawText: string) {
    return extractPdfLinesWithPatterns({
      fileName,
      rawText,
      poPatterns: [
        /\bIM[-_]?PO[-_]?\d{4,10}\b/i,
        /\bSW[-_]?PO[-_]?\d{4,10}\b/i,
        /\bPO[-_]?\d{5,12}\b/i,
      ],
      dnPatterns: [/\bDN[-_]?IM[-_]?[A-Z0-9-]{3,12}\b/i, /\b(?:CN|DN)[-/]?[A-Z0-9-]{4,14}\b/i],
      skuCodePattern: /\b(?:IM-\d{4,10}|NP-[A-Z0-9-]+)\b/i,
      defaultReasonHint: "EXPIRY",
    });
  },
};

export const MINUTES_ADAPTER: PortalDocumentAdapter = {
  platform: "Minutes",
  adapterVersion: "minutes_adapter_v2.0",
  synonyms: {
    poNumber: ["flipkartpoid", "ponumber", "pono", "po"],
    internalSku: ["fsn", "minutesid", "internalsku", "skucode", "sku"],
    skuTitle: ["producttitle", "skuname", "itemname", "title"],
    poQty: ["orderedqty", "poqty"],
    invoicedQty: ["invoicedqty", "billedqty"],
    grnAcceptedQty: ["receivedqty", "acceptedqty", "grnacceptedqty"],
    commissionInr: ["commissionfee", "commissioninr", "marketplacefee"],
    adSpendInr: ["adspend", "flipkartads"],
    varianceInr: ["claimamt", "varianceinr", "debitamount", "amount"],
    expectedPayoutInr: ["grossamount", "expectedpayout", "invoicevalue"],
    actualPayoutInr: ["netsettlement", "actualpayout", "netpaid"],
    debitNoteNumber: ["dnno", "debitnotenumber", "dn"],
    reasonCode: ["reason", "remark"],
    supplyModel: ["supplymodel", "model"],
    soldUnits: ["soldunits"],
    closingStock: ["closingstock"],
  },
  extractPdfLines(fileName: string, rawText: string) {
    return extractPdfLinesWithPatterns({
      fileName,
      rawText,
      poPatterns: [/\bFM[-_]?PO[-_]?\d{4,10}\b/i, /\bPO[-_]?\d{5,12}\b/i],
      dnPatterns: [/\bDN[-_]?FM[-_]?[A-Z0-9-]{3,12}\b/i, /\b(?:DN|CN)[-/]?[A-Z0-9-]{4,14}\b/i],
      skuCodePattern: /\b(?:FM-\d{4,10}|NP-[A-Z0-9-]+)\b/i,
      defaultReasonHint: "SHORT_RECEIPT",
    });
  },
};

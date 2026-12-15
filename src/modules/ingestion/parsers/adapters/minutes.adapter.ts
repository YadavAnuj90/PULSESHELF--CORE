import {
  extractPdfLinesWithPatterns,
  type PortalDocumentAdapter,
} from "./portal-adapter.interface";

export const MINUTES_ADAPTER: PortalDocumentAdapter = {
  platform: "Minutes",
  adapterVersion: "minutes_adapter_v2.2",
  synonyms: {
    poNumber: ["flipkartpoid", "minutespoid", "flipkartpo", "ponumber", "pono", "po"],
    internalSku: ["fsn", "minutesid", "flipkartsku", "internalsku", "skucode", "ean", "sku"],
    skuTitle: ["producttitle", "skuname", "itemname", "productdescription", "title"],
    poQty: ["orderedqty", "poqty", "requestedqty"],
    invoicedQty: ["invoicedqty", "billedqty", "dispatchedqty"],
    grnAcceptedQty: ["receivedqty", "acceptedqty", "grnacceptedqty", "inwardedqty"],
    commissionInr: ["commissionfee", "commissioninr", "marketplacefee", "flipkartcommission"],
    adSpendInr: ["adspend", "flipkartads", "plaads", "visibilityfee"],
    varianceInr: ["claimamt", "varianceinr", "debitamount", "deductionamount", "amount"],
    expectedPayoutInr: ["grossamount", "expectedpayout", "invoicevalue", "totalvalue"],
    actualPayoutInr: ["netsettlement", "actualpayout", "netpaid", "bankpayout"],
    debitNoteNumber: ["dnno", "debitnotenumber", "rtvref", "dn"],
    reasonCode: ["reason", "deductionreason", "remark", "hubcode"],
    supplyModel: ["supplymodel", "contractmodel", "model"],
    soldUnits: ["soldunits", "qtysold"],
    closingStock: ["closingstock", "closingqty"],
  },
  extractPdfLines(fileName: string, rawText: string) {
    return extractPdfLinesWithPatterns({
      fileName,
      rawText,
      poPatterns: [
        /\b(?:FM|MN)[-_]?PO[-_]?\d{4,10}\b/i,
        /\bFKT[-_]?\d{5,12}\b/i,
        /\bPO[-_]?\d{5,12}\b/i,
      ],
      dnPatterns: [
        /\bDN[-_]?(?:FM|MN)[-_]?[A-Z0-9-]{3,12}\b/i,
        /\b(?:DN|CN|RTV)[-/]?[A-Z0-9-]{4,14}\b/i,
      ],
      skuCodePattern: /\b(?:FM-\d{4,10}|FSN[A-Z0-9]{6,14}|NP-[A-Z0-9-]+)\b/i,
      defaultReasonHint: "SHORT_RECEIPT",
    });
  },
};

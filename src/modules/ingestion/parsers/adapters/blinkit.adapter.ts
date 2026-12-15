import {
  extractPdfLinesWithPatterns,
  type PortalDocumentAdapter,
} from "./portal-adapter.interface";

export const BLINKIT_ADAPTER: PortalDocumentAdapter = {
  platform: "Blinkit",
  adapterVersion: "blinkit_adapter_v2.2",
  synonyms: {
    poNumber: ["blinkitpo", "pono", "ponumber", "purchaseordernumber", "po", "ordernumber"],
    internalSku: [
      "itemid",
      "itemcode",
      "productid",
      "blinkitsku",
      "internalsku",
      "skucode",
      "ean",
      "sku",
    ],
    skuTitle: ["itemname", "skudescription", "productdescription", "productname", "title"],
    poQty: ["orderedqty", "poqty", "poquantity", "requestedqty"],
    invoicedQty: ["invoicedqty", "billedqty", "dispatchqty", "invoiceqty"],
    grnAcceptedQty: ["acceptedqty", "grnacceptedqty", "receivedqty", "inwardqty"],
    commissionInr: ["commissionfee", "marketplacefee", "commissioninr", "blinkitfee", "commission"],
    adSpendInr: ["adspend", "marketingfee", "brandads", "visibilityfee"],
    varianceInr: [
      "deductionamount",
      "debitamount",
      "varianceinr",
      "shortamount",
      "claimamount",
      "amount",
    ],
    expectedPayoutInr: [
      "grossbillvalue",
      "grosssales",
      "expectedpayout",
      "invoicevalue",
      "totalvalue",
    ],
    actualPayoutInr: ["netpayout", "netsettlement", "actualpayout", "netpayable", "settledamount"],
    debitNoteNumber: ["dnnumber", "rtvnumber", "debitnoteno", "debitnotenumber", "dn"],
    reasonCode: ["reasoncode", "deductionreason", "remark", "narration"],
    supplyModel: ["supplymodel", "contracttype", "model"],
    soldUnits: ["soldqty", "qtysold", "soldunits"],
    closingStock: ["closinginventory", "closingstock", "closingqty"],
  },
  extractPdfLines(fileName: string, rawText: string) {
    return extractPdfLinesWithPatterns({
      fileName,
      rawText,
      poPatterns: [/\bBL[-_]?(?:PO|SOR)[-_]?\d{4,10}\b/i, /\bPO[-_]?\d{5,12}\b/i],
      dnPatterns: [/\bDN[-_]?BL[-_]?[A-Z0-9-]{3,12}\b/i, /\b(?:DN|RTV)[-/]?[A-Z0-9-]{4,14}\b/i],
      skuCodePattern: /\b(?:BL-\d{4,10}|NP-[A-Z0-9-]+)\b/i,
      defaultReasonHint: "RTV",
    });
  },
};

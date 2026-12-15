# Plan 05 — Finance desk

Founders and CAs can open **Finance desk** at `/finance` in a live workspace. Each organization starts with an empty journal. No historical postings are generated automatically. Use a MongoDB replica set with transactions for deployment.

## Posting workflow

1. **Sources** lists investigation invoices, marketplace payouts, bank statement credits and verified recoveries across periods. Use **Prepare** and verify the proposed fields. Check older records for completeness before closing.
2. **Post entries** accepts single entries or CSV files in the downloaded column order. Use ISO dates and decimal INR without separators. Enter zeros for unused tax heads. Posting dates determine the accounting period. Limit batches to 500 rows and reload after concurrent changes.
3. Use SALE for gross invoices with explicit GST heads and expected collection dates. Use OPENING for outstanding balances brought forward. The key combines marketplace, GSTIN and invoice number. The current template expects one PO and one HSN per invoice. If an investigation invoice is present, its PO and total must agree.
4. Enter BANK for each statement credit with a bank alias and unique UTR. Leave platform blank for unidentified receipts. Review exact balance suggestions. ADVICE applies cash and withholding to an invoice by UTR. Include payoutId when available. Use multiple rows to split or consolidate payments. Excess remains in clearing and shortfalls stay outstanding.
5. FEE records a marketplace expense. OFFSET applies the fee against an invoice. DEBIT and CREDIT change the receivable with a separate note. Use positive amounts. RECOVERY uses a verified claim entry ID. A receipt reserved for a recovery cannot also settle a sale.
6. RETURN records a full bank debit, including in a later open month. It restores allocated cash to receivables and reverses unapplied clearing. Withholding remains pending separate evidence. REVERSE voids an erroneous voucher or return row in its original open month and preserves history. Undo dependencies first. Void a recovery journal before releasing its credit in Claims.
7. REMINDER records an internal follow-up date. CONFIRM records a counterparty balance and reference. The forecast groups open amounts by due date. No external reminders are sent.
8. MAP changes a ledger name for subsequent postings. ERP records a manually verified external voucher reference. No ERP push or independent polling occurs in this screen.
9. **Trace** follows related entries, including consolidated payments. **Export audit JSON** contains journal events through the reporting month, calculations in integer paise, current mapping and current source records across periods. Protect the exported file. Live sources and revision can change after close.

## Tax and close

Import normalized GSTR1 rows by sales invoice or note reference, GSTR2B by fee reference, and GSTR8 and FORM26AS by advice reference. Supply the GSTIN, platform and filing period date. Aggregate withholding per advice reference within a month. Enter credit notes as positive amounts. The working paper subtracts them from outward totals.

The [GST portal GSTR-3B guide](https://tutorial.gst.gov.in/userguide/returns/GSTR3B.htm) describes auto-population from outward filings and GSTR-2B. This desk prepares a limited working paper from posted sales, notes and fees. Matched input still needs eligibility review. Operator TCS is compared separately following the [GST portal TCS credit workflow](https://tutorial.gst.gov.in/userguide/returns/View_of_Inward_Supplies_Returns_1.htm). Consult the [GST portal HSN advisory](https://tutorial.gst.gov.in/downloads/news/updated_advisory_hsn_table12_25042025.pdf) for reporting requirements. The desk checks numeric HSN length and compares submitted codes. It does not query the official master or determine turnover-specific obligations. GSTIN checks cover format only.

Use document-backed withholding amounts. The older tax dashboard and workbook use estimates and the SKU slab with an 18% fallback. Have a CA verify rates, notes, classification, filing requirements and credit eligibility before production reliance. There is no government submission.

Close the earliest activity month first. Reconcile receipts and differences, confirm vouchers, and obtain independent CA review through REVIEW. The founder records LOCK after month end. REOPEN requires a founder and reason and removes the latest close only. Earlier closes stay effective. An existing tax lock can also prevent financial edits. Closing checks cover posted books. Verify completeness against all source documents before sign-off.

## Verification

Run `npm run build`, `npm test -- --silent` and `npm run test:financial-mongo` in the backend and `npm run build` in PulseShelf-web. The tests cover posting races, rollback, payment splits, consolidated allocations, returns after close, withholding, fee offsets, independent sign-off and recovery reversal controls.

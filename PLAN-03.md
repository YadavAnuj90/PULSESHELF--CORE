# Plan 03 — Advanced reconciliation and agreement intelligence

Open **Reconciliation → Investigate & agreements** or follow **Investigate source documents** from a case. The investigation view reads live source records and posted case history. Reviews, matching overrides and agreement evaluations are separate from financial postings. Several checks can identify the same economic loss. Never add all flagged amounts together.

## Add evidence

Continue to upload POs, GRNs, debit and credit notes, payouts, bank settlements and sale-or-return stock through Imports. For credit notes, map creditNoteNumber and linkedDebitNoteNumber to preserve explicit references. Old rows without these fields remain group-level evidence.

Use **Add invoices, ERP receipts or itemized charges** for supplementary UTF-8 CSV evidence. Choose one marketplace per file. Maximum 1 MB and 5,000 rows. Download the headers from the page or use this example.

```csv
kind,po,sku,ref,date,category,amount,qty,lineId,commission,advertising
Invoice,PO-100,SKU-A,INV-42,2026-04-01,Food,1000.00,10,1,,
ERP,PO-100,SKU-A,RCPT-20,2026-04-13,Food,890.00,,1,,
Charges,PO-100,SKU-A,PAY-90,2026-04-13,Food,1000.00,10,1,90.00,20.00
```

Use exact internal SKU and PO values. Date is the document date. Amount means billed value for Invoice, net receipts for ERP and gross basis for Charges. Use nonnegative INR with at most two decimal places. Quantity is required for invoices and charges. Use a stable lineId to distinguish split rows sharing a document reference. Duplicate identities are rejected across files. To correct a row, unlink it, retain the reason, and supply the replacement with a distinct line identity.

Itemized charge rows replace the settlement fee breakdown for their entire group. Supply all fee lines and avoid repeating gross values for multiple charges on one statement. Supported columns include commission, tradeMargin, discount, promotion, advertising, logistics, handling, warehouse, expiry, damage, returns, penalty and other. A blank column means no evidence. An explicit zero is a measured zero. Charge caps depend on the approved agreement or applicable rate card. Unexplained charges require human review.

## Matching and interpretation

- Exact groups use workspace, marketplace, PO and SKU. Manual links move whole evidence rows within the same marketplace. Unlink isolates a row. Reset returns it to automatic matching. Split documents into separate rows to allocate them to different groups.
- Price comparison uses the weighted PO unit price. Receipt value uses weighted invoice value times accepted units. Monetary comparisons use integer paise with half-up proration of nonnegative values. Quantity mismatches stay in units.
- Settlement timing consumes gross coverage in invoice date order. This is an allocation assumption where there is no remittance reference. Review advance payments, amended invoices, mixed agreement periods and partial credits. A timing check without sufficient settlement uses the current India calendar date.
- Bank pools combine connected PO references on one marketplace and compare total bank credits with each related net payout once. Unmatched credits require a reference or manual link. Missing source documents, repeated deductions and unlinked credits are review signals.
- Sale-or-return checks compare opening stock plus receipts less sales and returns against reported closing stock. Review unit values before asserting losses.
- A calculation shows actual minus expected. Fee caps and settlement days flag excess only. Other comparisons flag absolute differences above tolerance. Confidence labels describe the matching evidence and do not represent statistical probabilities.

## Commercial rules

Upload searchable PDF or TXT up to 1 MB. The draft retains extracted text and its SHA-256 hash, file name, exact rule clauses and structured terms. Keep the signed original in your document repository. The parser suggests percentages, per-unit fees, credit days and ISO dates from recognizable wording. Review all suggestions, manually enter other terms, and use exact clause excerpts. Scanned agreements require text conversion first.

1. Choose the marketplace, inclusive start and end dates and optional SKU or category. Leaving both scope fields blank applies the agreement to the marketplace.
2. Add charge rules with a gross threshold, rate, formula, priority and exception label. The available formulas are percentage of gross, INR per unit and fixed INR per line. Set a zero allowance for a prohibited charge.
3. Submit a version and choose **Test rules** to see the changed groups. A different founder or CA must approve or reject the draft. Approval affects the investigation calculations only.
4. The latest applicable approved version wins within its scope. Across scopes, higher match priority wins first, then SKU, category and marketplace specificity. Within a charge, higher rule priority wins, followed by higher qualifying minimum gross. Existing dated rate cards supply commission or handling terms when no matching custom fee rule applies.
5. The page shows approved versions ending within 30 days. Reminders are in-app only. Review overlapping versions before renewing.

## Review and controls

Founders and CAs can bulk review up to 200 groups, or link, isolate and reset up to 200 documents per action. Enter a reason before applying a change. Operations users may add sources, prepare drafts and preview calculations. Saved filters are local to the current browser, user and organization.

Investigation events are appended in workspace sequence. Concurrent writes use a revision check and the workspace finance lock. Review decisions also record the source and calculation fingerprint. Changed evidence reopens the review. The history records the author, timestamp and action. Workspace export and deletion include investigation events. Use MongoDB with replica transactions for multi-process operation.

The view recomputes from current evidence, including rate cards and selected agreement versions. It is not a historical replay of undocumented contract terms. Legacy cases with unavailable documents remain marked for review. This first implementation reads all workspace source rows per investigation request. Benchmark representative large workspaces before high-volume rollout.

## Verification

Run npm run build, npm test -- --silent and npm run test:financial-mongo in the backend. Run npm run build in the web project. The investigation suite uses isolated organizations and generated fixtures. No production ledger repair or third-party synchronization is necessary.

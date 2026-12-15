# Plan 01 financial core

## Financial conventions

INR remains the public currency. The claim engine converts input decimal values to integer paise, with half-paisa ties rounded away from zero. It rejects non-finite and unsafe amounts. Reporting adds paise before conversion to INR.

Outstanding equals original claim less recovered and written-off amounts. A write-off clears only the remaining balance. Recovery rate uses gross active claims as the denominator, including written-off amounts. A credit note is a recovery, but it is not a bank receipt. Only unreversed BANK_UTR postings go to bank clearing in recovery exports. A supplied UTR is not independent bank confirmation.

Status updates with a partial recovery specify a cumulative amount. Allocations and positive adjustments specify increments in paise. A reversal targets exactly one prior posting. Use an idempotency key and retain it across retries. A conflicting revision returns HTTP 409. Refresh before retrying a competing edit. The case history and allocation ledger are append-only through the application. They are embedded MongoDB fields, not a tamper-proof external journal.

## Operations

- GET /api/reconciliation, /api/workspace/overview and /api/workspace/portfolio accept claim filters platform, model, status, from and to. Dates are inclusive ISO calendar dates using the document date or creation date. Non-claim metrics such as sales and contribution remain workspace-wide.
- GET /api/reconciliation/:id/allocations includes entries, balances and snapshots. The case drawer shows the history and source batch references.
- POST /api/reconciliation/:id/corrections is available to founders and CAs. Supply referenceNumber, note, idempotencyKey and either reverses (entry ID) or amountPaisa (positive integer).
- Reconciliation reads the full source set and writes only changes. Generated cases are keyed by tenant, model, marketplace, PO and SKU, or by marketplace and UTR. Source changes on posted cases require review. Review the original evidence and the updated source before posting a correction. Superseded cases are retained outside active reports.
- Reparse is a comparison pass. It returns proposed differences without replacing posted records. A missing GRN is reported separately. It does not count as accepted inventory.
- Production ingestion and matching require a transactional MongoDB replica set. Production simulations are disabled for email imports, catalog fallback, billing, PIN monitoring and unconfirmed posting. A failed ERP request may have reached the provider. Check its receipt before retrying.
- The public scanner accepts payout CSVs with Platform, PO Number, SKU, Expected Payout INR and Actual Payout INR. Include a unique Reference for distinct payments on one PO/SKU. It identifies positive payout gaps only. It cannot establish contractual entitlement.

## Checks and migration

Run from PulseShelf-backend after installing dependencies. The Mongo test starts a disposable replica set and may download a test binary on its first run.

```powershell
npm.cmd run build
npm.cmd test
npm.cmd run test:financial-mongo
npm.cmd run finance:check -- --json data/db.json
```

The check reports record IDs with inconsistencies and cases eligible for a baseline snapshot or legacy allocation. Check the source documents before accepting old balances. Suspect data from older parsers is not automatically corrected. The check cannot restore deleted history.

For JSON, add `--output <new-file>` to produce a separate migrated file. The input is never overwritten. Run the check on the output and compare totals before adopting it. For MongoDB set MONGODB_URI explicitly and run `npm.cmd run finance:check -- --mongo <organization-id>`. The default is read-only. After backup and review, add `--apply` to write that organization's eligible records in one transaction. Unresolved inconsistencies block repair. Rerun the check after migration. Do not point a test at customer data.

## Scope still requiring validation

- Replay representative merchant documents and compare totals to approved accounting records. Currency precision improvements do not establish tax compliance or independently verify contract terms.
- Matching currently selects a primary discrepancy per PO/SKU. Separate simultaneous dispute causes and ambiguous or repeated identical source lines need human review. Exact bank matching is bounded to 16 eligible PO totals.
- Snapshots cover case changes from adoption onward. No historical backdating, external accounting certification or automatic restoration of previously deleted records is provided.
- Confirm that existing production data is free of demo imports before rollout. Existing legacy imports cannot always be identified from filenames or hashes.
- Live mailbox attachment retrieval remains unavailable. Production fails closed instead of loading examples. Full provider integration belongs to Plan 02.

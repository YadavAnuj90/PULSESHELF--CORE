# Plan 09 — Action centre

Open **Action centre** at `/actions` as a founder or CA in a live workspace. Use a MongoDB replica set for transactional writes. The application creates an empty action journal per organization on first use. The existing workspace export and deletion paths include it. Two different finance members are needed for approval.

## Copilot and forecasts

Copilot routes English questions to seven calculations. The quick questions cover supported topics. The selected month controls profitability and deduction analysis. Cash, unpaid invoices, open claims and inventory use current records. Source IDs, calculation notes and sample sizes can be inspected in each answer. Financial amounts in the underlying records use paise. No hosted language model receives these questions.

* Receivables use the finance ledger. Claims use remaining case balances. A deduction and an open claim may describe the same exposure. Never sum the opportunity list as a forecast.
* The recovery estimate counts comparable cases at least 90 days old with a verified, unreversed recovery in their first 90 days. It requires five peers on the same marketplace in the same issue category. It estimates the frequency of any recovery, independent of the amount recovered.
* Cash receipts use the median difference between advice and due dates for fully settled invoices on the same marketplace, excluding credit, debit and offset cases. With fewer than three examples the invoice due date is used. Receipts past their expected date are listed separately. This projects incoming payments only.
* Demand, suggested orders and expiry risk use the Supply calculations. Projected stockout assumes the current adjusted selling rate continues without new supply. Missing costs leave exposure unpriced.
* Margin analysis compares adjacent months and shows the effect of revenue and individual cost changes on contribution. An incomplete period may explain a decline. Check the month and underlying sales before acting.
* Deduction alerts require five earlier cases within 90 days of the month start, matched by platform and category. The threshold is the median plus the larger of the median and 4.4478 times the median absolute deviation. Recorded issue descriptions drive categorization.

## Documents

Use CSV for invoices with multiple lines. Text and digital PDF extraction target labeled fields and a single product. Scans require explicit consent and a configured HTTPS `OCR_ENDPOINT` with an `OCR_TOKEN` bearer credential. The provider receives the binary PDF, JPEG or PNG and must return a JSON object with a string field named `text`. Use only an approved processor. The file limit is 1.3 MB, extracted text is limited to 100,000 characters and CSV accepts 200 rows and 50 columns.

Review the original text, SHA-256 reference, column mappings, SKU matches, deduction categories and proposed agreement terms. Only unique exact normalized identifiers or titles are matched. Correct extracted line fields before approving. Reject and resubmit if source data, mappings or agreement suggestions need changes. The review journal keeps extracted text and decisions. Preserve original files separately. Download approved JSON as a review record and use the existing validated import templates for posting. Review alone never changes books or contracts.

## Workflows and outcomes

For the example workflow select **Open discrepancy**, enter 10000 as the exclusive INR threshold, require all evidence, choose **Request claim draft** and select the finance member. Preview displays conditions against current records. Save and run manually or select hourly or daily checks. A zero amount or deadline filter disables that filter. A nonzero deadline window includes overdue records. Follow-up days set the task deadline.

The server checks schedules every minute in Indian time while it is running. Each rule runs once per active hour or day. Missed periods during downtime are not replayed. Set `ACTION_SCHEDULER=off` to disable timers. Manual runs and scheduled checks suppress identical proposals for the same rule. Reload after a journal conflict. Activity shows execution counts, changes, decisions and errors.

Only internal tasks open automatically. A second reviewer approves each draft or message after the server rechecks the source, rule, owner, destination and applicable evidence. Reject stale proposals and rerun. Approved claims enter the existing Claims workflow for separate submission. Email uses the assigned member's address and WhatsApp uses the workspace number via the existing notification providers. A provider receipt indicates acceptance only. A failed, unknown or stuck sending state needs investigation in provider logs before any new send. No automatic retry is attempted.

Complete a task to capture the change in verified recovery since it opened. Other follow-ups can record a manually reported INR amount. The recorded change does not establish causation.

## Verification

Run `npm run build`, `npm test -- --silent` and `npm run test:financial-mongo` in the backend, then `npm run build` in the web project. The Action Centre tests mock outbound services. Before enabling live integrations, verify provider configuration, privacy requirements and notification receipts in a controlled environment.

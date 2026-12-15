# Plan 04 — Claims, disputes and revenue recovery

Open **Finance → Reconciliation → Claims desk**, or open /claims. A managed claim belongs to one existing active discrepancy. Creating a workflow preserves that discrepancy's ID, history, attachments and allocations. The original discrepancy remains the financial record. The Claims desk reports only cases enrolled in the workflow.

## Operator walkthrough

1. Select a discrepancy, choose an owner, escalation contact, priority and reminder days. Create the claim. Anyone in the workspace with founder, CA or operations access can start an investigation and add internal comments. Founders and CAs manage reassignment, decisions and recoveries.
2. Review the linked PO, invoice, GRN, debit, settlement, stock and applicable agreement evidence. Resolve missing references through Investigate. Attach delivery scans, QC images or packing video. A 100% score measures the presence of configured evidence types. It does not certify authenticity.
3. Prepare a package with a customer-facing message. Review the ZIP before approval. Each version contains claim.json with scoped source records and clause excerpts, plus supporting files or HTTPS video references. Whole multi-order reports, ERP rows and internal comments are excluded. Original uploads remain in Imports. Use PDF, JPEG, PNG or MP4 files with up to 10 MB combined attachment data. Packages are stored under claims/ in the configured vault and hash-checked before download or delivery.
4. A different founder or CA must approve the version. A founder or CA must then explicitly confirm submission. The API checks the amount, current evidence, route, authorization and deadline. Changes require a new version. The former one-click dispatch, escalation and nudge endpoints are disabled outside automated tests. Downloaded drafts do not establish submission.
5. Provider acceptance requires a receipt. Delivery, acknowledgment, acceptance, rejection and recovery are separate events. Records in Failed or Unconfirmed require review of the provider's records before returning to draft. Reopen with a reason to prepare another version. A new submission has its own delivery identifier. Never resend an unconfirmed attempt without checking for an existing ticket or message.
6. Follow-ups are internal tasks. D+3 and D+7 are the UI defaults. Set up to ten increasing day offsets from submission, or leave the schedule empty. The first task goes to the owner unless already at D+7. The next tasks go to the escalation contact. Use Follow-ups or Mine and record the result in the timeline. There is no unattended external reminder email.
7. Import the bank statement through Reconciliation → Bank UTR Match. Use ISO settlement dates and real unique UTRs. Only dedicated unassigned statement credits on the same marketplace are eligible. Check the remittance advice, enter a reason and confirm the credit belongs entirely to this claim. Each credit is applied in full, with multiple credits supported. Ordinary PO payouts, ambiguous duplicate UTRs, future dates and overpayments are blocked. Existing matching bank or partial-settlement postings can be verified without booking twice. A shared transfer covering multiple claims requires manual review. Verification depends on the imported statement and finance operator confirmation, not a direct connection to a bank.
8. A claim closes when verified unreversed credits cover its entire amount. Write-offs and unverified ledger entries do not count as verified revenue. Reverse a verified credit with a reason to reopen the workflow and release the UTR. The original posting remains in the ledger.

## Delivery configuration

Set CLAIM_ROUTES to a JSON object keyed by workspace ID and marketplace. Keys are Blinkit, Zepto, Minutes, Instamart and BigBasket. Configure destinations and required documents only after validating them with the marketplace. No live destinations are supplied. Fallback checklists are internal working assumptions based on the discrepancy type. They are not published marketplace requirements.

```json
{
  "org_example": {
    "Minutes": {
      "email": "review@example.org",
      "ticket": "https://tickets.example.org/claims",
      "required": ["PO", "Invoice", "GRN", "POD_SCAN"]
    }
  }
}
```

Supported evidence keys are PO, Invoice, GRN, Settlement, Debit, Credit, SOR, Agreement, POD_SCAN, QC_PHOTO, PACKING_VIDEO and Bank. For email set RESEND_API_KEY and EMAIL_FROM using a sender verified in Resend. The API uses [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys) and [message retrieval](https://resend.com/docs/api-reference/emails/retrieve-email). The first delivery check is due after five minutes and subsequent checks run every 30 minutes for up to seven days while the latest message is awaiting delivery.

Ticket routes require a trusted HTTPS adapter and CLAIM_TICKET_TOKEN. The adapter must validate bearer authorization, scope access to the workspace, deduplicate Idempotency-Key for at least 24 hours, accept JSON containing claimId, caseId, organizationId, version, subject, text, amountPaisa, packageBase64 and sha256, and return a nonempty ticketId in a successful JSON response. Use a unique receipt per submission. Direct proprietary marketplace APIs are not bundled.

The API polls the durable queue every minute unless CLAIM_SCHEDULER=off. Keep at least one API instance running. A queued attempt is reserved by case revision. Temporary failures retry after 1, 5 and 30 minutes with the same idempotency key. Interrupted reservations expire after two minutes. Attempts stop after the deadline or 23 hours. Use MongoDB replica transactions for multi-process operation. JSON is for single-process use.

## Reply and event gateway

Set CLAIM_EVENT_SECRET to a private random value of at least 32 characters. A trusted gateway must verify upstream signatures and reply identities, map the receipt to its precise workspace and case, then POST normalized JSON to /api/claim-events. This endpoint does not accept native unsigned email payloads. Example body follows.

```json
{"organizationId":"org_example","caseId":"rec_example","receipt":"message-or-ticket-id","eventId":"unique-upstream-id","type":"reply","message":"Please provide delivery confirmation."}
```

Use delivered, bounce, reply, acknowledge, accept or reject. Send x-claim-timestamp as Unix seconds and x-claim-signature as lowercase hexadecimal HMAC-SHA256 over the timestamp, a literal dot, then JSON.stringify of the body in the same key order. The allowed timestamp skew is five minutes. Duplicate event IDs are ignored within a claim. A reply adds text to the timeline. Marking a decision requires a specific authenticated decision event or an explicit finance action. Historical messages do not overwrite newer submissions.

## Metrics and validation

Recovery percentage uses ledger recovery divided by gross managed claims. Acceptance is the proportion of submitted claims with a recorded acceptance. Average resolution time covers currently verified closures, measured from enrollment. Expired counts include overdue claims with an outstanding balance. Performance groups use the current owner, marketplace and recorded discrepancy reason. All amounts are integer paise in the API.

Run npm run build and npm test -- --silent in the backend, npm run test:financial-mongo for the isolated replica tests, and npm run build in the web project. Provider tests mock network calls. Validate the route configuration, real delivery receipts, marketplace-specific evidence, gateway signatures and statement layouts with authorized test accounts before operational use.

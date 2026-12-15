# Plan 07 — Supply desk

Open **Supply desk** at `/supply` in a live workspace as a founder, CA or operations user. Financial amounts and recall closure are limited to founders and CAs. Use a MongoDB replica set for transactional deployments. Existing imported POs and batch records remain in place. The supply journal begins with the first desk action.

## Order to settlement

1. Import the PO under Imports & Vault. Each marketplace, PO number and internal SKU has its own line. Confirm the imported version and delivery deadline or reject with evidence. To revise quantities, import the revision and select its version under Revise. Cancel pending reservations before revising. Shipped and accepted quantities constrain later versions.
2. Register the item and its EAN-13, MRP and cost in SKU Master. Create stock in Batch Registry with manufacturing and expiry dates. The warehouse name identifies the initial bin. Use Supply desk for subsequent adjustments, damage, transfers and vendor returns. Free stock across bins feeds the original registry. Once the journal manages a batch, older edit, allocation and delete operations cannot overwrite it.
3. Reserve all or part of a line from one warehouse for a dispatch date and delivery appointment. Earliest eligible expiry wins, with lot ID as tie-breaker. Eligibility uses remaining whole shelf-life percentage on the appointment date. The date-effective SKU rate card precedes the default card. Existing fallback percentages are Blinkit 70, Zepto 65, Instamart 65 and Minutes 60. BigBasket requires configuration. Verify these defaults against each contract.
4. Inspect every lot using its batch number, EAN-13, printed MRP, labeling check and evidence reference. A different user approves the inspection. Download the ASN JSON from Dispatch. Dispatch rechecks the batch and product data, gate and date window. Cancelling an undispatched shipment releases its stock, except recalled units go to quarantine. The desk records evidence references. Store the original files in the appropriate evidence system.
5. Record delivery and POD on the delivery date. Import a GRN for that shipment and link it once. The GRN must match the line, full invoiced shipment quantity and date window. Enter the accepted quantity per lot for partial receipts. Rejected units reopen PO capacity. Physical returns require a separate documented stock movement.
6. Import the payout and run the existing reconciliation workflow. Link payment advice to its payout ID in Finance desk. Supply desk shows the source IDs, unreversed linked cash and open claim amounts. Cash matched requires full accepted quantity, positive payout covered by linked receipts, no open discrepancy and intact PO and GRN references. It does not certify the contractual payout.

## Performance and stock

Fill is accepted units divided by the selected order quantity. OTIF scores fulfilled lines against the delivery deadline and counts overdue incomplete lines as misses. Undecided, rejected and pending lines are excluded. Warnings use the contracted fill target when available, with a 100% fallback and a two-day warning window. No penalty is posted automatically.

Available-to-promise excludes reserved, damaged, quarantined, expired and future-manufactured stock. Use the site-specific reservation gate to check marketplace eligibility. A recall blocks the entire lot across warehouses. Cancel outstanding reservations, document the outcome for dispatched shipments, and clear affected stock via the relevant return workflow. Closing a recall leaves that batch blocked. No marketplace notices, physical shipments or supplier orders are sent automatically.

Batch contribution allocates cash-matched net payout over accepted units using largest-remainder paise allocation. It subtracts the SKU unit cost captured at reservation. Missing cost withholds contribution. This measure excludes shared costs and differs from the management contribution in Profit intelligence.

## Demand assumptions

Daily demand uses the last 28 calendar days including today, based on imported PO creation dates. A daily entry overrides that date's estimate. Missing dates count as zero. Season, festival and promotion multipliers apply together until the chosen end date. A supplier plan sets lead time in days. Suggestions require history and a plan.

Safety stock rounds up 1.65 times the adjusted daily population standard deviation times the square root of lead time. The reorder point adds expected demand during lead time. Below or at the reorder point, replenish to lead time plus 14 days and safety stock. Excess is stock above that target. Sales at risk uses projected lead-time shortage times MRP. Expiry exposure applies the recent adjusted rate to free units in expiry order and values projected unsold units at current SKU cost. These are planning estimates with no automatic write-off.

## Audit and verification

The journal records actors, timestamps, decisions, shipment versions, evidence references and warehouse balances before and after movements. A stale workspace revision rejects a write. Export JSON for review. Stock scans and evidence must reflect the actual goods. Sandbox records are excluded from the desk.

Run `npm run build`, `npm test -- --silent` and `npm run test:financial-mongo` in the backend and `npm run build` in PulseShelf-web.

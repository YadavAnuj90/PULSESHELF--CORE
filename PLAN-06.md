# Plan 06 — Profit intelligence

Open **Profit intelligence** at `/margins` as a founder or CA in a live workspace. The operational Margin & Ads view uses payouts and current SKU costs. This monthly management report uses posted sales, dated costs and explicit expense allocations. Timing and coverage can differ between them.

## Prepare a month

1. In Finance desk, post gross sales, fees and any credit or debit notes with their GST heads. Receipts, payment advice, opening balances, withholding, claim recovery and fee offsets do not create additional sales or expense here. No source data is automatically posted.
2. Under **Sources**, split each sale into actual invoice lines. Enter quantities, amounts excluding GST, SKU, city, warehouse, dark store, category, brand, campaign and a supporting reference. The amounts must add to the sale excluding GST. Use an explicit Unassigned label where the underlying document lacks detail. Credit and debit notes inherit the original split by value and affect revenue in the posting month. They do not change units or reverse inventory cost.
3. Enter **Unit costs** under **Costs & plan**. Each SKU uses the most recent product and packaging rates effective on or before the sale date. Supply an evidence reference. Record a new rate on its effective date when costs change. Corrections require a void with a reason. Cost revisions remain in the journal.
4. Classify each finance fee in **Sources**. Only matching marketplace and GSTIN sales in that fee's posting month are eligible. Add other documented costs as shared expenses with unique references. Choose revenue, units or equal shares per eligible sale line. An invoice or dimension restriction narrows the eligible pool. Allocation uses integer paise with residual paise awarded by largest fractional remainder, breaking ties in original line order.
5. Record promotional funding or returns only if absent from sale values and credit notes. Avoid entering costs already represented by product rates or classified fees. The system cannot infer omitted expenses or prove that two differently named external documents describe the same charge. Reconcile the register against original evidence before signing off.
6. Record a monthly budget with expected revenue and amounts for all eleven cost types. Use zero for a deliberately unbudgeted cost. A missing budget leaves comparisons blank. Credit notes, unallocated costs and missing product rates are visible in the monthly evidence or exceptions. Incomplete months have no published contribution or board PDF.

## Calculation policy

These are management definitions for this workspace. All monetary inputs use decimal INR and API reports use integer paise.

| Stage | Calculation |
| --- | --- |
| Revenue | Sales plus debit notes less credit notes, excluding recorded GST |
| Net realization | Revenue less promotional funding, returns and commission |
| Gross margin | Net realization less product cost |
| CM1 | Gross margin less packaging and freight |
| CM2 | CM1 less warehouse, damage and expiry costs |
| CM3 | CM2 less advertising |
| Net contribution | CM3 less corporate overhead |
| Profit gap | Actual contribution less budgeted contribution |

Gross margin percentage uses realization. Contribution margin and break-even ACoS use revenue. Break-even ACoS is contribution before advertising divided by revenue. A negative pre-advertising result has no feasible ACoS. The variance bridge uses actual less budget for sales and budget less actual for costs. Negative impacts identify adverse drivers.

## Management review

**Founder** summarizes results and marketplace contributions. **CFO** shows costs, budget, variance and the largest adverse driver. **Breakdown** opens the invoice lines, allocation weights, denominators, effective rate and supporting entries behind a selected dimension. **Trends** shows monthly results and calendar quarters with the included months identified. Quarterly totals are withheld when an included month has unresolved inputs.

**Scenarios** compares user-defined base, best and worst assumptions for products and marketplaces without writing to the journal. Selling price excludes GST. Trade margin applies after discount. Unit costs scale with volume. Advertising and fixed expenses apply to the whole case. Percentage charges round to the nearest paisa. Break-even price is the lowest feasible unit price in paise, found by binary search. These are fixed-volume sensitivities, with no demand model.

**Audit** records independent sign-off. A reviewer cannot have entered any of the contributing documents or inputs. The report fingerprint binds the versioned calculation, source identifiers and computed lines. Changed inputs produce a draft until reviewed. Use **Signed report JSON** to reconstruct an earlier approved report at its recorded finance and cost revisions. Review is an internal approval, not a digital certificate. The three-page board PDF identifies draft or reviewed status and the report fingerprint. Protect exports as confidential cost data.

## Verification

Use a replica set for transactional MongoDB deployments. Backend checks are `npm run build`, `npm test -- --silent` and `npm run test:financial-mongo`. Build the web project with `npm run build`. The margins suite exercises rounding, historical costs, ledger reconciliation, allocation exceptions, budget variance, approvals, revision replay, concurrency, credit notes, access isolation, PDF delivery and scenario calculations.

# Plan 08 — Market intelligence

Open **Market intelligence** at `/market` as a founder or CA in a live organization. The register starts empty. Only use data you have permission to process. This module accepts workspace uploads and a signed provider feed. No marketplace scraping, customer-location probing, demo seeding or live provider activation is part of installation.

## Import and inspect

Use **Import** to download the current CSV headers, upload a file or paste data rows. Include the source name and report reference. Use ISO timestamps with time zone, six-digit Indian PINs, decimal INR, integer counts and up to 500 rows per batch. The API accepts a maximum of 300,000 CSV characters subject to server request limits. Use a MongoDB replica set for transactional imports. Invalid or duplicate observations reject the whole batch. Reload after concurrent changes.

* **Shelf** records a product observed at one marketplace, store and PIN. Use a stable product ID and a stable internal SKU. Set owner to `own` or `rival`. Map a rival to the internal SKU of the comparable own product. Product ownership, brand and SKU mapping must agree across the marketplace. Stock is measured units. Rate is units per day. Supply prices in INR and pack quantities in g, ml or each. Use yes or no for the presence of a description. Leave unavailable metrics blank. A missing listing does not establish a stockout.
* **Search** requires a preceding shelf mapping. Use the same observation timestamp, marketplace, store, PIN, keyword, channel and depth for a result snapshot. Use organic or sponsored and a unique positive rank per position. Share is observed own positions divided by declared depth. Incomplete coverage gives a lower bound. Category share is limited to the current tracked store-product assortment.
* **Ads** accepts one row per Indian calendar day, marketplace campaign ID, store, PIN, SKU and keyword. Repeat the same campaign budget on each row for that day. Split spend, impressions, clicks, orders, paid sales, organic sales and paid product costs across mutually exclusive rows. Do not repeat campaign totals for each keyword. Attribution is supplied by the reporting partner. The module does not infer incrementality or deduplicate orders across external attribution systems.

**Sources** shows the actor, observation time, source name, reliability and event details. Provider signed indicates authenticated origin. Workspace declared indicates the uploader attested permission. Neither is an independent accuracy guarantee. The JSON export contains the source register and derived views. Money in the API and export is in paise unless a field explicitly names INR. Protect exports as commercial data.

## Reading the dashboard

* Stock readings cover the interval until the next measured reading or 24 hours, whichever is shorter. Unobserved gaps are excluded. Historical availability divides covered in-stock time by total covered time. A current reading older than 24 hours becomes unknown. Stockout exposure sums covered out-of-stock hours times daily units times observed price divided by 24 where both inputs exist. This is an estimate. Suggested replenishment aims for four days of cover.
* The city and PIN heatmap shows the fraction of fresh own stock readings above zero. A gray tile means no current own readings. Opportunities identify observed stock gaps and locations where a listing check is warranted. Newly observed means first seen in this register. It does not establish a commercial launch date.
* Compare prices only across matching units. Premium is the percentage difference between own and rival unit prices, with rival unit price as denominator. Discount uses observed MRP. Listing completeness awards equal weight to title, images, description, price and pack. Unknown image or description coverage suppresses the score. Ratings and reviews compare consecutive snapshots.
* Campaign pacing divides daily spend by daily budget. Contribution deducts reported spend and attributable cost from paid sales. Organic sales are reported separately. Stock-aware signals use current observed availability. Spend without orders and negative contribution are review signals, not verified savings.

## Signed integration

Configure `MARKET_FEEDS_JSON` on the backend as a JSON object keyed by organization ID. Each entry contains a descriptive `source` string and a unique `secret` of at least 32 characters. Keep secrets server-side. A provider sends HTTPS POST requests to `/api/market-feed`. The outer JSON fields are `organizationId`, `timestamp` (13-digit Unix milliseconds as a string), `content` (the exact JSON string) and `signature`. Compute lowercase hexadecimal HMAC-SHA256 over the UTF-8 organization ID, newline, timestamp, newline and content. Requests must be within five minutes. The organization and signature are checked before processing the content.

Supported content shapes are listed below. Receipt and statement references must be unique. All timestamps inside content use ISO format with an explicit time zone.

| kind | Other fields | Result |
| --- | --- | --- |
| shelf, search, ads | csv including header | Atomic import with signed origin |
| pending | None | Outstanding user-authorized actions with request ID, campaign, platform, action and reason |
| receipt | request, ref, at, state | PAUSED, ACTIVE or FAILED for the corresponding request |
| saving | request, ref, at, from, to, baseline, actual | Provider-attested baseline and actual spend in decimal INR strings for a completed window |

Use the request ID as the provider's idempotency key. A provider must execute once even if it polls multiple times. A user explicitly authorizes the change under **Campaigns**. The request stays pending until a signed receipt arrives. A failed receipt does not change confirmed state. A pause alone earns no savings. A signed statement must follow a confirmed pause and cover a positive, non-overlapping interval before resumption. The dashboard recognizes the difference on the statement timestamp in India. The partner is responsible for substantiating the baseline. No actual ad accounts were connected during development.

## Older tools

The existing PIN monitor requires a complete measured feed with stock, status, ETA and a recent observation timestamp for live polling. The older manual override API requires complete measurements. Missing telemetry no longer invents quantities from PIN digits. The legacy stock radar and new sourced register are separate inputs. Older guardrail evaluations create recommendations and a suggested action sheet. They do not execute webhook changes or book estimated budgets as savings. Previously recorded local pause flags are treated as recommendations.

## Checks

Run `npm run build`, `npm test -- --silent` and `npm run test:financial-mongo` on the backend and `npm run build` in PulseShelf-web. The market suite covers unknown and stale availability, time coverage, rollback, source identity, competitor normalization, search results, campaign metrics, signed provider confirmations, overlap rejection and missing telemetry.

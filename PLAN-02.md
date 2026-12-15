# Plan 02 — Real integrations and data automation

## Activation

Deploy the API and web app together. Set APP_PUBLIC_URL to the public origin serving the web app. Serve production traffic over HTTPS. Keep JWT_SECRET strong, stable and private. The existing credential vault derives its encryption key from that value. Plan reauthorization or key migration before rotating it.

A founder or CA can open **Imports → Data Centre**. Each workspace has one connection per provider. Saving a replacement pauses its schedule and resets its cursor. Start with a manual sync, review archived batches, unrecognized SKUs and reconciliation results, then opt into scheduling. Disconnecting deletes the local connection and preserves receipts and imports. Revoke mailbox access separately with the provider.

No live credentials or schedules are included. The tests use isolated data and mocked provider responses. Validate actual report layouts, currencies, permissions, sender domains and accounting receipts with authorized accounts before operational use.

## Mail and attachments

Register the exact web callback `<APP_PUBLIC_URL>/imports` for each provider. Configure GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET for [Google web OAuth](https://developers.google.com/identity/protocols/oauth2/web-server) with Gmail read-only access. Configure MICROSOFT_OAUTH_CLIENT_ID and MICROSOFT_OAUTH_CLIENT_SECRET for [Microsoft authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) with delegated Mail.Read and offline_access. The Microsoft connection uses the common authority. Authorize one mailbox at a time. The latest challenge is single use and expires after ten minutes.

Pulls read [Gmail attachments](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments/get) or [Graph file attachments](https://learn.microsoft.com/en-us/graph/api/message-list-attachments?view=graph-rest-1.0). Supported sender domains are listed in src/modules/connectors/providers.ts. Review these against your actual partners. The importer checks the first Authentication-Results header for a DMARC pass aligned with the From domain. Use mail infrastructure that controls these headers. Forwarded, shared or delegated mail can fail this check. Unknown senders are skipped. Ambiguous report types stop the run for review.

For signed inbound mail, configure INBOUND_WEBHOOK_SECRET and a trusted gateway that authenticates senders before forwarding. Send x-pulseshelf-signature with a hexadecimal HMAC-SHA256 of the compact JSON. The generic endpoint /api/webhooks/inbound-email signs the normalized DTO in schema order, including defaults. The /postmark and /sendgrid suffixes accept the corresponding JSON shapes through that gateway and sign JSON.stringify of the parsed payload. Native provider signatures and multipart payloads require translation. The JSON request limit is 2 MB. The test suite includes an example.

## Marketplace and catalog contracts

Set CONNECTOR_ENDPOINTS to comma-separated, exact HTTPS URLs controlled by approved partners. Do not include credentials, queries or fragments. The allowlist applies across this deployment. Require tenant-scoped tokens on every feed. Redirects are rejected.

Blinkit, Zepto, Instamart, Flipkart Minutes and BigBasket use authorized report feeds or mailbox attachments. Partner feeds receive a bearer-authenticated GET with platform, from and to in UTC and an optional cursor. Return records in the requested half-open interval. A response has this shape.

```json
{"files":[{"name":"PO.xlsx","docType":"PO","sheetName":"Orders","contentBase64":"<base64>"}],"nextCursor":null}
```

Report types are PO, GRN, DEBIT_NOTE, CREDIT_NOTE, PAYOUT, BANK_UTR and SOR_STOCK. Use one report type per file. The file limit is 15 MB, with a maximum of 50,000 rows. Automated Excel imports combine nonempty sheets with identical headers by default. Use sheetName for a specific worksheet or upload manually. BigBasket supports tabular reports. PDF support depends on platform-specific claim patterns. For scans, optional OCR_ENDPOINT and OCR_TOKEN authorize sending the PDF to an approved HTTPS processor as application/pdf with bearer authentication. Return a JSON object containing a text string. OCR is disabled without configuration. Check OCR results against source documents.

Shopify uses [GraphQL productVariants](https://shopify.dev/docs/api/admin-graphql/latest/queries/productVariants) on the shop's myshopify.com origin with a merchant-issued Admin API token. Set SHOPIFY_API_VERSION to a supported version. Only use stores in INR where compareAtPrice is the confirmed MRP. Missing values, unmapped SKUs and duplicates block the import.

Unicommerce, EasyEcom, ERPNext, Odoo and SAP require a partner adapter that translates the native catalog to the following bearer-authenticated GET response, with optional cursor pagination.

```json
{"rows":[{"internalSku":"SKU-A","title":"Example product","mrp":129.95}],"nextCursor":null}
```

Catalog refreshes replace titles and MRP only, up to 5,000 variants. Configure verified SKU costs, tax and platform mappings first. These contracts require an authorized feed implementation on the partner side. There is no portal scraping or automatic discovery of proprietary APIs.

## Scheduling and recovery

The Nest API polls every minute unless CONNECTOR_SCHEDULER=off. Enable it on an always-on API process. Use MongoDB with transaction support for multiple processes. JSON is for single-process use. Schedules run every 15 to 1,440 minutes. The first document pull covers seven days unless a 1 to 365 day backfill is specified. Subsequent pulls overlap the previous cursor by five minutes. Expected reports are checked per pull window and missing types generate a warning. A successful empty response advances the cursor. Use a backfill for late reports.

Failed pulls retain their start time for automatic retry after 5 minutes, doubling up to 6 hours. Already committed batches remain archived. A rerun deduplicates them and retries reconciliation. A manual date range overrides the saved window. The limit is 250 attachments per run. Split larger feeds upstream. An interrupted process releases its lease by expiry after 15 minutes. The Data Centre exposes the latest 25 receipts, including errors, schedule status, missing types and duplicate counts.

## Accounting

Accounting actions are manual under Settings. TallyPrime requires an approved XML import URL. Only explicitly allowlisted localhost or 127.0.0.1 Tally addresses may use HTTP. Use a protected bridge. [Zoho Books journal posting](https://www.zoho.com/books/api/v3/journals/) uses the India endpoint, organization ID, current access token and a ZOHO_LEDGER_IDS JSON map of ledger names to account ID strings. Renew the Zoho token manually. Recovery reversals are supported only for Tally.

Review the full settlement journal and prior postings before sending. A posting reservation blocks an identical payload after success or an unconfirmed attempt. A changed cumulative journal can include prior transactions. Verify uncertain receipts with the external ledger before any further action. No automatic accounting posts or automatic reversal of external entries occur.

## Verification

Run npm run build, npm test -- --silent and npm run test:financial-mongo in the backend. Run npm run build in the web project. The replica test launches a disposable MongoDB replica and exercises financial history and connector automation.

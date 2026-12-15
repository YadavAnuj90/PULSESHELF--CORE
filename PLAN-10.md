# Plan 10 — Enterprise controls and release guide

## Local acceptance

Build both projects with `npm ci` and `npm run build` in each checkout. From the backend run `npm test -- --silent`, `npm run test:financial-mongo`, `node scripts/recovery.cjs drill` and `node scripts/benchmark.cjs`. The last two commands create isolated synthetic datasets. The benchmark starts its own loopback server, checks 60 authenticated requests with four concurrent clients and validates totals across 1,000 cases. Set `BENCH_P95_MS` for an agreed test-host target. Results from this JSON-store run cannot establish MongoDB capacity.

## Workspace guide

* Open Control room at `/enterprise`. Tour progress, saved filters and visible metrics are local to this browser, account and entity. The claim-date filter applies to Dashboard, Portfolio and Control room in the same browser tab. Other dates, inventory and statutory reports keep their own cutoffs. The portfolio PDF remains a full report.
* Reports uses the reconciliation ledger. Select a PO to see the balance formula and open the investigation. Search by PO, SKU, issue or ID. The report returns 25 rows per page. Aggregation and sorting still process all matches in memory. Source imports now write in 500-record batches. Existing upload size limits remain.
* Owners assign department profiles to selected members in Access. A profile can only restrict the underlying role. Choose all allowed modules, including overview and enterprise if needed. Access to aggregated modules includes their cross-module summaries. Restrictions are at module level within an organization. Use separate entities for record isolation. Users with restricted profiles are excluded from cross-entity reporting for that entity. Reviewer permission permits changes in approval modules, while their existing independent-review checks still apply. There is no arbitrary multi-level approval designer.
* Internal tickets are visible to finance members with Control room access. Select multiple tickets to assign, change state and append a note. Owner-controlled retention is based on last update and applies only to closed tickets. Purge requires explicit confirmation. Export audit CSV separately. Support records are included in workspace export and erasure.
* Subscription displays the current catalog, paid end date and recent invoices. Failed payment events leave paid access unchanged. A subsequent capture can activate the order. New paid terms extend by calendar month or year. Expired terms restrict protected mutations, leaving account, billing and support access. Existing plans without a recorded end date are not retroactively expired. Reconcile those contracts before launch. SKU limits apply to manual creation and CSV import. No new automatic debit or cancellation service is enabled.

## API contract

Use the existing bearer token or same-origin session cookie. Requests and responses use JSON unless noted. Keep enabled endpoints behind TLS. POST commands validate the active membership and workspace. Monetary fields ending in Paisa are integers. Summary values are INR except the percentage rate.

| Endpoint | Inputs and behavior |
|---|---|
| GET /api/enterprise/account | Profile, plan, limits and paid term |
| GET /api/enterprise | Optional from and to in YYYY-MM-DD, platform, status, q, page from 1, sort by amount, date or due. Returns rows, summary, count, tickets, invoice summaries and roles |
| POST /api/enterprise | Send kind create with subject and details, or change with ids, owner, status and note. Status accepts Open, Investigating or Closed |
| POST /api/enterprise | Owner commands include policy with users, profile, department, read, write, approve and reset. Module keys come from areas in the report. Retention accepts kind retention with days 30–3650. Purge accepts kind purge with confirm equal to DELETE CLOSED TICKETS |
| GET /api/audit-logs/export | Download CSV. Optional action, resourceType and q |
| GET /api/auth/security | Enrollment, remaining recovery count, last sign-in and session version |
| POST /api/auth/security | Submit password with kind start, enable, disable or revoke. Start returns a private key for five minutes. Enable and disable require code. Save the returned recovery codes once. Sign in again after changes |
| POST /api/auth/login | Email, password and optional code. Enrolled accounts require a fresh code or unused recovery code |
| POST /api/auth/logout | Revoke the presented token and clear the login cookie |
| POST /api/auth/sso/start | Returns the identity provider URL and sets a temporary cookie |
| GET /api/auth/sso/callback | Identity provider redirect, followed by POST /api/auth/sso/finish with optional code |
| GET /api/health/status | Live API and database read. A failed read returns 503 |
| GET /api/health/metrics | Bearer METRICS_TOKEN. Per-process request and 5xx counts, latest 1,000 request p95, uptime and memory |

## Provisioning and recovery

1. Store a separate stable random IDENTITY_KEY in a secret manager before enrollment. Without it the implementation derives the encryption key from JWT_SECRET. Changing the derivation key without migrating enrolled factors prevents their use. Preserve recovery codes and back up key material separately.
2. Set OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and OIDC_REDIRECT_URI to the registered HTTPS provider configuration. Use the same public origin for the web app and callback through the API proxy. Set APP_PUBLIC_URL to that origin. OIDC_SUBJECTS is a JSON map from lowercase verified email to the exact provider subject for pre-existing accounts. Password sign-in remains available. Validate with a staging tenant before rollout.
3. Collect production JSON logs from stdout and stderr. Correlate errors using X-Request-ID. Send health probes and protected metrics to the monitoring platform. Configure alerts for unavailable reads, rising failure rate, queue backlog and overdue backups. The public status page does not measure third-party systems.
4. Set MONGODB_URI to a named application database on a replica set, BACKUP_DIR to durable storage and BACKUP_KEY to 32 random bytes encoded as 64 hex characters. Run `node scripts/recovery.cjs backup`. Only completed .psb archives are usable. The suspended Kubernetes example in ops/backup-cronjob.yaml requires an image digest, secret and writable volume. Verify a manual backup and off-site copy before enabling its daily schedule. Back up object storage independently. The logical archive covers ordinary Mongo collections and indexes, excluding server configuration, validators, users and external files. Avoid schema changes during backup.
5. For a recovery exercise, use an isolated RESTORE_URI pointing to a new empty database named ps_restore_ followed by a unique suffix. Run `node scripts/recovery.cjs restore /path/to/archive.psb` with the matching key. Verify counts, index definitions, ledger totals, audit checks and object references before directing traffic to a recovered instance. Discard incomplete restore targets. Record recovery time and data loss against agreed business targets.
6. Both release workflows verify builds and require a manual main-branch dispatch to publish or roll back an image. Configure GitHub production environment reviewers, package permissions and an HTTPS DEPLOY_URL with DEPLOY_TOKEN. The deployment service must accept image and operation and return healthy true after checking readiness. The web container assumes backend on port 4000 at build time. Use the previous verified digest for rollback and check database compatibility before changing versions.

## Remaining release gates

Run Docker builds and rollback in staging, exercise real identity and billing providers, verify backup storage and alert delivery, load test representative imports and MongoDB traffic, and complete accessibility and independent security reviews. Get documented acceptance thresholds and sign-off before production. The public help example is illustrative. Publish customer case studies only after obtaining evidence and permission.

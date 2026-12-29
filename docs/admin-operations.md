# Owner admin operational views: evidence and boundaries

Routes: `GET /api/admin/operations/publications`, `/billing`, `/status`. Only exact configured owner, active initialized ADMIN and unexpired matching session-version. All DB reads use repeatable-read/read-only transactions and 3s local statement timeout. No identity selectors, arbitrary provider messages, tokens, private post text or remote destination URLs. Every route is private/non-cacheable. DB/schema failure is 503, not an empty success.

## Metric and action provenance

| View | Actual source | Meaning and limit |
|---|---|---|
| Users/new this month (existing dashboard) | users role USER, auth_initialized, owner excluded, created_at in Moscow month | Current registered rows, not verified historical signups or LIVE denominator. |
| Payment summary / active local period | selected TEST or LIVE invoices, exact payment binding, current billing period and entitlement, Moscow month of confirmed_at | Local ledger only; gross recorded kopecks, not net/MRR/refund reconciliation. Explicit LIVE is a separately selected local ledger, even when TEST configuration is active. No mode is null, not zero. |
| Payment rows | mode-specific invoice, payment, period, entitlement with matching composite scope | One actual invoice; pending, local receipt or inconsistent. Current, future and expired credited periods remain distinct. Period status is this invoice's credited period, not total account write-access or automatic entitlement. No charge, confirmation, refund or subscription mutations. |
| Invoice → recorded confirmation | Distinct current managed agents with invoices created in the selected mode in current Moscow month, subset with exact same-invoice/user/mode local confirmed payment by snapshot and confirmation not before invoice creation | Local invoice-cohort conversion, **not signup/traffic-to-paid conversion**. Numerator/denominator separately; null percent when no invoices. A missing matching receipt does not prove a bank payment did not occur. |
| First recorded paid period uninterrupted renewal | Earliest locally confirmed receipt, valid bound first period with no overlapping valid period and no tied first receipt; denominator only assessable first periods ending by DB clock; distinct valid next period starting exactly at first end and confirmed by that end | Local lifetime first-period renewal, **not commercial retention, churn or future income**. In-progress first periods and unassessable first period records separate; null percent if none matured. TEST is visibly separate; no claim independent provider reconciliation. |
| Success/failure daily series (existing dashboard) | valid local published_at/remote receipt per target, current failure last_attempt_at, dates Europe/Moscow | Recorded current projection; not missing historical failed attempts or external readback. |
| Queue/attention | publications, owner/post/target/account consistency, current schedule, local status/error category and last/next attempt times | Bounded per-publication row view, not per-target aggregate. Scope mismatch, ambiguous, incomplete receipt and in-flight work remain visible independently of other histories. Attention is a current DB projection, not a notification delivery/read history. |
| Overdue / dispatch blocked | max scheduled_at/next_retry_at on current target, 15 minutes under DB clock; config interlock | Due while blocked has its own label, not a live-service outage. |
| DB | authorized actual snapshot queries | REACHABLE only on successful relevant queries, otherwise 503. |
| Redis | one explicit bounded read-only PING plus driver connection handshake on separately owned finite producer-style connection | Reachability and measured connect+PING latency, unavailable on actual failed attempt, unknown on configuration failure. No BullMQ init, job replay, key inspection or send. |
| Response | server monotonic elapsed during these reads and Redis probe | Not browser/network RTT or application-wide p95. |
| Worker / queue mirror | no durable heartbeat or actual mirror read in current implementation | UNKNOWN; publication interlock is BLOCKED_CONFIG/ENABLED_CONFIG, not process liveness or proof worker stopped. |
| Web resources | process.memoryUsage and process.uptime from current web process | Not VPS/host totals, cgroup remaining capacity or other containers. |
| Social account statuses | grouped current managed-agent local social_accounts.connection_status | Current local record, CONNECTED split into enabled/disabled (neither proves provider readiness), no provider API revalidation. |
| Last recorded publication per provider | max published_at of scope-consistent PUBLISHED row with nonblank remote receipt and no future timestamp | Stored receipt only, null if no recorded evidence; not external delivery/availability. |
| Host/provider health | no actual probe or privileged runtime access | UNKNOWN/not checked, never fake healthy. |

Page limit defaults 50, caps 100, stable keyset order by exact DB microsecond timestamp and ID; cursor bound to view/filter/mode. Publication mode and billing mode are not the same. The same managed registered-agent population as dashboard is used (exact configured owner and uninitialized records excluded); no private data exported.

No mutation/retry is enabled by these read routes. The necessary retry operation must recheck the selected row, its history, user/provider binding and billing under owner-domain locks, reject ambiguity, append an independent typed admin audit event, and leave the dispatcher interlock intact.

## Verification

Focused pure shape/query/cursor/redaction and actual handler (synthetic transaction, no IO) tests; Redis with injected fake finite connection including late success and failure. Native integration file uses existing disposable fixture gate and exercises actual PostgreSQL query and Redis PING in isolated CI only. No local native fixture run or actual accept/provider credentials supplied in this patch.

import { and, eq, gt, sql } from 'drizzle-orm';
import { getDb } from '../../db/index.ts';
import { sessions, users } from '../../db/schema.ts';
import type { BillingMode } from '../contracts/billing.ts';
import { readM2Features } from './auth/account-config.ts';
import { ForbiddenError, rejectIdentitySelectors } from './auth/access.ts';
import { requestCookie, UnauthorizedError } from './auth/owner.ts';
import { SESSION_COOKIE_NAME, sessionTokenHash } from './auth/session.ts';
import { getOwnerEmail } from './env.ts';
import { publicationBlocked } from './publication-interlock.ts';

export function dashboardBillingMode(env: Record<string, string | undefined> = process.env): BillingMode | null {
  const mode = env.LENTARO_BILLING_MODE;
  return readM2Features(env).kind === 'ENFORCED' && (mode === 'TEST' || mode === 'LIVE') ? mode : null;
}

// One aggregate row, seven calendar days, no identifiers, post text, provider
// diagnostics or credentials returned. Only the billing ledger has mode
// provenance: other projections deliberately describe the current database.
function aggregateSql(ownerEmail: string, mode: BillingMode | null) {
  return sql`
    WITH clock AS (
      SELECT transaction_timestamp() AS ts,
        (transaction_timestamp() AT TIME ZONE 'Europe/Moscow')::date AS today,
        (date_trunc('month', transaction_timestamp() AT TIME ZONE 'Europe/Moscow')
          AT TIME ZONE 'Europe/Moscow') AS month_start
    ),
    registered AS MATERIALIZED (
      SELECT id, created_at FROM users
      WHERE role = 'USER' AND auth_initialized AND lower(trim(email)) <> ${ownerEmail}
    ),
    ledger AS MATERIALIZED (
      SELECT DISTINCT i.id AS invoice_id, p.id AS payment_id, i.user_id, i.mode, i.amount_kopeks, p.confirmed_at
      FROM billing_invoices i
      JOIN billing_payments p ON p.invoice_id=i.id AND p.user_id=i.user_id AND p.mode=i.mode
      JOIN registered u ON u.id=i.user_id
      CROSS JOIN clock
      WHERE i.mode::text = ${mode} AND i.status='CONFIRMED' AND i.currency='RUB'
        AND i.amount_kopeks > 0 AND p.confirmed_at <= clock.ts
    ),
    paid AS (
      SELECT DISTINCT l.user_id FROM ledger l
      JOIN billing_periods b ON b.payment_id=l.payment_id AND b.user_id=l.user_id AND b.mode=l.mode
      JOIN billing_entitlements e ON e.user_id=l.user_id AND e.mode=l.mode
      CROSS JOIN clock
      WHERE b.starts_at <= clock.ts AND clock.ts < b.ends_at AND clock.ts < e.paid_through
    ),
    publication_scope AS MATERIALIZED (
      SELECT p.user_id, p.post_target_id, p.status, p.provider_error_code, p.published_at,
        p.provider_remote_id, p.last_attempt_at,
        (t.id IS NOT NULL AND po.id IS NOT NULL AND a.id IS NOT NULL) AS scope_consistent,
        (t.id IS NOT NULL AND po.id IS NOT NULL AND a.id IS NOT NULL
          AND t.active IS TRUE AND po.status='READY' AND t.scheduled_at IS NOT NULL
          AND p.scheduled_at=t.scheduled_at) AS current_eligible,
        CASE WHEN p.scheduled_at IS NOT NULL THEN GREATEST(p.scheduled_at, p.next_retry_at) END AS due_at
      FROM publications p
      JOIN registered u ON u.id=p.user_id
      LEFT JOIN post_targets t ON t.id=p.post_target_id AND t.post_id=p.post_id
      LEFT JOIN posts po ON po.id=p.post_id AND po.user_id=p.user_id
      LEFT JOIN social_accounts a ON a.id=t.social_account_id AND a.user_id=p.user_id AND a.provider=p.provider
    ),
    per_target AS MATERIALIZED (
      SELECT p.user_id, p.post_target_id,
        bool_or(NOT p.scope_consistent) AS scope_mismatch,
        bool_or(p.status='FAILED' AND p.provider_error_code='AMBIGUOUS_DELIVERY') AS ambiguous,
        bool_or(p.status='PUBLISHED' AND (p.published_at IS NULL OR p.published_at > clock.ts
          OR p.provider_remote_id IS NULL OR trim(p.provider_remote_id)='')) AS incomplete_receipt,
        min(p.published_at) FILTER (WHERE p.scope_consistent AND p.status='PUBLISHED' AND p.published_at <= clock.ts
          AND p.provider_remote_id IS NOT NULL AND trim(p.provider_remote_id)<>'') AS receipt_at,
        bool_or(p.current_eligible AND p.status='REQUIRES_RECONNECT') AS reconnect,
        bool_or(p.current_eligible AND p.status='BILLING_HOLD') AS billing_hold,
        bool_or(p.status='PUBLISHING') AS publishing,
        bool_or(p.current_eligible AND p.status IN ('SCHEDULED','QUEUED')) AS pending,
        bool_or(p.current_eligible AND p.status IN ('SCHEDULED','QUEUED') AND p.due_at <= clock.ts AND clock.ts - p.due_at < interval '15 minutes') AS due_now,
        bool_or(p.current_eligible AND p.status IN ('SCHEDULED','QUEUED') AND clock.ts - p.due_at >= interval '15 minutes') AS overdue,
        bool_or(p.current_eligible AND p.status='FAILED' AND p.provider_error_code IS DISTINCT FROM 'AMBIGUOUS_DELIVERY') AS failed,
        max(p.last_attempt_at) FILTER (WHERE p.current_eligible AND p.status='FAILED'
          AND p.provider_error_code IS DISTINCT FROM 'AMBIGUOUS_DELIVERY' AND p.last_attempt_at <= clock.ts) AS failure_at
      FROM publication_scope p
      CROSS JOIN clock
      GROUP BY p.user_id, p.post_target_id
    ),
    classified AS (
      SELECT receipt_at, failure_at, scope_mismatch, publishing AS unresolved_publishing,
        CASE WHEN ambiguous OR incomplete_receipt THEN 'ambiguous'
          WHEN receipt_at IS NOT NULL THEN 'published'
          WHEN reconnect THEN 'reconnect'
          WHEN billing_hold THEN 'billing_hold'
          WHEN publishing THEN 'publishing'
          WHEN pending THEN CASE WHEN overdue THEN 'overdue' WHEN due_now THEN 'due_now' ELSE 'pending' END
          WHEN failed THEN 'failed'
          ELSE 'other' END AS state
      FROM per_target
    ),
    days AS (
      SELECT clock.today - g.n AS day FROM clock CROSS JOIN generate_series(0,6) AS g(n)
    ),
    daily AS (
      SELECT days.day,
        count(*) FILTER (WHERE c.receipt_at IS NOT NULL AND (c.receipt_at AT TIME ZONE 'Europe/Moscow')::date = days.day)::text AS recorded_success,
        count(*) FILTER (WHERE c.state='failed' AND (c.failure_at AT TIME ZONE 'Europe/Moscow')::date = days.day)::text AS current_failed
      FROM days LEFT JOIN classified c ON
        (c.receipt_at IS NOT NULL AND (c.receipt_at AT TIME ZONE 'Europe/Moscow')::date = days.day)
        OR (c.state='failed' AND (c.failure_at AT TIME ZONE 'Europe/Moscow')::date = days.day)
      GROUP BY days.day
    )
    SELECT clock.ts AS as_of, (clock.month_start AT TIME ZONE 'Europe/Moscow')::date::text AS month,
      (SELECT count(*)::text FROM registered) AS registered_total,
      (SELECT count(*)::text FROM registered WHERE created_at >= clock.month_start AND created_at <= clock.ts) AS new_accounts,
      (SELECT count(*)::text FROM paid) AS paid_count,
      (SELECT count(*)::text FROM ledger WHERE confirmed_at >= clock.month_start) AS receipt_count,
      (SELECT coalesce(sum(amount_kopeks::numeric),0)::text FROM ledger WHERE confirmed_at >= clock.month_start) AS gross_kopeks,
      (SELECT count(*)::text FROM classified WHERE state='failed') AS current_failed,
      (SELECT count(*)::text FROM classified WHERE state='ambiguous') AS ambiguous,
      (SELECT count(*)::text FROM classified WHERE state='reconnect') AS reconnect,
      (SELECT count(*)::text FROM classified WHERE state='billing_hold') AS billing_hold,
      (SELECT count(*)::text FROM classified WHERE state='publishing') AS publishing,
      (SELECT count(*)::text FROM classified WHERE unresolved_publishing) AS unresolved_publishing,
      (SELECT count(*)::text FROM classified WHERE receipt_at IS NOT NULL) AS recorded_receipts,
      (SELECT count(*)::text FROM classified WHERE state='due_now') AS due_now,
      (SELECT count(*)::text FROM classified WHERE state='overdue') AS overdue,
      (SELECT count(*)::text FROM classified WHERE scope_mismatch) AS scope_anomalies,
      (SELECT count(*)::text FROM classified WHERE state='failed' AND failure_at IS NULL) AS undated_failed,
      (SELECT json_agg(json_build_object('day', day::text, 'recorded_success', recorded_success, 'current_failed', current_failed) ORDER BY day) FROM daily) AS days
    FROM clock
  `;
}

function integral(raw: unknown): string {
  if (typeof raw !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(raw)) throw new Error('DASHBOARD_AGGREGATE_INVALID');
  return raw;
}
function count(raw: unknown): number {
  const value = Number(integral(raw));
  if (!Number.isSafeInteger(value)) throw new Error('DASHBOARD_AGGREGATE_INVALID');
  return value;
}
function dayString(raw: unknown): string {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error('DASHBOARD_AGGREGATE_INVALID');
  const date = new Date(raw + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== raw) throw new Error('DASHBOARD_AGGREGATE_INVALID');
  return raw;
}

export function shapeDashboard(row: Record<string, unknown>, mode: BillingMode | null, blocked: boolean) {
  const date = row.as_of instanceof Date ? row.as_of : typeof row.as_of === 'string' ? new Date(row.as_of) : new Date(NaN);
  if (!Number.isFinite(date.getTime()) || !Array.isArray(row.days) || row.days.length !== 7) throw new Error('DASHBOARD_AGGREGATE_INVALID');
  const moscowToday = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  const monthStartMoscow = dayString(row.month);
  if (monthStartMoscow !== moscowToday.slice(0, 7) + '-01') throw new Error('DASHBOARD_AGGREGATE_INVALID');
  const history = row.days.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error('DASHBOARD_AGGREGATE_INVALID');
    const day = dayString(item.day);
    const expected = new Date(Date.parse(moscowToday + 'T00:00:00Z') - (6 - index) * 86_400_000).toISOString().slice(0, 10);
    if (day !== expected) throw new Error('DASHBOARD_AGGREGATE_INVALID');
    return {
      dayMoscow: day,
      recordedSuccessfulTargets: count(item.recorded_success),
      currentFailedTargetsByLastAttempt: count(item.current_failed),
      historicalFailedTargets: null,
    };
  });
  const registered = count(row.registered_total);
  const createdThisMonth = count(row.new_accounts);
  const paidCount = count(row.paid_count);
  const receiptCount = count(row.receipt_count);
  const gross = integral(row.gross_kopeks);
  if (createdThisMonth > registered || paidCount > registered || (receiptCount === 0) !== (gross === '0')) throw new Error('DASHBOARD_AGGREGATE_INVALID');
  const dueNow = count(row.due_now);
  const overdue = count(row.overdue);
  if (!Number.isSafeInteger(dueNow + overdue)) throw new Error('DASHBOARD_AGGREGATE_INVALID');

  return {
    asOf: date.toISOString(),
    timeZone: 'Europe/Moscow' as const,
    monthStartMoscow,
    users: {
      scope: 'CURRENT_DATABASE_UNCLASSIFIED' as const,
      registered,
      createdThisMonth,
      // created_at is not a verified signup event; neither users nor
      // publications record TEST/LIVE fixture provenance.
      newAccountBasis: 'CURRENT_INITIALIZED_USER_ROWS_BY_CREATED_AT' as const,
      liveRegistered: null,
    },
    billing: {
      scope: 'CURRENT_DATABASE_SELECTED_BILLING_MODE' as const,
      status: mode === null ? 'CONFIG_UNAVAILABLE' : 'LOCAL_LEDGER_ONLY',
      mode,
      recordedActivePaidUsers: mode !== null ? paidCount : null,
      confirmedReceiptCount: mode !== null ? receiptCount : null,
      grossConfirmedKopeks: mode !== null ? gross : null,
      currency: 'RUB' as const,
      paidSharePercent: null,
      paidShareReason: 'MODE_SPECIFIC_USER_DENOMINATOR_UNAVAILABLE' as const,
      // No refund/reconciliation source is present in this schema; the
      // unexpired local paid periods are not independently verified entitlements.
      refunds: null,
      netReceipts: null,
      providerReconciled: false,
      mrr: null,
    },
    publications: {
      scope: 'CURRENT_DATABASE_UNCLASSIFIED' as const,
      dispatchBlocked: blocked,
      currentFailedTargets: count(row.current_failed),
      ambiguousTargets: count(row.ambiguous),
      // An inconsistent persisted owner/post/target/provider relationship is
      // a separate scope anomaly, not a confirmed failure/success. It can
      // overlap an unresolved ambiguity or valid historical outcome.
      scopeAnomalyTargets: count(row.scope_anomalies),
      reconnectTargets: count(row.reconnect),
      billingHoldTargets: count(row.billing_hold),
      publishingTargets: count(row.publishing),
      // Independent, non-additive facts: the same target may have a valid
      // recorded receipt and unresolved publishing / ambiguity history.
      // Do not infer safety from the receipt, or erase it from history.
      unresolvedPublishingTargets: count(row.unresolved_publishing),
      recordedReceiptTargets: count(row.recorded_receipts),
      diagnosticsNonAdditive: true as const,
      dueNowPendingTargets: blocked ? null : dueNow,
      overduePendingTargets: blocked ? null : overdue,
      duePendingWhileBlocked: blocked ? dueNow + overdue : null,
      overdueThresholdMinutes: 15,
      undatedCurrentFailedTargets: count(row.undated_failed),
      historyBasis: 'CURRENT_TARGET_SNAPSHOT_INDEPENDENT_EARLIEST_VALID_RECEIPT_AND_LATEST_CURRENT_FAILURE_ATTEMPT' as const,
      history,
      externallyVerified: false,
    },
    analytics: {
      conversion: null,
      retention: null,
    },
  };
}

export async function readAdminDashboard(request: Request) {
  // Existing withAdmin invokes legacy owner bootstrap (UPDATE) before its
  // transaction, even for GET. This endpoint must never bootstrap or mutate.
  rejectIdentitySelectors(request);
  if (new URL(request.url).search || request.method !== 'GET') throw new ForbiddenError();
  const rawToken = requestCookie(request, SESSION_COOKIE_NAME);
  if (!rawToken) throw new UnauthorizedError();
  const ownerEmail = getOwnerEmail();
  const tokenHash = sessionTokenHash(rawToken);
  const mode = dashboardBillingMode();
  const blocked = publicationBlocked();
  return getDb().transaction(async tx => {
    // Limit local statement lifetime; this changes transaction config only.
    await tx.execute(sql`set local statement_timeout = '3000ms'`);
    const [actor] = await tx.select({
      role: users.role,
      exactOwner: sql<boolean>`${users.email} = ${ownerEmail}`,
    }).from(sessions).innerJoin(users, eq(sessions.userId, users.id))
      .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, sql<Date>`transaction_timestamp()`),
        eq(sessions.sessionVersion, users.sessionVersion), eq(users.authInitialized, true),
        eq(users.accessState, 'ACTIVE'))).limit(1);
    if (!actor) throw new UnauthorizedError();
    if (actor.role !== 'ADMIN' || actor.exactOwner !== true) throw new ForbiddenError();
    const result = await tx.execute(aggregateSql(ownerEmail, mode));
    if (result.rows.length !== 1) throw new Error('DASHBOARD_AGGREGATE_INVALID');
    return shapeDashboard(result.rows[0], mode, blocked);
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

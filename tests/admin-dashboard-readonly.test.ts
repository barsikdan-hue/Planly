import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dashboardBillingMode, shapeDashboard } from '../lib/server/admin-dashboard-readonly.ts';

const row = {
  as_of: '2026-12-31T21:00:00.000Z', month: '2027-01-01',
  registered_total: '4', new_accounts: '1', paid_count: '1', receipt_count: '2', gross_kopeks: '200000',
  current_failed: '2', ambiguous: '1', reconnect: '1', billing_hold: '1', publishing: '1',
  unresolved_publishing: '3', recorded_receipts: '4',
  due_now: '1', overdue: '2', undated_failed: '1', scope_anomalies: '1',
  days: Array.from({length: 7}, (_, index) => ({
    day: index < 6 ? '2026-12-' + String(index + 26) : '2027-01-01', recorded_success: index === 6 ? '2' : '0',
    current_failed: index === 6 ? '1' : '0',
  })),
};

test('dashboard billing mode is server-selected, legacy or invalid configuration is unavailable', () => {
  const enforced = { LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true' };
  assert.equal(dashboardBillingMode({...enforced, LENTARO_BILLING_MODE: 'TEST'}), 'TEST');
  assert.equal(dashboardBillingMode({...enforced, LENTARO_BILLING_MODE: 'LIVE'}), 'LIVE');
  assert.equal(dashboardBillingMode({...enforced, LENTARO_BILLING_MODE: 'live'}), null);
  assert.equal(dashboardBillingMode({ LENTARO_BILLING_MODE: 'LIVE' }), null);
  assert.equal(dashboardBillingMode({ ...enforced, LENTARO_BILLING_ENFORCEMENT_ENABLED: 'false', LENTARO_BILLING_MODE: 'LIVE' }), null);
});

test('dashboard labels database-only users/publications, mode-specific gross, no inferred conversion or history', () => {
  const result = shapeDashboard(row, 'TEST', false);
  assert.equal(result.users.scope, 'CURRENT_DATABASE_UNCLASSIFIED');
  assert.equal(result.users.registered, 4);
  assert.equal(result.users.createdThisMonth, 1);
  assert.equal(result.billing.mode, 'TEST');
  assert.equal(result.billing.recordedActivePaidUsers, 1);
  assert.equal(result.billing.grossConfirmedKopeks, '200000');
  assert.equal(result.billing.confirmedReceiptCount, 2);
  assert.equal(result.billing.paidSharePercent, null);
  assert.equal(result.billing.refunds, null);
  assert.equal(result.billing.netReceipts, null);
  assert.equal(result.publications.scope, 'CURRENT_DATABASE_UNCLASSIFIED');
  assert.equal(result.publications.currentFailedTargets, 2);
  assert.equal(result.publications.ambiguousTargets, 1);
  // Diagnostics and valid recorded receipts may overlap a target; the
  // exclusive ordinary state must not erase the independent diagnostics.
  assert.equal(result.publications.publishingTargets, 1);
  assert.equal(result.publications.unresolvedPublishingTargets, 3);
  assert.equal(result.publications.recordedReceiptTargets, 4);
  assert.equal(result.publications.diagnosticsNonAdditive, true);
  assert.equal(result.publications.scopeAnomalyTargets, 1);
  assert.equal(result.publications.dueNowPendingTargets, 1);
  assert.equal(result.publications.overduePendingTargets, 2);
  assert.equal(result.publications.history[6].recordedSuccessfulTargets, 2);
  assert.equal(result.publications.history[6].currentFailedTargetsByLastAttempt, 1);
  assert.equal(result.publications.history[6].historicalFailedTargets, null);
  assert.equal(result.analytics.conversion, null);
  assert.equal(result.analytics.retention, null);
});

test('blocked publication guard is not an outage; undefined billing never becomes a zero', () => {
  const result = shapeDashboard(row, null, true);
  assert.equal(result.billing.status, 'CONFIG_UNAVAILABLE');
  assert.equal(result.billing.recordedActivePaidUsers, null);
  assert.equal(result.billing.grossConfirmedKopeks, null);
  assert.equal(result.publications.dispatchBlocked, true);
  assert.equal(result.publications.dueNowPendingTargets, null);
  assert.equal(result.publications.overduePendingTargets, null);
  assert.equal(result.publications.duePendingWhileBlocked, 3);
});

// Lightweight structural guard only: native SQL with adversarial fixtures is
// checked separately by the explicit PG integration runner.
test('SQL scopes current targets without dropping historical receipts or unresolved ambiguity', () => {
  const source = readFileSync(new URL('../lib/server/admin-dashboard-readonly.ts', import.meta.url), 'utf8');
  assert.match(source, /LEFT JOIN post_targets t ON t\.id=p\.post_target_id AND t\.post_id=p\.post_id/);
  assert.match(source, /LEFT JOIN posts po ON po\.id=p\.post_id AND po\.user_id=p\.user_id/);
  assert.match(source, /LEFT JOIN social_accounts a ON a\.id=t\.social_account_id AND a\.user_id=p\.user_id AND a\.provider=p\.provider/);
  assert.match(source, /t\.active IS TRUE AND po\.status='READY' AND t\.scheduled_at IS NOT NULL\s+AND p\.scheduled_at=t\.scheduled_at\) AS current_eligible/);
  assert.match(source, /bool_or\(p\.current_eligible AND p\.status='FAILED' AND p\.provider_error_code IS DISTINCT FROM 'AMBIGUOUS_DELIVERY'\) AS failed/);
  assert.match(source, /max\(p\.last_attempt_at\) FILTER \(WHERE p\.current_eligible AND p\.status='FAILED'/);
  assert.match(source, /bool_or\(p\.status='FAILED' AND p\.provider_error_code='AMBIGUOUS_DELIVERY'\) AS ambiguous/);
  assert.match(source, /min\(p\.published_at\) FILTER \(WHERE p\.scope_consistent AND p\.status='PUBLISHED'/);
  assert.match(source, /bool_or\(NOT p\.scope_consistent\) AS scope_mismatch/);
  assert.match(source, /FROM classified WHERE scope_mismatch\) AS scope_anomalies/);
});

test('SQL retry clock and 15-minute threshold agree with the existing queue probe, owner authority is exact', () => {
  const source = readFileSync(new URL('../lib/server/admin-dashboard-readonly.ts', import.meta.url), 'utf8');
  assert.match(source, /GREATEST\(p\.scheduled_at, p\.next_retry_at\)/);
  assert.match(source, /p\.due_at <= clock\.ts AND clock\.ts - p\.due_at < interval '15 minutes'/);
  assert.match(source, /clock\.ts - p\.due_at >= interval '15 minutes'/);
  assert.match(source, /exactOwner: sql<boolean>`\$\{users\.email\} = \$\{ownerEmail\}`/);
  assert.match(source, /auth_initialized AND lower\(trim\(email\)\) <> \$\{ownerEmail\}/);
});

test('SQL keeps raw unresolved publishing and valid receipts independent of exclusive actionable classification', () => {
  const source = readFileSync(new URL('../lib/server/admin-dashboard-readonly.ts', import.meta.url), 'utf8');
  assert.match(source, /SELECT receipt_at, failure_at, scope_mismatch, publishing AS unresolved_publishing,/);
  assert.match(source, /FROM classified WHERE unresolved_publishing\) AS unresolved_publishing/);
  assert.match(source, /FROM classified WHERE receipt_at IS NOT NULL\) AS recorded_receipts/);
  assert.match(source, /count\(\*\) FILTER \(WHERE c\.receipt_at IS NOT NULL AND \(c\.receipt_at AT TIME ZONE 'Europe\/Moscow'\)::date = days\.day\)::text AS recorded_success/);
  assert.match(source, /days LEFT JOIN classified c ON\s+\(c\.receipt_at IS NOT NULL AND \(c\.receipt_at AT TIME ZONE 'Europe\/Moscow'\)::date = days\.day\)/);
  assert.match(source, /CASE WHEN ambiguous OR incomplete_receipt THEN 'ambiguous'/);
});

test('invalid count, date or missing day fails closed; kopecks stay exact strings beyond JS precision', () => {
  assert.throws(() => shapeDashboard({ ...row, current_failed: '-1' }, 'LIVE', false));
  assert.throws(() => shapeDashboard({ ...row, registered_total: '9007199254740992' }, 'LIVE', false));
  assert.throws(() => shapeDashboard({ ...row, as_of: 'invalid' }, 'LIVE', false));
  assert.throws(() => shapeDashboard({ ...row, days: row.days.slice(0, 6) }, 'LIVE', false));
  assert.throws(() => shapeDashboard({ ...row, days: row.days.map((x, i) => i === 6 ? {...x, day: row.days[5].day} : x) }, 'LIVE', false));
  assert.equal(shapeDashboard({...row, gross_kopeks: '900719925474099299'}, 'LIVE', false).billing.grossConfirmedKopeks, '900719925474099299');
});

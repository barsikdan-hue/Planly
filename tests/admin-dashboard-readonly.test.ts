import assert from 'node:assert/strict';
import test from 'node:test';
import { dashboardBillingMode, shapeDashboard } from '../lib/server/admin-dashboard-readonly.ts';

const row = {
  as_of: '2026-12-31T21:00:00.000Z', month: '2027-01-01',
  registered_total: '4', new_accounts: '1', paid_count: '1', receipt_count: '2', gross_kopeks: '200000',
  current_failed: '2', ambiguous: '1', reconnect: '1', billing_hold: '1', publishing: '1',
  due_pending: '2', undated_failed: '1',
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
  assert.equal(result.publications.overduePendingTargets, null);
  assert.equal(result.publications.duePendingWhileBlocked, 2);
});

test('invalid count, date or missing day fails closed; kopecks stay exact strings beyond JS precision', () => {
  assert.throws(() => shapeDashboard({ ...row, current_failed: '-1' }, 'LIVE', false));
  assert.throws(() => shapeDashboard({ ...row, registered_total: '9007199254740992' }, 'LIVE', false));
  assert.throws(() => shapeDashboard({ ...row, as_of: 'invalid' }, 'LIVE', false));
  assert.throws(() => shapeDashboard({ ...row, days: row.days.slice(0, 6) }, 'LIVE', false));
  assert.throws(() => shapeDashboard({ ...row, days: row.days.map((x, i) => i === 6 ? {...x, day: row.days[5].day} : x) }, 'LIVE', false));
  assert.equal(shapeDashboard({...row, gross_kopeks: '900719925474099299'}, 'LIVE', false).billing.grossConfirmedKopeks, '900719925474099299');
});

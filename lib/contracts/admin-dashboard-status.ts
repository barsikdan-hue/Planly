// Pure display adapter for the owner-only dashboard aggregate (P1-B).
// The caller must pass the validated, same-environment, successful dashboard
// response, never an arbitrary client-provided observation. Pass null on a
// failed request; do not reuse an old response as proof of the current attempt.
// No probing or I/O.
// Reuse the E187 45-second observation window as a conservative DISPLAY
// freshness limit, not a polling interval, availability SLA or alert rule.
export const DASHBOARD_STATUS_FRESHNESS_MS = 45_000;
type AttentionCode = 'SCOPE_ANOMALY' | 'AMBIGUOUS_OR_INCOMPLETE_RECEIPT' |
  'CURRENT_FAILED' | 'RECONNECT_REQUIRED' | 'BILLING_HOLD' |
  'OVERDUE_PENDING' | 'DUE_PENDING_WHILE_BLOCKED' |
  'UNRESOLVED_PUBLISHING_WHILE_BLOCKED' | 'TEST_DISPATCH_ALLOWED_REVIEW';

export type AdminDashboardStatus = {
  sample: 'FRESH' | 'STALE' | 'UNKNOWN';
  sampledAt: string | null;
  web: 'RESPONDED_AT_SAMPLE' | 'UNKNOWN';
  database: 'READ_AT_SAMPLE' | 'UNKNOWN';
  // There is no verified app-readable worker/Redis observation in P1-B.
  redis: 'UNKNOWN_NO_VERIFIED_BRIDGE';
  worker: 'UNKNOWN_NO_VERIFIED_BRIDGE';
  lastWorkerReconciledAt: null;
  dispatch: 'TEST_GUARD_BLOCKED' | 'GUARD_BLOCKED' | 'GUARD_NOT_BLOCKED' | 'UNKNOWN';
  // publicationBlocked() is fail-closed; the bool cannot prove raw env mode,
  // that the selected host's worker is stopped, or that a delivery occurred.
  exactGuardModeKnown: false;
  billingMode: 'TEST' | 'LIVE' | null;
  attentionState: 'FOUND' | 'NONE_IN_OBSERVED_SNAPSHOT' | 'UNKNOWN';
  attention: { code: AttentionCode; count: number | null }[];
  diagnosticsNonAdditive: true;
  unresolvedPublishingTargets: number | null;
  recordedReceiptTargets: number | null;
  // A local receipt is not a freshly verified external provider delivery.
  lastVerifiedExternalSuccessAt: null;
};

function unknown(sample: 'STALE' | 'UNKNOWN' = 'UNKNOWN', sampledAt: string | null = null): AdminDashboardStatus {
  return {
    sample, sampledAt, web: 'UNKNOWN', database: 'UNKNOWN',
    redis: 'UNKNOWN_NO_VERIFIED_BRIDGE', worker: 'UNKNOWN_NO_VERIFIED_BRIDGE',
    lastWorkerReconciledAt: null, dispatch: 'UNKNOWN', exactGuardModeKnown: false, billingMode: null,
    attentionState: 'UNKNOWN', attention: [], diagnosticsNonAdditive: true,
    unresolvedPublishingTargets: null, recordedReceiptTargets: null, lastVerifiedExternalSuccessAt: null,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function timestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : null;
}

// A per-GET correlation id (not an auth token) binds the timestamp written
// after the query to this request. A cached reply cannot supply the new id.
export const DASHBOARD_RECEIPT_HEADER = 'x-lentaro-dashboard-receipt';
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function dashboardResponseReceipt(id: string | null, completedAt: Date): string | null {
  return id && requestIdPattern.test(id) ? `${id};${completedAt.toISOString()}` : null;
}
export function dashboardStatusOnReceipt(snapshot: unknown, id: string | null, receipt: string | null, elapsedMs: number): AdminDashboardStatus {
  if (!id || !requestIdPattern.test(id) || !receipt?.startsWith(`${id};`) || !Number.isFinite(elapsedMs) || elapsedMs < 0) return unknown();
  const completed = timestamp(receipt.slice(id.length + 1)), sampled = timestamp(record(snapshot)?.asOf);
  if (completed === null || sampled === null || sampled > completed) return unknown();
  // The full monotonic round trip overestimates subsequent delivery time.
  // Favour a stale label at the boundary, never spend freshness twice.
  return deriveAdminDashboardStatus(snapshot, completed + Math.ceil(elapsedMs));
}

export function deriveAdminDashboardStatus(snapshot: unknown, nowMs: number): AdminDashboardStatus {
  const root = record(snapshot), p = record(root?.publications), b = record(root?.billing);
  if (!root || !p || !b || !Number.isSafeInteger(nowMs) || root.timeZone !== 'Europe/Moscow') return unknown();
  const sampledAt = root.asOf;
  const sampleTime = timestamp(sampledAt);
  if (typeof sampledAt !== 'string' || sampleTime === null || sampleTime > nowMs) return unknown();
  // Require the corrected independent diagnostics vocabulary. An older
  // dashboard missing these fields must never quietly become zero/clear.
  if (p.scope !== 'CURRENT_DATABASE_UNCLASSIFIED' || p.diagnosticsNonAdditive !== true ||
      p.historyBasis !== 'CURRENT_TARGET_SNAPSHOT_INDEPENDENT_EARLIEST_VALID_RECEIPT_AND_LATEST_CURRENT_FAILURE_ATTEMPT' ||
      p.externallyVerified !== false || p.overdueThresholdMinutes !== 15 || typeof p.dispatchBlocked !== 'boolean' ||
      b.scope !== 'CURRENT_DATABASE_SELECTED_BILLING_MODE' || b.providerReconciled !== false) return unknown();
  const billingMode = b.mode;
  if (billingMode !== 'TEST' && billingMode !== 'LIVE' && billingMode !== null) return unknown();
  if (b.status !== (billingMode === null ? 'CONFIG_UNAVAILABLE' : 'LOCAL_LEDGER_ONLY')) return unknown();
  const failed = p.currentFailedTargets, ambiguous = p.ambiguousTargets, anomalies = p.scopeAnomalyTargets;
  const reconnect = p.reconnectTargets, billingHold = p.billingHoldTargets, publishing = p.publishingTargets;
  const unresolved = p.unresolvedPublishingTargets, receipts = p.recordedReceiptTargets, undated = p.undatedCurrentFailedTargets;
  if (!count(failed) || !count(ambiguous) || !count(anomalies) || !count(reconnect) || !count(billingHold) ||
      !count(publishing) || !count(unresolved) || !count(receipts) || !count(undated) || publishing > unresolved || undated > failed) return unknown();
  const blocked = p.dispatchBlocked, due = p.dueNowPendingTargets, overdue = p.overduePendingTargets, blockedDue = p.duePendingWhileBlocked;
  if (blocked ? due !== null || overdue !== null || !count(blockedDue) :
      !count(due) || !count(overdue) || blockedDue !== null) return unknown();
  if (nowMs - sampleTime >= DASHBOARD_STATUS_FRESHNESS_MS) return unknown('STALE', sampledAt);

  const attention: AdminDashboardStatus['attention'] = [];
  const add = (code: AttentionCode, value: number) => { if (value > 0) attention.push({ code, count: value }); };
  // Facts can overlap: never sum categories or use a receipt to hide an
  // unresolved outcome. A PUBLISHING record alone is not a stuck-worker proof.
  add('SCOPE_ANOMALY', anomalies);
  add('AMBIGUOUS_OR_INCOMPLETE_RECEIPT', ambiguous);
  add('CURRENT_FAILED', failed);
  add('RECONNECT_REQUIRED', reconnect);
  add('BILLING_HOLD', billingHold);
  if (blocked) {
    if (count(blockedDue)) add('DUE_PENDING_WHILE_BLOCKED', blockedDue);
    add('UNRESOLVED_PUBLISHING_WHILE_BLOCKED', unresolved);
  } else {
    if (count(overdue)) add('OVERDUE_PENDING', overdue);
    // Billing TEST is not a publication safety switch; this is a review
    // item, not proof of a real send or an actual host configuration defect.
    if (billingMode === 'TEST') attention.push({ code: 'TEST_DISPATCH_ALLOWED_REVIEW', count: null });
  }
  return {
    ...unknown(),
    sample: 'FRESH', sampledAt, web: 'RESPONDED_AT_SAMPLE', database: 'READ_AT_SAMPLE',
    dispatch: blocked ? billingMode === 'TEST' ? 'TEST_GUARD_BLOCKED' : 'GUARD_BLOCKED' : 'GUARD_NOT_BLOCKED',
    billingMode,
    attentionState: attention.length > 0 ? 'FOUND' : 'NONE_IN_OBSERVED_SNAPSHOT',
    attention, unresolvedPublishingTargets: unresolved, recordedReceiptTargets: receipts,
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveAdminDashboardStatus, DASHBOARD_STATUS_FRESHNESS_MS, dashboardResponseReceipt, dashboardStatusOnReceipt } from '../lib/contracts/admin-dashboard-status.ts';

const now = Date.parse('2026-12-25T06:00:00.000Z');
const sample = (overrides:Record<string,unknown> = {}, publication:Record<string,unknown> = {}, billing:Record<string,unknown> = {}) => ({
  asOf: new Date(now - 1000).toISOString(),
  timeZone: 'Europe/Moscow',
  billing: {scope:'CURRENT_DATABASE_SELECTED_BILLING_MODE', status:'LOCAL_LEDGER_ONLY',mode:'LIVE',providerReconciled:false,...billing},
  publications: {
    scope:'CURRENT_DATABASE_UNCLASSIFIED', dispatchBlocked:false, currentFailedTargets:0, ambiguousTargets:0, scopeAnomalyTargets:0,
    reconnectTargets:0, billingHoldTargets:0, publishingTargets:0, unresolvedPublishingTargets:0, recordedReceiptTargets:0,
    diagnosticsNonAdditive:true, dueNowPendingTargets:0, overduePendingTargets:0, duePendingWhileBlocked:null, overdueThresholdMinutes:15,
    undatedCurrentFailedTargets:0,
    historyBasis:'CURRENT_TARGET_SNAPSHOT_INDEPENDENT_EARLIEST_VALID_RECEIPT_AND_LATEST_CURRENT_FAILURE_ATTEMPT',
    externallyVerified:false, ...publication,
  },
  ...overrides,
});
const blocked = {dispatchBlocked:true,dueNowPendingTargets:null,overduePendingTargets:null,duePendingWhileBlocked:0};
const testMode = {mode:'TEST'};

test('a fresh all-zero owner aggregate proves only a web/DB response, never system or provider health', () => {
  const view=deriveAdminDashboardStatus(sample(),now);
  assert.equal(view.sample,'FRESH');
  assert.equal(view.web,'RESPONDED_AT_SAMPLE');
  assert.equal(view.database,'READ_AT_SAMPLE');
  assert.equal(view.redis,'UNKNOWN_NO_VERIFIED_BRIDGE');
  assert.equal(view.worker,'UNKNOWN_NO_VERIFIED_BRIDGE');
  assert.equal(view.lastWorkerReconciledAt,null);
  assert.equal(view.lastVerifiedExternalSuccessAt,null);
  assert.equal(view.dispatch,'GUARD_NOT_BLOCKED');
  assert.equal(view.exactGuardModeKnown,false);
  assert.equal(view.recordedReceiptTargets,0);
  assert.equal(view.attentionState,'NONE_IN_OBSERVED_SNAPSHOT');
  assert.deepEqual(view.attention,[]);
});

test('TEST guard reports the expected disabled publication outcome while worker/Redis and exact mode remain unknown', () => {
  const view=deriveAdminDashboardStatus(sample({},blocked,testMode),now);
  assert.equal(view.dispatch,'TEST_GUARD_BLOCKED');
  assert.equal(view.exactGuardModeKnown,false);
  assert.equal(view.billingMode,'TEST');
  assert.equal(view.worker,'UNKNOWN_NO_VERIFIED_BRIDGE');
  assert.equal(view.redis,'UNKNOWN_NO_VERIFIED_BRIDGE');
  assert.equal(view.attentionState,'NONE_IN_OBSERVED_SNAPSHOT');
  assert.equal(view.lastVerifiedExternalSuccessAt,null);
});

test('blocked pending and unresolved observations need review, not a worker outage accusation or resend', () => {
  const view=deriveAdminDashboardStatus(sample({}, {...blocked, duePendingWhileBlocked:4, unresolvedPublishingTargets:2, publishingTargets:0,
    ambiguousTargets:3,scopeAnomalyTargets:1,recordedReceiptTargets:7},testMode),now);
  assert.equal(view.recordedReceiptTargets,7);
  assert.equal(view.unresolvedPublishingTargets,2);
  assert.equal(view.attentionState,'FOUND');
  assert.deepEqual(view.attention,[
    {code:'SCOPE_ANOMALY',count:1},{code:'AMBIGUOUS_OR_INCOMPLETE_RECEIPT',count:3},
    {code:'DUE_PENDING_WHILE_BLOCKED',count:4},{code:'UNRESOLVED_PUBLISHING_WHILE_BLOCKED',count:2},
  ]);
  assert.equal(view.diagnosticsNonAdditive,true);
  assert.equal(view.worker,'UNKNOWN_NO_VERIFIED_BRIDGE');
  assert.equal(view.lastVerifiedExternalSuccessAt,null);
});

test('a not-yet-overdue job or an in-flight record in nonblocked mode is not proof of failure', () => {
  const view=deriveAdminDashboardStatus(sample({}, {dueNowPendingTargets:3,unresolvedPublishingTargets:2,publishingTargets:1}),now);
  assert.equal(view.attentionState,'NONE_IN_OBSERVED_SNAPSHOT');
  assert.equal(view.unresolvedPublishingTargets,2);
  assert.equal(view.worker,'UNKNOWN_NO_VERIFIED_BRIDGE');
});

test('positive adverse counts are individually reported; do not sum overlapping targets', () => {
  const view=deriveAdminDashboardStatus(sample({}, {scopeAnomalyTargets:1,ambiguousTargets:2,currentFailedTargets:3,undatedCurrentFailedTargets:1,
    reconnectTargets:4,billingHoldTargets:5,overduePendingTargets:6,recordedReceiptTargets:9}),now);
  assert.deepEqual(view.attention,[
    {code:'SCOPE_ANOMALY',count:1},{code:'AMBIGUOUS_OR_INCOMPLETE_RECEIPT',count:2},
    {code:'CURRENT_FAILED',count:3},{code:'RECONNECT_REQUIRED',count:4},{code:'BILLING_HOLD',count:5},
    {code:'OVERDUE_PENDING',count:6},
  ]);
  assert.equal(view.recordedReceiptTargets,9);
  assert.equal(view.diagnosticsNonAdditive,true);
  assert.equal(view.lastVerifiedExternalSuccessAt,null);
});

test('an allowed dispatch flag in billing TEST warrants review, not a claim that the provider sent anything', () => {
  const view=deriveAdminDashboardStatus(sample({}, {},testMode),now);
  assert.deepEqual(view.attention,[{code:'TEST_DISPATCH_ALLOWED_REVIEW',count:null}]);
  assert.equal(view.dispatch,'GUARD_NOT_BLOCKED');
  assert.equal(view.worker,'UNKNOWN_NO_VERIFIED_BRIDGE');
});

test('stale or future observations never become current green or substitute zero counts', () => {
  const stale=deriveAdminDashboardStatus(sample({asOf:new Date(now-DASHBOARD_STATUS_FRESHNESS_MS).toISOString()}, {ambiguousTargets:9}),now);
  assert.equal(stale.sample,'STALE');
  assert.equal(stale.sampledAt,new Date(now-DASHBOARD_STATUS_FRESHNESS_MS).toISOString());
  for(const view of [stale,deriveAdminDashboardStatus(sample({asOf:new Date(now+1).toISOString()}),now),deriveAdminDashboardStatus(null,now)]){
    assert.equal(view.attentionState,'UNKNOWN');
    assert.equal(view.database,'UNKNOWN');
    assert.equal(view.dispatch,'UNKNOWN');
    assert.equal(view.recordedReceiptTargets,null);
    assert.deepEqual(view.attention,[]);
  }
});

test('old, malformed or contradictory dashboard snapshots fail closed without leaking supplied fields', () => {
  const marker='PRIVATE_SYNTHETIC_MARKER';
  const cases=[
    sample({}, {unresolvedPublishingTargets:undefined}),
    sample({}, {diagnosticsNonAdditive:false}),
    sample({}, {historyBasis:'older-version'}),
    sample({}, {ambiguousTargets:-1}),
    sample({}, {scopeAnomalyTargets:'0'}),
    sample({}, {recordedReceiptTargets:Number.MAX_SAFE_INTEGER+1}),
    sample({}, {publishingTargets:3,unresolvedPublishingTargets:2}),
    sample({}, {currentFailedTargets:1,undatedCurrentFailedTargets:2}),
    sample({}, {...blocked,overduePendingTargets:0},testMode),
    sample({}, {duePendingWhileBlocked:0}),
    sample({}, {externallyVerified:true}),
    sample({}, {},{mode:null,status:'LOCAL_LEDGER_ONLY'}),
    sample({private:marker},{ambiguousTargets:marker}),
  ];
  for (const input of cases) {
    const view=deriveAdminDashboardStatus(input,now);
    assert.equal(view.sample,'UNKNOWN');
    assert.equal(view.attentionState,'UNKNOWN');
    assert.equal(view.recordedReceiptTargets,null);
    assert.equal(view.database,'UNKNOWN');
    assert.ok(!JSON.stringify(view).includes(marker));
  }
});

test('unavailable billing configuration cannot supply a billing mode or expected-disabled TEST inference', () => {
  const view=deriveAdminDashboardStatus(sample({},blocked,{mode:null,status:'CONFIG_UNAVAILABLE'}),now);
  assert.equal(view.billingMode,null);
  assert.equal(view.dispatch,'GUARD_BLOCKED');
  assert.equal(view.exactGuardModeKnown,false);
  assert.equal(view.worker,'UNKNOWN_NO_VERIFIED_BRIDGE');
});


test('only a bound valid server receipt can establish age; future or invalid DTO is never freshened by latency', () => {
  const id = '89012345-1234-4123-a123-123456789012';
  const receipt = dashboardResponseReceipt(id, new Date(now));
  assert.equal(receipt, `${id};${new Date(now).toISOString()}`);
  assert.equal(dashboardResponseReceipt('untrusted arbitrary header', new Date(now)), null);
  for (const [rtt, sampleState] of [[43_999, 'FRESH'], [44_000, 'STALE']] as const)
    assert.equal(dashboardStatusOnReceipt(sample(), id, receipt, rtt).sample, sampleState);
  for (const outcome of [
    dashboardStatusOnReceipt(sample({asOf:new Date(now+1).toISOString()}), id, receipt, 2500),
    dashboardStatusOnReceipt(sample({}, {diagnosticsNonAdditive:false}), id, receipt, 0),
    dashboardStatusOnReceipt(sample(), id, `${id};yesterday`, 0),
    dashboardStatusOnReceipt(sample(), id, receipt, Number.NaN),
    dashboardStatusOnReceipt(sample(), id, receipt, -1),
  ]) assert.equal(outcome.sample, 'UNKNOWN');
});

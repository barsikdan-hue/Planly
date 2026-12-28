import test from 'node:test';
import assert from 'node:assert/strict';
import { adminRescheduleSnapshot } from '../lib/server/admin-reschedule.ts';

// Real admission function; only synthetic plain objects, no DB/Redis/provider.
const time = new Date('2030-01-02T07:00:00Z');
const createdAt = new Date('2029-01-01T00:00:00Z');
const post = { id: 'post', userId: 'owner', status: 'READY', updatedAt: createdAt };
const target = { id: 'target', postId: post.id, socialAccountId: 'account', active: true, scheduledAt: time, updatedAt: createdAt };
const account = { id: target.socialAccountId, userId: post.userId, provider: 'MAX', enabled: true, connectionStatus: 'CONNECTED', providerAccountId: 'destination', bindingRevision: 1, connectionGeneration: 1 };
const publication = { id: 'selected', userId: post.userId, postId: post.id, postTargetId: target.id, provider: account.provider, status: 'QUEUED',
  scheduledAt: time, socialBindingRevision: account.bindingRevision, socialBindingDestinationId: account.providerAccountId,
  providerRemoteId: null, providerUrl: null, publishedAt: null, analyticsDestinationId: null,
  attemptCount: 0, lastAttemptAt: null, nextRetryAt: null, normalizedErrorType: null, providerErrorCode: null, providerErrorMessage: null,
  createdAt, updatedAt: createdAt };
const neighbour = { ...publication, id: 'neighbour', postTargetId: 'other-target', provider: 'TELEGRAM', status: 'FAILED',
  attemptCount: 5, lastAttemptAt: createdAt, nextRetryAt: new Date('2030-01-04T07:00:00Z'), normalizedErrorType: 'TEMPORARY', providerErrorCode: 'RATE_LIMIT', providerErrorMessage: 'Synthetic retry' };
const admit = row => adminRescheduleSnapshot(post, target, account, [row, neighbour]);

test('only unattempted clean selected SCHEDULED or QUEUED row gets a revision; exhausted neighbour does not grant or revoke it', () => {
  for (const status of ['QUEUED', 'SCHEDULED']) {
    const result = admit({ ...publication, status });
    assert.match(result?.revision ?? '', /^[a-f0-9]{64}$/);
    assert.equal(result?.publication.id, publication.id);
  }
});

test('selected retry, attempt count or any residual diagnostic independently denies admission', () => {
  const retryAt = new Date('2030-01-04T07:00:00Z');
  const evidence = [
    { attemptCount: 5, lastAttemptAt: createdAt, nextRetryAt: retryAt, normalizedErrorType: 'TEMPORARY', providerErrorCode: 'RATE_LIMIT', providerErrorMessage: 'Retry-After' },
    { attemptCount: 1 }, { attemptCount: -1 }, { lastAttemptAt: createdAt }, { nextRetryAt: retryAt },
    { normalizedErrorType: 'TEMPORARY' }, { providerErrorCode: '' }, { providerErrorMessage: '' },
  ];
  for (const status of ['QUEUED', 'SCHEDULED']) for (const patch of evidence) {
    const row = { ...publication, status, ...patch };
    const before = structuredClone(row);
    assert.equal(admit(row), null, `${status}: ${JSON.stringify(patch)}`);
    assert.deepEqual(row, before, 'admission must not alter retry history');
  }
});

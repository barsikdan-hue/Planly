import './helpers/require-disposable-fixture.ts';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { publications, socialAccounts, users } from '../db/schema.ts';
import { reconcilePostPublications } from '../lib/server/publications.ts';
import { lockOwnerSchedule } from '../lib/server/planner-slots.ts';
import { applyPublicationQueueChanges, reconcileScheduledJobs } from '../lib/server/scheduler/reconcile.ts';
import { closePublicationQueue, ensurePublicationJob, getPublicationQueue, removePublicationJob } from '../lib/server/scheduler/queue.ts';
import { closeRedisConnection } from '../lib/server/scheduler/redis.ts';
import { createPost, updatePost } from '../lib/server/posts.ts';
import { processPublication } from '../lib/server/scheduler/processor.ts';
import { prepareTemporaryPublicationRetry } from '../lib/server/scheduler/retry.ts';
import { runDuePublications } from '../lib/server/scheduler/tick.ts';
import type { SavePostInput } from '../lib/contracts/planner.ts';
import type { ConnectorResolver } from '../lib/server/connectors/types.ts';

const owner = 'retry-race-owner';
const due = '2020-01-01T09:00:00.000Z';
const options = { mirrorQueue: async () => undefined };
let rejectNext = true;
let delivered: string[] = [];
const resolver: ConnectorResolver = () => ({ provider: 'TELEGRAM', async publish(input) {
  if (rejectNext) {
    rejectNext = false;
    return { ok: false, errorType: 'TEMPORARY', code: 'TELEGRAM_429', message: 'Safe provider rejection' };
  }
  delivered.push(input.text);
  return { ok: true, remoteId: `fixture-${delivered.length}` };
} });
function input(text = 'Original', status: SavePostInput['status'] = 'READY'): SavePostInput {
  return { baseText: text, status, mediaIds: [],
    targets: [{ provider: 'telegram', textOverride: null, scheduledAt: due }] };
}
function rescheduledInput(text: string): SavePostInput {
  const request = input(text);
  return { ...request, targets: request.targets.map(target => ({ ...target, scheduledAt: '2020-01-02T09:00:00.000Z' })) };
}
async function failedPublication() {
  const post = await createPost(owner, input(), options);
  const [row] = await getDb().select().from(publications).where(eq(publications.postId, post.id));
  assert.ok(row);
  const result = await processPublication(row.id, resolver);
  assert.equal(result.errorType, 'TEMPORARY');
  return { post, row };
}
async function history(postId: string) {
  return getDb().select().from(publications).where(eq(publications.postId, postId));
}
// Queue both contenders behind a real owner row lock, observing PostgreSQL's
// wait queue before releasing it. No timing sleeps or mocked transaction locks.
async function orderedRace(first: () => Promise<unknown>, second: () => Promise<unknown>) {
  let release!: () => void;
  let announce!: (pid: number) => void;
  let rejectReady!: (error: unknown) => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<number>((resolve, reject) => { announce = resolve; rejectReady = reject; });
  const gate = getDb().transaction(async tx => {
    await lockOwnerSchedule(tx, owner);
    const result = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    announce(result.rows[0]!.pid);
    await released;
  });
  void gate.catch(rejectReady);
  const pid = await ready;
  const tasks: Promise<unknown>[] = [];
  async function waitForBlocked(count: number) {
    const timeout = Date.now() + 5000;
    while (Date.now() < timeout) {
      const result = await getDb().execute<{ count: string }>(sql`
        with recursive blocked(pid) as (
          select pid from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))
          union
          select activity.pid from pg_stat_activity activity
          join blocked on blocked.pid = any(pg_blocking_pids(activity.pid))
        ) select count(*) from blocked
      `);
      if (Number(result.rows[0]!.count) >= count) return;
    }
    assert.fail(`Expected ${count} PostgreSQL lock contenders`);
  }
  try {
    tasks.push(first());
    await waitForBlocked(1);
    tasks.push(second());
    await waitForBlocked(2);
    release();
    await gate;
    await Promise.all(tasks);
  } finally {
    release();
    await Promise.allSettled([gate, ...tasks]);
  }
}
beforeEach(async () => {
  const db = getDb();
  await db.delete(users).where(eq(users.id, owner));
  await db.insert(users).values({ id: owner, email: 'retry-race@example.test', displayName: 'Retry fixture' });
  await db.insert(socialAccounts).values({ id: 'retry-race-tg', userId: owner, provider: 'TELEGRAM',
    displayName: 'Fixture', providerAccountId: '-100fixture' });
  rejectNext = true; delivered = [];
});
after(async () => {
  await getDb().delete(users).where(eq(users.id, owner));
  await closePublicationQueue(); await closeRedisConnection(); await closeDb();
});

test('edit between temporary rejection and retry delivers edited content only once', async () => {
  const { post, row } = await failedPublication();
  const previous = (await history(post.id))[0]!;
  await updatePost(owner, post.id, input('Edited'), options);
  assert.deepEqual(await history(post.id), [previous], 'content edit preserves the existing failure and retry budget');
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: true, delayMs: 0 });
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Edited'], 'The existing eligible retry delivers the edited content once');
  assert.equal((await history(post.id)).filter(item => item.status === 'PUBLISHED').length, 1);
});

test('superseded temporary failure is not requeued after replacement is published', async () => {
  const { post, row } = await failedPublication();
  await updatePost(owner, post.id, rescheduledInput('Replacement'), options);
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: false });
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Replacement']);
});

test('draft downgrade during retry gap cannot resurrect a failed job', async () => {
  const { post, row } = await failedPublication();
  await updatePost(owner, post.id, input('Draft', 'DRAFT'), options);
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: false });
  assert.equal((await history(post.id))[0]!.status, 'CANCELLED');
  assert.deepEqual(delivered, []);
});

test('reschedule-first durably cancels old failure and stale duplicate deliveries cannot send', { timeout: 15_000 }, async () => {
  const { post, row } = await failedPublication();
  const failed = (await history(post.id))[0]!;
  const changes: { publicationId: string; action: string }[] = [];
  await orderedRace(
    () => updatePost(owner, post.id, rescheduledInput('Edit first'), { mirrorQueue: async value => { changes.push(...value); } }),
    () => prepareTemporaryPublicationRetry(row.id, 5, [0]),
  );
  const cancelled = (await history(post.id)).find(item => item.id === row.id)!;
  assert.deepEqual(cancelled, { ...failed, status: 'CANCELLED', nextRetryAt: null, updatedAt: cancelled.updatedAt });
  assert.ok(changes.some(item => item.publicationId === row.id && item.action === 'remove'));
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: false });
  await Promise.all([processPublication(row.id, resolver), processPublication(row.id, resolver)]);
  assert.deepEqual(delivered, []);
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Edit first']);
});

test('retry-first edit reuses the queued row without adding a replacement', { timeout: 15_000 }, async () => {
  const { post, row } = await failedPublication();
  await orderedRace(
    async () => { assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: true, delayMs: 0 }); },
    () => updatePost(owner, post.id, input('Retry first'), options),
  );
  assert.equal((await history(post.id)).length, 1);
  assert.equal((await history(post.id))[0]!.id, row.id);
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  await processPublication(row.id, resolver);
  assert.deepEqual(delivered, ['Retry first']);
});

test('deactivation cancels the failed history and reactivation cannot revive it', async () => {
  const { post, row } = await failedPublication();
  await updatePost(owner, post.id, { ...input(), targets: [] }, options);
  assert.equal((await history(post.id))[0]!.status, 'CANCELLED');
  await updatePost(owner, post.id, input('Reactivated'), options);
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: false });
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Reactivated']);
});

test('replacement cancellation remains authoritative when Redis cleanup fails', async () => {
  const { post, row } = await failedPublication();
  await updatePost(owner, post.id, rescheduledInput('Cleanup failed'), { mirrorQueue: async () => { throw new Error('fixture queue unavailable'); } });
  assert.equal((await history(post.id)).find(item => item.id === row.id)!.status, 'CANCELLED');
  assert.deepEqual(await processPublication(row.id, resolver), { status: 'CANCELLED', skipped: true });
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Cleanup failed']);
});

test('direct reconciliation and retry serialize without two deliverable rows', async () => {
  const { post, row } = await failedPublication();
  await Promise.all([reconcilePostPublications(owner, post.id), prepareTemporaryPublicationRetry(row.id, 5, [0])]);
  assert.equal((await history(post.id)).filter(item => ['SCHEDULED', 'QUEUED'].includes(item.status)).length, 1);
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Original']);
});

test('Redis removes superseded job and repeated restoration preserves one retry and deadline', async () => {
  const { post, row } = await failedPublication();
  const ids = new Set([row.id]);
  try {
    await ensurePublicationJob(row.id, new Date(Date.now() + 600_000));
    await updatePost(owner, post.id, rescheduledInput('Redis replacement'), { mirrorQueue: async changes => {
      for (const change of changes) ids.add(change.publicationId);
      await applyPublicationQueueChanges(changes);
    } });
    assert.ok(!(await getPublicationQueue().getJob(row.id)), 'Superseded Redis job must be removed');
    const replacement = (await history(post.id)).find(item => item.id !== row.id)!;
    assert.ok(await getPublicationQueue().getJob(replacement.id));
    // A safe rejection of the replacement must retain its own provider deadline.
    rejectNext = true;
    await processPublication(replacement.id, resolver);
    assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: false });
    const now = new Date();
    await prepareTemporaryPublicationRetry(replacement.id, 5, [60_000], 120_000, now);
    await reconcileScheduledJobs();
    const first = await getPublicationQueue().getJob(replacement.id);
    assert.ok(first);
    const deadline = first.timestamp + Number(first.opts.delay);
    assert.ok(deadline >= now.getTime() + 120_000 && deadline <= now.getTime() + 120_100);
    assert.deepEqual(await prepareTemporaryPublicationRetry(replacement.id, 5, [0], 0, new Date(now.getTime() + 1000)), { scheduled: false });
    await reconcileScheduledJobs();
    const second = await getPublicationQueue().getJob(replacement.id);
    assert.ok(second);
    const restoredDeadline = second.timestamp + Number(second.opts.delay);
    assert.ok(restoredDeadline >= now.getTime() + 120_000 && restoredDeadline <= now.getTime() + 120_100);
    assert.equal((await history(post.id)).find(item => item.id === replacement.id)!.nextRetryAt?.getTime(), now.getTime() + 120_000);
    assert.equal((await getPublicationQueue().getJobs(['wait', 'delayed', 'active'])).filter(job => job.id === replacement.id).length, 1);
  } finally {
    for (const id of ids) await removePublicationJob(id);
  }
});

for (const outcome of ['PUBLISHED', 'PUBLISHING', 'REQUIRES_RECONNECT', 'AMBIGUOUS', 'CANCELLED'] as const) {
  test(`retry never resurrects protected ${outcome} outcome`, async () => {
    const { post, row } = await failedPublication();
    await getDb().update(publications).set({
      status: outcome === 'AMBIGUOUS' ? 'FAILED' : outcome,
      providerErrorCode: outcome === 'AMBIGUOUS' ? 'AMBIGUOUS_DELIVERY' : 'protected-fixture',
      providerRemoteId: outcome === 'PUBLISHED' ? 'protected-receipt' : null,
    }).where(eq(publications.id, row.id));
    const before = (await history(post.id))[0];
    assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: false });
    await reconcilePostPublications(owner, post.id);
    assert.deepEqual((await history(post.id)).find(item => item.id === row.id), before);
    assert.deepEqual(delivered, []);
  });
}

test('unsafe receipt on another target cannot suppress the current target retry', async () => {
  await getDb().insert(socialAccounts).values({ id: 'retry-race-max', userId: owner, provider: 'MAX', displayName: 'Other target', providerAccountId: 'fixture-max' });
  const post = await createPost(owner, { ...input(), targets: [...input().targets, { provider: 'max', textOverride: null, scheduledAt: due }] }, options);
  const rows = await history(post.id);
  const tg = rows.find(row => row.provider === 'TELEGRAM')!;
  const max = rows.find(row => row.provider === 'MAX')!;
  await processPublication(tg.id, resolver);
  await getDb().update(publications).set({ status: 'PUBLISHED', providerRemoteId: 'other-receipt' }).where(eq(publications.id, max.id));
  assert.deepEqual(await prepareTemporaryPublicationRetry(tg.id, 5, [0]), { scheduled: true, delayMs: 0 });
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Original']);
  assert.equal((await history(post.id)).find(row => row.id === max.id)!.providerRemoteId, 'other-receipt');
});

test('unchanged temporary failure retries once and respects its deadline', async () => {
  const { post, row } = await failedPublication();
  const now = new Date();
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [60_000], 120_000, now), { scheduled: true, delayMs: 120_000 });
  await runDuePublications({ userId: owner, now: new Date(now.getTime() + 119_000), resolveConnector: resolver });
  assert.deepEqual(delivered, []);
  await runDuePublications({ userId: owner, now: new Date(now.getTime() + 121_000), resolveConnector: resolver });
  assert.deepEqual(delivered, ['Original']);
  assert.equal((await history(post.id))[0]!.attemptCount, 2);
});

test('repeated retry preparation does not move an already queued deadline', async () => {
  const { post, row } = await failedPublication();
  const now = new Date();
  await prepareTemporaryPublicationRetry(row.id, 5, [60_000], 0, now);
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0], 0, now), { scheduled: false });
  assert.equal((await history(post.id))[0]!.nextRetryAt?.getTime(), now.getTime() + 60_000);
});

test('retry preparation cannot resurrect a published receipt', async () => {
  const { post, row } = await failedPublication();
  await prepareTemporaryPublicationRetry(row.id, 5, [0]);
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: false });
  assert.equal((await history(post.id))[0]!.status, 'PUBLISHED');
  assert.deepEqual(delivered, ['Original']);
});

test('concurrent edit and retry leave only one deliverable publication', async () => {
  const { post, row } = await failedPublication();
  await Promise.all([
    updatePost(owner, post.id, input('Concurrent edit'), options),
    prepareTemporaryPublicationRetry(row.id, 5, [0]),
  ]);
  const open = (await history(post.id)).filter(item => ['SCHEDULED', 'QUEUED'].includes(item.status));
  assert.equal(open.length, 1);
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Concurrent edit']);
});

test('safe historical row with matching timestamp cannot suppress the current retry', async () => {
  const { post, row } = await failedPublication();
  // Millisecond timestamps are not a causal ordering of distinct requests.
  // An older cancelled row can share a timestamp with the current creation.
  await getDb().insert(publications).values({
    id: 'retry-race-safe-history', userId: owner, postId: post.id,
    postTargetId: row.postTargetId, provider: 'TELEGRAM', status: 'CANCELLED',
    scheduledAt: new Date(due), idempotencyKey: 'retry-race-safe-history',
    createdAt: row.createdAt, updatedAt: row.createdAt,
  });
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), { scheduled: true, delayMs: 0 });
  await runDuePublications({ userId: owner, resolveConnector: resolver });
  assert.deepEqual(delivered, ['Original']);
});

test('reconciliation preserves overdue FIFO jobs but moves a postponed job to delayed', async () => {
  const id = 'retry-race-overdue-fifo';
  const queue = getPublicationQueue();
  const past = new Date(due);
  try {
    assert.equal(await ensurePublicationJob(id, past), true);
    assert.equal(await (await queue.getJob(id))?.getState(), 'waiting');
    assert.equal(await ensurePublicationJob(id, past), false);
    assert.equal(await ensurePublicationJob(id, new Date(Date.now() + 600_000)), true);
    assert.equal(await (await queue.getJob(id))?.getState(), 'delayed');
  } finally {
    await removePublicationJob(id);
  }
});

test('content-only edit cannot reset an exhausted failure budget; explicit new time can', async () => {
  const { post, row } = await failedPublication();
  await getDb().update(publications).set({attemptCount:5,nextRetryAt:new Date('2029-01-01T00:00:00Z')}).where(eq(publications.id,row.id));
  const previous = (await history(post.id))[0]!;
  const changes: { publicationId: string; action: string }[] = [];
  await updatePost(owner, post.id, {...input('Text correction'),expectedSchedule:[{provider:'telegram',scheduledAt:due}]}, {mirrorQueue:async value=>{changes.push(...value);}});
  assert.deepEqual(await history(post.id), [previous]);
  assert.deepEqual(changes, []);
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id, 5, [0]), {scheduled:false});
  await runDuePublications({userId:owner,resolveConnector:resolver});
  assert.deepEqual(delivered,[]);
  await updatePost(owner,post.id,rescheduledInput('Explicit reschedule'),options);
  assert.equal((await history(post.id)).find(value=>value.id===row.id)!.status,'CANCELLED');
  await runDuePublications({userId:owner,resolveConnector:resolver});
  assert.deepEqual(delivered,['Explicit reschedule']);
});

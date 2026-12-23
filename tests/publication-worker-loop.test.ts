import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAndSignal } from '../lib/server/scheduler/worker.ts';

test('only completed publication reconciliation on an active consumer emits a heartbeat', async () => {
  const events: string[] = [];
  const consumer = { isRunning: () => true, isPaused: () => false };
  const ready = { status: 'ready' };
  const emit = (line: string) => events.push(line);
  const empty = async () => { events.push('complete'); };
  await reconcileAndSignal(consumer, empty, emit, ready);
  assert.deepEqual(events, ['complete', 'LENTARO_PUBLICATION_RECONCILED']);
  events.length = 0;
  await reconcileAndSignal({ ...consumer, isPaused: () => true }, empty, emit, ready);
  await reconcileAndSignal({ ...consumer, isRunning: () => false }, empty, emit, ready);
  await reconcileAndSignal(consumer, empty, emit, { status: 'reconnecting' });
  await assert.rejects(reconcileAndSignal(consumer, async () => { throw Error('failed'); }, emit, ready));
  assert.deepEqual(events, ['complete', 'complete', 'complete']);
});

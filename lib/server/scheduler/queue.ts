import { publicationBlocked } from '../publication-interlock.ts';
import { Queue, type JobsOptions } from 'bullmq';
import { createPublicationProducerConnection } from './redis.ts';

export const PUBLICATION_QUEUE_NAME = 'planly-publications';
export const PUBLICATION_MAX_ATTEMPTS = 5;
export type PublicationJob = { publicationId: string; retryDelayMs?: number };

// Redis is a rebuildable mirror, not the source of truth for saved publications.
export const PUBLICATION_MIRROR_BUDGET_MS = 3_000;
const PRODUCER_READY_BUDGET_MS = 1_500;
// The owned socket's disconnectTimeout is 100ms. Allow a small scheduling
// margin for end/close callbacks, never an unbounded wait for a driver promise.
const PRODUCER_RETIREMENT_GRACE_MS = 150;

export class PublicationQueueUnavailableError extends Error {
  constructor() { super('PUBLICATION_QUEUE_UNAVAILABLE'); }
}

export function publicationQueueDeadline(): number {
  return performance.now() + PUBLICATION_MIRROR_BUDGET_MS;
}

export function assertPublicationQueueBudget(deadline: number): void {
  if (!Number.isFinite(deadline) || performance.now() >= deadline) throw new PublicationQueueUnavailableError();
}

type PublicationProducer = {
  connection: ReturnType<typeof createPublicationProducerConnection>;
  queue: Queue<PublicationJob>;
  ready: Promise<unknown>;
  readyTimer?: ReturnType<typeof setTimeout>;
  retired: boolean;
  waiters: Set<() => void>;
  closing?: Promise<void>;
};
let publicationProducer: PublicationProducer | undefined;
const retiringProducers = new Set<Promise<void>>();

// Stop the exact generation, not a possibly newer shared client. Disconnect
// the privately owned socket immediately, with no reconnect/resend. BullMQ
// 5.81.5 removes its shared RedisConnection error listeners on close; closing
// BEFORE its initialization settles can crash on the subsequent connect reject.
function retireProducer(producer: PublicationProducer): Promise<void> {
  if (producer.retired) return producer.closing ?? Promise.resolve();
  producer.retired = true;
  if (publicationProducer === producer) publicationProducer = undefined;
  clearTimeout(producer.readyTimer);

  let onEnd: (() => void) | undefined;
  const ended = producer.connection.status === 'end' ? Promise.resolve() : new Promise<void>(resolve => {
    onEnd = resolve;
    producer.connection.once('end', onEnd);
  });
  // Keep the wrapper's error forwarding alive until initialization settles,
  // then observe its close even if the bounded caller has already returned.
  const closed = producer.ready.then(
    () => producer.queue.close(),
    () => producer.queue.close(),
  ).then(() => undefined, () => undefined);
  const disposed = Promise.allSettled([ended, closed]).then(() => undefined);
  let graceTimer: ReturnType<typeof setTimeout>;
  const grace = new Promise<void>(resolve => {
    graceTimer = setTimeout(resolve, PRODUCER_RETIREMENT_GRACE_MS);
  });
  const closing = producer.closing = Promise.race([disposed, grace]).finally(() => {
    clearTimeout(graceTimer);
    if (onEnd) producer.connection.removeListener('end', onEnd);
  });
  // Publish the retirement join before any synchronous error/re-entry, and
  // drop the global reference at the grace cap even for a wedged driver.
  retiringProducers.add(closing);
  void closing.then(() => retiringProducers.delete(closing));
  for (const cancel of producer.waiters) cancel();
  producer.waiters.clear();
  if (producer.connection.status !== 'end') producer.connection.disconnect(false);
  return closing;
}

function getPublicationProducer(): PublicationProducer {
  if (publicationProducer && !publicationProducer.retired && publicationProducer.connection.status !== 'end') return publicationProducer;
  if (publicationProducer) void retireProducer(publicationProducer);
  const connection = createPublicationProducerConnection();
  let queue: Queue<PublicationJob>;
  try { queue = new Queue<PublicationJob>(PUBLICATION_QUEUE_NAME, { connection }); }
  catch { connection.disconnect(false); throw new PublicationQueueUnavailableError(); }
  const producer: PublicationProducer = { connection, queue, ready: queue.waitUntilReady(), retired: false, waiters: new Set() };
  publicationProducer = producer;
  // BullMQ initialization can wait for Redis readiness/loading or INFO, not
  // just a TCP connect. Actively retire even a never-ready raw Queue handle.
  producer.readyTimer = setTimeout(() => { void retireProducer(producer); }, PRODUCER_READY_BUDGET_MS);
  void producer.ready.then(() => clearTimeout(producer.readyTimer), () => { void retireProducer(producer); });
  queue.on('error', () => { void retireProducer(producer); });
  return producer;
}

async function withPublicationProducer<T>(deadline: number, operation: (queue: Queue<PublicationJob>, check: () => void) => Promise<T>): Promise<T> {
  assertPublicationQueueBudget(deadline);
  let producer: PublicationProducer;
  try { producer = getPublicationProducer(); }
  catch { throw new PublicationQueueUnavailableError(); }
  const check = () => {
    assertPublicationQueueBudget(deadline);
    if (producer.retired || producer.connection.status !== 'ready') throw new PublicationQueueUnavailableError();
  };
  // A driver promise can fail to settle even after disconnect. Race both
  // readiness and the operation with generation retirement; settled healthy
  // calls remove their waiter instead of accumulating handlers on a singleton.
  let cancel!: () => void;
  const retired = new Promise<never>((_, reject) => {
    cancel = () => reject(new PublicationQueueUnavailableError());
  });
  producer.waiters.add(cancel);
  const timeout = setTimeout(() => { void retireProducer(producer); }, Math.max(1, Math.ceil(deadline - performance.now())));
  const execute = async () => {
    await producer.ready;
    check();
    const result = await operation(producer.queue, check);
    check();
    return result;
  };
  try {
    // The race also observes late success/rejection of the discarded operation;
    // check() prevents that generation from dispatching any further command.
    return await Promise.race([retired, execute()]);
  } catch {
    await retireProducer(producer);
    // Never log a driver error containing the connection URL or report a
    // committed DB save as rejected. Reconciliation will use the same job ID.
    throw new PublicationQueueUnavailableError();
  } finally {
    clearTimeout(timeout);
    producer.waiters.delete(cancel);
  }
}

export function buildPublicationJobOptions(
  publicationId: string,
  runAt: Date,
  now = Date.now(),
): JobsOptions {
  return {
    jobId: publicationId,
    // Use the same timestamp for the delay calculation and BullMQ job.
    // Otherwise a millisecond of constructor drift makes recovery replace
    // a correctly scheduled future job despite its stable publication ID.
    timestamp: now,
    delay: Math.max(0, runAt.getTime() - now),
    attempts: PUBLICATION_MAX_ATTEMPTS,
    backoff: { type: 'custom', delay: 0 },
    removeOnComplete: true,
    removeOnFail: false,
  };
}

export function getPublicationQueue(): Queue<PublicationJob> {
  return getPublicationProducer().queue;
}

export async function ensurePublicationJob(publicationId: string, runAt: Date, deadline = publicationQueueDeadline()): Promise<boolean> {
  if (publicationBlocked()) return false;
  return withPublicationProducer(deadline, async (queue, check) => {
    const existing = await queue.getJob(publicationId);
    check();
    const desiredRunAt = runAt.getTime();

    if (existing) {
      const currentRunAt = existing.timestamp + Number(existing.opts.delay ?? 0);
      if (currentRunAt === desiredRunAt) return false;
      // A worker holding the lock rechecks the database deadline before sending.
      // Replacing overdue waiting jobs on every sweep would reset their FIFO position.
      const state = await existing.getState();
      check();
      if (state === 'active' || (state === 'waiting' && desiredRunAt <= Date.now())) return false;
      if (publicationBlocked()) return false;
      try {
        await existing.remove();
      } catch (error) {
        // Only a definitive BullMQ lock rejection permits inspecting the new
        // state. A timeout/lost acknowledgement retires this producer instead.
        check();
        if (!(error instanceof Error) || error.message !== `Job ${existing.id} could not be removed because it is locked by another worker`) throw error;
        if (await existing.getState() === 'active') return false;
        throw error;
      }
      check();
    }

    if (publicationBlocked()) return false;
    await queue.add('publish', { publicationId }, buildPublicationJobOptions(publicationId, runAt));
    return true;
  });
}

export async function enqueuePublication(publicationId: string, runAt: Date): Promise<void> {
  await ensurePublicationJob(publicationId, runAt);
}

async function removeMirroredJob(publicationId: string, deadline: number, confirmAbsence: boolean): Promise<void> {
  await withPublicationProducer(deadline, async (queue, check) => {
    const job = await queue.getJob(publicationId);
    check();
    if (job) {
      if (confirmAbsence && await job.getState() === 'active') throw new Error('Deletion job still active');
      check();
      await job.remove();
      check();
    }
    if (confirmAbsence && await queue.getJob(publicationId)) throw new Error('Deletion job absence unconfirmed');
  });
}

export async function removePublicationJob(publicationId: string, deadline = publicationQueueDeadline()): Promise<void> {
  await removeMirroredJob(publicationId, deadline, false);
}

// Destructive account cleanup must prove the job absent, never treat a timeout
// as absence. Each ID has its own budget so later IDs are not starved by a cap
// on the complete, durable cleanup task.
export async function removePublicationJobConfirmed(publicationId: string): Promise<void> {
  await removeMirroredJob(publicationId, publicationQueueDeadline(), true);
}

export async function closePublicationQueue(): Promise<void> {
  if (publicationProducer) void retireProducer(publicationProducer);
  await Promise.all([...retiringProducers]);
}

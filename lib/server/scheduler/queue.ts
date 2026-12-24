import { publicationBlocked } from '../publication-interlock.ts';
import { Queue, type JobsOptions } from 'bullmq';
import { createPublicationProducerConnection } from './redis.ts';

export const PUBLICATION_QUEUE_NAME = 'planly-publications';
export const PUBLICATION_MAX_ATTEMPTS = 5;
export type PublicationJob = { publicationId: string; retryDelayMs?: number };

// Redis is a rebuildable mirror, not the source of truth for saved publications.
export const PUBLICATION_MIRROR_BUDGET_MS = 3_000;
const PRODUCER_READY_BUDGET_MS = 1_500;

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
  closing?: Promise<void>;
};
let publicationProducer: PublicationProducer | undefined;
const retiringProducers = new Set<Promise<void>>();

// Stop the exact generation, not a possibly newer shared client. BullMQ closes
// its wrapper; ioredis disconnect ends the privately owned socket, flushes
// pending commands and disables reconnect/resend. Await end as well as wrapper
// and readiness settlement before reporting the failed mirror.
function retireProducer(producer: PublicationProducer): Promise<void> {
  // An error emitted synchronously during wrapper close must not re-enter.
  if (producer.retired) return producer.closing ?? Promise.resolve();
  producer.retired = true;
  if (publicationProducer === producer) publicationProducer = undefined;
  clearTimeout(producer.readyTimer);
  const ended = producer.connection.status === 'end' ? Promise.resolve() : new Promise<void>(resolve => {
    producer.connection.once('end', resolve);
  });
  const closed = producer.queue.close();
  const closing = producer.closing = Promise.allSettled([ended, closed, producer.ready]).then(() => undefined);
  retiringProducers.add(closing);
  void closing.then(() => retiringProducers.delete(closing));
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
  const producer: PublicationProducer = { connection, queue, ready: queue.waitUntilReady(), retired: false };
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
  const timeout = setTimeout(() => { void retireProducer(producer); }, Math.max(1, Math.ceil(deadline - performance.now())));
  try {
    await producer.ready;
    check();
    const result = await operation(producer.queue, check);
    check();
    return result;
  } catch {
    await retireProducer(producer);
    // Never log a driver error containing the connection URL or report a
    // committed DB save as rejected. Reconciliation will use the same job ID.
    throw new PublicationQueueUnavailableError();
  } finally { clearTimeout(timeout); }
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

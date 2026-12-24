import { requirePublicationEnabled } from '../publication-interlock.ts';
import { DelayedError, Worker, type Job } from 'bullmq';
import type { ConnectorResolver } from '../connectors/types.ts';
import { processPublication } from './processor.ts';
import { PUBLICATION_MAX_ATTEMPTS, PUBLICATION_QUEUE_NAME, type PublicationJob } from './queue.ts';
import { reconcileScheduledJobs } from './reconcile.ts';
import { DEFAULT_RETRY_DELAYS_MS, prepareTemporaryPublicationRetry, retryDelayMs } from './retry.ts';
import { getRedisConnection } from './redis.ts';
import { processAccountDeletionTasks } from '../auth/account-deletion.ts';
import { processPendingMediaCleanup } from '../media.ts';

export type PublicationWorkerOptions = {
  retryDelaysMs?: readonly number[];
  reconcileIntervalMs?: number;
};

export type PublicationWorkerRuntime = {
  worker: Worker<PublicationJob>;
  close(): Promise<void>;
};

export async function processPublicationJob(
  job: Job<PublicationJob>,
  resolveConnector?: ConnectorResolver,
  options: PublicationWorkerOptions = {},
  token?: string,
): Promise<void> {
  requirePublicationEnabled();
  const result = await processPublication(job.data.publicationId, resolveConnector, new Date());
  if (result.deferUntil !== undefined && token) {
    // Keep ownership of the active job until Redis has recorded the new deadline.
    await job.moveToDelayed(result.deferUntil, token);
    throw new DelayedError();
  }
  if (result.errorType !== 'TEMPORARY') return;

  const attemptLimit = Number(job.opts.attempts ?? PUBLICATION_MAX_ATTEMPTS);
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const retry = await prepareTemporaryPublicationRetry(job.data.publicationId, attemptLimit, retryDelays, result.retryAfterMs);
  if (!retry.scheduled) return;
  await job.updateData({ ...job.data, retryDelayMs: retry.delayMs });

  throw new Error('Temporary publication failure; retry scheduled');
}

// Emit only from the existing periodic loop, never from startup or a separate timer.
export async function reconcileAndSignal(
  worker: Pick<Worker, 'isRunning' | 'isPaused'>,
  reconcile: () => Promise<unknown>,
  emit: (line: string) => void,
  connection: { readonly status: string },
): Promise<void> {
  await reconcile();
  if (connection.status === 'ready' && worker.isRunning() && !worker.isPaused()) emit('LENTARO_PUBLICATION_RECONCILED');
}

export async function startPublicationWorker(
  resolveConnector?: ConnectorResolver,
  options: PublicationWorkerOptions = {},
): Promise<PublicationWorkerRuntime> {
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  requirePublicationEnabled();
  await reconcileScheduledJobs();
  await processAccountDeletionTasks();
  await processPendingMediaCleanup();

  const connection = getRedisConnection();
  const worker = new Worker<PublicationJob>(
    PUBLICATION_QUEUE_NAME,
    (job, token) => processPublicationJob(job, resolveConnector, options, token),
    {
      connection,
      settings: {
        backoffStrategy: (attemptsMade, _type, _error, job) => job?.data.retryDelayMs ?? retryDelayMs(attemptsMade, retryDelays),
      },
    },
  );

  let interval: ReturnType<typeof setInterval> | undefined;
  const reconcileIntervalMs = options.reconcileIntervalMs ?? 60_000;
  if (reconcileIntervalMs > 0) {
    interval = setInterval(() => {
      void reconcileAndSignal(worker, reconcileScheduledJobs, console.info, connection).catch(error => {
        console.error('Scheduler reconciliation failed', error instanceof Error ? error.message : 'unknown error');
      });
      void processAccountDeletionTasks().catch(() => { console.warn('Account deletion reconciliation pending'); });
      void processPendingMediaCleanup().catch(() => { console.warn('Media cleanup reconciliation pending'); });
    }, reconcileIntervalMs);
    interval.unref?.();
  }

  return {
    worker,
    async close() {
      if (interval) clearInterval(interval);
      await worker.close();
    },
  };
}

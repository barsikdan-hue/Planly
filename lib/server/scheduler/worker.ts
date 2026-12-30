import { publicationBlocked, requirePublicationEnabled } from '../publication-interlock.ts';
import { DelayedError, Worker, type Job } from 'bullmq';
import type { ConnectorResolver } from '../connectors/types.ts';
import { processPublication } from './processor.ts';
import { PUBLICATION_MAX_ATTEMPTS, PUBLICATION_QUEUE_NAME, type PublicationJob } from './queue.ts';
import { createPeriodicPublicationReconciler, reconcileScheduledJobs, type PublicationReconcileProgress } from './reconcile.ts';
import { DEFAULT_RETRY_DELAYS_MS, prepareTemporaryPublicationRetry, retryDelayMs } from './retry.ts';
import { getRedisConnection } from './redis.ts';
import { processAccountDeletionTasks } from '../auth/account-deletion.ts';
import { processPendingMediaCleanup } from '../media.ts';
import { processExpiredCatalog } from '../catalog-expiration.ts';
import { maintainVkVideoStages } from '../vk-video/runtime-coordinator.ts';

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
  const result = await processPublication(job.data.publicationId, resolveConnector, new Date(), 'worker');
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
  reconcile: () => Promise<PublicationReconcileProgress | void>,
  emit: (line: string) => void,
  connection: { readonly status: string },
  canSignal = () => true,
): Promise<void> {
  if (publicationBlocked() || !canSignal()) return;
  const result = await reconcile();
  if ((result && (result.pending || result.failed)) || publicationBlocked() || !canSignal()) return;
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
  try { await processExpiredCatalog(); } catch { console.warn('Catalog expiration pending'); }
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

  const reconcileNextBatch = createPeriodicPublicationReconciler();
  type PeriodicTask = 'publication' | 'account-deletion' | 'media-cleanup' | 'catalog-expiry' | 'vk-video-stage';
  const flights = new Map<PeriodicTask, Promise<void>>();
  let stopping = false;
  let closing: Promise<void> | undefined;
  function launch(key: PeriodicTask, task: () => Promise<unknown>, onFailure: () => void) {
    if (stopping || flights.has(key)) return;
    const flight = Promise.resolve().then(async () => {
      if (!stopping) await task();
    }).catch(onFailure);
    flights.set(key, flight);
    const clear = () => { if (flights.get(key) === flight) flights.delete(key); };
    // Handle even a failure in diagnostics, not only the task itself.
    void flight.then(clear, clear);
  }
  let interval: ReturnType<typeof setInterval> | undefined;
  const reconcileIntervalMs = options.reconcileIntervalMs ?? 60_000;
  if (reconcileIntervalMs > 0) {
    interval = setInterval(() => {
      launch('publication', () => reconcileAndSignal(worker, async () => {
        const result = await reconcileNextBatch();
        if (result.failed) console.warn('Scheduler reconciliation pending');
        return result;
      }, console.info, connection, () => !stopping), () => { console.warn('Scheduler reconciliation failed'); });
      launch('vk-video-stage', async () => { const result=await maintainVkVideoStages(); if(result.failed)console.warn('VK video stage maintenance pending'); }, () => { console.warn('VK video stage maintenance failed'); });
      launch('account-deletion', processAccountDeletionTasks, () => { console.warn('Account deletion reconciliation pending'); });
      launch('catalog-expiry', processExpiredCatalog, () => { console.warn('Catalog expiration pending'); });
      launch('media-cleanup', processPendingMediaCleanup, () => { console.warn('Media cleanup reconciliation pending'); });
    }, reconcileIntervalMs);
    interval.unref?.();
  }

  return {
    worker,
    close() {
      if (!closing) {
        stopping = true;
        if (interval) clearInterval(interval);
        // Stop taking jobs and drain already started tasks before the caller
        // closes DB/Redis. This is graceful shutdown, not a DB/storage SLA.
        closing = (async () => {
          const [workerResult] = await Promise.allSettled([
            Promise.resolve().then(() => worker.close()), ...flights.values(),
          ]);
          if (workerResult.status === 'rejected') throw workerResult.reason;
        })();
      }
      return closing;
    },
  };
}

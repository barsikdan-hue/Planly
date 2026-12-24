import { publicationBlocked } from '../publication-interlock.ts';
import { inArray } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { publications } from '../../../db/schema.ts';
import type { PublicationQueueChange } from '../publications.ts';
import { assertPublicationQueueBudget, ensurePublicationJob, publicationQueueDeadline, removePublicationJob } from './queue.ts';

export type PublicationQueueOperations = {
  ensurePublicationJob(publicationId: string, runAt: Date, deadline?: number): Promise<boolean>;
  removePublicationJob(publicationId: string, deadline?: number): Promise<boolean | void>;
};

const defaultOperations: PublicationQueueOperations = {
  ensurePublicationJob,
  removePublicationJob,
};

export async function applyPublicationQueueChanges(
  changes: PublicationQueueChange[],
  operations: PublicationQueueOperations = defaultOperations,
): Promise<void> {
  const deadline = publicationQueueDeadline();
  for (const change of changes) {
    assertPublicationQueueBudget(deadline);
    if (change.action === 'remove') {
      await operations.removePublicationJob(change.publicationId, deadline);
    } else {
      if (!change.runAt) throw new Error('Enqueue publication change requires runAt');
      await operations.ensurePublicationJob(change.publicationId, change.runAt, deadline);
    }
    assertPublicationQueueBudget(deadline);
  }
}

export async function reconcileScheduledJobs(
  _now = new Date(),
  operations: PublicationQueueOperations = defaultOperations,
): Promise<{ scanned: number; enqueued: number }> {
  if (publicationBlocked()) return { scanned: 0, enqueued: 0 };
  const rows = await getDb().select({
    id: publications.id,
    scheduledAt: publications.scheduledAt,
    nextRetryAt: publications.nextRetryAt,
  }).from(publications)
    .where(inArray(publications.status, ['SCHEDULED', 'QUEUED']));

  let enqueued = 0;
  for (const row of rows) {
    if (!row.scheduledAt) continue;
    const runAt = row.nextRetryAt && row.nextRetryAt > row.scheduledAt ? row.nextRetryAt : row.scheduledAt;
    if (await operations.ensurePublicationJob(row.id, runAt)) enqueued += 1;
  }

  return { scanned: rows.filter(row => row.scheduledAt !== null).length, enqueued };
}

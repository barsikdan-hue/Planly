import { publicationBlocked } from '../publication-interlock.ts';
import { and, asc, desc, gt, inArray, isNotNull, lte } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { publications } from '../../../db/schema.ts';
import type { PublicationQueueChange } from '../publications.ts';
import { assertPublicationQueueBudget, ensurePublicationJob, publicationQueueDeadline, removePublicationJob } from './queue.ts';
import { legacyTargetWithoutVideoStage } from '../vk-video/legacy-stage-guard.ts';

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
    .where(and(inArray(publications.status, ['SCHEDULED', 'QUEUED']), legacyTargetWithoutVideoStage()));

  let enqueued = 0;
  for (const row of rows) {
    if (!row.scheduledAt) continue;
    const runAt = row.nextRetryAt && row.nextRetryAt > row.scheduledAt ? row.nextRetryAt : row.scheduledAt;
    if (await operations.ensurePublicationJob(row.id, runAt)) enqueued += 1;
  }

  return { scanned: rows.filter(row => row.scheduledAt !== null).length, enqueued };
}

export type PublicationReconcileProgress = {
  scanned: number;
  enqueued: number;
  pending?: true;
  failed?: number;
};

const PERIODIC_BATCH_SIZE = 100;
const PERIODIC_MAX_FAILURES = 3;

// A fresh cursor per running worker. Startup intentionally still requires the
// original complete reconciliation above; only periodic repair is bounded.
// IDs are immutable primary keys. Freeze the cycle's upper key so later
// appends cannot indefinitely prolong it; new rows behind the cursor and
// above the upper key are revisited on the next cycle, including on restart.
export function createPeriodicPublicationReconciler() {
  let after: string | null = null;
  let through: string | null = null;
  let cycleFailures = 0;

  return async (operations: PublicationQueueOperations = defaultOperations): Promise<PublicationReconcileProgress> => {
    if (publicationBlocked()) return { scanned: 0, enqueued: 0, pending: true };
    const db = getDb();
    const eligible = and(inArray(publications.status, ['SCHEDULED', 'QUEUED']), isNotNull(publications.scheduledAt), legacyTargetWithoutVideoStage());
    if (through === null) {
      const [last] = await db.select({ id: publications.id }).from(publications)
        .where(eligible).orderBy(desc(publications.id)).limit(1);
      if (!last) return { scanned: 0, enqueued: 0 };
      after = null;
      through = last.id;
      cycleFailures = 0;
    }
    if (publicationBlocked()) return { scanned: 0, enqueued: 0, pending: true };
    const rows = await db.select({
      id: publications.id,
      scheduledAt: publications.scheduledAt,
      nextRetryAt: publications.nextRetryAt,
    }).from(publications).where(and(eligible, lte(publications.id, through),
      after === null ? undefined : gt(publications.id, after),
    )).orderBy(asc(publications.id)).limit(PERIODIC_BATCH_SIZE + 1);

    const deadline = publicationQueueDeadline();
    let scanned = 0, enqueued = 0, consumed = 0, failures = 0;
    for (const row of rows.slice(0, PERIODIC_BATCH_SIZE)) {
      if (publicationBlocked()) break;
      try { assertPublicationQueueBudget(deadline); }
      catch { break; }
      if (row.scheduledAt) {
        scanned += 1;
        const runAt = row.nextRetryAt && row.nextRetryAt > row.scheduledAt ? row.nextRetryAt : row.scheduledAt;
        try {
          const added = await operations.ensurePublicationJob(row.id, runAt, deadline);
          assertPublicationQueueBudget(deadline);
          if (added) enqueued += 1;
        } catch {
          failures += 1;
          cycleFailures += 1;
        }
      }
      // A blocked/interrupted row is rechecked when permission returns. For
      // a genuinely attempted failed row advance the cursor: the next cycle
      // retries the same mirror ID without starving other eligible work.
      if (publicationBlocked()) break;
      after = row.id;
      consumed += 1;
      if (failures >= PERIODIC_MAX_FAILURES) break;
    }
    const pending = publicationBlocked() || consumed < rows.length;
    const result: PublicationReconcileProgress = { scanned, enqueued };
    if (pending) result.pending = true;
    if (cycleFailures) result.failed = cycleFailures;
    if (!pending) {
      after = null;
      through = null;
      cycleFailures = 0;
    }
    return result;
  };
}

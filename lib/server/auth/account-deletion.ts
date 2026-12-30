import { randomUUID } from 'node:crypto';
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { accountDeletionTasks, billingEntitlements, billingInvoices, mediaAssets, mediaUploadIntents,
  publications, userInvitations, users, vkVideoPublicationStages } from '../../../db/schema.ts';
import type { AuthTransaction } from './admin.ts';
import { getObjectStorage, type ObjectStorage } from '../storage.ts';
import { removePublicationJobConfirmed } from '../scheduler/queue.ts';
import { readAcceptSyntheticScope } from './accept-synthetic-enrollment.ts';

export class AccountDeletionConflictError extends Error {}
// Caller holds ADMIN then eligible target USER locks and has confirmed its email.
export async function prepareAccountDeletion(tx: AuthTransaction, userId: string, email: string) {
  // Do not reopen an already consumed one-identity pilot by deleting the
  // account while its finite capability is active. Normal cleanup follows OFF.
  if (readAcceptSyntheticScope()?.email===email.trim().toLowerCase()) {
    throw new AccountDeletionConflictError('Сначала завершите учебную проверку и закройте её разрешение.');
  }
  // The target USER lock is already held, as it is by the stage writer.
  // Read authoritative publication ownership, not the stage's copied scope.
  // Qualify the nested join's columns literally: Drizzle's single-table
  // projection strips qualifiers from interpolated PgColumn SQL chunks.
  const [history] = await tx.select({ retained: sql<boolean>`
    exists (select 1 from ${billingInvoices} where ${billingInvoices.userId} = ${userId})
    or exists (select 1 from ${billingEntitlements} where ${billingEntitlements.userId} = ${userId})
  `, retainedVkStage: sql<boolean>`exists (select 1 from ${vkVideoPublicationStages}
    inner join ${publications} on "vk_video_publication_stages"."publication_id" = "publications"."id"
    where "publications"."user_id" = ${userId})` }).from(users).where(eq(users.id, userId));
  if (history?.retained) {
    throw new AccountDeletionConflictError('У аккаунта есть платёжные записи. Для удаления нужна отдельная обработка платёжной истории.');
  }
  const [upload] = await tx.select({ id: mediaUploadIntents.id }).from(mediaUploadIntents).where(eq(mediaUploadIntents.userId, userId)).limit(1);
  if (upload) throw new AccountDeletionConflictError('Загрузка или очистка медиа ещё не завершена. Дождитесь результата; при неизвестном исходе нужна проверка хранилища.');
  const [unsafe] = await tx.select({ id: publications.id }).from(publications).where(and(eq(publications.userId, userId), or(
    eq(publications.status, 'PUBLISHING'), and(eq(publications.status, 'FAILED'), eq(publications.providerErrorCode, 'AMBIGUOUS_DELIVERY')),
  ))).limit(1);
  if (unsafe) throw new AccountDeletionConflictError('Сначала подтвердите результат выполняющейся или неопределённой публикации.');
  if (history?.retainedVkStage) {
    throw new AccountDeletionConflictError('Удаление остановлено: для видео в VK сохранена история отправки. Перед удалением нужна сверка.');
  }
  const assets = await tx.select({ key: mediaAssets.storageKey }).from(mediaAssets).where(eq(mediaAssets.userId, userId)).for('update');
  const storageKeys = [...new Set(assets.map(asset => asset.key))];
  if (storageKeys.length) {
    const [foreign] = await tx.select({ id: mediaAssets.id }).from(mediaAssets).where(and(ne(mediaAssets.userId, userId), inArray(mediaAssets.storageKey, storageKeys))).limit(1);
    if (foreign) throw new AccountDeletionConflictError('Принадлежность медиа требует проверки. Удаление остановлено.');
  }
  const rows = await tx.select({ id: publications.id }).from(publications).where(eq(publications.userId, userId));
  const deletionId = randomUUID();
  await tx.insert(accountDeletionTasks).values({ id: deletionId, userId, storageKeys, publicationIds: rows.map(row => row.id) });
  await tx.delete(userInvitations).where(sql`lower(trim(${userInvitations.email})) = ${email.trim().toLowerCase()}`);
  await tx.delete(users).where(eq(users.id, userId));
  return { deleted: true, cleanupPending: true, deletionId };
}
type QueueCleanup = (changes: { publicationId: string; action: 'remove' }[]) => Promise<void>;
async function removeDeletionJobs(changes: { publicationId: string }[]) {
  for (const { publicationId } of changes) await removePublicationJobConfirmed(publicationId);
}
export async function processAccountDeletionTasks(storage?: ObjectStorage, queueCleanup: QueueCleanup = removeDeletionJobs): Promise<number> {
  const tasks = await getDb().select().from(accountDeletionTasks).limit(20);
  let completed = 0;
  for (const task of tasks) {
    try {
      // Object deletion and queue removal are idempotent. A failed attempt leaves
      // the complete durable task for the next worker reconciliation.
      if (task.storageKeys.length) {
        const targetStorage = storage ?? getObjectStorage();
        for (const key of task.storageKeys) await targetStorage.delete(key);
      }
      if (task.publicationIds.length) await queueCleanup(task.publicationIds.map(publicationId => ({ publicationId, action: 'remove' as const })));
      await getDb().delete(accountDeletionTasks).where(eq(accountDeletionTasks.id, task.id));
      completed++;
    } catch {
      // Never print private object keys or provider/storage responses.
      console.warn('Account deletion cleanup pending');
    }
  }
  return completed;
}

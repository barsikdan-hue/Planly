import {hasTestCalendarMarker,testCalendarReadOnlyReason} from '../test-calendar.ts';
import { requirePublicationEnabled } from './publication-interlock.ts';
import { and, asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { getDb } from '../../db/index.ts';
import { posts, postTargets, publications, socialAccounts } from '../../db/schema.ts';
import { capturePublicationBinding } from './social-connections/publication-authorization.ts';
import { lockOwnerSchedule } from './planner-slots.ts';
import { legacyStagePresent } from './vk-video/legacy-stage-guard.ts';
import { PostEditConflictError } from './post-editability.ts';
import { combinedVkConsentChanged,consumeVkCombinedActionApproval,type VkCombinedActionApproval } from './vk-video/action-admission.ts';
import { isVkVideoConsentKey } from './vk-video/action-consent.ts';
import { freshVkCombinedPublicationKey } from './vk-video/action-receipt.ts';

export type PublicationQueueChange = {
  publicationId: string;
  action: 'enqueue' | 'remove';
  runAt?: Date;
};

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const openStatuses = new Set(['SCHEDULED', 'QUEUED'] as const);

function sameTime(left: Date | null, right: Date): boolean {
  return left?.getTime() === right.getTime();
}

export async function reconcilePostPublicationsInTx(
  tx: Tx,
  userId: string,
  postId: string,
  retainFailuresFor: ReadonlySet<string> = new Set(),
  combinedAction?:VkCombinedActionApproval,
): Promise<PublicationQueueChange[]> {
  // Existing Post mutations hold owner -> Post -> history locks; createPost
  // holds the owner lock and owns its newly inserted Post/history.
  const [post] = await tx.select({ status: posts.status,creationKey:posts.creationKey }).from(posts)
    .where(and(eq(posts.id, postId), eq(posts.userId, userId))).limit(1);
  if (!post) throw new Error('Post not found');
  if(post.status==='READY'&&hasTestCalendarMarker(post.creationKey))throw new PostEditConflictError(testCalendarReadOnlyReason);

  const targetRows = await tx.select({ target: postTargets, account: socialAccounts })
    .from(postTargets)
    .innerJoin(socialAccounts, eq(postTargets.socialAccountId, socialAccounts.id))
    .where(and(eq(postTargets.postId, postId), eq(socialAccounts.userId, userId)));

  // Common transactional boundary (including batch, shared feed and scheduling plans).
  // Throw before creating work; the caller's Post/targets/receipts roll back together.
  if (post.status === 'READY' && targetRows.some(({ target }) => target.active && target.scheduledAt)) requirePublicationEnabled();

  // Callers hold the owner/Post/history locks or own a fresh insertion.
  // Never reuse an open sibling, tombstone a stored attempt, or mint a new
  // publication ID when any history on this Post has retained stage facts.
  if (await legacyStagePresent(tx, userId, postId)) {
    throw new PostEditConflictError('Публикация требует проверки результата. Повторно не отправлена.');
  }

  const publicationRows = await tx.select().from(publications)
    .where(and(eq(publications.postId, postId), eq(publications.userId, userId)));

  const combined=consumeVkCombinedActionApproval(tx,userId,combinedAction);
  let combinedCreated=false;
  const changes: PublicationQueueChange[] = [];
  const now = new Date();

  for (const { target, account } of targetRows) {
    const targetPublications = publicationRows.filter(row => row.postTargetId === target.id);
    const open = targetPublications.filter(row => openStatuses.has(row.status as 'SCHEDULED' | 'QUEUED'));
    const keep = open[0];
    const retainFailures = retainFailuresFor.has(target.id);
    const approvingVk=combined!==undefined&&account.provider==='VK'&&target.active&&target.socialAccountId===combined.accountId;
    if(approvingVk&&(combinedCreated||!target.scheduledAt||targetPublications.length!==0))combinedVkConsentChanged();

    // Reconciliation makes the edited/replacement lifecycle authoritative in
    // this transaction. Tombstone safe failures before creating/reusing work;
    // preserve their diagnostics, and make stale queue delivery harmless.
    for (const failed of targetPublications.filter(row => !retainFailures && row.status === 'FAILED' &&
      row.normalizedErrorType === 'TEMPORARY' && row.providerErrorCode !== 'AMBIGUOUS_DELIVERY')) {
      await tx.update(publications)
        .set({ status: 'CANCELLED', nextRetryAt: null, updatedAt: now })
        .where(eq(publications.id, failed.id));
      changes.push({ publicationId: failed.id, action: 'remove' });
    }

    for (const duplicate of open.slice(1)) {
      await tx.update(publications)
        .set({ status: 'CANCELLED', nextRetryAt: null, updatedAt: now })
        .where(eq(publications.id, duplicate.id));
      changes.push({ publicationId: duplicate.id, action: 'remove' });
    }

    if (post.status !== 'READY' || !target.active || !target.scheduledAt) {
      for (const cancelled of targetPublications.filter(row => row.id === keep?.id || row.status === 'BILLING_HOLD')) {
        await tx.update(publications)
          .set({ status: 'CANCELLED', nextRetryAt: null, updatedAt: now })
          .where(eq(publications.id, cancelled.id));
        changes.push({ publicationId: cancelled.id, action: 'remove' });
      }
      continue;
    }

    if (keep) {
      if (!sameTime(keep.scheduledAt, target.scheduledAt)) {
        if(isVkVideoConsentKey(keep.idempotencyKey))combinedVkConsentChanged();
        await tx.update(publications)
          .set({
            status: 'SCHEDULED',
            scheduledAt: target.scheduledAt,
            nextRetryAt: null,
            normalizedErrorType: null,
            providerErrorCode: null,
            providerErrorMessage: null,
            updatedAt: now,
          })
          .where(eq(publications.id, keep.id));
        changes.push({ publicationId: keep.id, action: 'remove' });
        changes.push({ publicationId: keep.id, action: 'enqueue', runAt: target.scheduledAt });
      }
      continue;
    }

    // A content edit at the same target/time is not a retry request. Keep
    // every existing failure, its attempt budget and retry deadline. The
    // normal retry scheduler may still act on a genuinely eligible row.
    if (retainFailures && targetPublications.some(row => row.status === 'FAILED')) continue;

    const hasUnsafeTerminalHistory = targetPublications.some(row =>
      row.status === 'PUBLISHING' || row.status === 'PUBLISHED' || row.status === 'REQUIRES_RECONNECT' || row.status === 'BILLING_HOLD' ||
      (row.status === 'FAILED' && row.providerErrorCode === 'AMBIGUOUS_DELIVERY'),
    );
    if (hasUnsafeTerminalHistory || targetPublications.some(row=>isVkVideoConsentKey(row.idempotencyKey))) continue;

    const binding = await capturePublicationBinding(tx,userId,account.id,account.provider);
    const publicationId = randomUUID();
    const idempotencyKey=approvingVk?await freshVkCombinedPublicationKey(tx,combined!,postId,target.id,publicationId,binding):`publication:${publicationId}`;
    await tx.insert(publications).values({
      ...binding,
      id: publicationId,
      userId,
      postId,
      postTargetId: target.id,
      provider: account.provider,
      status: 'SCHEDULED',
      scheduledAt: target.scheduledAt,
      idempotencyKey,
      createdAt: now,
      updatedAt: now,
    });
    changes.push({ publicationId, action: 'enqueue', runAt: target.scheduledAt });
    if(approvingVk)combinedCreated=true;
  }

  if(combined&&!combinedCreated)combinedVkConsentChanged();
  return changes;
}

export async function reconcilePostPublications(
  userId: string,
  postId: string,
): Promise<PublicationQueueChange[]> {
  return getDb().transaction(async tx => {
    // Match updatePost and retry before reading replacement eligibility.
    await lockOwnerSchedule(tx, userId);
    const [post] = await tx.select({ id: posts.id }).from(posts)
      .where(and(eq(posts.id, postId), eq(posts.userId, userId))).limit(1).for('update');
    if (!post) throw new Error('Post not found');
    await tx.select({ id: publications.id }).from(publications)
      .where(and(eq(publications.postId, postId), eq(publications.userId, userId)))
      .orderBy(asc(publications.id)).for('update');
    return reconcilePostPublicationsInTx(tx, userId, postId);
  });
}

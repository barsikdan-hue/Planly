import {hasTestCalendarMarker,testCalendarReadOnlyReason} from '../test-calendar.ts';
import { publicationBlocked, requirePublicationEnabled, UncommittedPublicationDisabledError } from './publication-interlock.ts';
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { ForbiddenError } from './auth/access.ts';
import { ZodError } from 'zod';
import { getDb } from '../../db/index.ts';
import { libraryItems, mediaAssets, postMedia, posts, postTargets, publications, socialAccounts, users } from '../../db/schema.ts';
import {
  fromDbProvider,
  createPostSourceSchema,
  savePostInputSchema,
  toDbProvider,
  type PostDto,
  type SavePostInput,
} from '../contracts/planner.ts';
import { reconcilePostPublicationsInTx, type PublicationQueueChange } from './publications.ts';
import { adminRescheduleSnapshot } from './admin-reschedule.ts';
import { auditedRescheduleInTx, type AdminRescheduleAuditCapability } from './auth/admin-audit.ts';
import { capturePublicationBinding } from './social-connections/publication-authorization.ts';
import { applyPublicationQueueChanges } from './scheduler/reconcile.ts';
import { validatePostRelations,VkDestinationChangedError } from './post-relations.ts';
import { combinedVkConsentChanged,combinedVkConsentRequired,issueVkCombinedActionApproval } from './vk-video/action-admission.ts';
import { isVkVideoConsentKey } from './vk-video/action-consent.ts';
import { insertPostRelations } from './post-relations-insert.ts';
import { CreationConflictError, creationInputHash, creationKeySchema } from './post-idempotency.ts';
import { postEditBlockedReason, PostEditConflictError, samePostInput, isOnlyPostCancellation, assertPostScheduleCurrent } from './post-editability.ts';
import { legacyStagePresent } from './vk-video/legacy-stage-guard.ts';
import { requireManualWrite } from './auth/manual-access.ts';
import { requireBillingWrite } from './billing/access.ts';
import { LibrarySourceConflictError } from './library-conversion-error.ts';
import { LibrarySourceStaleError, lockOwnerSchedule, occupiedSlotMinutes, PlannerSlotConflictError, requirePlannerAccounts, SwipeApprovalValidationError } from './planner-slots.ts';
import { slotMinuteKey } from '../planner-slots.ts';
import { cancellationPreview } from './publication-approval-history.ts';
import { groupRows, readBatches } from './read-batches.ts';
import { captureSwipeSource, readSwipeReceipt, recordSwipeDecision, DecisionResultDeletedError, type SwipeTransaction } from './swipe-feedback.ts';

const providerOrder = { telegram: 0, max: 1, vk: 2 } as const;
const combinedVkEditReason='Видео VK уже подтверждено к публикации. Чтобы изменить текст, файл, адресата или время, отмени отправку и создай новую копию.';

type PostPersistenceOptions = {
  rescheduleOnly?: { provider: SavePostInput['targets'][number]['provider']; scheduledAt: string; rescheduleRevision: string; audit: AdminRescheduleAuditCapability };
  mirrorQueue?: (changes: PublicationQueueChange[]) => Promise<void>;
  creationKey?: string;
  sourceLibraryItemId?: string;
  sourceLibraryUpdatedAt?: string;
  requireFreeSlot?: boolean;
  swipeReview?: import('../contracts/planner.ts').SwipeReview;
};

async function mirrorQueueBestEffort(
  changes: PublicationQueueChange[],
  options: PostPersistenceOptions,
): Promise<void> {
  try {
    await (options.mirrorQueue ?? applyPublicationQueueChanges)(changes);
  } catch (error) {
    console.error('Publication queue mirror failed', error instanceof Error ? error.message : 'unknown error');
  }
}

async function readOwnedPost(userId: string, postId: string, db: ReturnType<typeof getDb> | SwipeTransaction = getDb()): Promise<PostDto> {
  const [post] = await db.select().from(posts)
    .where(and(eq(posts.id, postId), eq(posts.userId, userId)))
    .limit(1);
  if (!post) throw new Error('Post not found');

  const targetRows = await db.select({ target: postTargets, account: socialAccounts })
    .from(postTargets)
    .innerJoin(socialAccounts, eq(postTargets.socialAccountId, socialAccounts.id))
    .where(and(
      eq(postTargets.postId, postId),
      eq(postTargets.active, true),
      eq(socialAccounts.userId, userId),
    ));

  const mediaRows = await db.select({ mediaId: postMedia.mediaId, position: postMedia.position })
    .from(postMedia)
    .innerJoin(mediaAssets, eq(postMedia.mediaId, mediaAssets.id))
    .where(and(eq(postMedia.postId, postId), eq(mediaAssets.userId, userId)))
    .orderBy(asc(postMedia.position));

  const publicationRows = await db.select().from(publications)
    .where(or(eq(publications.postId, postId), inArray(publications.postTargetId, targetRows.map(row=>row.target.id))))
    .orderBy(desc(publications.createdAt), desc(publications.id));
  return projectOwnedPost(userId, post, targetRows, mediaRows, publicationRows);
}

type PlannerPostResult = Omit<PostDto, 'targets'> & { targets: (PostDto['targets'][number] & { rescheduleRevision?: string })[] };

function projectOwnedPost(
  userId: string,
  post: typeof posts.$inferSelect,
  targetRows: { target: typeof postTargets.$inferSelect; account: typeof socialAccounts.$inferSelect }[],
  mediaRows: { mediaId: string }[],
  publicationRows: (typeof publications.$inferSelect)[],
  includeAdminReschedule = false,
): PlannerPostResult {
  const postId = post.id;
  const latestByTarget = new Map<string, typeof publications.$inferSelect>();
  for (const row of publicationRows) {
    // Keep inconsistent rows in the safety classifier, but never project their private diagnostics.
    if(row.userId===userId && row.postId===postId && targetRows.some(({target,account})=>target.id===row.postTargetId && account.provider===row.provider) && !latestByTarget.has(row.postTargetId))latestByTarget.set(row.postTargetId,row);
  }

  const targets = targetRows.map(({ target, account }) => ({
    id: target.id,
    socialAccountId: account.id,
    publication: (() => {
      const row = latestByTarget.get(target.id);
      const combined=!!row&&isVkVideoConsentKey(row.idempotencyKey);
      if(row&&combined&&row.status==='PUBLISHED'&&(!row.publishedAt||!row.providerRemoteId||!/^-[1-9]\d*_[1-9]\d*$/.test(row.providerRemoteId)||
         row.providerUrl!==`https://vk.com/wall${row.providerRemoteId}`||row.analyticsDestinationId!==row.providerRemoteId.split('_')[0]||row.socialBindingDestinationId!==row.analyticsDestinationId)){
        return {status:'FAILED' as const,remoteId:null,remoteUrl:null,error:'Результат публикации VK требует проверки. Повторно не отправлено.',vkVideoCombined:true as const};
      }
      return row ? {status: row.status, remoteId: row.providerRemoteId, remoteUrl: row.providerUrl,...(combined?{vkVideoCombined:true as const}:{}),
        error: row.providerErrorCode === 'VK_BINDING_CHANGED'
          ? 'Отправка в VK остановлена: сообщество изменилось или не было сохранено при планировании. Проверь подключение VK, создай копию в черновиках и выбери только VK для повторной отправки.'
          : row.providerErrorMessage} : null;
    })(),
    provider: fromDbProvider(account.provider),
    textOverride: target.textOverride,
    scheduledAt: target.scheduledAt?.toISOString() ?? null,
    approvalCancelledAt: target.approvalCancelledAt?.toISOString() ?? null,
    cancelApproval: cancellationPreview(post,target,account,publicationRows),
    ...(includeAdminReschedule ? (() => {
      const expected = adminRescheduleSnapshot(post, target, account, publicationRows);
      return expected && latestByTarget.get(target.id)?.id === expected.publication.id ? { rescheduleRevision: expected.revision } : {};
    })() : {}),
  })).sort((a, b) => providerOrder[a.provider] - providerOrder[b.provider]);

  return {
    id: post.id,
    ...(hasTestCalendarMarker(post.creationKey)?{planOnly:true as const}:{}),
    editBlockedReason: postEditBlockedReason(publicationRows)??(post.status==='READY'&&publicationRows.some(row=>row.userId===userId&&row.postId===postId&&row.status!=='CANCELLED'&&isVkVideoConsentKey(row.idempotencyKey))?combinedVkEditReason:null),
    title: post.title,
    baseText: post.baseText,
    status: post.status,
    targets,
    mediaIds: mediaRows.map(row => row.mediaId),
    createdAt: post.createdAt.toISOString(),
    updatedAt: post.updatedAt.toISOString(),
  };
}

export async function listPlannerPosts(userId: string, options: { includeAdminReschedule?: boolean } = {}): Promise<PlannerPostResult[]> {
  const db = getDb();
  const rows = await db.select({ id: posts.id }).from(posts)
    .where(eq(posts.userId, userId))
    .orderBy(asc(posts.createdAt));
  const result: PlannerPostResult[] = [];
  for (const batch of readBatches(rows)) {
    const ids = batch.map(row => row.id);
    // Keep the original second owner check; a vanished row still fails the list.
    const owned = await db.select().from(posts)
      .where(and(inArray(posts.id, ids), eq(posts.userId, userId)));
    const byId = new Map(owned.map(post => [post.id, post]));
    if (byId.size !== ids.length) throw new Error('Post not found');

    const targets = await db.select({ target: postTargets, account: socialAccounts })
      .from(postTargets)
      .innerJoin(socialAccounts, eq(postTargets.socialAccountId, socialAccounts.id))
      .where(and(inArray(postTargets.postId, ids), eq(postTargets.active, true), eq(socialAccounts.userId, userId)));
    const media = await db.select({ postId: postMedia.postId, mediaId: postMedia.mediaId, position: postMedia.position })
      .from(postMedia)
      .innerJoin(mediaAssets, eq(postMedia.mediaId, mediaAssets.id))
      .where(and(inArray(postMedia.postId, ids), eq(mediaAssets.userId, userId)))
      .orderBy(asc(postMedia.position));
    const history = await db.select().from(publications)
      .where(or(inArray(publications.postId, ids), inArray(publications.postTargetId, targets.map(row => row.target.id))))
      .orderBy(desc(publications.createdAt), desc(publications.id));

    const targetsByPost = groupRows(targets, row => row.target.postId);
    const mediaByPost = groupRows(media, row => row.postId);
    const postByTarget = new Map(targets.map(({ target }) => [target.id, target.postId]));
    const historyByPost = new Map(ids.map(id => [id, [] as typeof history]));
    for (const row of history) {
      // Preserve the exact old OR predicate for EACH post, including malformed
      // cross-owner/cross-post history. Never expose its private diagnostics;
      // the shared projection still applies the existing strict identity checks.
      historyByPost.get(row.postId)?.push(row);
      const targetPost = postByTarget.get(row.postTargetId);
      if (targetPost !== undefined && targetPost !== row.postId) historyByPost.get(targetPost)?.push(row);
    }
    for (const id of ids) {
      result.push(projectOwnedPost(userId, byId.get(id)!, targetsByPost.get(id) ?? [],
        mediaByPost.get(id) ?? [], historyByPost.get(id)!, options.includeAdminReschedule));
    }
  }
  return result;
}

export class CreationDestinationDenied extends ForbiddenError {}

export async function createPost(
  userId: string,
  rawInput: SavePostInput,
  options: PostPersistenceOptions = {},
): Promise<PostDto> {
  const input = savePostInputSchema.parse(rawInput);
  const { sourceLibraryItemId, sourceLibraryUpdatedAt, requireFreeSlot, swipeReview } = createPostSourceSchema.parse(options);
  const wantsPublication = input.status === 'READY' && input.targets.some(target => target.scheduledAt !== null);
  const postId = randomUUID();
  const creationKey = options.creationKey === undefined ? null : creationKeySchema.parse(options.creationKey);
  if(input.vkVideoAction!==undefined&&(!creationKey||swipeReview||requireFreeSlot))combinedVkConsentRequired();
  if (swipeReview && !creationKey) throw new SwipeApprovalValidationError([{code:'custom',path:['creationKey'],message:'Swipe approval requires an immutable operation key'}]);
  const inputHash = creationKey ? creationInputHash(input, sourceLibraryItemId, { sourceLibraryUpdatedAt, requireFreeSlot, swipeReview }) : null;
  const db = getDb();

  const result = await db.transaction(async tx => {
    await lockOwnerSchedule(tx, userId);
    let snapshot: Awaited<ReturnType<typeof captureSwipeSource>> | undefined;
    const replay = async (id:string) => {
      // Match deletion's source -> result order and hold the result through DTO materialization.
      if (sourceLibraryItemId) await tx.select({id:libraryItems.id}).from(libraryItems).where(and(eq(libraryItems.id,sourceLibraryItemId),eq(libraryItems.userId,userId))).for('update');
      const [owned]=await tx.select({id:posts.id}).from(posts).where(and(eq(posts.id,id),eq(posts.userId,userId))).limit(1).for('update');
      if(!owned) throw new DecisionResultDeletedError();
      return {postId:id,changes:[] as PublicationQueueChange[],created:false,dto:await readOwnedPost(userId,id,tx)};
    };
    if(swipeReview && creationKey) {
      const receipt=await readSwipeReceipt(tx,userId,creationKey,inputHash!,'LIKE');
      if(receipt) { if(wantsPublication) requirePublicationEnabled(); return replay(receipt.resultPostId!); }
    }
    const readExisting = async () => {
      const [existing] = await tx.select({ id: posts.id, inputHash: posts.creationInputHash }).from(posts)
        .where(and(eq(posts.userId, userId), eq(posts.creationKey, creationKey!))).limit(1);
      if (existing && existing.inputHash !== inputHash) throw new CreationConflictError();
      return existing;
    };
    if (creationKey) {
      const existing = await readExisting();
      if (existing) {
        if(wantsPublication) requirePublicationEnabled(); // Prior commit: never tell the client this was a fresh rollback.
        return swipeReview ? replay(existing.id) : { postId: existing.id, changes: [] as PublicationQueueChange[], created: false };
      }
    }
    if (wantsPublication && publicationBlocked()) throw new UncommittedPublicationDisabledError();
    if (sourceLibraryItemId) {
      const [source] = await tx.select().from(libraryItems)
        .where(and(eq(libraryItems.id, sourceLibraryItemId), eq(libraryItems.userId, userId))).limit(1).for('update');
      // The key may have been bound to another Post while this source lock waited.
      if (creationKey) {
        const existing = await readExisting();
        if (existing) return swipeReview ? replay(existing.id) : { postId: existing.id, changes: [] as PublicationQueueChange[], created: false };
      }
      if (!source) {
        if (sourceLibraryUpdatedAt !== undefined) throw new LibrarySourceStaleError();
        throw new Error('Library item not found');
      }
      if (sourceLibraryUpdatedAt !== undefined && source.updatedAt.getTime() !== Date.parse(sourceLibraryUpdatedAt)) throw new LibrarySourceStaleError();
      if (source.status === 'ARCHIVED') throw new LibrarySourceConflictError('Archived library item cannot create a Post');
      if(swipeReview) snapshot=await captureSwipeSource(tx,userId,source);
    }
    const schedules = input.targets.map(target => target.scheduledAt);
    if (requireFreeSlot && (input.status !== 'READY' || !schedules.length || schedules.some(value => value === null)
      || new Set(schedules.map(value => value === null ? null : Date.parse(value))).size !== 1)) {
      const ValidationError = swipeReview ? SwipeApprovalValidationError : ZodError;
      throw new ValidationError([{ code: 'custom', path: ['targets'], message: 'Free-slot approval requires READY with identical nonnull target times' }]);
    }
    if (requireFreeSlot || (sourceLibraryUpdatedAt !== undefined && schedules.some(value => value !== null))) {
      await requirePlannerAccounts(tx, userId, input.targets.map(target => target.provider), !!swipeReview);
      if (schedules.some(value => value !== null && Date.parse(value) <= Date.now())) throw new PlannerSlotConflictError();
    }
    if (requireFreeSlot) {
      const occupied = await occupiedSlotMinutes(tx, userId, { providers: input.targets.map(target => target.provider) });
      if (occupied.has(slotMinuteKey(schedules[0]!))) throw new PlannerSlotConflictError();
    }
    const accounts = await validatePostRelations(tx, userId, input);
    await requireBillingWrite(tx, userId);
    const combinedApproval=issueVkCombinedActionApproval(tx,userId,input,accounts);
    const now = new Date();
    if (swipeReview && schedules.some(value => value !== null && Date.parse(value) < now.getTime()+60_000)) throw new PlannerSlotConflictError();
    const inserted = await tx.insert(posts).values({
      id: postId,
      userId,
      title: input.title ?? null,
      baseText: input.baseText,
      status: input.status,
      creationKey,
      creationInputHash: inputHash,
      sourceLibraryItemId: sourceLibraryItemId ?? null,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing({ target: [posts.userId, posts.creationKey] }).returning({ id: posts.id });
    if (!inserted.length) {
      const existing = await readExisting();
      if (!existing) throw new Error('Creation result unavailable');
      return swipeReview ? replay(existing.id) : { postId: existing.id, changes: [] as PublicationQueueChange[], created: false };
    }

    await insertPostRelations(tx, postId, input, accounts, now);

    // Only the fresh insert path can assert rollback. Never classify a replay
    // or a post-commit delivery failure as a rejected creation.
    const changes = await reconcilePostPublicationsInTx(tx, userId, postId,new Set(),combinedApproval).catch(error => {
      if (!swipeReview && error instanceof ForbiddenError) throw new CreationDestinationDenied();
      throw error;
    });
    if (sourceLibraryItemId) {
      await tx.update(libraryItems).set({ status: 'USED', updatedAt: now })
        .where(and(eq(libraryItems.id, sourceLibraryItemId), eq(libraryItems.userId, userId)));
    }
    if(swipeReview && snapshot) await recordSwipeDecision(tx,{...snapshot,userId,operationId:creationKey!,requestHash:inputHash!,decision:'LIKE',origin:'swipe-planner',inputMethod:swipeReview.inputMethod,confirmedAt:now,providers:input.targets.map(t=>t.provider),scheduledAt:new Date(schedules[0]!),resultPostId:postId});
    return { postId, changes, created: true, dto:swipeReview ? await readOwnedPost(userId,postId,tx) : undefined };
  });

  if (result.created) await mirrorQueueBestEffort(result.changes, options);
  return ('dto' in result && result.dto) || readOwnedPost(userId, result.postId);
}

export async function updatePost(
  userId: string,
  postId: string,
  rawInput: SavePostInput,
  options: PostPersistenceOptions = {},
): Promise<PostDto> {
  const input = savePostInputSchema.parse(rawInput);
  const db = getDb();

  const result = await db.transaction(async tx => {
    await lockOwnerSchedule(tx, userId, true);
    const [owned] = await tx.select().from(posts)
      .where(and(eq(posts.id, postId), eq(posts.userId, userId))).limit(1).for('update');
    if (!owned) throw new Error('Post not found');
    if(hasTestCalendarMarker(owned.creationKey)&&input.status==='READY')throw new PostEditConflictError(testCalendarReadOnlyReason);
    // Lock every publication before changing shared content. The processor claim
    // UPDATE uses these same rows, so the post cannot change after a claim wins.
    const history = await tx.select().from(publications)
      .where(and(eq(publications.postId, postId), eq(publications.userId, userId)))
      .orderBy(asc(publications.id)).for('update');
    const existingTargets = await tx.select({ target: postTargets, provider: socialAccounts.provider })
      .from(postTargets).innerJoin(socialAccounts, eq(postTargets.socialAccountId, socialAccounts.id))
      .where(and(eq(postTargets.postId, postId), eq(socialAccounts.userId, userId)));
    const existingMedia = await tx.select({ mediaId: postMedia.mediaId }).from(postMedia)
      .where(eq(postMedia.postId, postId)).orderBy(asc(postMedia.position));
    const current: SavePostInput = { title: owned.title, baseText: owned.baseText, status: owned.status,
      targets: existingTargets.filter(({ target }) => target.active).map(({ target, provider }) => ({
        provider: fromDbProvider(provider), textOverride: target.textOverride,
        scheduledAt: target.scheduledAt?.toISOString() ?? null,
      })), mediaIds: existingMedia.map(row => row.mediaId) };
    if (options.rescheduleOnly) {
      // ADMIN schedule changes are not a general Post edit. Never reconcile
      // neighbours, replace media or create a missing/failed publication.
      await requireManualWrite(tx, userId);
      requirePublicationEnabled();
      const { provider, scheduledAt, rescheduleRevision, audit } = options.rescheduleOnly;
      const conflict = () => new PostEditConflictError('Расписание или состояние публикации изменилось. Обнови список и подтверди перенос заново.');
      const date = new Date(scheduledAt);
      if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
        throw new PostEditConflictError('Для переноса выбери будущее время (МСК).');
      }
      const selected = existingTargets.filter(({ target, provider: dbProvider }) => target.active && dbProvider === toDbProvider(provider));
      if (selected.length !== 1) throw conflict();
      const [target] = await tx.select().from(postTargets).where(and(eq(postTargets.id, selected[0].target.id),
        eq(postTargets.postId, postId), eq(postTargets.socialAccountId, selected[0].target.socialAccountId), eq(postTargets.active, true))).for('update');
      if (!target) throw conflict();
      const [account] = await tx.select().from(socialAccounts).where(and(eq(socialAccounts.id, target.socialAccountId),
        eq(socialAccounts.userId, userId), eq(socialAccounts.provider, toDbProvider(provider)))).for('update');
      if (!account) throw conflict();
      // Own history was already locked above. A malformed foreign row
      // referencing this exact target must not be interpreted as permission.
      const related = await tx.select().from(publications).where(eq(publications.postTargetId, target.id));
      if (related.some(row => !history.some(locked => locked.id === row.id))) throw conflict();
      const expected = adminRescheduleSnapshot(owned, target, account, history);
      if (!expected || expected.revision !== rescheduleRevision) throw conflict();
      const publication = expected.publication;
      if(isVkVideoConsentKey(publication.idempotencyKey)&&date.getTime()!==target.scheduledAt?.getTime())combinedVkConsentChanged();
      const binding = await capturePublicationBinding(tx, userId, account.id, account.provider);
      if (binding.socialBindingRevision !== publication.socialBindingRevision ||
          binding.socialBindingDestinationId !== publication.socialBindingDestinationId) throw conflict();
      const chosenInput = savePostInputSchema.parse({ ...current, targets: [{ provider, textOverride: target.textOverride, scheduledAt }] });
      const accounts = await validatePostRelations(tx, userId, chosenInput);
      if (accounts.get(account.provider) !== account.id) throw conflict();
      await requireBillingWrite(tx, userId);
      // This operation bypasses the common reconciliation path. Respect its
      // post-wide retained-stage fence under the same owner/Post/history locks.
      // An identical date has no schedule/queue effect and remains NO_CHANGE.
      if (date.getTime() !== target.scheduledAt?.getTime() && await legacyStagePresent(tx, userId, postId)) {
        throw new PostEditConflictError('Для видео в VK сохранена история отправки. Перед переносом нужна сверка.');
      }
      return auditedRescheduleInTx(tx, audit, userId, target.id, async () => {
        const now = new Date();
        if (date <= now) throw new PostEditConflictError('Для переноса выбери будущее время (МСК).');
        requirePublicationEnabled();
        if (date.getTime() === target.scheduledAt?.getTime()) return { changed: false, changes: [] as PublicationQueueChange[] };
        const [updatedTarget] = await tx.update(postTargets).set({ scheduledAt: date, updatedAt: now })
          .where(and(eq(postTargets.id, target.id), eq(postTargets.postId, postId),
            eq(postTargets.socialAccountId, account.id), eq(postTargets.active, true))).returning({ id: postTargets.id });
        if (!updatedTarget) throw conflict();
        const [updatedPublication] = await tx.update(publications).set({
          status: 'SCHEDULED', scheduledAt: date, updatedAt: now,
        }).where(and(eq(publications.id, publication.id), eq(publications.userId, userId),
          eq(publications.postId, postId), eq(publications.postTargetId, target.id),
          eq(publications.status, publication.status))).returning({ id: publications.id });
        if (!updatedPublication) throw conflict();
        return { changed: true, changes: [
          { publicationId: publication.id, action: 'remove' },
          { publicationId: publication.id, action: 'enqueue', runAt: date },
        ] as PublicationQueueChange[] };
      });
    }
    // Compare the exact schedule under the same owner/post locks as admin reschedule.
    // A stale editor cannot undo admin/another-tab changes between bootstrap and PATCH.
    assertPostScheduleCurrent(current, input);
    if (!isOnlyPostCancellation(current, input)) await requireManualWrite(tx, userId);
    if (input.status === 'READY' && input.targets.some(target => target.scheduledAt !== null)) requirePublicationEnabled();
    const reviewedHolds: string[] = [];
    if (input.status === 'READY') {
      for (const held of history.filter(row => row.status === 'BILLING_HOLD')) {
        const target = input.targets.find(candidate => candidate.provider === fromDbProvider(held.provider));
        if (!target?.scheduledAt) continue;
        const schedule = Date.parse(target.scheduledAt);
        if (schedule <= Date.now() || schedule === held.scheduledAt?.getTime()) {
          throw new PostEditConflictError('Для публикации на паузе выбери новое время в будущем.');
        }
        reviewedHolds.push(held.id);
      }
    }
    const approvedVkHistory=history.filter(row=>row.provider==='VK'&&isVkVideoConsentKey(row.idempotencyKey));
    const same=samePostInput(input,current),onlyCancellation=isOnlyPostCancellation(current,input);
    if(input.vkVideoAction!==undefined){
      if(input.status!=='READY')combinedVkConsentRequired();
      if(same&&!approvedVkHistory.length)combinedVkConsentChanged();
      if(approvedVkHistory.length&&approvedVkHistory.some(row=>row.socialBindingDestinationId!==input.expectedVkDestinationId))throw new VkDestinationChangedError();
      if(history.some(row=>row.provider==='VK')&&!(same&&approvedVkHistory.some(row=>row.status==='SCHEDULED'||row.status==='QUEUED'||row.status==='PUBLISHING'||row.status==='PUBLISHED')))combinedVkConsentChanged();
    }
    if(approvedVkHistory.length&&owned.status==='READY'&&!same&&!onlyCancellation)throw new PostEditConflictError(combinedVkEditReason);
    if (same) return { changed: false, changes: [] as PublicationQueueChange[] };
    const blockedReason = postEditBlockedReason(history);
    if (blockedReason) throw new PostEditConflictError(blockedReason);
    const accounts = await validatePostRelations(tx, userId, input);
    if (!isOnlyPostCancellation(current, input)) await requireBillingWrite(tx, userId);
    const combinedApproval=issueVkCombinedActionApproval(tx,userId,input,accounts);
    await tx.update(posts)
      .set({
        title: input.title ?? null,
        baseText: input.baseText,
        status: input.status,
        updatedAt: new Date(),
      })
      .where(and(eq(posts.id, postId), eq(posts.userId, userId)));

    const now = new Date();
    const desiredByAccount = new Map(input.targets.map(target => [
      accounts.get(toDbProvider(target.provider))!,
      target,
    ]));

    const retainFailuresFor = new Set<string>();
    for (const { target: existing } of existingTargets) {
      const desired = desiredByAccount.get(existing.socialAccountId);
      if (desired) {
        // This is a server-derived decision under the owner/post/history
        // locks, not a client claim about whether it intended a retry.
        if (owned.status === 'READY' && input.status === 'READY' && existing.active &&
            desired.scheduledAt && existing.scheduledAt?.getTime() === Date.parse(desired.scheduledAt)) {
          retainFailuresFor.add(existing.id);
        }
        await tx.update(postTargets)
          .set({
            textOverride: desired.textOverride,
            scheduledAt: desired.scheduledAt ? new Date(desired.scheduledAt) : null,
            active: true,
            updatedAt: now,
          })
          .where(eq(postTargets.id, existing.id));
        desiredByAccount.delete(existing.socialAccountId);
      } else if (existing.active) {
        await tx.update(postTargets)
          .set({ active: false, updatedAt: now })
          .where(eq(postTargets.id, existing.id));
      }
    }

    for (const [socialAccountId, target] of desiredByAccount) {
      await tx.insert(postTargets).values({
        id: randomUUID(),
        postId,
        socialAccountId,
        textOverride: target.textOverride,
        scheduledAt: target.scheduledAt ? new Date(target.scheduledAt) : null,
        active: true,
        createdAt: now,
        updatedAt: now,
      });
    }

    await tx.delete(postMedia).where(eq(postMedia.postId, postId));
    if (input.mediaIds.length) {
      await tx.insert(postMedia).values(input.mediaIds.map((mediaId, position) => ({ postId, mediaId, position })));
    }

    if (owned.sourceLibraryItemId && current.status !== input.status) {
      const source = and(eq(libraryItems.id, owned.sourceLibraryItemId), eq(libraryItems.userId, userId));
      if (current.status === 'READY' && input.status === 'DRAFT' && current.targets.some(target => target.scheduledAt)) {
        const [otherUse] = await tx.select({ id: posts.id }).from(posts)
          .innerJoin(publications, eq(publications.postId, posts.id))
          .where(and(
            eq(posts.userId, userId),
            eq(posts.sourceLibraryItemId, owned.sourceLibraryItemId),
            eq(posts.status, 'READY'),
            eq(publications.userId, userId),
            inArray(publications.status, ['SCHEDULED', 'QUEUED', 'PUBLISHING', 'REQUIRES_RECONNECT', 'BILLING_HOLD']),
          ))
          .limit(1);
        if (!otherUse) {
          await tx.update(libraryItems).set({ status: 'READY', updatedAt: now })
            .where(and(source, eq(libraryItems.status, 'USED')));
        }
      } else if (input.status === 'READY' && input.targets.some(target => target.scheduledAt)) {
        await tx.update(libraryItems).set({ status: 'USED', updatedAt: now })
          .where(and(source, eq(libraryItems.status, 'READY')));
      }
    }

    const reviewChanges: PublicationQueueChange[] = [];
    if (reviewedHolds.length) {
      await tx.update(publications).set({ status: 'CANCELLED', updatedAt: now })
        .where(and(eq(publications.userId, userId), eq(publications.postId, postId),
          eq(publications.status, 'BILLING_HOLD'), inArray(publications.id, reviewedHolds)));
      for (const publicationId of reviewedHolds) reviewChanges.push({ publicationId, action: 'remove' });
    }
    return { changed: true, changes: [...reviewChanges, ...await reconcilePostPublicationsInTx(tx, userId, postId, retainFailuresFor,combinedApproval)] };
  });

  if (result.changed) await mirrorQueueBestEffort(result.changes, options);
  return readOwnedPost(userId, postId);
}

export async function deletePost(userId: string, postId: string): Promise<void> {
  await getDb().transaction(async tx => {
    // Match stage admission's lock order. No billing/manual-write gate is
    // introduced for deletion; check the owned Post before probing its history.
    const [owner] = await tx.select({ id: users.id }).from(users)
      .where(eq(users.id, userId)).for('update');
    if (!owner) throw new Error('Post not found');
    const scope = and(eq(posts.id, postId), eq(posts.userId, userId));
    const [owned] = await tx.select({ id: posts.id }).from(posts).where(scope).for('update');
    if (!owned) throw new Error('Post not found');
    await tx.select({ id: publications.id }).from(publications)
      .where(and(eq(publications.userId, userId), eq(publications.postId, postId)))
      .orderBy(asc(publications.id)).for('update');
    if (await legacyStagePresent(tx, userId, postId)) {
      throw new PostEditConflictError('Удаление остановлено: для видео в VK сохранена история отправки. Перед удалением нужна сверка.');
    }
    const rows = await tx.delete(posts).where(scope).returning({ id: posts.id });
    if (!rows.length) throw new Error('Post not found');
  });
}

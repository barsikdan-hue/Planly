import { publicationBlocked, PublicationDisabledError, requirePublicationEnabled } from '../publication-interlock.ts';
import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { mediaAssets, postMedia, posts, postTargets, publications, socialAccounts, users } from '../../../db/schema.ts';
import { resolveConnector as resolveRegisteredConnector } from '../connectors/registry.ts';
import { readMediaObjectBytes } from '../storage.ts';
import { beginOwnerProviderHandoff, hasOwnerProviderAccess } from '../auth/access.ts';
import { observePublicationAuthorization, beginVerifiedProviderHandoff, markObservedConnectionError, type PublicationAuthorization } from '../social-connections/publication-authorization.ts';
import type { ConnectorResolver, PublicationErrorType, PublishInput, PublishResult } from '../connectors/types.ts';
import { hasCurrentManualAccess } from '../auth/manual-access.ts';
import { beginVkAgentHandoff, vkAgentConnectionsEnabled } from '../vk/agent-access.ts';
import { readM2Features } from '../auth/account-config.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { BillingWriteDenied, requireBillingWrite } from '../billing/access.ts';
import { legacyStagePresent, lockLegacyVkStageFree } from '../vk-video/legacy-stage-guard.ts';
import { registeredVkVideoRuntime, selectVkVideoRoute, vkVideoRuntimeAvailable } from '../vk-video/runtime-shell.ts';

export type ProcessPublicationResult = {
  status: typeof publications.$inferSelect.status;
  skipped?: boolean;
  errorType?: PublicationErrorType;
  retryAfterMs?: number;
  deferUntil?: number;
};

type PublicationDb = ReturnType<typeof getDb> | Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
type OwnerErrorObservation = Readonly<Pick<typeof socialAccounts.$inferSelect,
  'id' | 'userId' | 'provider' | 'connectionGeneration' | 'bindingRevision' | 'providerAccountId'>>;

function dueConditions(cutoff?: Date) {
  if (!cutoff) return undefined;
  return and(lte(publications.scheduledAt, cutoff), or(isNull(publications.nextRetryAt), lte(publications.nextRetryAt, cutoff)));
}

function isDue(row: typeof publications.$inferSelect, cutoff?: Date): boolean {
  return !cutoff || Boolean(row.scheduledAt && row.scheduledAt <= cutoff &&
    (!row.nextRetryAt || row.nextRetryAt <= cutoff));
}

function skippedPublication(row: typeof publications.$inferSelect, cutoff?: Date): ProcessPublicationResult {
  const result: ProcessPublicationResult = { status: row.status, skipped: true };
  if (cutoff && row.scheduledAt && (row.status === 'SCHEDULED' || row.status === 'QUEUED')) {
    const deadline = Math.max(row.scheduledAt.getTime(), row.nextRetryAt?.getTime() ?? 0);
    if (deadline > cutoff.getTime()) result.deferUntil = deadline;
  }
  return result;
}

async function admitBillingHandoff(tx: AuthTransaction, publication: typeof publications.$inferSelect, attempt?: number, cutoff?: Date) {
  const identity = and(eq(publications.id, publication.id), eq(publications.userId, publication.userId));
  const eligible = and(identity, attempt === undefined
    ? and(inArray(publications.status, ['SCHEDULED', 'QUEUED']), dueConditions(cutoff))
    : and(eq(publications.status, 'PUBLISHING'), eq(publications.attemptCount, attempt)));
  const [current] = await tx.select({ scheduledAt: publications.scheduledAt, nextRetryAt: publications.nextRetryAt })
    .from(publications).where(eligible).for('update');
  if (!current) return false;
  const dueTimes = [current.scheduledAt, current.nextRetryAt].filter((value): value is Date => value !== null);
  try { await requireBillingWrite(tx, publication.userId, dueTimes); }
  catch (error) {
    if (!(error instanceof BillingWriteDenied) || error.unavailable) throw error;
    await tx.update(publications).set({
      status: 'BILLING_HOLD', nextRetryAt: null, normalizedErrorType: null, providerErrorCode: null,
      providerErrorMessage: 'Проверьте публикацию после продления подписки.', updatedAt: new Date(),
    }).where(eligible);
    return false;
  }
  return true;
}

async function readPublication(publicationId: string, db: PublicationDb = getDb()) {
  const [row] = await db.select({
    publication: publications,
    // Preserve PostgreSQL's exact timestamp (including sub-millisecond digits)
    // for the observer CAS. The ordinary publication field is a JS Date.
    publishedAtReceipt: sql<string | null>`extract(epoch from ${publications.publishedAt})::text`,
    target: postTargets,
    account: socialAccounts,
    post: posts,
  }).from(publications)
    .innerJoin(postTargets, eq(publications.postTargetId, postTargets.id))
    .innerJoin(socialAccounts, eq(postTargets.socialAccountId, socialAccounts.id))
    .innerJoin(posts, eq(publications.postId, posts.id))
    .where(eq(publications.id, publicationId))
    .limit(1);
  if (!row) throw new Error('Publication not found');
  return row;
}

// The existing stage repository can only insert an owned VK publication.
// Also fence a malformed legacy sibling whose actual destination is VK.
// Non-VK legacy senders retain their original claim/observer CAS semantics;
// the initial FK-based presence check still rejects existing malformed history.
function needsVkStageFence(row: Awaited<ReturnType<typeof readPublication>>): boolean {
  return row.publication.provider === 'VK' || row.account.provider === 'VK';
}

async function preclaimWrite<T>(
  row: Awaited<ReturnType<typeof readPublication>>,
  write: (db: PublicationDb) => Promise<T>,
): Promise<T | null> {
  if (!needsVkStageFence(row)) return write(getDb());
  return getDb().transaction(async tx => {
    if (!await lockLegacyVkStageFree(tx, row.publication)) return null;
    return write(tx);
  });
}

// Exact existing legacy claim CAS extracted so the two-order native fixture
// can contend on the production lock/write boundary without calling a connector.
function writeLegacyClaim(db:PublicationDb,publicationId:string,now:Date,dueBy?:Date) {
  return db.update(publications).set({
    status: 'PUBLISHING',
    attemptCount: sql`${publications.attemptCount} + 1`,
    lastAttemptAt: now,
    normalizedErrorType: null,
    providerErrorCode: null,
    providerErrorMessage: null,
    updatedAt: now,
  }).where(and(
    eq(publications.id, publicationId),
    inArray(publications.status, ['SCHEDULED', 'QUEUED']),
    dueConditions(dueBy),
  )).returning({ id: publications.id, attemptCount: publications.attemptCount });
}
type LegacyClaimIdentity=Pick<typeof publications.$inferSelect,'id'|'userId'|'postId'|'postTargetId'|'provider'>;
export async function claimLegacyVkPublicationInTx(tx:AuthTransaction,identity:LegacyClaimIdentity,now:Date,dueBy?:Date) {
  if(!await lockLegacyVkStageFree(tx,identity))return null;
  return writeLegacyClaim(tx,identity.id,now,dueBy);
}

async function readScopedMedia(row: Awaited<ReturnType<typeof readPublication>>, db: PublicationDb = getDb()) {
  const { publication, post, target, account } = row;
  if (publication.userId !== post.userId || publication.userId !== account.userId ||
      target.postId !== post.id || publication.provider !== account.provider) return null;
  // Do not filter foreign attachments away: the whole send must fail closed.
  const attached = await db.select({ asset: mediaAssets }).from(postMedia)
    .leftJoin(mediaAssets, eq(postMedia.mediaId, mediaAssets.id))
    .where(eq(postMedia.postId, post.id)).orderBy(asc(postMedia.position));
  if (attached.some(({ asset }) => !asset || asset.userId !== publication.userId)) return null;
  return attached.map(({ asset }) => asset!);
}

// A historical/manually forged unsupported VK video row is known not sent.
// Re-read exact owned content under the legacy/stage exclusion lock before
// recording validation refusal, without incrementing attempts or reading S3.
async function markVkVideoUnavailable(initial:Awaited<ReturnType<typeof readPublication>>,dueBy:Date|undefined):Promise<ProcessPublicationResult>{
  const id=initial.publication.id;
  return getDb().transaction(async tx=>{
    if(!await lockLegacyVkStageFree(tx,initial.publication))return {status:(await readPublication(id,tx)).publication.status,skipped:true};
    const current=await readPublication(id,tx),media=await readScopedMedia(current,tx);
    if(!media||!['SCHEDULED','QUEUED'].includes(current.publication.status)||!isDue(current.publication,dueBy)||current.post.status!=='READY')return {status:current.publication.status,skipped:true};
    const runtime=registeredVkVideoRuntime(),route=selectVkVideoRoute(current.publication.provider,media,vkVideoRuntimeAvailable(),runtime!==null,'worker');
    if(route!=='DISABLED'&&route!=='UNSUPPORTED')return {status:current.publication.status,skipped:true};
    const pub=current.publication;
    // Do not infer non-delivery for any earlier attempt or unexpected receipt.
    // Preserve all provider identity fields and refuse another handoff.
    const virgin=pub.attemptCount===0&&[pub.lastAttemptAt,pub.nextRetryAt,pub.normalizedErrorType,pub.providerErrorCode,pub.providerErrorMessage,
      pub.providerRemoteId,pub.providerUrl,pub.analyticsDestinationId,pub.publishedAt].every(value=>value===null);
    const errorType=virgin?'VALIDATION':'PERMANENT';
    const [row]=await tx.update(publications).set({status:'FAILED',normalizedErrorType:errorType,
      providerErrorCode:!virgin?'AMBIGUOUS_DELIVERY':route==='DISABLED'?'VK_VIDEO_DISABLED':'VK_MEDIA_FORMAT',
      providerErrorMessage:!virgin?'Предыдущая попытка требует проверки. Повторно не отправлено.':route==='DISABLED'?'Публикация видео VK пока недоступна. Пост не отправлен.':'VK: выберите один поддерживаемый MP4-файл. Пост не отправлен.',
      nextRetryAt:null,updatedAt:new Date()}).where(and(eq(publications.id,id),eq(publications.status,pub.status),
        eq(publications.attemptCount,pub.attemptCount),dueConditions(dueBy))).returning({id:publications.id});
    return row?{status:'FAILED',errorType}:{status:(await readPublication(id,tx)).publication.status,skipped:true};
  });
}
async function markScopeFailure(
  initial: Awaited<ReturnType<typeof readPublication>>,
  claimedAttempt?: number,
  dueBy?: Date,
): Promise<ProcessPublicationResult> {
  const publicationId = initial.publication.id;
  if (claimedAttempt === undefined) {
    return getDb().transaction(async tx => {
      if (needsVkStageFence(initial) && !await lockLegacyVkStageFree(tx, initial.publication)) {
        return { status: (await readPublication(publicationId, tx)).publication.status, skipped: true };
      }
      // Ordinary Post edits hold this row through attachment replacement.
      // Re-read the graph under the lock, rather than diagnosing stale media.
      await tx.select({ id: publications.id }).from(publications)
        .where(eq(publications.id, publicationId)).for('update');
      const current = await readPublication(publicationId, tx);
      if (!['SCHEDULED', 'QUEUED'].includes(current.publication.status) || !isDue(current.publication, dueBy) ||
          await readScopedMedia(current, tx) !== null) {
        return { status: current.publication.status, skipped: true };
      }
      await tx.update(publications).set({
        status: 'FAILED', normalizedErrorType: 'PERMANENT',
        providerErrorCode: 'PUBLICATION_SCOPE_MISMATCH',
        providerErrorMessage: 'Publication relationships do not belong to one workspace.',
        nextRetryAt: null, updatedAt: new Date(),
      }).where(eq(publications.id, publicationId));
      return { status: 'FAILED', errorType: 'PERMANENT' };
    });
  }
  // Only diagnose our freshly acquired claim. Preserve a competing outcome.
  const [failed] = await getDb().update(publications).set({
    status: 'FAILED', normalizedErrorType: 'PERMANENT',
    providerErrorCode: 'PUBLICATION_SCOPE_MISMATCH',
    providerErrorMessage: 'Publication relationships do not belong to one workspace.',
    nextRetryAt: null, updatedAt: new Date(),
  }).where(and(eq(publications.id, publicationId),
    eq(publications.status, 'PUBLISHING'), eq(publications.attemptCount, claimedAttempt),
  )).returning({ id: publications.id });
  if (failed) return { status: 'FAILED', errorType: 'PERMANENT' };
  const latest = await readPublication(publicationId);
  return { status: latest.publication.status, skipped: true };
}

async function markAccessExpired(initial: Awaited<ReturnType<typeof readPublication>>, claimedAttempt?: number, dueBy?: Date): Promise<ProcessPublicationResult> {
  const publicationId = initial.publication.id;
  const write = async (db: PublicationDb) => db.update(publications).set({
    status: 'FAILED', normalizedErrorType: 'PERMANENT', providerErrorCode: 'ACCESS_EXPIRED',
    providerErrorMessage: 'Срок доступа истёк. После продления проверьте публикацию перед повторной отправкой.',
    nextRetryAt: null, updatedAt: new Date(),
  }).where(and(eq(publications.id, publicationId), claimedAttempt === undefined
    ? and(inArray(publications.status, ['SCHEDULED', 'QUEUED']), dueConditions(dueBy))
    : and(eq(publications.status, 'PUBLISHING'), eq(publications.attemptCount, claimedAttempt)),
  )).returning({ id: publications.id });
  const failed = claimedAttempt === undefined ? await preclaimWrite(initial, write) : await write(getDb());
  if (failed?.[0]) return { status: 'FAILED', errorType: 'PERMANENT' };
  const latest = await readPublication(publicationId);
  return { status: latest.publication.status, skipped: true };
}

// A PUBLISHING row may already contain an uncertain historical receipt. An
// observer must diagnose that row as ambiguous without changing receipt fields
// or resending. Compare exactly what it read: neither a new receipt nor a newer
// attempt/confirmed status can be relabelled by this stale observation.
async function markObservedAmbiguity(initial: Awaited<ReturnType<typeof readPublication>>): Promise<ProcessPublicationResult> {
  const { publication: observed, publishedAtReceipt } = initial;
  const failed = await preclaimWrite(initial, async db => db.update(publications).set({
    status: 'FAILED', normalizedErrorType: 'PERMANENT',
    providerErrorCode: 'AMBIGUOUS_DELIVERY',
    providerErrorMessage: 'Previous delivery outcome is unknown; refusing a blind retry.',
    nextRetryAt: null, updatedAt: new Date(),
  }).where(and(
    eq(publications.id, observed.id), eq(publications.status, 'PUBLISHING'),
    eq(publications.attemptCount, observed.attemptCount),
    observed.providerRemoteId === null ? isNull(publications.providerRemoteId) : eq(publications.providerRemoteId, observed.providerRemoteId),
    observed.providerUrl === null ? isNull(publications.providerUrl) : eq(publications.providerUrl, observed.providerUrl),
    observed.analyticsDestinationId === null ? isNull(publications.analyticsDestinationId) : eq(publications.analyticsDestinationId, observed.analyticsDestinationId),
    sql`extract(epoch from ${publications.publishedAt})::text is not distinct from ${publishedAtReceipt}::text`,
  )).returning({ id: publications.id }));
  if (failed?.[0]) return { status: 'FAILED', errorType: 'PERMANENT' };
  return { status: (await readPublication(observed.id)).publication.status, skipped: true };
}

// Claimed sender outcomes belong to one claim, not just the publication ID.
// A sender must never replace a receipt which is already present.
function unconfirmedAttempt(publicationId: string, attempt: number) {
  return and(eq(publications.id, publicationId), eq(publications.attemptCount, attempt),
    isNull(publications.providerRemoteId), isNull(publications.publishedAt),
    isNull(publications.providerUrl), isNull(publications.analyticsDestinationId));
}

async function markFailure(
  publicationId: string,
  claimedAttempt: number,
  errorType: PublicationErrorType,
  code: string | null,
  message: string,
  retryAfterMs?: number,
  observed?: PublicationAuthorization,
  ownerObserved?: OwnerErrorObservation,
): Promise<ProcessPublicationResult> {
  const status = errorType === 'AUTH' ? 'REQUIRES_RECONNECT' : 'FAILED';
  const [failed] = await getDb().update(publications).set({
    status,
    normalizedErrorType: errorType,
    providerErrorCode: code,
    providerErrorMessage: message,
    nextRetryAt: null,
    updatedAt: new Date(),
  }).where(and(unconfirmedAttempt(publicationId, claimedAttempt),
    eq(publications.status, 'PUBLISHING'))).returning({ id: publications.id });
  if (!failed) {
    // A competing outcome or newer claim won. Do not retry or mark its account.
    return { status: (await readPublication(publicationId)).publication.status, skipped: true };
  }
  if (code === 'VK_LOCAL_ACCESS_CHANGED') return { status, errorType, retryAfterMs };
  if (errorType === 'AUTH' && observed) {
    await markObservedConnectionError(observed);
  } else if (errorType === 'AUTH' && ownerObserved) {
    await getDb().update(socialAccounts).set({connectionStatus:'ERROR',updatedAt:new Date()}).where(and(
      eq(socialAccounts.id, ownerObserved.id),
      eq(socialAccounts.userId, ownerObserved.userId),
      eq(socialAccounts.provider, ownerObserved.provider),
      eq(socialAccounts.connectionGeneration, ownerObserved.connectionGeneration),
      eq(socialAccounts.bindingRevision, ownerObserved.bindingRevision),
      sql`${socialAccounts.providerAccountId} is not distinct from ${ownerObserved.providerAccountId}`,
    ));
  } else if (errorType === 'AUTH') {
    const row = await readPublication(publicationId);
    await getDb().update(socialAccounts).set({connectionStatus:'ERROR',updatedAt:new Date()}).where(eq(socialAccounts.id,row.account.id));
  }
  return { status, errorType, retryAfterMs };
}

export async function processPublication(
  publicationId: string,
  resolveConnector: ConnectorResolver = resolveRegisteredConnector,
  dueBy?: Date,
  caller: 'worker'|'tick' = 'tick',
): Promise<ProcessPublicationResult> {
  const initial = await readPublication(publicationId);
  if (publicationBlocked()) return { status: initial.publication.status, skipped: true };

  if (initial.publication.status === 'PUBLISHED') {
    return { status: 'PUBLISHED', skipped: true };
  }
  if (initial.publication.status === 'CANCELLED' || initial.publication.status === 'FAILED' ||
      initial.publication.status === 'REQUIRES_RECONNECT' || initial.publication.status === 'BILLING_HOLD') {
    return { status: initial.publication.status, skipped: true };
  }
  if (await legacyStagePresent(getDb(), initial.publication.userId, initial.publication.postId, initial.publication.postTargetId)) {
    return { status: initial.publication.status, skipped: true };
  }
  if (initial.publication.status === 'PUBLISHING') {
    return markObservedAmbiguity(initial);
  }

  if (!isDue(initial.publication, dueBy)) {
    return skippedPublication(initial.publication, dueBy);
  }
  const initialMedia=await readScopedMedia(initial);
  if(initialMedia===null)return markScopeFailure(initial,undefined,dueBy);
  const vkRuntime=registeredVkVideoRuntime();
  const vkRoute=selectVkVideoRoute(initial.publication.provider,initialMedia,vkVideoRuntimeAvailable(),vkRuntime!==null,caller);
  // Dedicated VK video path MUST precede the legacy claim and connector. It
  // never falls through to generic photo upload or temporary retry. Web tick
  // leaves initial stage I/O to the existing mirrored worker job.
  if(vkRoute==='DISABLED'||vkRoute==='UNSUPPORTED')return markVkVideoUnavailable(initial,dueBy);
  if(vkRoute==='DEFER_TO_WORKER')return {status:initial.publication.status,skipped:true};
  if(vkRoute==='STAGE'){
    if(!vkRuntime)return {status:initial.publication.status,skipped:true};
    return vkRuntime.start({publicationId,userId:initial.publication.userId,postId:initial.publication.postId,
      targetId:initial.publication.postTargetId,accountId:initial.account.id,attempt:1},dueBy??new Date());
  }
  const billingEnabled = readM2Features().kind !== 'LEGACY';
  if (billingEnabled) {
    const admitted = await getDb().transaction(async tx => {
      if (needsVkStageFence(initial) && !await lockLegacyVkStageFree(tx, initial.publication)) return null;
      await tx.select({ id: users.id }).from(users).where(eq(users.id, initial.publication.userId)).for('update');
      return admitBillingHandoff(tx, initial.publication, undefined, dueBy);
    });
    if (admitted === null) return { status: (await readPublication(publicationId)).publication.status, skipped: true };
    if (!admitted) return skippedPublication((await readPublication(publicationId)).publication, dueBy);
  }
  if (!await hasCurrentManualAccess(initial.publication.userId)) return markAccessExpired(initial, undefined, dueBy);

  // Registered USER transport needs its own immutable proof pointer before claim.
  // Existing configured OWNER and injected transport semantics remain separate.
  let observed:PublicationAuthorization|undefined;
  const registered=resolveConnector===resolveRegisteredConnector;
  const ownerAccess=registered && await hasOwnerProviderAccess(initial.publication.userId);
  const personalVk = registered && !ownerAccess && initial.publication.provider === 'VK' && vkAgentConnectionsEnabled();
  if(registered && !ownerAccess && !personalVk)observed=(await observePublicationAuthorization(initial.publication.userId,initial.account.id,initial.publication))??undefined;
  if(registered && !ownerAccess && !personalVk && !observed) {
    const changed = await preclaimWrite(initial, async db => {
      await db.update(publications).set({status:'REQUIRES_RECONNECT',normalizedErrorType:'AUTH',providerErrorCode:'PERSONAL_PROVIDER_SETUP_REQUIRED',providerErrorMessage:'Personal provider setup is required.',nextRetryAt:null,updatedAt:new Date()})
        .where(and(eq(publications.id,publicationId),inArray(publications.status,['SCHEDULED','QUEUED']),dueConditions(dueBy)));
      return true;
    });
    const latest=await readPublication(publicationId);
    return changed === null ? { status: latest.publication.status, skipped: true } : skippedPublication(latest.publication, dueBy);
  }

  const now = new Date();
  const claim = needsVkStageFence(initial)
    ? await getDb().transaction(tx=>claimLegacyVkPublicationInTx(tx,initial.publication,now,dueBy))
    : await writeLegacyClaim(getDb(),publicationId,now,dueBy);
  if (claim === null) return { status: (await readPublication(publicationId)).publication.status, skipped: true };
  const [claimed] = claim;
  if (!claimed) {
    const latest = await readPublication(publicationId);
    return skippedPublication(latest.publication, dueBy);
  }

  const row = await readPublication(publicationId);
  // Keep the actual pre-handoff account snapshot across AUTH persistence and IO.
  // R2 cancellation/release may become possible as soon as AUTH commits.
  const ownerObserved: OwnerErrorObservation | undefined = ownerAccess || personalVk
    ? Object.freeze({id: row.account.id, userId: row.account.userId, provider: row.account.provider,
      connectionGeneration: row.account.connectionGeneration, bindingRevision: row.account.bindingRevision,
      providerAccountId: row.account.providerAccountId})
    : undefined;
  // Historical/queued rows may outlive a change back to a draft or archive.
  // Re-read after the claim; edit locking now prevents the post changing
  // between this check and provider handoff.
  if (row.post.status !== 'READY') {
    await getDb().update(publications).set({ status: 'CANCELLED', nextRetryAt: null, updatedAt: new Date() })
      .where(eq(publications.id, publicationId));
    return { status: 'CANCELLED', skipped: true };
  }
  const text = row.target.textOverride ?? row.post.baseText;
  const input: PublishInput = {
    publicationId,
    socialAccountId: row.account.id,
    provider: row.publication.provider,
    destinationId: row.account.providerAccountId,
    text,
  };

  let handedOff = false;
  try {
    const scopedMedia = await readScopedMedia(row);
    if (scopedMedia === null) return await markScopeFailure(row, claimed.attemptCount);
    if (row.publication.provider === 'VK') {
      const {socialBindingRevision: revision, socialBindingDestinationId: destinationId} = row.publication;
      if (revision === null || !destinationId || revision !== row.account.bindingRevision || destinationId !== row.account.providerAccountId) {
        await getDb().update(publications).set({
          status: 'REQUIRES_RECONNECT', normalizedErrorType: 'AUTH', providerErrorCode: 'VK_BINDING_CHANGED',
          providerErrorMessage: 'Confirm the VK destination again before publishing.', nextRetryAt: null, updatedAt: new Date(),
        }).where(and(eq(publications.id, publicationId), eq(publications.status, 'PUBLISHING'), eq(publications.attemptCount, claimed.attemptCount)));
        return {status: 'REQUIRES_RECONNECT', errorType: 'AUTH'};
      }
      input.destinationId = destinationId;
      input.bindingRevision = revision;
      if (personalVk) {
        input.verifyVkCommunityControl = true;
        input.startVkWallPost = async send => {
          const started = await beginVkAgentHandoff(row.publication.userId, input, send, checkBilling);
          if (!started) return null;
          const outcome = await started.outcome;
          if (!outcome.ok) throw outcome.error;
          return outcome.value;
        };
      }
    }
    if (row.publication.provider === 'VK' && (!row.account.enabled || row.account.connectionStatus !== 'CONNECTED')) {
      return markFailure(publicationId, claimed.attemptCount, 'AUTH', 'VK_DISCONNECTED', 'Reconnect and enable the VK community before publishing.', undefined, observed, ownerObserved);
    }
    if (resolveConnector === resolveRegisteredConnector && ((row.publication.provider === 'TELEGRAM' && process.env.TELEGRAM_BOT_TOKEN) || (row.publication.provider === 'MAX' && process.env.MAX_BOT_TOKEN)) &&
      (!row.account.enabled || row.account.connectionStatus !== 'CONNECTED')) {
      return markFailure(publicationId, claimed.attemptCount, 'AUTH',`${row.publication.provider}_DISCONNECTED`,'Reconnect and enable the destination before publishing.',undefined,observed,ownerObserved);
    }
    // Only implemented providers prepare media; an unconfigured MAX remains an honest unsupported result.
    if (row.publication.provider === 'VK' || row.publication.provider === 'TELEGRAM' || (row.publication.provider === 'MAX' && (process.env.MAX_BOT_TOKEN || resolveConnector !== resolveRegisteredConnector))) {
      const media: NonNullable<PublishInput['media']> = [];
      for (const asset of scopedMedia) media.push({name:asset.originalName,mimeType:asset.mimeType,
        bytes:await readMediaObjectBytes(asset.storageKey,asset.byteSize),width:asset.width,height:asset.height});
      input.media = media;
    }
    const connector = resolveConnector(row.publication.provider);
    if (connector.provider !== row.publication.provider) {
      return markFailure(publicationId, claimed.attemptCount, 'PERMANENT', 'CONNECTOR_PROVIDER_MISMATCH', 'Connector provider mismatch.');
    }

    let result:PublishResult;
    const start=()=>{requirePublicationEnabled();handedOff=true;return connector.publish(input);};
    const checkBilling = billingEnabled ? (tx: AuthTransaction) => admitBillingHandoff(tx, row.publication, claimed.attemptCount) : undefined;
    if(resolveConnector===resolveRegisteredConnector) {
      const started = personalVk
        ? await beginVkAgentHandoff(row.publication.userId, input, start, checkBilling)
        : observed
          ? await beginVerifiedProviderHandoff(observed, input, start, Date.now, checkBilling)
          : await beginOwnerProviderHandoff(row.publication.userId, start, checkBilling);
      if(!started) {
        if (!await hasCurrentManualAccess(row.publication.userId)) return markAccessExpired(row, claimed.attemptCount);
        await getDb().update(publications).set({status:'REQUIRES_RECONNECT',normalizedErrorType:'AUTH',providerErrorCode:'PERSONAL_PROVIDER_SETUP_REQUIRED',providerErrorMessage:'Personal provider setup is required.',nextRetryAt:null,updatedAt:new Date()})
          .where(and(eq(publications.id,publicationId),eq(publications.status,'PUBLISHING'),eq(publications.attemptCount,claimed.attemptCount)));
        const latest=await readPublication(publicationId);
        return {status:latest.publication.status,skipped:true};
      }
      const outcome=await started.outcome;
      if(!outcome.ok) throw outcome.error;
      result=outcome.value;
    } else if (checkBilling) {
      const started = await getDb().transaction(async tx => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, row.publication.userId)).for('update');
        if (!await checkBilling(tx)) return null;
        const outcome = start().then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
        return { outcome };
      });
      if (!started) return { status: (await readPublication(publicationId)).publication.status, skipped: true };
      const outcome = await started.outcome;
      if (!outcome.ok) throw outcome.error;
      result = outcome.value;
    } else {
      result=await start();
    }
    if (!result.ok) {
      if (result.code === 'VK_LOCAL_ACCESS_CHANGED' && checkBilling) {
        const latest = await readPublication(publicationId);
        if (latest.publication.status !== 'PUBLISHING') return { status: latest.publication.status, skipped: true };
      }
      return markFailure(publicationId, claimed.attemptCount, result.errorType, result.code ?? null, result.message, result.retryAfterMs, observed, ownerObserved);
    }

    if (!result.remoteId.trim()) {
      return markFailure(publicationId, claimed.attemptCount, 'PERMANENT', 'MISSING_REMOTE_ID', 'Provider reported success without a remote ID.');
    }

    const [published] = await getDb().update(publications).set({
      status: 'PUBLISHED',
      publishedAt: new Date(),
      providerRemoteId: result.remoteId,
      ...((row.publication.provider === 'TELEGRAM' || row.publication.provider === 'MAX') && input.destinationId && /^-?[1-9]\d{0,15}$/.test(input.destinationId) && Number.isSafeInteger(Number(input.destinationId)) ? {analyticsDestinationId:input.destinationId} : {}),
      providerUrl: result.remoteUrl ?? null,
      nextRetryAt: null,
      normalizedErrorType: null,
      providerErrorCode: null,
      providerErrorMessage: null,
      updatedAt: new Date(),
    }).where(and(unconfirmedAttempt(publicationId, claimed.attemptCount), or(
      eq(publications.status, 'PUBLISHING'),
      // A concurrent observer may have marked this very claim ambiguous while
      // its sender was still awaiting the provider's confirmed receipt.
      and(eq(publications.status, 'FAILED'), eq(publications.normalizedErrorType, 'PERMANENT'),
        eq(publications.providerErrorCode, 'AMBIGUOUS_DELIVERY')),
    ))).returning({ id: publications.id });
    if (!published) return { status: (await readPublication(publicationId)).publication.status, skipped: true };
    return { status: 'PUBLISHED' };
  } catch (error) {
    // The local interlock rejected the handoff before any sender was called.
    // If it changed after claim, report a known non-delivery, never ambiguity/retry.
    if (error instanceof PublicationDisabledError) return markFailure(publicationId, claimed.attemptCount, 'PERMANENT', error.code, error.message);
    return markFailure(
      publicationId,
      claimed.attemptCount,
      handedOff ? 'PERMANENT' : 'TEMPORARY',
      handedOff ? 'AMBIGUOUS_DELIVERY' : 'MEDIA_PREPARATION_FAILED',
      handedOff ? 'Provider delivery outcome is unknown. Check the channel before sending again.' : 'Private media could not be prepared for publication.',
    );
  }
}

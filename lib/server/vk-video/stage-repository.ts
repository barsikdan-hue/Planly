import { createHash } from 'node:crypto';
import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { mediaAssets, postMedia, posts, postTargets, publications, socialAccounts, users, vkVideoPublicationStages, vkVideoMutationIntents } from '../../../db/schema.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { advanceVkVideoStage, bindVkVideoVisibilityScope, checkedVkVideoEffectKindForFormatting, createFreshVkVideoStage, vkVideoStageFence, type VkVideoScope, type VkVideoStage, type VkVideoStageCommand, type VkVideoEffectAfterCommit, type VkVideoVisibilityBinding, type VkVideoVisibilityConsent } from './stage-machine.ts';
import { vkVideoTerminalPublication } from './runtime-shell.ts';
import { formatVkVideoStageEffect, type VkVideoStageWirePlan } from './stage-wire.ts';
import { deriveVkVideoTitle } from './wire-format.ts';

// Storage plane only. No own authorization/transport
// imports. A locked metadata snapshot does NOT grant permission to start any
// network effect, read provider data, or produce a VkVideoAuthorization.
// Fresh atomic initial claim is a disconnected storage primitive; actual
// A4b3 adds original-receipt storage-only reconciliation for disposable
// fixtures; real authentication, provenance, final promotion and transport
// remain HOLD. The source-only product adapter is not registered.
// A successful statement result below is not a transaction commit receipt.

type Row = typeof vkVideoPublicationStages.$inferSelect;
type GraphRef = Readonly<Pick<VkVideoScope,'publicationId'|'userId'|'postId'|'targetId'|'accountId'|'attempt'>>;
export type LockedVkVideoStage = Readonly<{ scope:VkVideoScope; nowMs:number; current:VkVideoStage|null }>;
type HoldCode='GRAPH_CHANGED'|'INVALID_STAGE'|'STALE_FENCE'|'ALREADY_EXISTS'|'INVALID_PROJECTION'|'STORAGE_CONTEXT'|'INITIAL_CLAIM_REQUIRED'|'INTENT_MISMATCH'|'OBSERVATION_INVALID'|'OBSERVATION_ALREADY_RECORDED'|'AUTHORIZATION_REQUIRED'|'HISTORICAL_PROGRESS_UNPROVEN';
type Hold=Readonly<{ kind:'HOLD'; code:HoldCode }>;
export type LockStageResult=Hold|Readonly<{ kind:'LOCKED'; snapshot:LockedVkVideoStage }>;
export type StoreStageResult=Hold|Readonly<{ kind:'STAGED'; phase:VkVideoStage['phase']; revision:number }>;
// This is not a dispatch capability. It just prevents a caller manufacturing
// a "locked" graph or reusing a snapshot in a different SQL transaction.
// No callback/effect/authorization is accepted or stored.
type FreshOpen=Readonly<{status:'SCHEDULED'|'QUEUED'; scheduledEpoch:string}>;
// Internal verified consent selector only, never HTTP/DTO input. Real product
// selector stays null until durable current consent exists.
export type VkVideoVisibilitySelection=(lockedBaseScope:VkVideoScope,videoTitleSha256:string,action:Readonly<{idempotencyKey:string;captionSha256:string;scheduledEpoch:string}>)=>VkVideoVisibilityConsent|null;
const lockedSnapshots=new WeakMap<LockedVkVideoStage,{ tx:AuthTransaction; row:Row|null; fresh:FreshOpen|null; used:boolean; effectiveText:string;videoTitle:string;storageKey:string;scheduledEpoch:string;visibilityBinding:VkVideoVisibilityBinding|null;visibilitySelection?:VkVideoVisibilitySelection }>();
export class VkVideoStageStorageUnavailable extends Error {
  constructor(){super('VK_VIDEO_STAGE_STORAGE_UNAVAILABLE');}
}
function hold(code:HoldCode):Hold{return {kind:'HOLD',code};}
const opaqueId=/^[A-Za-z0-9._:-]{1,128}$/;
const hex64=/^[0-9a-f]{64}$/;
function safeInt(value:unknown,min=0):value is number {
  return typeof value==='number'&&Number.isSafeInteger(value)&&value>=min;
}
function exactKeys(value:unknown,names:readonly string[]):boolean{
  return value!==null&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).length===names.length&&names.every(k=>Object.hasOwn(value,k));
}
const refKeys=['publicationId','userId','postId','targetId','accountId','attempt'] as const;
function validRef(ref:GraphRef):boolean {
  return exactKeys(ref,refKeys)&&refKeys.slice(0,5).every(k=>typeof ref[k]==='string'&&opaqueId.test(String(ref[k])))&&
    safeInt(ref.attempt,1)&&ref.attempt<=2147483647;
}
const scopeKeys=['publicationId','userId','postId','targetId','accountId','attempt','groupId','bindingRevision',
  'connectionGeneration','mediaId','mediaSha256','mediaBytes','contentFingerprint'] as const satisfies readonly (keyof VkVideoScope)[];
function sameScope(left:VkVideoScope,right:VkVideoScope):boolean {
  return scopeKeys.every(k=>left[k]===right[k]);
}
// A2 checks exact canonical/reachable state BEFORE its fence check. The
// intentionally impossible negative revision can only return STALE_CAS for
// a valid state. Never issue an authorized command, synthetic authority or
// effect here; EXPIRE cannot run with a negative fence. A3 also bounds its
// DB int revision/attempt scope independently. Do not copy A2 authorization.
function modelValid(state:VkVideoStage):boolean {
  if(!state||!safeInt(state.revision)||state.revision>46||!safeInt(state.scope?.attempt,1)||
    state.scope.attempt>2147483647||!safeInt(state.scope.bindingRevision)||state.scope.bindingRevision>2147483647||
    !safeInt(state.scope.connectionGeneration)||state.scope.connectionGeneration>2147483647)return false;
  const decision=advanceVkVideoStage(state,{scope:state.scope,phase:state.phase,revision:-1,leaseId:null},0,{kind:'EXPIRE'});
  return decision.kind==='DENIED'&&decision.code==='STALE_CAS';
}
function deepFreeze(stage:VkVideoStage):VkVideoStage {
  return Object.freeze({...stage,scope:Object.freeze({...stage.scope}),
    lease:stage.lease?Object.freeze({...stage.lease}):null,
    video:stage.video?Object.freeze({...stage.video}):null,
    wall:stage.wall?Object.freeze({...stage.wall}):null});
}
// Explicit scalar projection only. Never copy arbitrary provider payloads,
// signed upload URLs, keys, content text, credentials, or extra properties.
export function encodeVkVideoStage(state:VkVideoStage):Row|null {
  if(!modelValid(state))return null;
  const s=state.scope;
  return {publicationId:s.publicationId,userId:s.userId,postId:s.postId,targetId:s.targetId,accountId:s.accountId,
    groupId:s.groupId,bindingRevision:s.bindingRevision,connectionGeneration:s.connectionGeneration,claimedAttempt:s.attempt,
    mediaId:s.mediaId,mediaSha256:s.mediaSha256,mediaBytes:s.mediaBytes,contentFingerprint:s.contentFingerprint,
    phase:state.phase,revision:state.revision,createdAtMs:state.createdAtMs,updatedAtMs:state.updatedAtMs,deadlineAtMs:state.deadlineAtMs,
    leaseId:state.lease?.id??null,leaseKind:state.lease?.kind??null,leaseUntilMs:state.lease?.untilMs??null,
    nextReadAt:state.nextReadAt,readAttempts:state.readAttempts,
    videoOwnerId:state.video?.ownerId??null,videoId:state.video?.videoId??null,allocationNonce:state.video?.allocationNonce??null,
    wallOwnerId:state.wall?.ownerId??null,wallPostId:state.wall?.postId??null,
    uploadConfirmed:state.uploadConfirmed,readyObserved:state.readyObserved,confirmedAtMs:state.confirmedAtMs,reason:state.reason};
}
const rowKeys=[
  'publicationId','userId','postId','targetId','accountId','groupId','bindingRevision','connectionGeneration','claimedAttempt',
  'mediaId','mediaSha256','mediaBytes','contentFingerprint','phase','revision','createdAtMs','updatedAtMs','deadlineAtMs',
  'leaseId','leaseKind','leaseUntilMs','nextReadAt','readAttempts','videoOwnerId','videoId','allocationNonce','wallOwnerId','wallPostId',
  'uploadConfirmed','readyObserved','confirmedAtMs','reason',
] as const satisfies readonly (keyof Row)[];
function sameRow(left:Row,right:Row):boolean{return rowKeys.every(k=>left[k]===right[k]);}
export function hydrateVkVideoStage(row:Row):VkVideoStage|null {
  if(!exactKeys(row,rowKeys))return null;
  // Do not collapse partially populated nullable tuples to null. Round-trip
  // equality below detects every malformed partial field as well.
  const stage:VkVideoStage={
    scope:{publicationId:row.publicationId,userId:row.userId,postId:row.postId,targetId:row.targetId,accountId:row.accountId,
      groupId:row.groupId,bindingRevision:row.bindingRevision,connectionGeneration:row.connectionGeneration,attempt:row.claimedAttempt,
      mediaId:row.mediaId,mediaSha256:row.mediaSha256,mediaBytes:row.mediaBytes,contentFingerprint:row.contentFingerprint},
    phase:row.phase,revision:row.revision,createdAtMs:row.createdAtMs,updatedAtMs:row.updatedAtMs,deadlineAtMs:row.deadlineAtMs,
    lease:row.leaseId!==null&&row.leaseKind!==null&&row.leaseUntilMs!==null?
      {id:row.leaseId,kind:row.leaseKind,untilMs:row.leaseUntilMs}:null,
    nextReadAt:row.nextReadAt,readAttempts:row.readAttempts,
    video:row.videoOwnerId!==null&&row.videoId!==null&&row.allocationNonce!==null?
      {ownerId:row.videoOwnerId,videoId:row.videoId,allocationNonce:row.allocationNonce}:null,
    wall:row.wallOwnerId!==null&&row.wallPostId!==null?{ownerId:row.wallOwnerId,postId:row.wallPostId}:null,
    uploadConfirmed:row.uploadConfirmed,readyObserved:row.readyObserved,confirmedAtMs:row.confirmedAtMs,reason:row.reason,
  };
  const encoded=encodeVkVideoStage(stage);
  return encoded&&sameRow(row,encoded)?deepFreeze(stage):null;
}
function safeGroup(destination:string|null):number|null{
  if(typeof destination!=='string'||!/^-[1-9][0-9]*$/.test(destination))return null;
  const value=-Number(destination);
  return safeInt(value,1)&&String(-value)===destination?value:null;
}
function clockMs(text:unknown):number|null{
  if(typeof text!=='string'||!/^(0|[1-9][0-9]*)$/.test(text))return null;
  const value=Number(text);
  return safeInt(value)&&String(value)===text?value:null;
}

// Virgin claim: not a retry or adoption of an existing PUBLISHING attempt.
// The same exact predicates are checked again by the atomic claim CAS.
function virginPublication(){
  return sql<boolean>`(${publications.lastAttemptAt} IS NULL AND ${publications.nextRetryAt} IS NULL
    AND ${publications.normalizedErrorType} IS NULL AND ${publications.providerErrorCode} IS NULL
    AND ${publications.providerErrorMessage} IS NULL AND ${publications.providerRemoteId} IS NULL
    AND ${publications.providerUrl} IS NULL AND ${publications.analyticsDestinationId} IS NULL
    AND ${publications.publishedAt} IS NULL)`;
}
export async function lockVkVideoStageGraph(tx:AuthTransaction,ref:GraphRef,visibilitySelection?:VkVideoVisibilitySelection):Promise<LockStageResult> {
  return lockStageGraph(tx,ref,false,false,visibilitySelection);
}
// Storage-only candidate, not an admission/dispatch issuer. The fixture
// supplies the proposed PRECHECK from its test-only A2 authority separately.
export async function lockFreshVkVideoStageGraph(tx:AuthTransaction,ref:GraphRef,visibilitySelection?:VkVideoVisibilitySelection):Promise<LockStageResult> {
  return lockStageGraph(tx,ref,true,false,visibilitySelection);
}
async function lockStageGraph(tx:AuthTransaction,ref:GraphRef,fresh:boolean,verifyOnly=false,visibilitySelection?:VkVideoVisibilitySelection):Promise<LockStageResult> {
  if(!validRef(ref)||(fresh&&ref.attempt!==1))return hold('GRAPH_CHANGED');
  ref=Object.freeze({...ref});
  try {
    // All refs are independently supplied exact internal fixture identities,
    // never taken from an HTTP identity selector. Initial read chooses owner.
    const [initial]=await tx.select({userId:publications.userId,postId:publications.postId,targetId:publications.postTargetId})
      .from(publications).where(eq(publications.id,ref.publicationId)).limit(1);
    if(!initial||initial.userId!==ref.userId||initial.postId!==ref.postId||initial.targetId!==ref.targetId)return hold('GRAPH_CHANGED');
    // Fixed lock order: owner -> post -> same-owner publication/history ID
    // order -> selected target -> account -> attachments/media -> stage last.
    const ownerQuery=tx.select({id:users.id,initialized:users.authInitialized,state:users.accessState})
      .from(users).where(eq(users.id,ref.userId));
    const [owner]=await (verifyOnly?ownerQuery:ownerQuery.for('update'));
    if(!owner?.initialized||owner.state!=='ACTIVE')return hold('GRAPH_CHANGED');
    const postQuery=tx.select({id:posts.id,userId:posts.userId,status:posts.status,baseText:posts.baseText,title:posts.title,
      version:sql<string>`extract(epoch from ${posts.updatedAt})::text`})
      .from(posts).where(and(eq(posts.id,ref.postId),eq(posts.userId,ref.userId)));
    const [post]=await (verifyOnly?postQuery:postQuery.for('update'));
    if(!post||post.status!=='READY')return hold('GRAPH_CHANGED');
    const historyQuery=tx.select({id:publications.id,userId:publications.userId,postId:publications.postId,
      targetId:publications.postTargetId,provider:publications.provider,status:publications.status,
      attempt:publications.attemptCount,bindingRevision:publications.socialBindingRevision,
      destination:publications.socialBindingDestinationId,idempotencyKey:publications.idempotencyKey,
      scheduledEpoch:sql<string|null>`extract(epoch from ${publications.scheduledAt})::text`,
      unconfirmed:sql<boolean>`${publications.providerRemoteId} IS NULL AND ${publications.providerUrl} IS NULL
        AND ${publications.analyticsDestinationId} IS NULL AND ${publications.publishedAt} IS NULL`,
      virgin:virginPublication(),
    }).from(publications).where(and(eq(publications.postId,ref.postId),eq(publications.userId,ref.userId)))
      .orderBy(asc(publications.id));
    const history=await (verifyOnly?historyQuery:historyQuery.for('update'));
    const pub=history.find(row=>row.id===ref.publicationId);
    if(!pub||pub.targetId!==ref.targetId||pub.provider!=='VK'||pub.unconfirmed!==true||
       pub.bindingRevision===null||pub.destination===null||pub.scheduledEpoch===null)return hold('GRAPH_CHANGED');
    const freshStatus=pub.status==='SCHEDULED'||pub.status==='QUEUED'?pub.status:null;
    if(fresh ? (!freshStatus||pub.attempt!==0||pub.virgin!==true) :
        (pub.status!=='PUBLISHING'||pub.attempt!==ref.attempt))return hold('GRAPH_CHANGED');
    const targetQuery=tx.select({id:postTargets.id,postId:postTargets.postId,accountId:postTargets.socialAccountId,
      active:postTargets.active,textOverride:postTargets.textOverride,cancelled:postTargets.approvalCancelledAt,
      scheduledEpoch:sql<string|null>`extract(epoch from ${postTargets.scheduledAt})::text`,
      version:sql<string>`extract(epoch from ${postTargets.updatedAt})::text`})
      .from(postTargets).where(and(eq(postTargets.id,ref.targetId),eq(postTargets.postId,ref.postId)));
    const [target]=await (verifyOnly?targetQuery:targetQuery.for('update'));
    if(!target||target.accountId!==ref.accountId||!target.active||target.cancelled!==null||
       target.scheduledEpoch===null||target.scheduledEpoch!==pub.scheduledEpoch)return hold('GRAPH_CHANGED');
    // Reject malformed cross-post/owner history without obtaining another
    // owner's lifecycle lock. In a valid graph the selected target is locked.
    const targetHistory=await tx.select({id:publications.id}).from(publications).where(eq(publications.postTargetId,ref.targetId));
    if(targetHistory.some(row=>!history.some(owned=>owned.id===row.id))||
       (fresh&&(targetHistory.length!==1||targetHistory[0].id!==ref.publicationId)))return hold('GRAPH_CHANGED');
    const accountQuery=tx.select({id:socialAccounts.id,userId:socialAccounts.userId,provider:socialAccounts.provider,
      destination:socialAccounts.providerAccountId,enabled:socialAccounts.enabled,status:socialAccounts.connectionStatus,
      bindingRevision:socialAccounts.bindingRevision,connectionGeneration:socialAccounts.connectionGeneration})
      .from(socialAccounts).where(and(eq(socialAccounts.id,ref.accountId),eq(socialAccounts.userId,ref.userId)));
    const [account]=await (verifyOnly?accountQuery:accountQuery.for('update'));
    const groupId=account?safeGroup(account.destination):null;
    if(!account||groupId===null||account.provider!=='VK'||!account.enabled||account.status!=='CONNECTED'||
       account.destination!==pub.destination||account.bindingRevision!==pub.bindingRevision||
       !safeInt(account.bindingRevision)||!safeInt(account.connectionGeneration))return hold('GRAPH_CHANGED');
    // Read every attachment before owner filtering; opaque foreign media is
    // never silently dropped. No provider, storage key, file or bytes read.
    const attachmentQuery=tx.select({mediaId:postMedia.mediaId,position:postMedia.position})
      .from(postMedia).where(eq(postMedia.postId,ref.postId)).orderBy(asc(postMedia.position));
    const attachments=await (verifyOnly?attachmentQuery:attachmentQuery.for('update'));
    if(attachments.length!==1||attachments[0].position!==0)return hold('GRAPH_CHANGED');
    const mediaQuery=tx.select({id:mediaAssets.id,userId:mediaAssets.userId,mime:mediaAssets.mimeType,
      bytes:mediaAssets.byteSize,checksum:mediaAssets.checksum,storageKey:mediaAssets.storageKey})
      .from(mediaAssets).where(and(eq(mediaAssets.id,attachments[0].mediaId),eq(mediaAssets.userId,ref.userId)));
    const [media]=await (verifyOnly?mediaQuery:mediaQuery.for('update'));
    if(!media||media.mime!=='video/mp4'||!opaqueId.test(media.id)||!hex64.test(media.checksum)||
       !safeInt(media.bytes,1)||media.bytes>20*1024*1024)return hold('GRAPH_CHANGED');
    const effectiveText=target.textOverride??post.baseText;
    const videoTitle=deriveVkVideoTitle(post.title,effectiveText);
    if(fresh&&effectiveText.length>4000)return hold('GRAPH_CHANGED');
    // Unambiguous versioned ordered tuple; only digest is stored/returned.
    // PostgreSQL native epoch text avoids loss of sub-ms schedule identity.
    const contentFingerprint=createHash('sha256').update(JSON.stringify([
      'lentaro-vk-video-scope-v2-title',ref.publicationId,ref.userId,ref.postId,ref.targetId,ref.accountId,
      post.status,post.version,target.active,target.version,effectiveText,videoTitle,target.scheduledEpoch,pub.scheduledEpoch,
      ref.attempt,media.id,media.checksum,media.bytes,media.mime,attachments[0].position,
      account.destination,account.bindingRevision,account.connectionGeneration,
    ])).digest('hex');
    const baseScope:VkVideoScope=Object.freeze({...ref,groupId,bindingRevision:account.bindingRevision,
      connectionGeneration:account.connectionGeneration,mediaId:media.id,mediaSha256:media.checksum,
      mediaBytes:media.bytes,contentFingerprint});
    const titleDigest=createHash('sha256').update(videoTitle).digest('hex');
    const selection=visibilitySelection===undefined?null:visibilitySelection(baseScope,titleDigest,{idempotencyKey:pub.idempotencyKey,captionSha256:createHash('sha256').update(effectiveText).digest('hex'),scheduledEpoch:pub.scheduledEpoch});
    const visibilityBinding=selection===null?null:bindVkVideoVisibilityScope(baseScope,titleDigest,selection);
    if(selection!==null&&!visibilityBinding)return hold('GRAPH_CHANGED');
    // Existing immutable scopeDigest in J33 includes contentFingerprint.
    // Changing consent/title/visibility cannot reopen or adopt a visible row.
    const scope=visibilityBinding?.scope??baseScope;
    // One staged row per original publication lifetime; no query on other
    // owners' stage rows. An existing row cannot become a fresh claim.
    const stageQuery=tx.select().from(vkVideoPublicationStages)
      .where(eq(vkVideoPublicationStages.publicationId,ref.publicationId));
    const [row]=await (verifyOnly?stageQuery:stageQuery.for('update'));
    const current=row?hydrateVkVideoStage(row):null;
    if(row&&!current)return hold('INVALID_STAGE');
    if(fresh&&current)return hold('ALREADY_EXISTS');
    if(!fresh&&!current)return hold('INITIAL_CLAIM_REQUIRED');
    if(current&&!sameScope(current.scope,scope))return hold('GRAPH_CHANGED');
    const [clock]=await tx.select({ms:sql<string>`floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text`})
      .from(users).where(eq(users.id,ref.userId)).limit(1);
    const nowMs=clockMs(clock?.ms);
    if(nowMs===null||(current&&nowMs<current.updatedAtMs))return hold('GRAPH_CHANGED');
    if(fresh){
      const [due]=await tx.select({id:publications.id}).from(publications)
        .where(and(eq(publications.id,ref.publicationId),lte(publications.scheduledAt,new Date(nowMs)))).limit(1);
      if(!due)return hold('GRAPH_CHANGED');
    }
    const snapshot:LockedVkVideoStage=Object.freeze({scope,nowMs,current});
    if(!verifyOnly)lockedSnapshots.set(snapshot,{tx,row:row?Object.freeze({...row}):null,
      fresh:fresh&&freshStatus?Object.freeze({status:freshStatus,scheduledEpoch:pub.scheduledEpoch}):null,used:false,effectiveText,videoTitle,storageKey:media.storageKey,scheduledEpoch:pub.scheduledEpoch,visibilityBinding,visibilitySelection});
    return {kind:'LOCKED',snapshot};
  } catch {
    // Throw, not success or a caught-aborted-transaction continuation. The
    // outer supplied transaction rolls back/unknown; never echo driver error.
    throw new VkVideoStageStorageUnavailable();
  }
}

/** Read-only formatting from a freshly locked, persisted stage. The caption
 * is private to the server's locked graph (not supplied by an HTTP client).
 * A formatted request and a reloaded in-flight row are NOT proof of a known
 * commit owner or grant; there is deliberately no transport in this path.
 */
export async function formatLockedVkVideoEffectForReview(tx:AuthTransaction,snapshot:LockedVkVideoStage,effect:unknown,file?:File):Promise<VkVideoStageWirePlan>{
  const ctx=lockedSnapshots.get(snapshot);
  if(!ctx||ctx.tx!==tx||ctx.used||!ctx.row||!snapshot.current||ctx.visibilityBinding)return {kind:'HOLD',code:'VK_VIDEO_WIRE_FENCE'};
  ctx.used=true;
  const before=ctx.row,s=before;
  const checked=await lockStageGraph(tx,{publicationId:s.publicationId,userId:s.userId,postId:s.postId,
    targetId:s.targetId,accountId:s.accountId,attempt:s.claimedAttempt},false,true,ctx.visibilitySelection);
  const current=checked.kind==='LOCKED'?checked.snapshot.current:null;
  const encoded=current?encodeVkVideoStage(current):null;
  if(checked.kind!=='LOCKED'||!current||!encoded||!sameRow(encoded,before)||!sameScope(current.scope,snapshot.scope))
    return {kind:'HOLD',code:'VK_VIDEO_WIRE_FENCE'};
  return formatVkVideoStageEffect(current,effect,checked.snapshot.nowMs,ctx.effectiveText,file);
}

// Locked source material stays server-private. The title is derived from the
// actual post and bound into v2 scope, including across restart. Old v1 rows
// cannot be adopted by a v2 dispatcher; original-only quarantine retains them.
export function readLockedVkVideoRuntimeMaterial(tx:AuthTransaction,snapshot:LockedVkVideoStage) {
  const ctx=lockedSnapshots.get(snapshot);
  if(!ctx||ctx.tx!==tx||ctx.used)return null;
  const dueAt=new Date(Number(ctx.scheduledEpoch)*1000);
  if(!Number.isFinite(dueAt.getTime()))return null;
  return Object.freeze({videoTitle:ctx.videoTitle,effectiveText:ctx.effectiveText,storageKey:ctx.storageKey,dueAt,visibilityBinding:ctx.visibilityBinding});
}
const adjacent:Readonly<Partial<Record<VkVideoStage['phase'],readonly VkVideoStage['phase'][]>>>=Object.freeze({
  PRECHECK:['ALLOCATING','CANCELLED','REVIEW_REQUIRED'],
  ALLOCATING:['ALLOCATED','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY'],
  ALLOCATED:['UPLOAD_IN_FLIGHT','REVIEW_REQUIRED'],
  UPLOAD_IN_FLIGHT:['PROCESSING','UPLOAD_UNCERTAIN','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY'],
  PROCESSING:['PROCESSING_READ_IN_FLIGHT','REVIEW_REQUIRED'],
  PROCESSING_READ_IN_FLIGHT:['PROCESSING','VIDEO_READY','REVIEW_REQUIRED'],
  UPLOAD_UNCERTAIN:['UPLOAD_UNCERTAIN_READ_IN_FLIGHT','REVIEW_REQUIRED'],
  UPLOAD_UNCERTAIN_READ_IN_FLIGHT:['UPLOAD_UNCERTAIN','REVIEW_REQUIRED'],
  VIDEO_READY:['WALL_IN_FLIGHT','REVIEW_REQUIRED'],
  WALL_IN_FLIGHT:['WALL_READBACK','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY'],
  WALL_READBACK:['WALL_READBACK_IN_FLIGHT','REVIEW_REQUIRED'],
  WALL_READBACK_IN_FLIGHT:['WALL_READBACK','PUBLISHED','REVIEW_REQUIRED'],
});
function equalKnown<T extends object>(before:T|null,after:T|null,keys:readonly (keyof T)[]):boolean {
  return before===null||(after!==null&&keys.every(k=>before[k]===after[k]));
}
function coherentAdvance(old:VkVideoStage,next:VkVideoStage):boolean {
  if(!adjacent[old.phase]?.includes(next.phase)||!sameScope(old.scope,next.scope)||
     next.revision!==old.revision+1||next.createdAtMs!==old.createdAtMs||next.deadlineAtMs!==old.deadlineAtMs||
     next.updatedAtMs<old.updatedAtMs||!equalKnown(old.video,next.video,['ownerId','videoId','allocationNonce'])||
     !equalKnown(old.wall,next.wall,['ownerId','postId'])||(old.uploadConfirmed&&!next.uploadConfirmed)||
     (old.readyObserved&&!next.readyObserved)||(old.confirmedAtMs!==null))return false;
  // Only original effect receipt phases may introduce a new receipt. Do not
  // turn caller-provided facts into permission or clear already known IDs.
  if(old.video===null&&next.video!==null&&
    (old.phase!=='ALLOCATING'||next.video.allocationNonce!==old.lease?.id))return false;
  if(old.wall===null&&next.wall!==null&&old.phase!=='WALL_IN_FLIGHT')return false;
  if(!old.uploadConfirmed&&next.uploadConfirmed&&old.phase!=='UPLOAD_IN_FLIGHT')return false;
  if(!old.readyObserved&&next.readyObserved&&old.phase!=='PROCESSING_READ_IN_FLIGHT'&&old.phase!=='UPLOAD_UNCERTAIN_READ_IN_FLIGHT')return false;
  const reads=next.phase==='PROCESSING_READ_IN_FLIGHT'||next.phase==='UPLOAD_UNCERTAIN_READ_IN_FLIGHT'||next.phase==='WALL_READBACK_IN_FLIGHT';
  return next.readAttempts===old.readAttempts+(reads?1:0);
}
type IntentRow = typeof vkVideoMutationIntents.$inferSelect;
type MutationKind = IntentRow['kind'];
const mutationKinds=['ALLOCATE','UPLOAD','WALL_POST'] as const;
const mutationPhase:Readonly<Record<MutationKind,VkVideoStage['phase']>>={
  ALLOCATE:'ALLOCATING',UPLOAD:'UPLOAD_IN_FLIGHT',WALL_POST:'WALL_IN_FLIGHT',
};
const mutationPredecessor:Readonly<Record<MutationKind,VkVideoStage['phase']>>={
  ALLOCATE:'PRECHECK',UPLOAD:'ALLOCATED',WALL_POST:'VIDEO_READY',
};
const uuidV4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function scopeDigest(scope:VkVideoScope):string {
  return createHash('sha256').update(JSON.stringify([
    'lentaro-vk-intent-scope-v1',scope.publicationId,scope.userId,scope.postId,scope.targetId,scope.accountId,
    scope.attempt,scope.groupId,scope.bindingRevision,scope.connectionGeneration,scope.mediaId,
    scope.mediaSha256,scope.mediaBytes,scope.contentFingerprint,
  ])).digest('hex');
}
// Caller has already verified the full A2 model and exact locked scope.
// Project only immutable identity of a mutation in flight; no read lease,
// provider evidence, authority or executable intent is supplied or returned.
function mutationIntent(state:VkVideoStage):IntentRow|null {
  const lease=state.lease;
  if(!lease||lease.kind==='READ_VIDEO'||lease.kind==='READ_WALL'||state.phase!==mutationPhase[lease.kind])return null;
  const kind=lease.kind, video=state.video;
  return {publicationId:state.scope.publicationId,kind,nonce:lease.id,intentRevision:state.revision,
    issuedAtMs:state.updatedAtMs,leaseUntilMs:lease.untilMs,scopeDigest:scopeDigest(state.scope),
    expectedGroupId:state.scope.groupId,expectedVideoOwnerId:video?.ownerId??null,
    expectedVideoId:video?.videoId??null,expectedAllocationNonce:video?.allocationNonce??null,
    unknownObservedAtMs:null,knownObservedAtMs:null,receiptOwnerId:null,receiptObjectId:null,conflictObservedAtMs:null};
}
const immutableIntentKeys=[
  'publicationId','kind','nonce','intentRevision','issuedAtMs','leaseUntilMs','scopeDigest','expectedGroupId',
  'expectedVideoOwnerId','expectedVideoId','expectedAllocationNonce',
] as const satisfies readonly (keyof IntentRow)[];
const observationKeys=[
  'unknownObservedAtMs','knownObservedAtMs','receiptOwnerId','receiptObjectId','conflictObservedAtMs',
] as const satisfies readonly (keyof IntentRow)[];
const intentKeys=[...immutableIntentKeys,...observationKeys] as const;
type IntentIdentity=Pick<IntentRow,typeof immutableIntentKeys[number]>;
type ObservationPatch=Partial<Pick<IntentRow,typeof observationKeys[number]>>;
export type VkVideoOriginalMutation=Readonly<{scope:VkVideoScope;identity:Readonly<IntentIdentity>}>;
type ObservationState='NONE'|'UNKNOWN'|'KNOWN'|'CONFLICT';
export type VkVideoMutationObservation=Readonly<{kind:'UNKNOWN'}|{kind:'KNOWN';ownerId:number;objectId:number}>;
type ObservationDecision=Hold|Readonly<{kind:'UNCHANGED';state:ObservationState}>|
  Readonly<{kind:'WRITE';state:ObservationState;patch:ObservationPatch}>;
export type StoreObservationResult=Hold|Readonly<{kind:'UNCHANGED'|'RECORDED';state:ObservationState}>;
function sameImmutableIntent(row:IntentRow,identity:IntentIdentity):boolean {
  return exactKeys(row,intentKeys)&&immutableIntentKeys.every(k=>row[k]===identity[k]);
}
function observationState(row:IntentRow):ObservationState {
  return row.conflictObservedAtMs!==null?'CONFLICT':row.knownObservedAtMs!==null?'KNOWN':
    row.unknownObservedAtMs!==null?'UNKNOWN':'NONE';
}
// A4b2 could persist a valid positive-looking A2 head with no observed
// journal receipt. A late first fact must not retrospectively certify that
// active progression: safe EXPIRE/reads may move updatedAtMs and time alone
// cannot distinguish a historical head, even in the same millisecond.
// Preserve authentic late facts on original in-flight/uncertain states and
// terminal review (no new progression), or when a prior observation exists.
function historicalProgressUnproven(row:IntentRow,state:VkVideoStage):boolean {
  if(observationState(row)!=='NONE'||state.phase==='PUBLISHED'||state.phase==='CANCELLED'||
     state.phase==='REVIEW_REQUIRED'||state.phase==='AMBIGUOUS_DELIVERY')return false;
  return row.kind==='ALLOCATE'?state.video!==null:row.kind==='UPLOAD'?state.uploadConfirmed:state.wall!==null;
}
function validObservations(row:IntentRow):boolean {
  const unknown=row.unknownObservedAtMs,known=row.knownObservedAtMs,conflict=row.conflictObservedAtMs;
  if(unknown!==null&&!safeInt(unknown,row.issuedAtMs))return false;
  if(known===null)return row.receiptOwnerId===null&&row.receiptObjectId===null&&conflict===null;
  return safeInt(known,row.issuedAtMs)&&(unknown===null||unknown<=known)&&
    row.receiptOwnerId===-row.expectedGroupId&&safeInt(row.receiptObjectId,1)&&
    (row.kind!=='UPLOAD'||(row.receiptOwnerId===row.expectedVideoOwnerId&&row.receiptObjectId===row.expectedVideoId))&&
    (conflict===null||safeInt(conflict,known));
}
function validIntentForStage(row:IntentRow,state:VkVideoStage):boolean {
  if(!exactKeys(row,intentKeys)||!mutationKinds.includes(row.kind)||row.publicationId!==state.scope.publicationId||
     row.scopeDigest!==scopeDigest(state.scope)||row.expectedGroupId!==state.scope.groupId||
     !uuidV4.test(row.nonce)||!safeInt(row.intentRevision,1)||row.intentRevision>state.revision||
     (row.kind==='ALLOCATE'?row.intentRevision!==1:row.kind==='UPLOAD'?row.intentRevision!==3:
       row.intentRevision<7||row.intentRevision>43||row.intentRevision%2!==1)||
     !safeInt(row.issuedAtMs,state.createdAtMs)||row.issuedAtMs>state.updatedAtMs||
     !safeInt(row.leaseUntilMs)||row.leaseUntilMs<=row.issuedAtMs||row.leaseUntilMs>state.deadlineAtMs||
     row.leaseUntilMs-row.issuedAtMs>120000||!validObservations(row))return false;
  const video=state.video;
  if(row.kind==='ALLOCATE'){
    if(row.expectedVideoOwnerId!==null||row.expectedVideoId!==null||row.expectedAllocationNonce!==null||
       (video&&row.nonce!==video.allocationNonce))return false;
  }else if(!video||row.nonce===video.allocationNonce||row.expectedVideoOwnerId!==video.ownerId||
    row.expectedVideoId!==video.videoId||row.expectedAllocationNonce!==video.allocationNonce)return false;
  if(row.intentRevision===state.revision){
    const active=mutationIntent(state);
    if(!active||!sameImmutableIntent(row,active))return false;
  }
  return true;
}
function knownFirst(row:IntentRow,objectId:number,state:VkVideoStage):boolean {
  const known=row.knownObservedAtMs;
  // Active success writes the first fact and immediate successor at the
  // same DB clock, before the original lease expires. Time checks alone
  // are not provenance; the original-only writer also rejects a first
  // observation on a nonterminal historical positive-progress head.
  return known!==null&&row.unknownObservedAtMs===null&&row.conflictObservedAtMs===null&&
    known<row.leaseUntilMs&&known<=state.updatedAtMs&&
    (state.revision!==row.intentRevision+1||known===state.updatedAtMs)&&
    row.receiptOwnerId===-row.expectedGroupId&&row.receiptObjectId===objectId;
}
function predecessorIntentMatches(row:IntentRow,kind:'ALLOCATE'|'UPLOAD',state:VkVideoStage,preserve:boolean):boolean {
  return !!state.video&&row.kind===kind&&validIntentForStage(row,state)&&
    (preserve||knownFirst(row,state.video.videoId,state));
}
// Preserve verified early/late/unknown/conflicting facts on safe STOP or
// EXPIRE; new work requires the original active known-first prefix.
function validIntentPrefix(rows:readonly IntentRow[],kind:MutationKind,state:VkVideoStage,preserve=false):boolean {
  const count=mutationKinds.indexOf(kind);
  if(rows.length!==count)return false;
  if(count===0)return true;
  if(!predecessorIntentMatches(rows[0],'ALLOCATE',state,preserve))return false;
  return count===1||(predecessorIntentMatches(rows[1],'UPLOAD',state,preserve)&&
    rows[1].issuedAtMs>=rows[0].issuedAtMs&&rows[1].issuedAtMs<state.deadlineAtMs);
}
function isReadStage(state:VkVideoStage):boolean {
  return state.phase==='PROCESSING'||state.phase==='PROCESSING_READ_IN_FLIGHT'||
    state.phase==='UPLOAD_UNCERTAIN'||state.phase==='UPLOAD_UNCERTAIN_READ_IN_FLIGHT'||
    state.phase==='WALL_READBACK'||state.phase==='WALL_READBACK_IN_FLIGHT';
}
function validReadHistory(rows:readonly IntentRow[],state:VkVideoStage):boolean {
  if(!state.video)return false;
  if(state.wall)return rows.length===3&&validIntentPrefix(rows.slice(0,2),'WALL_POST',state)&&
    rows[2].kind==='WALL_POST'&&validIntentForStage(rows[2],state)&&knownFirst(rows[2],state.wall.postId,state)&&
    rows[2].issuedAtMs>=rows[1].issuedAtMs;
  if(rows.length!==2||!predecessorIntentMatches(rows[0],'ALLOCATE',state,false)||
     !predecessorIntentMatches(rows[1],'UPLOAD',state,true)||rows[1].issuedAtMs<rows[0].issuedAtMs)return false;
  // A read-only look at an uncertain upload never changes it into a
  // confirmed upload; actual A2 also forbids wall work from this state.
  if(state.phase==='UPLOAD_UNCERTAIN'||state.phase==='UPLOAD_UNCERTAIN_READ_IN_FLIGHT')
    return rows[1].unknownObservedAtMs!==null&&rows[1].conflictObservedAtMs===null;
  return knownFirst(rows[1],state.video.videoId,state);
}
function normalizeOriginal(input:VkVideoOriginalMutation):VkVideoOriginalMutation|null {
  if(!exactKeys(input,['scope','identity'])||!exactKeys(input.scope,scopeKeys)||
     !exactKeys(input.identity,immutableIntentKeys)||!validRef({
       publicationId:input.scope.publicationId,userId:input.scope.userId,postId:input.scope.postId,
       targetId:input.scope.targetId,accountId:input.scope.accountId,attempt:input.scope.attempt,
     })||input.identity.publicationId!==input.scope.publicationId||
     !mutationKinds.includes(input.identity.kind)||!uuidV4.test(input.identity.nonce))return null;
  return Object.freeze({scope:Object.freeze({...input.scope}),identity:Object.freeze({...input.identity})});
}
// Capture the original journal identity from a model-derived successor, never
// from a provider response. This is not a commit receipt or a dispatch permit.
export function originalVkVideoMutationForStage(state:VkVideoStage):VkVideoOriginalMutation|null {
  const i=mutationIntent(state);if(!i||!modelValid(state))return null;
  return normalizeOriginal({scope:state.scope,identity:Object.fromEntries(immutableIntentKeys.map(k=>[k,i[k]])) as IntentIdentity});
}
// After a KNOWN commit, verify the in-memory effect against the current locked
// stage and durable journal. A reloaded row alone has no authority to dispatch.
export async function verifyLockedVkVideoCommittedEffect(tx:AuthTransaction,snapshot:LockedVkVideoStage,effect:VkVideoEffectAfterCommit):Promise<boolean>{
  const ctx=lockedSnapshots.get(snapshot),stage=snapshot.current;
  if(!ctx||ctx.tx!==tx||ctx.used||!stage||!ctx.row||!checkedVkVideoEffectKindForFormatting(stage,effect,snapshot.nowMs,ctx.visibilityBinding??undefined))return false;
  const rows=await lockIntents(tx,stage.scope.publicationId),intent=mutationIntent(stage);
  if(intent){const last=rows.at(-1);return !!last&&sameImmutableIntent(last,intent)&&validIntentForStage(last,stage)&&
    observationState(last)==='NONE'&&validIntentPrefix(rows.slice(0,-1),intent.kind,stage);}
  return validReadHistory(rows,stage);
}
function normalizedObservation(value:unknown,row:IntentRow):VkVideoMutationObservation|null {
  if(!value||typeof value!=='object')return null;
  const o=value as Partial<VkVideoMutationObservation>;
  if(o.kind==='UNKNOWN'&&exactKeys(o,['kind']))return {kind:'UNKNOWN'};
  if(o.kind!=='KNOWN'||!exactKeys(o,['kind','ownerId','objectId'])||typeof o.ownerId!=='number'||o.ownerId!==-row.expectedGroupId||
     !safeInt(o.objectId,1)||(row.kind==='UPLOAD'&&(o.ownerId!==row.expectedVideoOwnerId||o.objectId!==row.expectedVideoId)))return null;
  return {kind:'KNOWN',ownerId:o.ownerId,objectId:o.objectId};
}
function planObservation(row:IntentRow,observation:VkVideoMutationObservation,now:number):ObservationDecision {
  if(!validObservations(row)||!safeInt(now,row.issuedAtMs))return hold('OBSERVATION_INVALID');
  const state=observationState(row);
  if(observation.kind==='UNKNOWN'){
    if(state!=='NONE')return {kind:'UNCHANGED',state};
    return {kind:'WRITE',state:'UNKNOWN',patch:{unknownObservedAtMs:now}};
  }
  if(row.knownObservedAtMs===null){
    if(row.unknownObservedAtMs!==null&&now<row.unknownObservedAtMs)return hold('OBSERVATION_INVALID');
    return {kind:'WRITE',state:'KNOWN',patch:{knownObservedAtMs:now,receiptOwnerId:observation.ownerId,receiptObjectId:observation.objectId}};
  }
  if((row.receiptOwnerId===observation.ownerId&&row.receiptObjectId===observation.objectId)||state==='CONFLICT')
    return {kind:'UNCHANGED',state};
  if(now<row.knownObservedAtMs)return hold('OBSERVATION_INVALID');
  return {kind:'WRITE',state:'CONFLICT',patch:{conflictObservedAtMs:now}};
}
async function lockIntents(tx:AuthTransaction,publicationId:string):Promise<IntentRow[]> {
  return tx.select().from(vkVideoMutationIntents).where(eq(vkVideoMutationIntents.publicationId,publicationId))
    .orderBy(asc(vkVideoMutationIntents.kind)).for('update');
}
async function updateObservation(tx:AuthTransaction,before:IntentRow,patch:ObservationPatch):Promise<boolean>{
  // No identity field can be written by this helper. Full old scalar CAS,
  // not merely primary key; clock/tuple were checked by planObservation.
  const prior=and(...intentKeys.map(key=>sql`${vkVideoMutationIntents[key]} IS NOT DISTINCT FROM ${before[key]}`));
  const result=await tx.update(vkVideoMutationIntents).set(patch).where(prior).returning({
    publicationId:vkVideoMutationIntents.publicationId,kind:vkVideoMutationIntents.kind,nonce:vkVideoMutationIntents.nonce,
  });
  if(result.length===0)return false;
  if(result.length!==1||result[0].publicationId!==before.publicationId||result[0].kind!==before.kind||
     result[0].nonce!==before.nonce)throw new VkVideoStageStorageUnavailable();
  return true;
}
function safeLocalEnd(old:VkVideoStage,next:Row,now:number):boolean {
  const fence=vkVideoStageFence(old), expiry=advanceVkVideoStage(old,fence,now,{kind:'EXPIRE'});
  if(expiry.kind==='APPLY'){
    const row=encodeVkVideoStage(expiry.next);if(row&&sameRow(row,next))return true;
  }
  const reason=next.reason;
  if(reason!=='CANCEL_REQUESTED'&&reason!=='AUTHORIZATION_CHANGED'&&reason!=='FEATURE_DISABLED'&&reason!=='UPLOAD_PROOF_LOST')return false;
  const stop=advanceVkVideoStage(old,fence,now,{kind:'STOP',reason});
  const row=stop.kind==='APPLY'?encodeVkVideoStage(stop.next):null;
  return !!row&&sameRow(row,next);
}
const activeAuthorityKeys=[
  'scope','checkedAtMs','publicationStatus','publicationMode','featureEnabled','appVideoApproved','videoGrantVerified',
  'communityControlVerified','connectionVerified','manualAccessAllowed','billingAccessAllowed','mediaVerified',
] as const;
function activeStorageAuthority(snapshot:LockedVkVideoStage,authorization:unknown):boolean {
  // Shape/check of trusted *fixture* authority only, not a real issuer.
  // A1/B still produce OFF/HOLD; no app imports this storage plane.
  if(!exactKeys(authorization,activeAuthorityKeys))return false;
  const a=authorization as Record<string,unknown>,scope=a.scope as VkVideoScope;
  return exactKeys(scope,scopeKeys)&&sameScope(scope,snapshot.scope)&&a.checkedAtMs===snapshot.nowMs&&
    a.publicationStatus==='PUBLISHING'&&a.publicationMode==='live'&&
    activeAuthorityKeys.slice(4).every(k=>a[k]===true);
}

async function writeStageAdvance(tx:AuthTransaction,before:Row,encoded:Row):Promise<boolean>{
  // Immutable columns deliberately absent. All previous scalar columns,
  // including nullable lease/receipt facts and all scope fields, are CAS
  // predicates using PostgreSQL NULL-safe equality. No obsolete fence can
  // retry against a newly read row.
  const patch={
    phase: encoded.phase,revision:encoded.revision,updatedAtMs:encoded.updatedAtMs,
    leaseId:encoded.leaseId,leaseKind:encoded.leaseKind,leaseUntilMs:encoded.leaseUntilMs,
    nextReadAt:encoded.nextReadAt,readAttempts:encoded.readAttempts,
    videoOwnerId:encoded.videoOwnerId,videoId:encoded.videoId,allocationNonce:encoded.allocationNonce,
    wallOwnerId:encoded.wallOwnerId,wallPostId:encoded.wallPostId,
    uploadConfirmed:encoded.uploadConfirmed,readyObserved:encoded.readyObserved,confirmedAtMs:encoded.confirmedAtMs,reason:encoded.reason,
  };
  const exactPrior=and(...rowKeys.map(key=>sql`${vkVideoPublicationStages[key]} IS NOT DISTINCT FROM ${before[key]}`));
  const updated=await tx.update(vkVideoPublicationStages).set(patch).where(exactPrior)
    .returning({id:vkVideoPublicationStages.publicationId});
  if(updated.length===0)return false;
  if(updated.length!==1||updated[0].id!==encoded.publicationId)throw new VkVideoStageStorageUnavailable();

  return true;
}

// Actual fresh row context, only for the existing locked transaction. It is
// NOT authority: a separate trusted runtime grant verifier remains required.
export function readVkVideoFreshClaimContext(tx:AuthTransaction,snapshot:LockedVkVideoStage) {
  const ctx=lockedSnapshots.get(snapshot);
  if(!ctx||ctx.tx!==tx||ctx.used||!ctx.fresh||ctx.row||snapshot.current)return null;
  return Object.freeze({scope:snapshot.scope,checkedAtMs:snapshot.nowMs,publicationStatus:ctx.fresh.status,priorAttempt:0 as const});
}
export async function persistFreshVkVideoStageClaim(tx:AuthTransaction,snapshot:LockedVkVideoStage,authorization:unknown):Promise<StoreStageResult>{
  const context=readVkVideoFreshClaimContext(tx,snapshot);
  if(!context)return hold('STORAGE_CONTEXT');
  const ctx=lockedSnapshots.get(snapshot)!;
  const a=authorization as Record<string,unknown>|null;
  if(!a||!exactKeys(a,[...activeAuthorityKeys,'priorAttempt'])||a.publicationStatus!==context.publicationStatus||a.priorAttempt!==context.priorAttempt){
    ctx.used=true;return hold('AUTHORIZATION_REQUIRED');
  }
  const next=createFreshVkVideoStage(snapshot.scope,authorization,snapshot.nowMs);
  if(!next){ctx.used=true;return hold('AUTHORIZATION_REQUIRED');}
  // Existing atomic fresh open-row CAS + PRECHECK insert; no effect or
  // dispatch permit before/after this statement result.
  return persistStageProjection(tx,snapshot,{previous:null,next},false);
}

// The runtime must project a model-derived terminal stage onto the same
// original publication in the very same transaction. No arbitrary provider
// status/receipt or attempt from a caller. Any companion CAS loss throws so
// the preceding stage/journal write rolls back rather than stranding it.
async function writeRuntimeTerminalPublication(tx:AuthTransaction,stage:VkVideoStage):Promise<void>{
  const patch=vkVideoTerminalPublication(stage),s=stage.scope;
  if(!patch)throw new VkVideoStageStorageUnavailable();
  const updated=await tx.update(publications).set(patch).where(and(
    eq(publications.id,s.publicationId),eq(publications.userId,s.userId),eq(publications.postId,s.postId),
    eq(publications.postTargetId,s.targetId),eq(publications.provider,'VK'),eq(publications.status,'PUBLISHING'),
    eq(publications.attemptCount,s.attempt),eq(publications.socialBindingRevision,s.bindingRevision),
    eq(publications.socialBindingDestinationId,String(-s.groupId)),isNull(publications.providerRemoteId),
    isNull(publications.providerUrl),isNull(publications.publishedAt),isNull(publications.analyticsDestinationId),
  )).returning({id:publications.id});
  if(updated.length!==1||updated[0].id!==s.publicationId)throw new VkVideoStageStorageUnavailable();
}
export async function projectVkVideoRuntimeTerminal(tx:AuthTransaction,snapshot:LockedVkVideoStage,stored:StoreStageResult):Promise<StoreStageResult>{
  if(stored.kind!=='STAGED'||!['PUBLISHED','CANCELLED','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY'].includes(stored.phase))return stored;
  const ctx=lockedSnapshots.get(snapshot),previous=snapshot.current;
  if(!ctx||ctx.tx!==tx||!ctx.used||!ctx.row||!previous||stored.revision!==previous.revision+1)throw new VkVideoStageStorageUnavailable();
  const [row]=await tx.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,snapshot.scope.publicationId)).for('update');
  const next=row?hydrateVkVideoStage(row):null;
  if(!next||next.phase!==stored.phase||next.revision!==stored.revision||!coherentAdvance(previous,next))throw new VkVideoStageStorageUnavailable();
  await writeRuntimeTerminalPublication(tx,next);return stored;
}

// No active grant needed to STOP an original attempt after the current graph
// was revoked or feature disabled. Lock the authoritative original history
// (not copied stage owner fields); never examine credentials, fetch or revive.
// This also permits safe terminal projection when lockStageGraph cannot load
// a blocked owner/disconnected account. A foreign/malformed graph fails HOLD.
export async function quarantineOriginalVkVideoStage(tx:AuthTransaction,publicationId:string,
  reason:'FEATURE_DISABLED'|'AUTHORIZATION_CHANGED'|'UPLOAD_PROOF_LOST'):Promise<StoreStageResult>{
  if(!opaqueId.test(publicationId)||!['FEATURE_DISABLED','AUTHORIZATION_CHANGED','UPLOAD_PROOF_LOST'].includes(reason))return hold('GRAPH_CHANGED');
  try{
    const [initial]=await tx.select({userId:publications.userId,postId:publications.postId,targetId:publications.postTargetId,provider:publications.provider})
      .from(publications).where(eq(publications.id,publicationId)).limit(1);
    if(!initial||initial.provider!=='VK')return hold('GRAPH_CHANGED');
    const [owner]=await tx.select({id:users.id}).from(users).where(eq(users.id,initial.userId)).for('update');
    if(!owner)return hold('GRAPH_CHANGED');
    const [post]=await tx.select({id:posts.id}).from(posts).where(and(eq(posts.id,initial.postId),eq(posts.userId,initial.userId))).for('update');
    if(!post)return hold('GRAPH_CHANGED');
    const history=await tx.select().from(publications).where(and(eq(publications.userId,initial.userId),eq(publications.postId,initial.postId)))
      .orderBy(asc(publications.id)).for('update');
    const pub=history.find(p=>p.id===publicationId);
    if(!pub||pub.postTargetId!==initial.targetId||pub.provider!=='VK'||pub.status!=='PUBLISHING')return hold('GRAPH_CHANGED');
    const [row]=await tx.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,publicationId)).for('update');
    const current=row?hydrateVkVideoStage(row):null;
    if(!row||!current||current.scope.userId!==initial.userId||current.scope.postId!==initial.postId||current.scope.targetId!==initial.targetId||
       current.scope.attempt!==pub.attemptCount||current.scope.bindingRevision!==pub.socialBindingRevision||
       String(-current.scope.groupId)!==pub.socialBindingDestinationId)return hold('GRAPH_CHANGED');
    const [clock]=await tx.select({ms:sql<string>`floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text`})
      .from(users).where(eq(users.id,initial.userId)).limit(1);
    const now=clockMs(clock?.ms);if(now===null||now<current.updatedAtMs)return hold('STALE_FENCE');
    const decision=advanceVkVideoStage(current,vkVideoStageFence(current),now,{kind:'STOP',reason});
    if(decision.kind!=='APPLY'||decision.effectAfterCommit!==null||!coherentAdvance(current,decision.next))return hold('INVALID_PROJECTION');
    const encoded=encodeVkVideoStage(decision.next);
    if(!encoded||!safeLocalEnd(current,encoded,now)||!vkVideoTerminalPublication(decision.next))return hold('INVALID_PROJECTION');
    const outstanding=mutationIntent(current);
    if(outstanding){
      const rows=await lockIntents(tx,publicationId),last=rows.at(-1);
      if(!last||!sameImmutableIntent(last,outstanding)||!validIntentForStage(last,current)||
         !validIntentPrefix(rows.slice(0,-1),outstanding.kind,current,true))return hold('INTENT_MISMATCH');
    }
    if(!await writeStageAdvance(tx,row,encoded))return hold('STALE_FENCE');
    await writeRuntimeTerminalPublication(tx,decision.next);
    return {kind:'STAGED',phase:encoded.phase,revision:encoded.revision};
  }catch{throw new VkVideoStageStorageUnavailable();}
}
export type VkVideoStageProjection=Readonly<{previous:VkVideoStage|null;next:VkVideoStage}>;
export async function persistVkVideoStageProjection(tx:AuthTransaction,snapshot:LockedVkVideoStage,
  projection:VkVideoStageProjection):Promise<StoreStageResult> {
  return persistStageProjection(tx,snapshot,projection,false);
}
// Only the private model-derived read command path can write a read result
// shape. Mutation results use the combined receipt transaction below.
async function persistStageProjection(tx:AuthTransaction,snapshot:LockedVkVideoStage,
  projection:VkVideoStageProjection,readDecision:boolean):Promise<StoreStageResult>{
  const ctx=lockedSnapshots.get(snapshot);
  if(!ctx||ctx.tx!==tx||ctx.used)return hold('STORAGE_CONTEXT');
  ctx.used=true;
  // Exactly one use of this locked storage context. A projection consists
  // solely of prior scalar state and proposed successor; no effectAfterCommit
  // property, raw event, cookie, authorization boolean, or transport is accepted.
  if(!exactKeys(projection,['previous','next']))return hold('INVALID_PROJECTION');
  const next=projection.next, encoded=encodeVkVideoStage(next);
  if(!encoded||!sameScope(next.scope,snapshot.scope)||next.updatedAtMs!==snapshot.nowMs)return hold('INVALID_PROJECTION');
  try {
    if(projection.previous===null){
      if(ctx.row!==null||snapshot.current!==null)return hold('ALREADY_EXISTS');
      if(!ctx.fresh)return hold('INITIAL_CLAIM_REQUIRED');
      if(next.phase!=='PRECHECK'||next.revision!==0||next.createdAtMs!==snapshot.nowMs)return hold('INVALID_PROJECTION');
      // Same transaction can still mutate its own locked rows. Re-read the
      // exact proposed graph without new locks or a reusable context; do not
      // claim stale scope even if a fixture/caller edited it after snapshot.
      const rechecked=await lockStageGraph(tx,{
        publicationId:next.scope.publicationId,userId:next.scope.userId,postId:next.scope.postId,
        targetId:next.scope.targetId,accountId:next.scope.accountId,attempt:next.scope.attempt,
      },true,true,ctx.visibilitySelection);
      if(rechecked.kind!=='LOCKED'||!sameScope(rechecked.snapshot.scope,snapshot.scope)||
         rechecked.snapshot.nowMs<snapshot.nowMs||rechecked.snapshot.nowMs>=next.deadlineAtMs)return hold('STALE_FENCE');
      // Both writes in the supplied, already locked transaction. No arbitrary
      // PUBLISHING adoption. Any error after the open-row CAS must propagate
      // (not a returned HOLD) so the claim cannot commit without PRECHECK.
      const clock=new Date(snapshot.nowMs);
      const claimed=await tx.update(publications).set({status:'PUBLISHING',attemptCount:1,
        lastAttemptAt:clock,updatedAt:clock}).where(and(
        eq(publications.id,encoded.publicationId),eq(publications.userId,encoded.userId),
        eq(publications.postId,encoded.postId),eq(publications.postTargetId,encoded.targetId),
        eq(publications.provider,'VK'),eq(publications.status,ctx.fresh.status),eq(publications.attemptCount,0),
        eq(publications.socialBindingRevision,encoded.bindingRevision),
        eq(publications.socialBindingDestinationId,String(-encoded.groupId)),
        sql`extract(epoch from ${publications.scheduledAt})::text = ${ctx.fresh.scheduledEpoch}`,
        lte(publications.scheduledAt,clock),virginPublication()
      )).returning({id:publications.id,attempt:publications.attemptCount});
      if(claimed.length===0)return hold('STALE_FENCE');
      if(claimed.length!==1||claimed[0].id!==encoded.publicationId||claimed[0].attempt!==encoded.claimedAttempt)
        throw new VkVideoStageStorageUnavailable();
      const inserted=await tx.insert(vkVideoPublicationStages).values(encoded).returning({id:vkVideoPublicationStages.publicationId});
      if(inserted.length!==1||inserted[0].id!==encoded.publicationId)throw new VkVideoStageStorageUnavailable();
      return {kind:'STAGED',phase:encoded.phase,revision:encoded.revision};
    }
    const before=encodeVkVideoStage(projection.previous);
    if(!before||!ctx.row||!snapshot.current||!sameRow(before,ctx.row))return hold('STALE_FENCE');
    if(!coherentAdvance(snapshot.current,next))return hold('INVALID_PROJECTION');
    const current=snapshot.current,previousIntent=mutationIntent(current),newIntent=mutationIntent(next);
    const safeEnd=safeLocalEnd(current,encoded,snapshot.nowMs);
    if(previousIntent&&!safeEnd)return hold('INVALID_PROJECTION');
    const terminalEnd=next.phase==='CANCELLED'||next.phase==='REVIEW_REQUIRED'||next.phase==='AMBIGUOUS_DELIVERY';
    if(terminalEnd&&!safeEnd&&!readDecision)return hold('INVALID_PROJECTION');
    const readLease=current.lease?.kind==='READ_VIDEO'||current.lease?.kind==='READ_WALL';
    if(readLease&&!safeEnd&&!readDecision)return hold('INVALID_PROJECTION');
    if(previousIntent||newIntent||isReadStage(current)){
      // Existing stage lock serializes bounded prefix. Do not select a
      // global nonce, and do not lock earlier graph rows after journal.
      const rows=await lockIntents(tx,encoded.publicationId);
      if(previousIntent){
        const last=rows.at(-1);
        // Safe actual STOP/EXPIRE preserves valid observation tuple, including
        // late known/conflict, and does not recreate missing historical row.
        if(newIntent||!last||!sameImmutableIntent(last,previousIntent)||!validIntentForStage(last,current)||
           !validIntentPrefix(rows.slice(0,-1),previousIntent.kind,current,true))return hold('INTENT_MISMATCH');
      }
      if(newIntent){
        if(current.phase!==mutationPredecessor[newIntent.kind]||current.lease!==null||
           !validIntentPrefix(rows,newIntent.kind,current)||rows.some(row=>row.nonce===newIntent.nonce))return hold('INTENT_MISMATCH');
      }
      if(!safeEnd&&isReadStage(current)&&!validReadHistory(rows,current))return hold('INTENT_MISMATCH');
      // Observe a fresh exact graph/clock before issuing any new effect or
      // accepting the actual read-result shape. Never gate safe STOP/EXPIRE
      // on lease expiry; the original row must still match.
      const newRead=!readLease&&(next.lease?.kind==='READ_VIDEO'||next.lease?.kind==='READ_WALL');
      if(newIntent||newRead||readDecision){
        const rechecked=await lockStageGraph(tx,{
          publicationId:before.publicationId,userId:before.userId,postId:before.postId,
          targetId:before.targetId,accountId:before.accountId,attempt:before.claimedAttempt,
        },false,true,ctx.visibilitySelection);
        const row=rechecked.kind==='LOCKED'&&rechecked.snapshot.current?
          encodeVkVideoStage(rechecked.snapshot.current):null;
        const leaseUntil=newIntent?.leaseUntilMs??(newRead?next.lease?.untilMs:current.lease?.untilMs);
        if(!row||!sameRow(row,before)||rechecked.kind!=='LOCKED'||
           !sameScope(rechecked.snapshot.scope,snapshot.scope)||leaseUntil===undefined||
           rechecked.snapshot.nowMs<snapshot.nowMs||rechecked.snapshot.nowMs>=leaseUntil)return hold('STALE_FENCE');
      }
    }
    if(!await writeStageAdvance(tx,before,encoded))return hold('STALE_FENCE');
    if(newIntent){
      // Plain unique INSERT, not ON CONFLICT DO NOTHING. Any failure after
      // the stage CAS MUST throw to roll back both writes. A successful
      // statement still is not a known commit or a dispatch permit.
      const inserted=await tx.insert(vkVideoMutationIntents).values(newIntent)
        .returning({id:vkVideoMutationIntents.publicationId,kind:vkVideoMutationIntents.kind,nonce:vkVideoMutationIntents.nonce});
      if(inserted.length!==1||inserted[0].id!==encoded.publicationId||
         inserted[0].kind!==newIntent.kind||inserted[0].nonce!==newIntent.nonce)throw new VkVideoStageStorageUnavailable();
    }
    return {kind:'STAGED',phase:encoded.phase,revision:encoded.revision};
  } catch {
    throw new VkVideoStageStorageUnavailable();
  }
}


// Storage-only entry points below deliberately have NO product runtime
// callers or proof issuer. The native fixture adapter supplies synthetic
// original identities/observations and current auth. A1/B remain HOLD; a
// real adapter must bind the exact normalized observation to its verified
// process-private original outgoing call, not construct it from DTO/DB.
export async function persistVkVideoReadObservationStorage(tx:AuthTransaction,snapshot:LockedVkVideoStage,
  previous:VkVideoStage,command:VkVideoStageCommand,authorization:unknown):Promise<StoreStageResult>{
  const ctx=lockedSnapshots.get(snapshot);
  if(!ctx||ctx.tx!==tx||ctx.used)return hold('STORAGE_CONTEXT');
  if((command.kind!=='VIDEO_READ_RESULT'&&command.kind!=='WALL_READ_RESULT')||
     !activeStorageAuthority(snapshot,authorization)){ctx.used=true;return hold('AUTHORIZATION_REQUIRED');}
  const decision=advanceVkVideoStage(previous,vkVideoStageFence(previous),snapshot.nowMs,{...command,authorization});
  if(decision.kind!=='APPLY'){ctx.used=true;return hold('INVALID_PROJECTION');}
  // The actual A2 command, not caller's proposed next row, determines the
  // result. A synthetic read may only write stage shape, not publication.
  return persistStageProjection(tx,snapshot,{previous,next:decision.next},true);
}
export async function persistVkVideoMutationObservationStorage(tx:AuthTransaction,snapshot:LockedVkVideoStage,
  input:VkVideoOriginalMutation,value:unknown,authorization:unknown,uploadProof?:unknown):Promise<StoreStageResult>{
  const ctx=lockedSnapshots.get(snapshot);
  if(!ctx||ctx.tx!==tx||ctx.used)return hold('STORAGE_CONTEXT');
  ctx.used=true;
  const original=normalizeOriginal(input),current=snapshot.current,before=ctx.row;
  const issued=current?mutationIntent(current):null;
  if(!original||!current||!before||!issued||!sameScope(original.scope,current.scope)||
     !sameImmutableIntent(issued,original.identity))return hold('STALE_FENCE');
  if(!activeStorageAuthority(snapshot,authorization))return hold('AUTHORIZATION_REQUIRED');
  try{
    const rows=await lockIntents(tx,before.publicationId),journal=rows.at(-1);
    if(!journal||!sameImmutableIntent(journal,original.identity)||!validIntentForStage(journal,current)||
       !validIntentPrefix(rows.slice(0,-1),journal.kind,current))return hold('INTENT_MISMATCH');
    // A prior late-only observation cannot be used to revive this active
    // head even if current scope later returns to its former shape. The
    // caller may use the independent original-only transaction instead.
    if(observationState(journal)!=='NONE')return hold('OBSERVATION_ALREADY_RECORDED');
    const observation=normalizedObservation(value,journal);
    if(!observation||((journal.kind!=='ALLOCATE'||observation.kind!=='KNOWN')&&uploadProof!==undefined))
      return hold('OBSERVATION_INVALID');
    const rechecked=await lockStageGraph(tx,{
      publicationId:before.publicationId,userId:before.userId,postId:before.postId,
      targetId:before.targetId,accountId:before.accountId,attempt:before.claimedAttempt,
    },false,true,ctx.visibilitySelection);
    const row=rechecked.kind==='LOCKED'&&rechecked.snapshot.current?encodeVkVideoStage(rechecked.snapshot.current):null;
    if(!row||!sameRow(row,before)||rechecked.kind!=='LOCKED'||!sameScope(rechecked.snapshot.scope,snapshot.scope)||
       rechecked.snapshot.nowMs<snapshot.nowMs||rechecked.snapshot.nowMs>=journal.leaseUntilMs||
       rechecked.snapshot.nowMs>=current.deadlineAtMs)return hold('STALE_FENCE');
    const now=rechecked.snapshot.nowMs,change=planObservation(journal,observation,now);
    if(change.kind!=='WRITE')return hold('OBSERVATION_INVALID');
    // KNOWN is normalized fixture storage evidence, not proof created here.
    // The future real verifier must establish actual original acceptance;
    // a known upload ID or matching wall shape alone cannot be that proof.
    const evidence=observation.kind==='UNKNOWN'?{kind:'UNKNOWN'}:journal.kind==='WALL_POST'?
      {kind:'CONFIRMED',ownerId:observation.ownerId,postId:observation.objectId}:journal.kind==='UPLOAD'?
      {kind:'CONFIRMED',ownerId:observation.ownerId,videoId:observation.objectId,uploadAccepted:true}:
      {kind:'CONFIRMED',ownerId:observation.ownerId,videoId:observation.objectId,uploadProof};
    const command:VkVideoStageCommand={kind:journal.kind==='ALLOCATE'?'ALLOCATION_RESULT':journal.kind==='UPLOAD'?'UPLOAD_RESULT':'WALL_RESULT',
      leaseId:journal.nonce,evidence};
    // A2 mutation finish itself does not check auth. Independent current
    // literal-live fixture authority above and exact graph/clock recheck
    // are mandatory; actual runtime authority is still not implemented.
    const decision=advanceVkVideoStage(current,vkVideoStageFence(current),now,command);
    if(decision.kind!=='APPLY'||decision.effectAfterCommit!==null||!coherentAdvance(current,decision.next))
      return hold('INVALID_PROJECTION');
    const encoded=encodeVkVideoStage(decision.next);
    if(!encoded)return hold('INVALID_PROJECTION');
    if(!await writeStageAdvance(tx,before,encoded))return hold('STALE_FENCE');
    // Exact two writes under one graph lock/tx. Failed journal CAS after
    // the real stage CAS throws, never returned HOLD that commits half.
    if(!await updateObservation(tx,journal,change.patch))throw new VkVideoStageStorageUnavailable();
    return {kind:'STAGED',phase:encoded.phase,revision:encoded.revision};
  }catch{throw new VkVideoStageStorageUnavailable();}
}
export async function recordVkVideoOriginalObservationStorage(tx:AuthTransaction,input:VkVideoOriginalMutation,
  value:unknown):Promise<StoreObservationResult>{
  const original=normalizeOriginal(input);
  if(!original)return hold('INTENT_MISMATCH');
  const scope=original.scope;
  try{
    // Original identity only. Do not query global nonce, updated binding,
    // target/account/token/media or billing. Follow existing FK through
    // authoritative publication links; owner must exist but may be blocked.
    const [initial]=await tx.select({userId:publications.userId,postId:publications.postId,targetId:publications.postTargetId,
      provider:publications.provider}).from(publications).where(eq(publications.id,scope.publicationId)).limit(1);
    if(!initial||initial.userId!==scope.userId||initial.postId!==scope.postId||initial.targetId!==scope.targetId||
       initial.provider!=='VK')return hold('INTENT_MISMATCH');
    const [owner]=await tx.select({id:users.id}).from(users).where(eq(users.id,scope.userId)).for('update');
    if(!owner)return hold('INTENT_MISMATCH');
    const [post]=await tx.select({id:posts.id}).from(posts).where(and(eq(posts.id,scope.postId),eq(posts.userId,scope.userId))).for('update');
    if(!post)return hold('INTENT_MISMATCH');
    const history=await tx.select({id:publications.id,targetId:publications.postTargetId,provider:publications.provider})
      .from(publications).where(and(eq(publications.userId,scope.userId),eq(publications.postId,scope.postId)))
      .orderBy(asc(publications.id)).for('update');
    const publication=history.find(row=>row.id===scope.publicationId);
    if(!publication||publication.targetId!==scope.targetId||publication.provider!=='VK')return hold('INTENT_MISMATCH');
    const [stored]=await tx.select().from(vkVideoPublicationStages)
      .where(eq(vkVideoPublicationStages.publicationId,scope.publicationId)).for('update');
    const stage=stored?hydrateVkVideoStage(stored):null;
    if(!stage||!sameScope(stage.scope,scope))return hold('INTENT_MISMATCH');
    const journal=(await lockIntents(tx,scope.publicationId)).find(row=>row.kind===original.identity.kind);
    if(!journal||!sameImmutableIntent(journal,original.identity)||!validIntentForStage(journal,stage))
      return hold('INTENT_MISMATCH');
    const observation=normalizedObservation(value,journal);
    if(!observation)return hold('OBSERVATION_INVALID');
    // Do not fill the missing active proof retroactively. A later safe
    // EXPIRE cannot erase the positive fact or launder this clock; no fake
    // UNKNOWN timestamp, update, new lease or provider read is performed.
    if(historicalProgressUnproven(journal,stage))return hold('HISTORICAL_PROGRESS_UNPROVEN');
    const [clock]=await tx.select({ms:sql<string>`floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text`})
      .from(users).where(eq(users.id,scope.userId)).limit(1);
    const now=clockMs(clock?.ms);
    // Original late evidence has no lease deadline; never rewrite or
    // promote current stage/publication/attempt or produce another effect.
    if(now===null||now<stage.updatedAtMs)return hold('OBSERVATION_INVALID');
    const decision=planObservation(journal,observation,now);
    if(decision.kind!=='WRITE')return decision;
    if(!await updateObservation(tx,journal,decision.patch))return hold('STALE_FENCE');
    return {kind:'RECORDED',state:decision.state};
  }catch{throw new VkVideoStageStorageUnavailable();}
}

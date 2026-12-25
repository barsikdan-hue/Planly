import { createHash } from 'node:crypto';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { mediaAssets, postMedia, posts, postTargets, publications, socialAccounts, users, vkVideoPublicationStages, vkVideoMutationIntents } from '../../../db/schema.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { advanceVkVideoStage, type VkVideoScope, type VkVideoStage } from './stage-machine.ts';

// Isolated storage plane only. No product callers or authorization/transport
// imports. A locked metadata snapshot does NOT grant permission to start any
// network effect, read provider data, or produce a VkVideoAuthorization.
// Fresh atomic initial claim is a disconnected storage primitive; actual
// A4 authentication, final promotion, late receipt quarantine and transport
// all remain HOLD. No real admission issuer or caller is installed.
// A successful statement result below is not a transaction commit receipt.

type Row = typeof vkVideoPublicationStages.$inferSelect;
type GraphRef = Readonly<Pick<VkVideoScope,'publicationId'|'userId'|'postId'|'targetId'|'accountId'|'attempt'>>;
export type LockedVkVideoStage = Readonly<{ scope:VkVideoScope; nowMs:number; current:VkVideoStage|null }>;
type HoldCode='GRAPH_CHANGED'|'INVALID_STAGE'|'STALE_FENCE'|'ALREADY_EXISTS'|'INVALID_PROJECTION'|'STORAGE_CONTEXT'|'INITIAL_CLAIM_REQUIRED'|'INTENT_MISMATCH';
type Hold=Readonly<{ kind:'HOLD'; code:HoldCode }>;
export type LockStageResult=Hold|Readonly<{ kind:'LOCKED'; snapshot:LockedVkVideoStage }>;
export type StoreStageResult=Hold|Readonly<{ kind:'STAGED'; phase:VkVideoStage['phase']; revision:number }>;
// This is not a dispatch capability. It just prevents a caller manufacturing
// a "locked" graph or reusing a snapshot in a different SQL transaction.
// No callback/effect/authorization is accepted or stored.
type FreshOpen=Readonly<{status:'SCHEDULED'|'QUEUED'; scheduledEpoch:string}>;
const lockedSnapshots=new WeakMap<LockedVkVideoStage,{ tx:AuthTransaction; row:Row|null; fresh:FreshOpen|null; used:boolean }>();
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
export async function lockVkVideoStageGraph(tx:AuthTransaction,ref:GraphRef):Promise<LockStageResult> {
  return lockStageGraph(tx,ref,false);
}
// Storage-only candidate, not an admission/dispatch issuer. The fixture
// supplies the proposed PRECHECK from its test-only A2 authority separately.
export async function lockFreshVkVideoStageGraph(tx:AuthTransaction,ref:GraphRef):Promise<LockStageResult> {
  return lockStageGraph(tx,ref,true);
}
async function lockStageGraph(tx:AuthTransaction,ref:GraphRef,fresh:boolean,verifyOnly=false):Promise<LockStageResult> {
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
    const postQuery=tx.select({id:posts.id,userId:posts.userId,status:posts.status,baseText:posts.baseText,
      version:sql<string>`extract(epoch from ${posts.updatedAt})::text`})
      .from(posts).where(and(eq(posts.id,ref.postId),eq(posts.userId,ref.userId)));
    const [post]=await (verifyOnly?postQuery:postQuery.for('update'));
    if(!post||post.status!=='READY')return hold('GRAPH_CHANGED');
    const historyQuery=tx.select({id:publications.id,userId:publications.userId,postId:publications.postId,
      targetId:publications.postTargetId,provider:publications.provider,status:publications.status,
      attempt:publications.attemptCount,bindingRevision:publications.socialBindingRevision,
      destination:publications.socialBindingDestinationId,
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
      bytes:mediaAssets.byteSize,checksum:mediaAssets.checksum})
      .from(mediaAssets).where(and(eq(mediaAssets.id,attachments[0].mediaId),eq(mediaAssets.userId,ref.userId)));
    const [media]=await (verifyOnly?mediaQuery:mediaQuery.for('update'));
    if(!media||media.mime!=='video/mp4'||!opaqueId.test(media.id)||!hex64.test(media.checksum)||
       !safeInt(media.bytes,1)||media.bytes>20*1024*1024)return hold('GRAPH_CHANGED');
    const effectiveText=target.textOverride??post.baseText;
    if(fresh&&effectiveText.length>4000)return hold('GRAPH_CHANGED');
    // Unambiguous versioned ordered tuple; only digest is stored/returned.
    // PostgreSQL native epoch text avoids loss of sub-ms schedule identity.
    const contentFingerprint=createHash('sha256').update(JSON.stringify([
      'lentaro-vk-video-scope-v1',ref.publicationId,ref.userId,ref.postId,ref.targetId,ref.accountId,
      post.status,post.version,target.active,target.version,effectiveText,target.scheduledEpoch,pub.scheduledEpoch,
      ref.attempt,media.id,media.checksum,media.bytes,media.mime,attachments[0].position,
      account.destination,account.bindingRevision,account.connectionGeneration,
    ])).digest('hex');
    const scope:VkVideoScope=Object.freeze({...ref,groupId,bindingRevision:account.bindingRevision,
      connectionGeneration:account.connectionGeneration,mediaId:media.id,mediaSha256:media.checksum,
      mediaBytes:media.bytes,contentFingerprint});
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
      fresh:fresh&&freshStatus?Object.freeze({status:freshStatus,scheduledEpoch:pub.scheduledEpoch}):null,used:false});
    return {kind:'LOCKED',snapshot};
  } catch {
    // Throw, not success or a caught-aborted-transaction continuation. The
    // outer supplied transaction rolls back/unknown; never echo driver error.
    throw new VkVideoStageStorageUnavailable();
  }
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
const intentKeys=[
  'publicationId','kind','nonce','intentRevision','issuedAtMs','leaseUntilMs','scopeDigest','expectedGroupId',
  'expectedVideoOwnerId','expectedVideoId','expectedAllocationNonce','unknownObservedAtMs','knownObservedAtMs',
  'receiptOwnerId','receiptObjectId','conflictObservedAtMs',
] as const satisfies readonly (keyof IntentRow)[];
function sameIntent(row:IntentRow,expected:IntentRow):boolean {
  return exactKeys(row,intentKeys)&&intentKeys.every(k=>row[k]===expected[k]);
}
function predecessorIntentMatches(row:IntentRow,kind:'ALLOCATE'|'UPLOAD',state:VkVideoStage):boolean {
  const video=state.video;
  if(!video||row.kind!==kind||row.publicationId!==state.scope.publicationId||
     row.scopeDigest!==scopeDigest(state.scope)||row.expectedGroupId!==state.scope.groupId||
     !uuidV4.test(row.nonce)||row.intentRevision!==(kind==='ALLOCATE'?1:3)||
     !safeInt(row.issuedAtMs)||row.issuedAtMs<state.createdAtMs||row.issuedAtMs>state.updatedAtMs||
     !safeInt(row.leaseUntilMs)||row.leaseUntilMs<=row.issuedAtMs||row.leaseUntilMs>state.deadlineAtMs||
     row.leaseUntilMs-row.issuedAtMs>120000||
     // Reserved observation slots have no trusted writer in A4b2. Fail
     // closed rather than treating a raw row's 'known' fields as authority.
     row.unknownObservedAtMs!==null||row.knownObservedAtMs!==null||row.receiptOwnerId!==null||
     row.receiptObjectId!==null||row.conflictObservedAtMs!==null)return false;
  return kind==='ALLOCATE'?
    row.nonce===video.allocationNonce&&row.expectedVideoOwnerId===null&&row.expectedVideoId===null&&row.expectedAllocationNonce===null:
    row.nonce!==video.allocationNonce&&row.expectedVideoOwnerId===video.ownerId&&row.expectedVideoId===video.videoId&&
      row.expectedAllocationNonce===video.allocationNonce;
}
// Scope and predecessor facts are immutable in the app writer, NOT backed
// by an update-preventing DB trigger. Check exact ordered prefix, never
// reconstruct missing old intent from a head's current lease/video receipt.
function validIntentPrefix(rows:readonly IntentRow[],kind:MutationKind,state:VkVideoStage):boolean {
  const count=mutationKinds.indexOf(kind);
  if(rows.length!==count)return false;
  if(count===0)return true;
  if(!predecessorIntentMatches(rows[0],'ALLOCATE',state))return false;
  return count===1||(predecessorIntentMatches(rows[1],'UPLOAD',state)&&
    rows[1].issuedAtMs>=rows[0].issuedAtMs&&rows[1].issuedAtMs<state.deadlineAtMs);
}

export type VkVideoStageProjection=Readonly<{previous:VkVideoStage|null;next:VkVideoStage}>;
export async function persistVkVideoStageProjection(tx:AuthTransaction,snapshot:LockedVkVideoStage,
  projection:VkVideoStageProjection):Promise<StoreStageResult> {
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
      },true,true);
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
    const previousIntent=mutationIntent(snapshot.current), newIntent=mutationIntent(next);
    if(previousIntent||newIntent){
      // Original stage row lock serializes the bounded prefix. Lock these
      // rows last, ordered by kind. Never select another owner's nonce.
      const rows=await tx.select().from(vkVideoMutationIntents)
        .where(eq(vkVideoMutationIntents.publicationId,encoded.publicationId))
        .orderBy(asc(vkVideoMutationIntents.kind)).for('update');
      if(previousIntent){
        // Even a valid expired STOP/EXPIRE may clear the scalar lease only
        // if its ORIGINAL journal identity is still here. No expiry gate on
        // this preservation path and no backfill of historical rows.
        const last=rows.at(-1);
        if(newIntent||!last||!sameIntent(last,previousIntent)||
           !validIntentPrefix(rows.slice(0,-1),previousIntent.kind,snapshot.current))return hold('INTENT_MISMATCH');
      }
      if(newIntent){
        if(snapshot.current.phase!==mutationPredecessor[newIntent.kind]||snapshot.current.lease!==null||
           !validIntentPrefix(rows,newIntent.kind,snapshot.current)||
           rows.some(row=>row.nonce===newIntent.nonce))return hold('INTENT_MISMATCH');
        // Same transaction can edit its own locks. Re-read exact current
        // graph and scalar row without new locks, and enforce unexpired
        // issuance using a fresh database clock, not the snapshot clock.
        const rechecked=await lockStageGraph(tx,{
          publicationId:before.publicationId,userId:before.userId,postId:before.postId,
          targetId:before.targetId,accountId:before.accountId,attempt:before.claimedAttempt,
        },false,true);
        const row=rechecked.kind==='LOCKED'&&rechecked.snapshot.current?
          encodeVkVideoStage(rechecked.snapshot.current):null;
        if(!row||!sameRow(row,before)||rechecked.kind!=='LOCKED'||
           !sameScope(rechecked.snapshot.scope,snapshot.scope)||
           rechecked.snapshot.nowMs<snapshot.nowMs||rechecked.snapshot.nowMs>=newIntent.leaseUntilMs)return hold('STALE_FENCE');
      }
    }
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
    if(updated.length===0)return hold('STALE_FENCE');
    if(updated.length!==1||updated[0].id!==encoded.publicationId)throw new VkVideoStageStorageUnavailable();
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

// Pure planning model only. Nothing here opens a connection, performs a
// provider request, persists a row or relaxes existing VK publication admission.
// A future trusted server adapter must run the same owner/account/content and
// publication-attempt checks under ordered locks; COMMIT the exact CAS proposal
// before dispatching its effect once. After a KNOWN successful CAS and just
// before handing off any effect, recheck current flags, exact publication claim,
// lease/expiry, owner/account/media/content/binding and trusted current A1
// admission. An A1 HOLD or changed authorization MUST NOT yield an effect;
// stop/quarantine that committed intent, never restart an in-flight mutation.
// A failed/unknown commit or reloaded *_IN_FLIGHT row MUST NOT create a dispatch
// intent. This module is not a capability issuer, actual lease/CAS implementation
// or proven provider parser.

import { createHash } from 'node:crypto';

export const VK_VIDEO_STAGE_POLICY = Object.freeze({
  maxMediaBytes: 20 * 1024 * 1024,
  maxStageMs: 10 * 60_000,
  mutationLeaseMs: 120_000,
  readLeaseMs: 15_000,
  initialReadDelayMs: 10_000,
  pollDelayMs: 30_000,
  maxReads: 20,
}); // Local conservative policy for later fixture calibration, not VK API limits.

export type VkVideoScope = Readonly<{
  publicationId: string; userId: string; postId: string; targetId: string; accountId: string;
  groupId: number; bindingRevision: number; connectionGeneration: number; attempt: number;
  mediaId: string; mediaSha256: string; mediaBytes: number; contentFingerprint: string;
}>;
const scopeKeys = [
  'publicationId','userId','postId','targetId','accountId','groupId','bindingRevision',
  'connectionGeneration','attempt','mediaId','mediaSha256','mediaBytes','contentFingerprint',
] as const satisfies readonly (keyof VkVideoScope)[];

// A trusted consent source selects the exact locked base graph/title. Preserve
// ordinary private scope bytes; visible scope instead commits the distinct
// consent digest into the existing immutable contentFingerprint/J33 journal.
export type VkVideoVisibilityConsent=Readonly<{kind:'OWNER_AUTHORIZED_VIDEO_VISIBLE';scope:VkVideoScope;videoTitleSha256:string;evidenceSha256:string;wallContractEvidenceSha256?:string}>;
export type VkVideoVisibilityBinding=VkVideoVisibilityConsent&Readonly<{baseContentFingerprint:string}>;
export type VkVideoAuthorization = Readonly<{
  scope: VkVideoScope; checkedAtMs: number; publicationStatus: 'PUBLISHING';
  publicationMode: 'live'; featureEnabled: true; appVideoApproved: true;
  videoGrantVerified: true; communityControlVerified: true; connectionVerified: true;
  manualAccessAllowed: true; billingAccessAllowed: true; mediaVerified: true;
}>;
// These must be trusted, freshly verified internal snapshot facts (not data
// supplied by a client or a reusable grant). A1/B real admission remains HOLD.
const positiveAuthority = [
  'featureEnabled','appVideoApproved','videoGrantVerified','communityControlVerified',
  'connectionVerified','manualAccessAllowed','billingAccessAllowed','mediaVerified',
] as const;
const phases = [
  'PRECHECK','ALLOCATING','ALLOCATED','UPLOAD_IN_FLIGHT','PROCESSING',
  'PROCESSING_READ_IN_FLIGHT','UPLOAD_UNCERTAIN','UPLOAD_UNCERTAIN_READ_IN_FLIGHT',
  'VIDEO_READY','WALL_IN_FLIGHT','WALL_READBACK','WALL_READBACK_IN_FLIGHT',
  'PUBLISHED','CANCELLED','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY',
] as const;
export type VkVideoPhase = typeof phases[number];
type LeaseKind = 'ALLOCATE' | 'UPLOAD' | 'READ_VIDEO' | 'WALL_POST' | 'READ_WALL';
type Lease = Readonly<{ id: string; kind: LeaseKind; untilMs: number }>;
type VideoReceipt = Readonly<{ ownerId: number; videoId: number; allocationNonce: string }>;
type WallReceipt = Readonly<{ ownerId: number; postId: number }>;
const stopReasons = ['CANCEL_REQUESTED','AUTHORIZATION_CHANGED','FEATURE_DISABLED','UPLOAD_PROOF_LOST'] as const;
type StopReason = typeof stopReasons[number];
const reasons = [
  ...stopReasons,'ALLOCATION_UNCERTAIN','UPLOAD_UNCERTAIN','WALL_UNCERTAIN',
  'ALLOCATION_UPLOAD_PROOF_MISSING','VIDEO_READ_UNVERIFIED','WALL_READ_UNVERIFIED',
  'DEADLINE_EXPIRED','READ_BUDGET_EXHAUSTED',
] as const;
type StageReason = typeof reasons[number];
export type VkVideoStage = Readonly<{
  scope: VkVideoScope; phase: VkVideoPhase; revision: number;
  createdAtMs: number; updatedAtMs: number; deadlineAtMs: number;
  lease: Lease | null; nextReadAt: number | null; readAttempts: number;
  video: VideoReceipt | null; wall: WallReceipt | null;
  uploadConfirmed: boolean; readyObserved: boolean; confirmedAtMs: number | null;
  reason: StageReason | null;
}>;
export type VkVideoStageFence = Readonly<{
  scope: VkVideoScope; phase: VkVideoPhase; revision: number; leaseId: string | null;
}>;
type BeginKind = 'BEGIN_ALLOCATION' | 'BEGIN_UPLOAD' | 'BEGIN_VIDEO_READ' | 'BEGIN_WALL' | 'BEGIN_WALL_READ';
type ResultKind = 'ALLOCATION_RESULT' | 'UPLOAD_RESULT' | 'VIDEO_READ_RESULT' | 'WALL_RESULT' | 'WALL_READ_RESULT';
export type VkVideoStageCommand =
  | { kind: BeginKind; leaseId: unknown; authorization: unknown; uploadProof?: unknown; visibilityAuthorization?:unknown }
  | { kind: ResultKind; leaseId: unknown; evidence: unknown; authorization?: unknown; visibilityAuthorization?:unknown }
  | { kind: 'STOP'; reason: StopReason }
  | { kind: 'EXPIRE' };

type EffectFields =
  | { kind: 'ALLOCATE'; groupId: number; wallpost: 0; autoPublish: 0|1 }
  | { kind: 'UPLOAD'; ownerId: number; videoId: number; allocationNonce: string }
  | { kind: 'READ_VIDEO'; ownerId: number; videoId: number }
  | { kind: 'WALL_POST'; ownerId: number; fromGroup: 1; attachment: string }
  | { kind: 'READ_WALL'; ownerId: number; postId: number };
export type VkVideoEffectAfterCommit = Readonly<EffectFields & { fence: VkVideoStageFence; untilMs: number }>;
type Denial = 'INVALID_STATE' | 'STALE_CAS' | 'INVALID_CLOCK' | 'TERMINAL' | 'NOT_DUE'
  | 'INVALID_TRANSITION' | 'AUTHORIZATION_REQUIRED' | 'INVALID_LEASE' | 'EXPIRED' | 'UPLOAD_PROOF_REQUIRED';
export type VkVideoStageDecision =
  | Readonly<{ kind: 'DENIED'; code: Denial }>
  | Readonly<{
    kind: 'APPLY'; expected: VkVideoStageFence; next: VkVideoStage;
    // This is a proposed intent for the SINGLE known successful DB CAS owner.
    // It is never a transport command permitted before persistence. A second
    // proposal from the same old row may exist, but only one CAS can win.
    effectAfterCommit: VkVideoEffectAfterCommit | null;
  }>;

const hex64 = /^[0-9a-f]{64}$/;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const opaqueId = /^[A-Za-z0-9._:-]{1,128}$/;
const stateKeys = ['scope','phase','revision','createdAtMs','updatedAtMs','deadlineAtMs',
  'lease','nextReadAt','readAttempts','video','wall','uploadConfirmed','readyObserved','confirmedAtMs','reason'] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function safeInt(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}
function matching(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}
function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}
function validScope(value: unknown): value is VkVideoScope {
  const s = asRecord(value);
  return !!s && exactKeys(s,scopeKeys) &&
    ['publicationId','userId','postId','targetId','accountId','mediaId'].every(k => matching(s[k],opaqueId)) &&
    safeInt(s.groupId,1) && safeInt(s.bindingRevision) && safeInt(s.connectionGeneration) && safeInt(s.attempt,1) &&
    matching(s.mediaSha256,hex64) && matching(s.contentFingerprint,hex64) &&
    safeInt(s.mediaBytes,1) && s.mediaBytes <= VK_VIDEO_STAGE_POLICY.maxMediaBytes;
}
function sameScope(a: VkVideoScope, b: unknown): boolean {
  return validScope(b) && scopeKeys.every(k => a[k] === b[k]);
}
function visibilityFingerprint(base:string,title:string,evidence:string,wallContract?:string):string {
  return createHash('sha256').update(JSON.stringify(wallContract===undefined?['lentaro-vk-visible-scope-v1',base,title,evidence]:
    ['lentaro-vk-visible-wall-scope-v1',base,title,evidence,wallContract])).digest('hex');
}
function visibilityRecord(raw:unknown,keys:readonly string[]) {
  return snapshotFormattingRecord(raw,keys)??snapshotFormattingRecord(raw,[...keys,'wallContractEvidenceSha256']);
}
export function bindVkVideoVisibilityScope(base:VkVideoScope,videoTitleSha256:string,consent:unknown):VkVideoVisibilityBinding|null {
  try{
    const c=visibilityRecord(consent,['kind','scope','videoTitleSha256','evidenceSha256']);
    const selected=c?snapshotFormattingRecord(c.scope,scopeKeys):null;
    if(!validScope(base)||!matching(videoTitleSha256,hex64)||!c||!selected||
       c.kind!=='OWNER_AUTHORIZED_VIDEO_VISIBLE'||!sameScope(base,selected)||c.videoTitleSha256!==videoTitleSha256||!matching(c.evidenceSha256,hex64)||
       (Object.hasOwn(c,'wallContractEvidenceSha256')&&!matching(c.wallContractEvidenceSha256,hex64)))return null;
    const wall=matching(c.wallContractEvidenceSha256,hex64)?c.wallContractEvidenceSha256:undefined;
    const scope=Object.freeze({...base,contentFingerprint:visibilityFingerprint(base.contentFingerprint,videoTitleSha256,c.evidenceSha256,wall)});
    return Object.freeze({kind:'OWNER_AUTHORIZED_VIDEO_VISIBLE',scope,baseContentFingerprint:base.contentFingerprint,videoTitleSha256,evidenceSha256:c.evidenceSha256,...(wall?{wallContractEvidenceSha256:wall}:{})});
  }catch{return null;}
}
function validVisibilityBinding(scope:VkVideoScope,proof:unknown):proof is VkVideoVisibilityBinding {
  try{
    const p=visibilityRecord(proof,['kind','scope','baseContentFingerprint','videoTitleSha256','evidenceSha256']);
    const selected=p?snapshotFormattingRecord(p.scope,scopeKeys):null;
    return !!p&&!!selected&&p.kind==='OWNER_AUTHORIZED_VIDEO_VISIBLE'&&
      sameScope(scope,selected)&&matching(p.baseContentFingerprint,hex64)&&matching(p.videoTitleSha256,hex64)&&matching(p.evidenceSha256,hex64)&&
      (!Object.hasOwn(p,'wallContractEvidenceSha256')||matching(p.wallContractEvidenceSha256,hex64))&&
      scope.contentFingerprint===visibilityFingerprint(p.baseContentFingerprint,p.videoTitleSha256,p.evidenceSha256,matching(p.wallContractEvidenceSha256,hex64)?p.wallContractEvidenceSha256:undefined);
  }catch{return false;}
}
// A positive attachment observation is narrower than public playback. The
// exact reviewed provider contract is committed to this visible scope, and
// must remain current. A metadata shape without this proof cannot progress.
function attachmentContract(scope:VkVideoScope,proof:unknown,e:Record<string,unknown>):boolean {
  return validVisibilityBinding(scope,proof)&&matching(proof.wallContractEvidenceSha256,hex64)&&
    e.contractEvidenceSha256===proof.wallContractEvidenceSha256&&matching(e.readinessEvidenceSha256,hex64)&&e.playbackVerified===false;
}
function authorized(scope: VkVideoScope, snapshot: unknown, now: number): boolean {
  const a = asRecord(snapshot);
  return !!a && a.checkedAtMs === now && a.publicationStatus === 'PUBLISHING' &&
    a.publicationMode === 'live' && sameScope(scope,a.scope) &&
    positiveAuthority.every(k => a[k] === true);
}
function leaseKind(phase: VkVideoPhase): LeaseKind | null {
  switch(phase) {
    case 'ALLOCATING': return 'ALLOCATE';
    case 'UPLOAD_IN_FLIGHT': return 'UPLOAD';
    case 'PROCESSING_READ_IN_FLIGHT':
    case 'UPLOAD_UNCERTAIN_READ_IN_FLIGHT': return 'READ_VIDEO';
    case 'WALL_IN_FLIGHT': return 'WALL_POST';
    case 'WALL_READBACK_IN_FLIGHT': return 'READ_WALL';
    default: return null;
  }
}
function terminal(phase: VkVideoPhase): boolean {
  return phase === 'PUBLISHED' || phase === 'CANCELLED' || phase === 'REVIEW_REQUIRED' || phase === 'AMBIGUOUS_DELIVERY';
}
function pendingRead(phase: VkVideoPhase): boolean {
  return phase === 'PROCESSING' || phase === 'UPLOAD_UNCERTAIN' || phase === 'WALL_READBACK';
}
function sameVideo(video: VideoReceipt, value: Record<string, unknown>): boolean {
  return value.ownerId === video.ownerId && value.videoId === video.videoId;
}
function validVideo(value: unknown, scope: VkVideoScope): value is VideoReceipt {
  const v=asRecord(value);
  return !!v && exactKeys(v,['ownerId','videoId','allocationNonce']) &&
    v.ownerId === -scope.groupId && safeInt(v.videoId,1) && matching(v.allocationNonce,uuidV4);
}
function validWall(value: unknown, scope: VkVideoScope): value is WallReceipt {
  const w=asRecord(value);
  return !!w && exactKeys(w,['ownerId','postId']) && w.ownerId === -scope.groupId && safeInt(w.postId,1);
}
function validState(value: unknown): value is VkVideoStage {
  const s=asRecord(value);
  if(!s || !exactKeys(s,stateKeys) || !validScope(s.scope) || !includes(phases,s.phase) ||
      !safeInt(s.revision) || s.revision >= Number.MAX_SAFE_INTEGER ||
      !safeInt(s.createdAtMs) || !safeInt(s.updatedAtMs) || !safeInt(s.deadlineAtMs) ||
      s.deadlineAtMs !== s.createdAtMs + VK_VIDEO_STAGE_POLICY.maxStageMs || s.updatedAtMs < s.createdAtMs ||
      !safeInt(s.readAttempts) || s.readAttempts > VK_VIDEO_STAGE_POLICY.maxReads ||
      typeof s.uploadConfirmed !== 'boolean' || typeof s.readyObserved !== 'boolean') return false;
  const phase=s.phase, kind=leaseKind(phase), scope=s.scope;
  const lease=asRecord(s.lease);
  if(kind) {
    if(!lease || !exactKeys(lease,['id','kind','untilMs']) || lease.kind !== kind || !matching(lease.id,uuidV4) ||
       !safeInt(lease.untilMs) || lease.untilMs <= s.updatedAtMs || lease.untilMs > s.deadlineAtMs ||
       lease.untilMs - s.updatedAtMs > (kind==='READ_VIDEO'||kind==='READ_WALL'?VK_VIDEO_STAGE_POLICY.readLeaseMs:VK_VIDEO_STAGE_POLICY.mutationLeaseMs)) return false;
  } else if(s.lease !== null) return false;
  if(pendingRead(phase)) {
    if(!safeInt(s.nextReadAt) || s.nextReadAt < s.updatedAtMs || s.nextReadAt >= s.deadlineAtMs ||
       s.readAttempts >= VK_VIDEO_STAGE_POLICY.maxReads) return false;
  } else if(s.nextReadAt !== null) return false;
  if(s.video !== null && !validVideo(s.video,scope)) return false;
  if(s.wall !== null && !validWall(s.wall,scope)) return false;
  if((s.uploadConfirmed || s.readyObserved) && s.video === null) return false;
  if(s.wall !== null && (!s.uploadConfirmed || !s.readyObserved)) return false;
  if(phase === 'PUBLISHED') {
    return s.revision===6+2*s.readAttempts && s.readAttempts>=2 && s.wall !== null && safeInt(s.confirmedAtMs) && s.confirmedAtMs === s.updatedAtMs &&
      s.confirmedAtMs < s.deadlineAtMs && s.reason === null;
  }
  if(s.confirmedAtMs !== null) return false;
  if(terminal(phase)) {
    if(s.revision<1 || !includes(reasons,s.reason)) return false;
    return phase !== 'CANCELLED' || (s.revision===1 && s.readAttempts===0 && s.video === null && s.wall === null && s.reason === 'CANCEL_REQUESTED');
  }
  if(s.updatedAtMs >= s.deadlineAtMs) return false;
  const uncertain=phase==='UPLOAD_UNCERTAIN'||phase==='UPLOAD_UNCERTAIN_READ_IN_FLIGHT';
  if(s.reason !== (uncertain?'UPLOAD_UNCERTAIN':null)) return false;
  if(phase==='PRECHECK'||phase==='ALLOCATING')
    return s.revision===(phase==='PRECHECK'?0:1) && (phase!=='PRECHECK'||s.updatedAtMs===s.createdAtMs) &&
      s.video===null && s.wall===null && !s.uploadConfirmed && !s.readyObserved && s.readAttempts===0;
  if(s.video===null) return false;
  if(phase==='ALLOCATED'||phase==='UPLOAD_IN_FLIGHT')
    return s.revision===(phase==='ALLOCATED'?2:3) && s.readAttempts===0 &&
      s.wall===null && !s.uploadConfirmed && !s.readyObserved;
  // Upload resolution is revision 4 with zero reads. Every read claim increments
  // revision and readAttempts; its result or expiry increments only revision.
  // Wall begin + wall receipt add two revisions. A mere minimum would accept
  // an unreachable persisted snapshot with a forged matching fence and proof.
  const readPairs=2*s.readAttempts;
  if(uncertain)
    return s.revision===(phase==='UPLOAD_UNCERTAIN'?4:3)+readPairs &&
      (phase!=='UPLOAD_UNCERTAIN_READ_IN_FLIGHT'||s.readAttempts>=1) &&
      s.wall===null && !s.uploadConfirmed && !s.readyObserved;
  if(phase==='PROCESSING'||phase==='PROCESSING_READ_IN_FLIGHT')
    return s.revision===(phase==='PROCESSING'?4:3)+readPairs &&
      (phase!=='PROCESSING_READ_IN_FLIGHT'||s.readAttempts>=1) &&
      s.wall===null && s.uploadConfirmed && !s.readyObserved;
  if(phase==='VIDEO_READY'||phase==='WALL_IN_FLIGHT')
    return s.revision===(phase==='VIDEO_READY'?4:5)+readPairs &&
      s.readAttempts>=1 && s.readAttempts<VK_VIDEO_STAGE_POLICY.maxReads &&
      s.wall===null && s.uploadConfirmed && s.readyObserved;
  return (phase==='WALL_READBACK'||phase==='WALL_READBACK_IN_FLIGHT') && s.wall!==null &&
    s.revision===(phase==='WALL_READBACK'?6:5)+readPairs && s.readAttempts>=(phase==='WALL_READBACK'?1:2);
}
function frozenScope(scope: VkVideoScope): VkVideoScope {
  return Object.freeze({...scope});
}
function freezeStage(state: VkVideoStage): VkVideoStage {
  return Object.freeze({
    ...state, scope:frozenScope(state.scope),
    lease:state.lease===null?null:Object.freeze({...state.lease}),
    video:state.video===null?null:Object.freeze({...state.video}),
    wall:state.wall===null?null:Object.freeze({...state.wall}),
  });
}
function initialStage(scope:VkVideoScope,nowMs:number):VkVideoStage {
  return freezeStage({
    scope,phase:'PRECHECK',revision:0,createdAtMs:nowMs,updatedAtMs:nowMs,
    deadlineAtMs:nowMs+VK_VIDEO_STAGE_POLICY.maxStageMs,lease:null,nextReadAt:null,readAttempts:0,
    video:null,wall:null,uploadConfirmed:false,readyObserved:false,confirmedAtMs:null,reason:null,
  });
}
// Compatibility for the existing disposable model fixtures. Not the fresh
// product claim path: those fixtures model a PUBLISHING snapshot explicitly.
export function createVkVideoStage(scope: VkVideoScope, authorization: unknown, nowMs: number): VkVideoStage | null {
  if(!validScope(scope)||!safeInt(nowMs)||!safeInt(nowMs+VK_VIDEO_STAGE_POLICY.maxStageMs)||!authorized(scope,authorization,nowMs))return null;
  return initialStage(scope,nowMs);
}
// Real initial claim models the actual locked SCHEDULED/QUEUED attempt zero,
// and proposes PRECHECK at next attempt=1. It grants NO send permission.
// Storage must atomically CAS that same observed row and insert the stage.
export type VkVideoFreshAuthorization = Readonly<Omit<VkVideoAuthorization,'publicationStatus'> & {
  publicationStatus:'SCHEDULED'|'QUEUED'; priorAttempt:0;
}>;
export function createFreshVkVideoStage(scope:VkVideoScope,authorization:unknown,nowMs:number):VkVideoStage|null {
  if(!validScope(scope)||scope.attempt!==1||!safeInt(nowMs)||!safeInt(nowMs+VK_VIDEO_STAGE_POLICY.maxStageMs))return null;
  const a=asRecord(authorization);
  if(!a||a.checkedAtMs!==nowMs||!sameScope(scope,a.scope)||a.priorAttempt!==0||
    (a.publicationStatus!=='SCHEDULED'&&a.publicationStatus!=='QUEUED')||a.publicationMode!=='live'||
    !positiveAuthority.every(k=>a[k]===true))return null;
  return initialStage(scope,nowMs);
}
export function vkVideoStageFence(state: VkVideoStage): VkVideoStageFence {
  return Object.freeze({scope:frozenScope(state.scope),phase:state.phase,revision:state.revision,leaseId:state.lease?.id??null});
}
function matchesFence(state: VkVideoStage, expected: unknown): boolean {
  const e=asRecord(expected);
  return !!e && exactKeys(e,['scope','phase','revision','leaseId']) && sameScope(state.scope,e.scope) &&
    e.phase===state.phase && e.revision===state.revision && e.leaseId===(state.lease?.id??null);
}
function deny(code: Denial): VkVideoStageDecision { return {kind:'DENIED',code}; }
type Patch = Partial<Pick<VkVideoStage,'phase'|'lease'|'nextReadAt'|'readAttempts'|'video'|'wall'|
  'uploadConfirmed'|'readyObserved'|'confirmedAtMs'|'reason'>>;
function apply(state: VkVideoStage, now: number, patch: Patch, effect?: EffectFields): VkVideoStageDecision {
  const next=freezeStage({...state,...patch,revision:state.revision+1,updatedAtMs:now});
  if(!validState(next) || (effect && !next.lease))return deny('INVALID_TRANSITION');
  return {
    kind:'APPLY',expected:vkVideoStageFence(state),next,
    effectAfterCommit:effect && next.lease?Object.freeze({...effect,fence:vkVideoStageFence(next),untilMs:next.lease.untilMs}):null,
  };
}
function stop(state: VkVideoStage, now: number, phase:'CANCELLED'|'REVIEW_REQUIRED'|'AMBIGUOUS_DELIVERY',
  reason: StageReason, patch: Patch = {}): VkVideoStageDecision {
  return apply(state,now,{...patch,phase,reason,lease:null,nextReadAt:null});
}
function scheduleRead(state: VkVideoStage, now: number, phase:'PROCESSING'|'UPLOAD_UNCERTAIN'|'WALL_READBACK',
  delay: number, patch: Patch = {}): VkVideoStageDecision {
  const nextAt=now+delay;
  if(state.readAttempts>=VK_VIDEO_STAGE_POLICY.maxReads)
    return stop(state,now,'REVIEW_REQUIRED','READ_BUDGET_EXHAUSTED',patch);
  if(nextAt>=state.deadlineAtMs)
    return stop(state,now,'REVIEW_REQUIRED','DEADLINE_EXPIRED',patch);
  return apply(state,now,{...patch,phase,lease:null,nextReadAt:nextAt,reason:phase==='UPLOAD_UNCERTAIN'?'UPLOAD_UNCERTAIN':null});
}
// URL and bearer never enter state or this model. The adapter will separately
// validate approved host/effective connection/TTL after official B proof.
// An absent, expired, wrong-allocation or lost in-memory proof cannot upload.
type InMemoryUploadProof = Readonly<{
  kind:'VERIFIED_IN_MEMORY'; allocationNonce:string; ownerId:number; videoId:number; expiresAtMs:number;
}>;
function validUploadProof(video: VideoReceipt, value: unknown, now: number): value is InMemoryUploadProof {
  const p=asRecord(value);
  return !!p && exactKeys(p,['kind','allocationNonce','ownerId','videoId','expiresAtMs']) &&
    p.kind==='VERIFIED_IN_MEMORY' && p.allocationNonce===video.allocationNonce &&
    sameVideo(video,p) && safeInt(p.expiresAtMs) && p.expiresAtMs>now;
}

function begin(state: VkVideoStage, now: number, command: Extract<VkVideoStageCommand,{kind:BeginKind}>): VkVideoStageDecision {
  if(!authorized(state.scope,command.authorization,now))return deny('AUTHORIZATION_REQUIRED');
  if(now>=state.deadlineAtMs)return deny('EXPIRED');
  if(state.lease || !matching(command.leaseId,uuidV4))return deny('INVALID_LEASE');
  const id=command.leaseId;
  const visibility=command.visibilityAuthorization;
  if(visibility!==undefined&&(command.kind!=='BEGIN_ALLOCATION'||!validVisibilityBinding(state.scope,visibility)))return deny('AUTHORIZATION_REQUIRED');
  let phase:VkVideoPhase, effect:EffectFields, proofUntil=state.deadlineAtMs;
  switch(command.kind){
    case 'BEGIN_ALLOCATION':
      if(state.phase!=='PRECHECK')return deny('INVALID_TRANSITION');
      phase='ALLOCATING';effect={kind:'ALLOCATE',groupId:state.scope.groupId,wallpost:0,autoPublish:visibility===undefined?0:1};break;
    case 'BEGIN_UPLOAD':
      if(state.phase!=='ALLOCATED'||!state.video)return deny('INVALID_TRANSITION');
      if(!validUploadProof(state.video,command.uploadProof,now))return deny('UPLOAD_PROOF_REQUIRED');
      proofUntil=command.uploadProof.expiresAtMs;
      phase='UPLOAD_IN_FLIGHT';effect={kind:'UPLOAD',ownerId:state.video.ownerId,videoId:state.video.videoId,allocationNonce:state.video.allocationNonce};break;
    case 'BEGIN_VIDEO_READ':
      if((state.phase!=='PROCESSING'&&state.phase!=='UPLOAD_UNCERTAIN')||!state.video)return deny('INVALID_TRANSITION');
      phase=state.phase==='PROCESSING'?'PROCESSING_READ_IN_FLIGHT':'UPLOAD_UNCERTAIN_READ_IN_FLIGHT';
      effect={kind:'READ_VIDEO',ownerId:state.video.ownerId,videoId:state.video.videoId};break;
    case 'BEGIN_WALL':
      if(state.phase!=='VIDEO_READY'||!state.video)return deny('INVALID_TRANSITION');
      // Reserve a bounded readback opportunity instead of initiating an
      // unconfirmable new wall mutation at the very end of the deadline.
      if(state.readAttempts>=VK_VIDEO_STAGE_POLICY.maxReads||state.deadlineAtMs-now<=VK_VIDEO_STAGE_POLICY.readLeaseMs)return deny('EXPIRED');
      phase='WALL_IN_FLIGHT';effect={kind:'WALL_POST',ownerId:-state.scope.groupId,fromGroup:1,
        attachment:'video'+state.video.ownerId+'_'+state.video.videoId};break;
    case 'BEGIN_WALL_READ':
      if(state.phase!=='WALL_READBACK'||!state.wall)return deny('INVALID_TRANSITION');
      phase='WALL_READBACK_IN_FLIGHT';effect={kind:'READ_WALL',ownerId:state.wall.ownerId,postId:state.wall.postId};break;
    default:return deny('INVALID_TRANSITION');
  }
  const reading=effect.kind==='READ_VIDEO'||effect.kind==='READ_WALL';
  if(reading && (state.nextReadAt===null||now<state.nextReadAt||state.readAttempts>=VK_VIDEO_STAGE_POLICY.maxReads))return deny('NOT_DUE');
  const end=state.deadlineAtMs-(effect.kind==='WALL_POST'?VK_VIDEO_STAGE_POLICY.readLeaseMs:0);
  const untilMs=Math.min(end,proofUntil,now+(reading?VK_VIDEO_STAGE_POLICY.readLeaseMs:VK_VIDEO_STAGE_POLICY.mutationLeaseMs));
  if(untilMs<=now)return deny('EXPIRED');
  return apply(state,now,{phase,nextReadAt:null,lease:{id,kind:effect.kind,untilMs},readAttempts:state.readAttempts+(reading?1:0)},effect);
}

function finish(state: VkVideoStage, now: number, command: Extract<VkVideoStageCommand,{kind:ResultKind}>): VkVideoStageDecision {
  const lease=state.lease;
  if(!lease || command.leaseId!==lease.id)return deny('INVALID_LEASE');
  if(now>=lease.untilMs||now>=state.deadlineAtMs)return deny('EXPIRED');
  const e=asRecord(command.evidence), video=state.video, wall=state.wall;
  switch(command.kind) {
    case 'ALLOCATION_RESULT': {
      if(state.phase!=='ALLOCATING')return deny('INVALID_TRANSITION');
      if(!e||e.kind!=='CONFIRMED'||e.ownerId!==-state.scope.groupId||!safeInt(e.videoId,1))
        return stop(state,now,'AMBIGUOUS_DELIVERY','ALLOCATION_UNCERTAIN');
      const receipt:VideoReceipt={ownerId:-state.scope.groupId,videoId:e.videoId,allocationNonce:lease.id};
      if(!validUploadProof(receipt,e.uploadProof,now))
        return stop(state,now,'REVIEW_REQUIRED','ALLOCATION_UPLOAD_PROOF_MISSING',{video:receipt});
      return apply(state,now,{phase:'ALLOCATED',video:receipt,lease:null});
    }
    case 'UPLOAD_RESULT':
      if(state.phase!=='UPLOAD_IN_FLIGHT'||!video)return deny('INVALID_TRANSITION');
      if(!e||e.kind!=='CONFIRMED'||!sameVideo(video,e)||e.uploadAccepted!==true)
        return scheduleRead(state,now,'UPLOAD_UNCERTAIN',VK_VIDEO_STAGE_POLICY.initialReadDelayMs);
      return scheduleRead(state,now,'PROCESSING',VK_VIDEO_STAGE_POLICY.initialReadDelayMs,{uploadConfirmed:true});
    case 'VIDEO_READ_RESULT': {
      if((state.phase!=='PROCESSING_READ_IN_FLIGHT'&&state.phase!=='UPLOAD_UNCERTAIN_READ_IN_FLIGHT')||!video)return deny('INVALID_TRANSITION');
      if(!authorized(state.scope,command.authorization,now))return deny('AUTHORIZATION_REQUIRED');
      const uncertain=state.phase==='UPLOAD_UNCERTAIN_READ_IN_FLIGHT';
      if(!e||!sameVideo(video,e))return stop(state,now,'REVIEW_REQUIRED','VIDEO_READ_UNVERIFIED');
      if(e.kind==='PROCESSING')return scheduleRead(state,now,uncertain?'UPLOAD_UNCERTAIN':'PROCESSING',VK_VIDEO_STAGE_POLICY.pollDelayMs);
      // A positive exact-ID playback or scoped attachment observation is supplied ONLY by a
      // separately approved response parser; absence of processing alone is not proof.
      const attachmentReady=e.kind==='ATTACHMENT_READY'&&e.providerAttachmentReady===true&&e.visibilityConfirmed===true&&attachmentContract(state.scope,command.visibilityAuthorization,e);
      if(!attachmentReady&&(e.kind!=='READY'||e.playbackVerified!==true))return stop(state,now,'REVIEW_REQUIRED','VIDEO_READ_UNVERIFIED');
      // Unknown upload may be inspected but cannot automatically become wall
      // work: positive playback alone does not establish exact upload outcome.
      if(uncertain)return stop(state,now,'REVIEW_REQUIRED','UPLOAD_UNCERTAIN',{readyObserved:true});
      if(state.readAttempts>=VK_VIDEO_STAGE_POLICY.maxReads)return stop(state,now,'REVIEW_REQUIRED','READ_BUDGET_EXHAUSTED',{readyObserved:true});
      return apply(state,now,{phase:'VIDEO_READY',lease:null,readyObserved:true});
    }
    case 'WALL_RESULT': {
      if(state.phase!=='WALL_IN_FLIGHT'||!video)return deny('INVALID_TRANSITION');
      if(!e||e.kind!=='CONFIRMED'||e.ownerId!==-state.scope.groupId||!safeInt(e.postId,1))
        return stop(state,now,'AMBIGUOUS_DELIVERY','WALL_UNCERTAIN');
      // The exact wall receipt stays in the stage, not the existing
      // publication's final providerRemoteId/publishedAt until readback.
      return scheduleRead(state,now,'WALL_READBACK',0,{wall:{ownerId:-state.scope.groupId,postId:e.postId}});
    }
    case 'WALL_READ_RESULT':
      if(state.phase!=='WALL_READBACK_IN_FLIGHT'||!video||!wall)return deny('INVALID_TRANSITION');
      if(!authorized(state.scope,command.authorization,now))return deny('AUTHORIZATION_REQUIRED');
      const attachmentConfirmed=!!e&&e.kind==='WALL_ATTACHMENT_CONFIRMED'&&e.captionMatches===true&&attachmentContract(state.scope,command.visibilityAuthorization,e);
      if(!e||(!attachmentConfirmed&&(e.kind!=='VERIFIED'||e.playbackVerified!==true))||e.ownerId!==wall.ownerId||e.postId!==wall.postId||e.fromId!==wall.ownerId||
        e.attachmentOwnerId!==video.ownerId||e.attachmentVideoId!==video.videoId||
        e.exactlyOneExpectedVideo!==true)
        return stop(state,now,'REVIEW_REQUIRED','WALL_READ_UNVERIFIED');
      return apply(state,now,{phase:'PUBLISHED',lease:null,confirmedAtMs:now});
    default:return deny('INVALID_TRANSITION');
  }
}

// Explicit local lifecycle stop: caller must be authorized for the exact
// persisted row. Retain all exact known IDs, never delete external objects,
// never let a new connection generation adopt this attempt.
function stopRequested(state: VkVideoStage, now: number, reason: unknown): VkVideoStageDecision {
  if(!includes(stopReasons,reason)||(reason==='UPLOAD_PROOF_LOST'&&state.phase!=='ALLOCATED'))return deny('INVALID_TRANSITION');
  if(state.phase==='PRECHECK'&&reason==='CANCEL_REQUESTED')return stop(state,now,'CANCELLED',reason);
  const kind=leaseKind(state.phase);
  return stop(state,now,kind==='ALLOCATE'||kind==='UPLOAD'||kind==='WALL_POST'?'AMBIGUOUS_DELIVERY':'REVIEW_REQUIRED',reason);
}
function expire(state: VkVideoStage, now: number): VkVideoStageDecision {
  if(now<state.deadlineAtMs && (!state.lease||now<state.lease.untilMs))return deny('NOT_DUE');
  switch(state.phase) {
    case 'ALLOCATING':return stop(state,now,'AMBIGUOUS_DELIVERY','ALLOCATION_UNCERTAIN');
    case 'UPLOAD_IN_FLIGHT':
      // Known ID permits read-only inspection after a lost upload ACK, never upload again.
      return scheduleRead(state,now,'UPLOAD_UNCERTAIN',VK_VIDEO_STAGE_POLICY.initialReadDelayMs);
    case 'WALL_IN_FLIGHT':return stop(state,now,'AMBIGUOUS_DELIVERY','WALL_UNCERTAIN');
    case 'PROCESSING_READ_IN_FLIGHT':return scheduleRead(state,now,'PROCESSING',VK_VIDEO_STAGE_POLICY.pollDelayMs);
    case 'UPLOAD_UNCERTAIN_READ_IN_FLIGHT':return scheduleRead(state,now,'UPLOAD_UNCERTAIN',VK_VIDEO_STAGE_POLICY.pollDelayMs);
    case 'WALL_READBACK_IN_FLIGHT':return scheduleRead(state,now,'WALL_READBACK',VK_VIDEO_STAGE_POLICY.pollDelayMs);
    default:return stop(state,now,'REVIEW_REQUIRED','DEADLINE_EXPIRED');
  }
}
// Capture untrusted formatting metadata exactly once. Accessors (including
// nested fence/scope accessors) cannot participate or be invoked. A later
// getter/proxy read cannot change which operation was actually checked.
function snapshotFormattingRecord(value:unknown,keys:readonly string[]):Readonly<Record<string,unknown>>|null {
  const record=asRecord(value);
  if(!record)return null;
  const proto=Object.getPrototypeOf(record);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(record);
  if(Reflect.ownKeys(descriptors).length!==keys.length)return null;
  const result:Record<string,unknown>=Object.create(null);
  for(const key of keys){
    if(!Object.hasOwn(descriptors,key))return null;
    const d=descriptors[key];
    if(!d.enumerable||!Object.hasOwn(d,'value'))return null;
    result[key]=d.value;
  }
  return Object.freeze(result);
}

// Formatting validation only. A matching in-flight stage/fence does NOT show
// that this caller owns the known commit, an external grant, or any send right.
// Return only the checked kind, never the original, potentially mutable object.
export function checkedVkVideoEffectKindForFormatting(state:VkVideoStage,effect:unknown,now:number,visibilityAuthorization?:unknown):LeaseKind|null {
  if(!validState(state)||!safeInt(now)||now<state.updatedAtMs||now>=state.deadlineAtMs||!state.lease||now>=state.lease.untilMs)return null;
  if(visibilityAuthorization!==undefined&&!validVisibilityBinding(state.scope,visibilityAuthorization))return null;
  const kind=state.lease.kind;
  const fields:Readonly<Record<LeaseKind,readonly string[]>>={
    ALLOCATE:['groupId','wallpost','autoPublish'],
    UPLOAD:['ownerId','videoId','allocationNonce'],
    READ_VIDEO:['ownerId','videoId'],
    WALL_POST:['ownerId','fromGroup','attachment'],
    READ_WALL:['ownerId','postId'],
  };
  const e=snapshotFormattingRecord(effect,['kind','fence','untilMs',...fields[kind]]);
  if(!e||e.kind!==kind||e.untilMs!==state.lease.untilMs)return null;
  const fence=snapshotFormattingRecord(e.fence,['scope','phase','revision','leaseId']);
  const scope=fence?snapshotFormattingRecord(fence.scope,scopeKeys):null;
  if(!fence||!scope||!matchesFence(state,{...fence,scope}))return null;
  let matches=false;
  switch(kind){
    case 'ALLOCATE':matches=e.groupId===state.scope.groupId&&e.wallpost===0&&e.autoPublish===(visibilityAuthorization===undefined?0:1);break;
    case 'UPLOAD':matches=!!state.video&&sameVideo(state.video,e)&&e.allocationNonce===state.video.allocationNonce;break;
    case 'READ_VIDEO':matches=!!state.video&&sameVideo(state.video,e);break;
    case 'WALL_POST':matches=!!state.video&&e.ownerId===-state.scope.groupId&&e.fromGroup===1&&e.attachment==='video'+state.video.ownerId+'_'+state.video.videoId;break;
    case 'READ_WALL':matches=!!state.wall&&e.ownerId===state.wall.ownerId&&e.postId===state.wall.postId;break;
  }
  return matches?kind:null;
}

export function advanceVkVideoStage(state: VkVideoStage, expected: VkVideoStageFence, nowMs: number,
  command: VkVideoStageCommand): VkVideoStageDecision {
  if(!validState(state))return deny('INVALID_STATE');
  if(!matchesFence(state,expected))return deny('STALE_CAS');
  if(!safeInt(nowMs)||nowMs<state.updatedAtMs)return deny('INVALID_CLOCK');
  if(terminal(state.phase))return deny('TERMINAL');
  if(!asRecord(command))return deny('INVALID_TRANSITION');
  switch(command.kind){
    case 'BEGIN_ALLOCATION':case 'BEGIN_UPLOAD':case 'BEGIN_VIDEO_READ':case 'BEGIN_WALL':case 'BEGIN_WALL_READ':
      return begin(state,nowMs,command);
    case 'ALLOCATION_RESULT':case 'UPLOAD_RESULT':case 'VIDEO_READ_RESULT':case 'WALL_RESULT':case 'WALL_READ_RESULT':
      return finish(state,nowMs,command);
    case 'STOP':return stopRequested(state,nowMs,command.reason);
    case 'EXPIRE':return expire(state,nowMs);
    default:return deny('INVALID_TRANSITION');
  }
}

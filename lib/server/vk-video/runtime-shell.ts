// Product stage scheduling policy. No provider, token, DB or dispatch here.
// Existing synthetic proof is not an integrated product transport. Keep OFF
// even if an operator sets a future environment flag before implementation.
import { VK_VIDEO_STAGE_POLICY, type VkVideoStage } from './stage-machine.ts';
const TRANSPORT_INTEGRATED=false;
export function vkVideoRuntimeAvailable(env:Record<string,string|undefined>=process.env):boolean {
  return TRANSPORT_INTEGRATED&&env.LENTARO_VK_VIDEO_DELIVERY_ENABLED==='true'&&env.LENTARO_PUBLICATION_MODE==='live';
}
export type VkVideoRoute='LEGACY'|'DISABLED'|'UNSUPPORTED'|'STAGE'|'DEFER_TO_WORKER';
export function selectVkVideoRoute(provider:string,media:readonly {mimeType:string;byteSize:number}[],enabled:boolean,transportAvailable:boolean,caller:'worker'|'tick'):VkVideoRoute {
  if(provider!=='VK'||!media.some(asset=>asset.mimeType.startsWith('video/')))return 'LEGACY';
  if(media.length!==1||media[0].mimeType!=='video/mp4'||!Number.isSafeInteger(media[0].byteSize)||
     media[0].byteSize<=0||media[0].byteSize>VK_VIDEO_STAGE_POLICY.maxMediaBytes)return 'UNSUPPORTED';
  if(!enabled||!transportAvailable)return 'DISABLED';
  return caller==='worker'?'STAGE':'DEFER_TO_WORKER';
}
export type VkVideoContinuation =
 | {kind:'WAIT'|'EXPIRE'|'BEGIN_ALLOCATION'|'BEGIN_VIDEO_READ'|'BEGIN_WALL'|'BEGIN_WALL_READ'}
 | {kind:'STOP';reason:'FEATURE_DISABLED'|'UPLOAD_PROOF_LOST'};
const terminal=new Set(['PUBLISHED','CANCELLED','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY']);
// Reloaded stages never recover a URL or issue a second in-flight mutation.
// ALLOCATED has no persisted URL: allow the original process time to finish
// its one-use ticket before quarantine; no restart-generated UPLOAD effect.
export function planVkVideoContinuation(stage:VkVideoStage,now:number,available:boolean):VkVideoContinuation {
  if(!Number.isSafeInteger(now)||now<stage.updatedAtMs||terminal.has(stage.phase))return {kind:'WAIT'};
  if(!available)return {kind:'STOP',reason:'FEATURE_DISABLED'};
  if(now>=stage.deadlineAtMs||stage.lease&&now>=stage.lease.untilMs)return {kind:'EXPIRE'};
  if(stage.lease)return {kind:'WAIT'};
  if(stage.phase==='PRECHECK')return {kind:'BEGIN_ALLOCATION'};
  if(stage.phase==='ALLOCATED')return now-stage.updatedAtMs>=VK_VIDEO_STAGE_POLICY.mutationLeaseMs?
    {kind:'STOP',reason:'UPLOAD_PROOF_LOST'}:{kind:'WAIT'};
  if(stage.phase==='VIDEO_READY')return {kind:'BEGIN_WALL'};
  if(stage.nextReadAt!==null&&now>=stage.nextReadAt){
    if(stage.phase==='PROCESSING'||stage.phase==='UPLOAD_UNCERTAIN')return {kind:'BEGIN_VIDEO_READ'};
    if(stage.phase==='WALL_READBACK')return {kind:'BEGIN_WALL_READ'};
  }
  return {kind:'WAIT'};
}
export type VkVideoTerminalPublication=Readonly<{
 status:'PUBLISHED'|'FAILED'|'CANCELLED'; publishedAt:Date|null;providerRemoteId:string|null;providerUrl:string|null;
 analyticsDestinationId:string|null;nextRetryAt:null;normalizedErrorType:'PERMANENT'|null;providerErrorCode:string|null;
 providerErrorMessage:string|null;updatedAt:Date;
}>;
// Projection is not proof by itself. Use ONLY with the actual persisted,
// model-derived terminal stage in the same graph/CAS transaction. PUBLISHED
// means confirmed wall delivery, not a claim about independent public playback.
export function vkVideoTerminalPublication(stage:VkVideoStage):VkVideoTerminalPublication|null {
  if(!terminal.has(stage.phase)||stage.lease!==null||!Number.isSafeInteger(stage.updatedAtMs)||stage.updatedAtMs<0)return null;
  const base={publishedAt:null,providerRemoteId:null,providerUrl:null,analyticsDestinationId:null,nextRetryAt:null,
    normalizedErrorType:null,providerErrorCode:null,providerErrorMessage:null,updatedAt:new Date(stage.updatedAtMs)} as const;
  if(!Number.isFinite(base.updatedAt.getTime()))return null;
  if(stage.phase==='PUBLISHED'){
    const w=stage.wall,v=stage.video,g=stage.scope.groupId;
    if(!w||!v||w.ownerId!==-g||v.ownerId!==-g||!Number.isSafeInteger(w.postId)||w.postId<=0||
       !Number.isSafeInteger(v.videoId)||v.videoId<=0||!stage.uploadConfirmed||!stage.readyObserved||
       stage.confirmedAtMs!==stage.updatedAtMs||stage.reason!==null)return null;
    const providerRemoteId=`${w.ownerId}_${w.postId}`;
    return {...base,status:'PUBLISHED',publishedAt:new Date(stage.confirmedAtMs),providerRemoteId,
      providerUrl:`https://vk.com/wall${providerRemoteId}`,analyticsDestinationId:String(w.ownerId)};
  }
  if(stage.confirmedAtMs!==null||stage.reason===null)return null;
  if(stage.phase==='CANCELLED')return {...base,status:'CANCELLED'};
  return {...base,status:'FAILED',normalizedErrorType:'PERMANENT',
    providerErrorCode:stage.phase==='AMBIGUOUS_DELIVERY'?'AMBIGUOUS_DELIVERY':'VK_VIDEO_REVIEW_REQUIRED',
    providerErrorMessage:'Результат видео VK требует проверки. Повторно не отправлено.'};
}

// Future trusted product transport is registered in source, not a feature
// flag, client input, synthetic fixture or mutable global injection. Its
// result deliberately has no generic TEMPORARY/retry fields. No provider
// dispatcher is installed by this storage/scheduler slice.
export type VkVideoStartReference=Pick<import('./stage-machine.ts').VkVideoScope,'publicationId'|'userId'|'postId'|'targetId'|'accountId'|'attempt'>;
export type VkVideoStageDispatchResult=Readonly<{
  status:'SCHEDULED'|'QUEUED'|'PUBLISHING'|'PUBLISHED'|'FAILED'|'CANCELLED'|'REQUIRES_RECONNECT'|'BILLING_HOLD';skipped?:boolean;
}>;
export type VkVideoRegisteredRuntime=Readonly<{
  start:(ref:VkVideoStartReference,dueBy:Date)=>Promise<VkVideoStageDispatchResult>;
  continueDue:(limit:number)=>Promise<{scanned:number;processed:number;failed:number}>;
}>;
export function registeredVkVideoRuntime():VkVideoRegisteredRuntime|null {return null;}

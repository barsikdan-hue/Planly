// Server-only sequencing. A committed effect comes exclusively from the adapter's
// successfully resolved DB transaction; a reloaded in-flight row cannot enter
// this runner. The caller supplies no URL or raw provider reply.
import { createHash } from 'node:crypto';
import type { VkProductVideoTransport, VkProductVideoTransportOptions } from './product-transport.ts';
import type { VkVideoEffectAfterCommit, VkVideoScope, VkVideoStage } from './stage-machine.ts';
import type { VkVideoMutationObservation, VkVideoOriginalMutation } from './stage-repository.ts';
export type ProductStageContext=Readonly<{scope:VkVideoScope;videoTitle:string;videoTitleSha256:string;credentialGenerationSha256:string;autoPublish:0|1;videoVisibilityEvidenceSha256:string|null;effectiveText?:string;captionSha256?:string;wallContractEvidenceSha256?:string|null}>;
type Video=Readonly<{ownerId:number;videoId:number}>;
type Wall=Readonly<{ownerId:number;postId:number}>;
export type CommittedProductEffect=Readonly<{effect:VkVideoEffectAfterCommit;original:VkVideoOriginalMutation|null;expectedVideo?:Video|null}>;
type Begin='BEGIN_ALLOCATION'|'BEGIN_UPLOAD'|'BEGIN_VIDEO_READ'|'BEGIN_WALL'|'BEGIN_WALL_READ';
export type ProductWorkflowStart=Exclude<Begin,'BEGIN_UPLOAD'>;
type Proof=Readonly<{kind:'VERIFIED_IN_MEMORY';allocationNonce:string;ownerId:number;videoId:number;expiresAtMs:number}>;
type ReadyEvidence=Readonly<{kind:'READY';ownerId:number;videoId:number;playbackVerified:true}>;
type VerifiedWallEvidence=Readonly<{kind:'VERIFIED';ownerId:number;postId:number;fromId:number;attachmentOwnerId:number;attachmentVideoId:number;exactlyOneExpectedVideo:true;playbackVerified:true}>;
type AttachmentReadyEvidence=Readonly<{kind:'ATTACHMENT_READY';ownerId:number;videoId:number;providerAttachmentReady:true;visibilityConfirmed:true;playbackVerified:false;contractEvidenceSha256:string;readinessEvidenceSha256:string}>;
type WallAttachmentEvidence=Readonly<{kind:'WALL_ATTACHMENT_CONFIRMED';ownerId:number;postId:number;fromId:number;attachmentOwnerId:number;attachmentVideoId:number;exactlyOneExpectedVideo:true;captionMatches:true;playbackVerified:false;contractEvidenceSha256:string;readinessEvidenceSha256:string}>;
type ReadEvidence=Readonly<{kind:'PROCESSING';ownerId:number;videoId:number}|{kind:'UNVERIFIED'}>|ReadyEvidence|VerifiedWallEvidence|AttachmentReadyEvidence|WallAttachmentEvidence;
type BaseIntent=Parameters<VkProductVideoTransportOptions['authorize']>[0];
export type ProductCoordinatorIntent=Omit<BaseIntent,'stage'|'wall'|'captionSha256'|'wallContractEvidenceSha256'>&Readonly<{
  stage:BaseIntent['stage']|'WALL_POST'|'READ_WALL';wall?:Wall|null;captionSha256?:string|null;wallContractEvidenceSha256?:string|null;
}>;
type Callbacks=Readonly<{authorize:(intent:ProductCoordinatorIntent)=>boolean|Promise<boolean>;reserveIntent:(intent:ProductCoordinatorIntent)=>boolean|Promise<boolean>}>;
type Intent=ProductCoordinatorIntent;
type ReadyReply=Readonly<{kind:'READY';evidence:ReadyEvidence;readinessEvidenceSha256:string}|{kind:'ATTACHMENT_READY';evidence:AttachmentReadyEvidence;readinessEvidenceSha256:string;playbackVerified:false}>;
type WallReply=Readonly<{kind:'WALL_ACKNOWLEDGED';observation:VkVideoMutationObservation;wall:Wall}|{kind:'HOLD';observation:VkVideoMutationObservation}>;
type WallReadReply=Readonly<{kind:'WALL_VERIFIED';evidence:VerifiedWallEvidence;readinessEvidenceSha256:string}|{kind:'WALL_ATTACHMENT_CONFIRMED';evidence:WallAttachmentEvidence;readinessEvidenceSha256:string;playbackVerified:false}|{kind:'UNVERIFIED'|'HOLD'|'ATTACHMENT_MATCHED'}>;
// Wall/readiness methods remain optional solely during source integration.
// A missing method or contract cannot reserve a wall lease or promote READY.
export type ProductWorkflowTransport=Omit<VkProductVideoTransport,'readVideo'|'wallPost'|'readWall'>&Readonly<{
  readVideo:(effect:VkVideoEffectAfterCommit)=>Promise<Awaited<ReturnType<VkProductVideoTransport['readVideo']>>|ReadyReply>;
  wallPost?:(effect:VkVideoEffectAfterCommit,expectedVideo:Video,effectiveText:string)=>Promise<WallReply>;
  readWall?:(effect:VkVideoEffectAfterCommit,expectedVideo:Video)=>Promise<WallReadReply>;
}>;
export type ProductStagePorts=Readonly<{
  begin:(kind:Begin,proof?:Proof)=>Promise<CommittedProductEffect|null>;
  verify:(committed:CommittedProductEffect)=>Promise<boolean>;
  settleMutation:(committed:CommittedProductEffect,observation:VkVideoMutationObservation,proof?:Proof)=>Promise<VkVideoStage|null>;
  preserve:(committed:CommittedProductEffect,observation:VkVideoMutationObservation)=>Promise<void>;
  settleRead:(committed:CommittedProductEffect,evidence:ReadEvidence)=>Promise<VkVideoStage|null>;
}>;
const keys=['publicationId','userId','postId','targetId','accountId','groupId','bindingRevision','connectionGeneration','attempt','mediaId','mediaSha256','mediaBytes','contentFingerprint'] as const;
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
const hex=(x:unknown)=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const unknown=():VkVideoMutationObservation=>({kind:'UNKNOWN'});
function sameScope(a:VkVideoScope,b:VkVideoScope){return keys.every(k=>a[k]===b[k]);}
function exactIntent(c:ProductStageContext,commit:CommittedProductEffect,i:Intent):boolean {
  const e=commit.effect;
  const operationId=sha(JSON.stringify(Object.fromEntries(keys.map(k=>[k,c.scope[k]]))));
  if(!i||!sameScope(c.scope,e.fence.scope)||!sameScope(c.scope,i.scope)||i.operationId!==operationId||i.stage!==e.kind||
     i.leaseId!==e.fence.leaseId||i.revision!==e.fence.revision||i.untilMs!==e.untilMs||
     i.videoTitleSha256!==c.videoTitleSha256||i.credentialGenerationSha256!==c.credentialGenerationSha256||
     i.autoPublish!==c.autoPublish||i.videoVisibilityEvidenceSha256!==c.videoVisibilityEvidenceSha256)return false;
  if(hex(c.wallContractEvidenceSha256)){
    if(i.captionSha256!==c.captionSha256||i.wallContractEvidenceSha256!==c.wallContractEvidenceSha256)return false;
  }else if((i.captionSha256??null)!==null||(i.wallContractEvidenceSha256??null)!==null)return false;
  if(e.kind!=='WALL_POST'&&e.kind!=='READ_WALL'&&(i.wall??null)!==null)return false;
  if(e.kind==='ALLOCATE')return e.wallpost===0&&e.autoPublish===c.autoPublish&&i.video===null&&i.allocationNonce===null&&i.hostSha256===null&&i.reviewEvidenceSha256===null;
  if(e.kind==='WALL_POST'||e.kind==='READ_WALL'){
    const v=commit.expectedVideo;
    if(!v||v.ownerId!==-c.scope.groupId||!Number.isSafeInteger(v.videoId)||v.videoId<=0||!i.video||i.video.ownerId!==v.ownerId||i.video.videoId!==v.videoId||
       i.captionSha256!==c.captionSha256||i.wallContractEvidenceSha256!==c.wallContractEvidenceSha256||!hex(c.wallContractEvidenceSha256)||
       i.allocationNonce!==null||i.hostSha256!==null||i.reviewEvidenceSha256!==null)return false;
    return e.kind==='WALL_POST'?i.wall===null&&e.ownerId===v.ownerId&&e.fromGroup===1&&e.attachment===`video${v.ownerId}_${v.videoId}`:
      !!i.wall&&i.wall.ownerId===e.ownerId&&i.wall.postId===e.postId&&e.ownerId===v.ownerId;
  }
  if(e.kind!=='UPLOAD'&&e.kind!=='READ_VIDEO')return false;
  if(!i.video||i.video.ownerId!==e.ownerId||i.video.videoId!==e.videoId)return false;
  return e.kind==='UPLOAD'?i.allocationNonce===e.allocationNonce&&hex(i.hostSha256)&&hex(i.reviewEvidenceSha256):
    i.allocationNonce===null&&i.hostSha256===null&&i.reviewEvidenceSha256===null;
}
function knownVideo(o:VkVideoMutationObservation,scope:VkVideoScope,id?:number):o is Extract<VkVideoMutationObservation,{kind:'KNOWN'}>{
  return o.kind==='KNOWN'&&o.ownerId===-scope.groupId&&Number.isSafeInteger(o.objectId)&&o.objectId>0&&(id===undefined||id===o.objectId);
}
// A successful upload is only PROCESSING. An independently authorized
// positive video observation permits one wall intent; only exact wall readback
// may finish PUBLISHED. Absent future contract/methods, never start wall.
export async function runCommittedVkVideoProductStage(context:ProductStageContext,initial:ProductWorkflowStart,
 ports:ProductStagePorts,makeTransport:(callbacks:Callbacks)=>ProductWorkflowTransport):Promise<VkVideoStage|null>{
  if(sha(context.videoTitle)!==context.videoTitleSha256||!hex(context.credentialGenerationSha256)||
     (context.autoPublish===0?context.videoVisibilityEvidenceSha256!==null:context.autoPublish!==1||!hex(context.videoVisibilityEvidenceSha256)))return null;
  type Slot={committed:CommittedProductEffect;spent:boolean;reserved:boolean};
  let active:Slot|null=null;
  const valid=(slot:Slot,i:Intent)=>{try{return exactIntent(context,slot.committed,i);}catch{return false;}};
  const verify=async(c:CommittedProductEffect)=>{try{return await ports.verify(c);}catch{return false;}};
  const callbacks:Callbacks={
    authorize:async i=>{const slot=active;return !!slot&&valid(slot,i)&&await verify(slot.committed)&&active===slot;},
    reserveIntent:async i=>{const slot=active;if(!slot||!valid(slot,i)||slot.spent)return false;slot.spent=true;
      const checked=await verify(slot.committed);if(active!==slot||!checked)return false;slot.reserved=true;return true;},
  };
  const wasReserved=()=>active?.reserved===true;
  let transport:ProductWorkflowTransport;
  try{transport=makeTransport(callbacks);}catch{return null;}
  const wallAvailable=context.autoPublish===1&&typeof context.effectiveText==='string'&&context.effectiveText.length<=4000&&sha(context.effectiveText)===context.captionSha256&&
    hex(context.wallContractEvidenceSha256)&&typeof transport.wallPost==='function'&&typeof transport.readWall==='function';
  if((initial==='BEGIN_WALL'||initial==='BEGIN_WALL_READ')&&!wallAvailable)return null;
  async function begin(kind:Begin,proof?:Proof):Promise<CommittedProductEffect|null>{
    active=null;
    try{const c=await ports.begin(kind,proof);if(!c)return null;active={committed:c,spent:false,reserved:false};return c;}catch{return null;}
  }
  async function settle(c:CommittedProductEffect,o:VkVideoMutationObservation,p?:Proof):Promise<VkVideoStage|null>{
    // Never use a positive response unless this exact process reserved its
    // committed lease. The native transport performs the remaining wire checks.
    if(!wasReserved())o=unknown();
    if(o.kind==='UNKNOWN')p=undefined;
    active=null;
    try{const next=await ports.settleMutation(c,o,p);if(next)return next;}catch{/* commit unknown: no replay */}
    try{await ports.preserve(c,o);}catch{/* original receipt only; no repeated IO */}
    return null;
  }
  async function settleRead(c:CommittedProductEffect,evidence:ReadEvidence):Promise<VkVideoStage|null>{
    active=null;
    try{const next=await ports.settleRead(c,evidence);return next?.phase==='PUBLISHED'&&evidence.kind!=='VERIFIED'&&evidence.kind!=='WALL_ATTACHMENT_CONFIRMED'?null:next;}catch{return null;}
  }
  async function readWall(c:CommittedProductEffect):Promise<VkVideoStage|null>{
    const e=c.effect,v=c.expectedVideo;
    if(!wallAvailable||!transport.readWall||e.kind!=='READ_WALL'||!v)return null;
    let evidence:ReadEvidence={kind:'UNVERIFIED'};
    try{const r=await transport.readWall(e,v);
      if(wasReserved()&&r.kind==='WALL_VERIFIED'&&hex(r.readinessEvidenceSha256)&&r.evidence.kind==='VERIFIED'&&
         r.evidence.ownerId===e.ownerId&&r.evidence.postId===e.postId&&r.evidence.fromId===e.ownerId&&
         r.evidence.attachmentOwnerId===v.ownerId&&r.evidence.attachmentVideoId===v.videoId&&r.evidence.exactlyOneExpectedVideo===true&&r.evidence.playbackVerified===true)evidence=r.evidence;
      if(wasReserved()&&r.kind==='WALL_ATTACHMENT_CONFIRMED'&&r.evidence.kind==='WALL_ATTACHMENT_CONFIRMED'&&
         r.evidence.ownerId===e.ownerId&&r.evidence.postId===e.postId&&r.evidence.fromId===e.ownerId&&
         r.evidence.attachmentOwnerId===v.ownerId&&r.evidence.attachmentVideoId===v.videoId&&r.evidence.exactlyOneExpectedVideo===true&&r.evidence.captionMatches===true&&
         r.playbackVerified===false&&r.evidence.playbackVerified===false&&r.evidence.contractEvidenceSha256===context.wallContractEvidenceSha256&&hex(r.evidence.readinessEvidenceSha256)&&r.readinessEvidenceSha256===r.evidence.readinessEvidenceSha256)evidence=r.evidence;
    }catch{/* read only; never wall replay */}
    return settleRead(c,evidence);
  }
  async function postWall(c:CommittedProductEffect):Promise<VkVideoStage|null>{
    const e=c.effect,v=c.expectedVideo;
    if(!wallAvailable||!transport.wallPost||typeof context.effectiveText!=='string'||e.kind!=='WALL_POST'||!v)return null;
    let o=unknown(),late:VkVideoMutationObservation|undefined;
    try{const r=await transport.wallPost(e,v,context.effectiveText);
      if(wasReserved()&&knownVideo(r.observation,context.scope)){
        if(r.kind==='WALL_ACKNOWLEDGED'&&r.wall.ownerId===r.observation.ownerId&&r.wall.postId===r.observation.objectId)o=r.observation;
        else late=r.observation;
      }
    }catch{/* committed wall outcome unknown; never retry mutation */}
    const next=await settle(c,o);
    // Only the original late evidence may be retained, never a new write or
    // a fabricated ACK. The original intent journal independently checks it.
    if(late)try{await ports.preserve(c,late);}catch{/* unconfirmed original only */}
    if(!next||next.phase!=='WALL_READBACK'||o.kind!=='KNOWN'||!next.wall||next.wall.ownerId!==o.ownerId||next.wall.postId!==o.objectId)return next;
    // Immediate readback avoids missing the reserved read window; after a
    // crash, the durable WALL_READBACK stage can be read by maintenance only.
    const reading=await begin('BEGIN_WALL_READ');return reading?readWall(reading):null;
  }
  const first=await begin(initial);if(!first)return null;
  if(initial==='BEGIN_WALL')return postWall(first);
  if(initial==='BEGIN_WALL_READ')return readWall(first);
  if(initial==='BEGIN_VIDEO_READ'){
    const e=first.effect;if(e.kind!=='READ_VIDEO')return null;
    let evidence:ReadEvidence={kind:'UNVERIFIED'};
    try{const r=await transport.readVideo(e);
      if(wasReserved()&&r.kind==='PENDING'&&r.evidence.kind==='PROCESSING'&&r.evidence.ownerId===e.ownerId&&r.evidence.videoId===e.videoId)evidence=r.evidence;
      if(wasReserved()&&wallAvailable&&r.kind==='READY'&&hex(r.readinessEvidenceSha256)&&r.evidence.kind==='READY'&&
         r.evidence.ownerId===e.ownerId&&r.evidence.videoId===e.videoId&&r.evidence.playbackVerified===true)evidence=r.evidence;
      if(wasReserved()&&wallAvailable&&r.kind==='ATTACHMENT_READY'&&r.evidence.kind==='ATTACHMENT_READY'&&
         r.evidence.ownerId===e.ownerId&&r.evidence.videoId===e.videoId&&r.evidence.providerAttachmentReady===true&&r.evidence.visibilityConfirmed===true&&
         r.playbackVerified===false&&r.evidence.playbackVerified===false&&r.evidence.contractEvidenceSha256===context.wallContractEvidenceSha256&&hex(r.evidence.readinessEvidenceSha256)&&r.readinessEvidenceSha256===r.evidence.readinessEvidenceSha256)evidence=r.evidence;
    }catch{/* read only */}
    const next=await settleRead(first,evidence);
    // Positive exact video evidence alone is NOT publication success. The
    // model refuses wall promotion after an ambiguous upload; otherwise one
    // newly committed wall lease may proceed automatically, no second click.
    if(!next||next.phase!=='VIDEO_READY'||(evidence.kind!=='READY'&&evidence.kind!=='ATTACHMENT_READY')||!wallAvailable)return next;
    const wall=await begin('BEGIN_WALL');return wall?postWall(wall):null;
  }
  if(first.effect.kind!=='ALLOCATE')return null;
  let allocationProof:Proof|undefined,ticket:object|undefined,allocationObservation=unknown();
  try{
    const r=await transport.allocate(first.effect);
    if(wasReserved()&&knownVideo(r.observation,context.scope))allocationObservation=r.observation;
    if(r.kind==='ALLOCATED'&&allocationObservation.kind==='KNOWN'&&r.video.ownerId===allocationObservation.ownerId&&r.video.videoId===allocationObservation.objectId&&
       r.uploadProof.allocationNonce===first.effect.fence.leaseId&&r.uploadProof.ownerId===r.video.ownerId&&r.uploadProof.videoId===r.video.videoId){allocationProof=r.uploadProof;ticket=r.ticket;}
  }catch{/* committed allocation now uncertain */}
  const allocated=await settle(first,allocationObservation,allocationProof);
  if(!allocated||allocated.phase!=='ALLOCATED'||!allocationProof||!ticket)return allocated;
  const upload=await begin('BEGIN_UPLOAD',allocationProof);if(!upload)return null;
  const e=upload.effect;
  if(e.kind!=='UPLOAD'||e.allocationNonce!==allocationProof.allocationNonce||e.fence.leaseId===first.effect.fence.leaseId)return null;
  let acknowledgement=unknown();
  try{const r=await transport.upload(e,ticket);if(wasReserved()&&r.kind==='UPLOAD_ACKNOWLEDGED'&&knownVideo(r.observation,context.scope,e.videoId)&&r.video.ownerId===e.ownerId&&r.video.videoId===e.videoId)acknowledgement=r.observation;}catch{/* no repeat */}
  return settle(upload,acknowledgement);
}

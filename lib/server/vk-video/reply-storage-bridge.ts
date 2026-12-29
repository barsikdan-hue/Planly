// Disconnected bridge from exact in-flight effect to conservative observation
// shapes accepted by the existing stage storage. No live authority issuer,
// caller, credential, upload URL retention, network, or DB write here.
// A ticket is only a single parser invocation for a process-private ORIGINAL
// response expectation. It does NOT prove a known CAS commit or handoff. The
// runtime will still need both of those independent proofs.
import { checkedVkVideoEffectKindForFormatting, vkVideoStageFence,
  type VkVideoStage, type VkVideoStageFence } from './stage-machine.ts';
import { inspectVkVideoMethodReply } from './method-reply.ts';
// Same narrow structural shape as storage's VkVideoMutationObservation; the native fixture asserts assignment compatibility.

type Video = Readonly<{ ownerId:number; videoId:number }>;
type Wall = Readonly<{ ownerId:number; postId:number }>;
type LeaseKind=NonNullable<VkVideoStage['lease']>['kind'];
type MutationKind=Exclude<LeaseKind,'READ_VIDEO'|'READ_WALL'>;
export type MutationReviewObservation=Readonly<{kind:'UNKNOWN'}|{kind:'KNOWN';ownerId:number;objectId:number}>;
type Expectation =
  | { kind:'allocate'|'post'; groupId:number }
  | { kind:'upload'|'read-video'; groupId:number; video:Video }
  | { kind:'read-wall'; groupId:number; video:Video; wall:Wall };
type Context=Readonly<{kind:LeaseKind;fence:VkVideoStageFence;leaseUntilMs:number;expected:Readonly<Expectation>}>;
declare const reviewTicketBrand: unique symbol;
export type VkVideoReplyReviewTicket=Readonly<{[reviewTicketBrand]:true}>;
const pending=new WeakMap<object,Context>();

type Hold=Readonly<{kind:'HOLD';code:'VK_VIDEO_REPLY_FENCE'|'VK_VIDEO_REPLY_TICKET';sendAllowed:false;canRetryMutation:false}>;
const hold=(code:Hold['code']):Hold=>Object.freeze({kind:'HOLD',code,sendAllowed:false,canRetryMutation:false});
export type VkVideoPreparedReplyReview=Hold|Readonly<{
  kind:'REVIEW_ONLY';ticket:VkVideoReplyReviewTicket;sendAllowed:false;
}>;
type Diagnostic=ReturnType<typeof inspectVkVideoMethodReply>['code'];
type Common=Readonly<{fence:VkVideoStageFence;leaseUntilMs:number;diagnostic:Diagnostic;sendAllowed:false;canRetryMutation:false}>;
type ReadEvidence=Readonly<{kind:'PROCESSING';ownerId:number;videoId:number}|{kind:'UNVERIFIED'}>;
export type VkVideoReplyObservationReview=Hold
  | (Common & Readonly<{kind:'MUTATION_REVIEW';mutation:MutationKind;observation:MutationReviewObservation}>)
  | (Common & Readonly<{kind:'READ_REVIEW';command:Readonly<{
      kind:'VIDEO_READ_RESULT'|'WALL_READ_RESULT';leaseId:string;evidence:ReadEvidence;
    }>}>);

function expectation(state:VkVideoStage,kind:LeaseKind):Readonly<Expectation>|null {
  const groupId=state.scope.groupId;
  // State is the immutable internal stage; never use effect metadata after
  // its checked snapshot. Only exact signed IDs become expected identities.
  const v=state.video, w=state.wall;
  const video=v?Object.freeze({ownerId:v.ownerId,videoId:v.videoId}):null;
  const wall=w?Object.freeze({ownerId:w.ownerId,postId:w.postId}):null;
  switch(kind){
    case 'ALLOCATE':return Object.freeze({kind:'allocate',groupId});
    case 'UPLOAD':return video?Object.freeze({kind:'upload',groupId,video}):null;
    case 'READ_VIDEO':return video?Object.freeze({kind:'read-video',groupId,video}):null;
    case 'WALL_POST':return Object.freeze({kind:'post',groupId});
    case 'READ_WALL':return video&&wall?Object.freeze({kind:'read-wall',groupId,video,wall}):null;
  }
}

/** Capture the expected response while the exact original lease is valid.
 * This intentionally allows later review of an original late mutation fact;
 * its captured lease/fence must never authorize the active storage path after
 * expiry, graph change, unknown commit, or loss of the original dispatch owner.
 * This function is NOT a transport permission or durable receipt itself.
 */
export function prepareVkVideoReplyReview(state:VkVideoStage,effect:unknown,now:number):VkVideoPreparedReplyReview {
  try {
    if(!Object.isFrozen(state)||!Object.isFrozen(state.scope)||!state.lease||!Object.isFrozen(state.lease)||
      state.video!==null&&!Object.isFrozen(state.video)||state.wall!==null&&!Object.isFrozen(state.wall))return hold('VK_VIDEO_REPLY_FENCE');
    const kind=checkedVkVideoEffectKindForFormatting(state,effect,now);
    if(!kind)return hold('VK_VIDEO_REPLY_FENCE');
    const expected=expectation(state,kind);
    if(!expected)return hold('VK_VIDEO_REPLY_FENCE');
    const ticket=Object.freeze(Object.create(null)) as VkVideoReplyReviewTicket;
    pending.set(ticket,Object.freeze({kind,fence:vkVideoStageFence(state),leaseUntilMs:state.lease.untilMs,expected}));
    return Object.freeze({kind:'REVIEW_ONLY',ticket,sendAllowed:false});
  }catch{return hold('VK_VIDEO_REPLY_FENCE');}
}

/** Turn one exact observed provider reply into a conservative storage REVIEW.
 * No storage write or active authority is granted here. The future runtime
 * must prove actual original network handoff and current locked authorization
 * separately. Unknown versus positive history is never guessed from HTTP 200.
 */
export function consumeVkVideoReplyReview(ticket:unknown,status:unknown,raw:unknown):VkVideoReplyObservationReview {
  if(ticket===null||typeof ticket!=='object')return hold('VK_VIDEO_REPLY_TICKET');
  const context=pending.get(ticket);
  if(!context)return hold('VK_VIDEO_REPLY_TICKET');
  // Consume BEFORE reading a raw response: reentry, exceptions, or duplicate
  // callbacks cannot use this ticket to replay an observation or dispatch.
  pending.delete(ticket);
  const reply=inspectVkVideoMethodReply(context.expected,status,raw);
  const common={fence:context.fence,leaseUntilMs:context.leaseUntilMs,diagnostic:reply.code,
    canRetryMutation:false as const,sendAllowed:false as const};
  const known=(ownerId:number,objectId:number):MutationReviewObservation=>Object.freeze({kind:'KNOWN',ownerId,objectId});
  const unknown=():MutationReviewObservation=>Object.freeze({kind:'UNKNOWN'});
  const mutation=(kind:MutationKind,observation:MutationReviewObservation):VkVideoReplyObservationReview=>
    Object.freeze({...common,kind:'MUTATION_REVIEW',mutation:kind,observation});
  const read=(kind:'VIDEO_READ_RESULT'|'WALL_READ_RESULT',evidence:ReadEvidence):VkVideoReplyObservationReview=>{
    if(context.fence.leaseId===null)return hold('VK_VIDEO_REPLY_FENCE');
    return Object.freeze({...common,kind:'READ_REVIEW',command:Object.freeze({kind,leaseId:context.fence.leaseId,evidence:Object.freeze(evidence)})});
  };
  switch(context.kind){
    case 'ALLOCATE':{
      // The exact matching remote reservation is useful even with an invalid
      // upload address/key. No uploadProof is manufactured or retained.
      const video='video' in reply?reply.video:undefined;
      return mutation('ALLOCATE',video?known(video.ownerId,video.videoId):unknown());
    }
    case 'UPLOAD':
      // An upload-server body is not the VK API method envelope. Until its
      // acceptance contract is independently validated this remains unknown.
      return mutation('UPLOAD',unknown());
    case 'WALL_POST':{
      const wall='wall' in reply?reply.wall:undefined;
      return mutation('WALL_POST',reply.code==='VK_VIDEO_WALL_READBACK_REQUIRED'&&wall?known(wall.ownerId,wall.postId):unknown());
    }
    case 'READ_VIDEO':
      return read('VIDEO_READ_RESULT',reply.kind==='PENDING'&&reply.code==='VK_VIDEO_PROCESSING'
        ?{kind:'PROCESSING',ownerId:reply.video.ownerId,videoId:reply.video.videoId}:{kind:'UNVERIFIED'});
    case 'READ_WALL':
      // Exact author, wall and attachment still do not establish playback.
      return read('WALL_READ_RESULT',{kind:'UNVERIFIED'});
  }
}

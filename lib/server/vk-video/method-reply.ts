// Offline bridge between a completed VK method HTTP exchange and the existing
// conservative video inspectors. No URL, token, fetch, retry or dispatch.
// VK method success is a JSON envelope; an HTTP 200 with error is NOT success.
// Unknown or denied mutations still never mean a safely retryable mutation.
import {
  inspectVkVideoAllocation, inspectVkVideoProcessing, inspectVkVideoWallReceipt,
  inspectVkVideoWallReadback, type VkVideoResponseInspection
} from './response-contract.ts';

type EnvelopeHoldCode =
  | 'VK_VIDEO_EXPECTATION_INVALID' | 'VK_VIDEO_RESPONSE_INVALID'
  | 'VK_VIDEO_TRANSPORT_UNCERTAIN' | 'VK_VIDEO_UPLOAD_CONTRACT_UNVERIFIED'
  | 'VK_VIDEO_AUTH_REQUIRED' | 'VK_VIDEO_PERMISSION_DENIED'
  | 'VK_VIDEO_RATE_LIMIT' | 'VK_VIDEO_MANUAL_CONFIRMATION'
  | 'VK_VIDEO_METHOD_UNAVAILABLE' | 'VK_VIDEO_INVALID_REQUEST'
  | 'VK_VIDEO_PROVIDER_FAILURE';

type Reply = (VkVideoResponseInspection | {kind:'HOLD';code:EnvelopeHoldCode}) &
  {canRetryMutation:false};
const hold = (code:EnvelopeHoldCode):Reply => ({kind:'HOLD',code,canRetryMutation:false});
const object = (value:unknown):value is object => value !== null && typeof value === 'object' && !Array.isArray(value);
function field(value:unknown,key:string):unknown {
  if(!object(value))return undefined;
  const d=Object.getOwnPropertyDescriptor(value,key);
  return d && Object.hasOwn(d,'value') ? d.value : undefined;
}
function has(value:object,key:string):boolean{return Object.hasOwn(value,key);}
function positive(value:unknown):value is number {
  return typeof value==='number' && Number.isSafeInteger(value) && value>0;
}
function identity(value:unknown,idField:'videoId'|'postId',owner:number):boolean {
  return field(value,'ownerId')===owner && positive(field(value,idField));
}
function providerError(code:number):EnvelopeHoldCode {
  switch(code){
    // Official VK API schema errors.json v5.199. Diagnostics only,
    // never infer that a mutation did not happen or should be repeated.
    case 5:case 16:case 18:case 27:case 28:return 'VK_VIDEO_AUTH_REQUIRED';
    case 7:case 15:case 203:case 204:case 210:case 214:return 'VK_VIDEO_PERMISSION_DENIED';
    case 6:case 9:case 29:case 32:return 'VK_VIDEO_RATE_LIMIT';
    case 14:case 17:case 24:case 25:return 'VK_VIDEO_MANUAL_CONFIRMATION';
    case 2:case 3:case 20:case 21:case 23:case 33:return 'VK_VIDEO_METHOD_UNAVAILABLE';
    case 8:case 100:case 101:return 'VK_VIDEO_INVALID_REQUEST';
    default:return 'VK_VIDEO_PROVIDER_FAILURE';
  }
}

export function inspectVkVideoMethodReply(expected:unknown,status:unknown,raw:unknown):Reply {
  try {
    const group=field(expected,'groupId'), kind=field(expected,'kind');
    if(!positive(group)||typeof kind!=='string'||!['allocate','upload','read-video','post','read-wall'].includes(kind))return hold('VK_VIDEO_EXPECTATION_INVALID');
    const owner=-group;
    const video=field(expected,'video'), wall=field(expected,'wall');
    if((kind==='upload'||kind==='read-video'||kind==='read-wall')&&!identity(video,'videoId',owner))return hold('VK_VIDEO_EXPECTATION_INVALID');
    if(kind==='read-wall'&&!identity(wall,'postId',owner))return hold('VK_VIDEO_EXPECTATION_INVALID');
    if(status!==200)return hold('VK_VIDEO_TRANSPORT_UNCERTAIN');
    // Upload URL and upload server body are NOT the API method envelope.
    // Keep until provider's exact acceptance contract is independently proven.
    if(kind==='upload')return hold('VK_VIDEO_UPLOAD_CONTRACT_UNVERIFIED');
    if(!object(raw))return hold('VK_VIDEO_RESPONSE_INVALID');
    const hasError=has(raw,'error'),hasResponse=has(raw,'response');
    if(hasError===hasResponse)return hold('VK_VIDEO_RESPONSE_INVALID');
    if(hasError){
      const error=field(raw,'error'),code=field(error,'error_code');
      return positive(code)?hold(providerError(code)):hold('VK_VIDEO_RESPONSE_INVALID');
    }
    const payload=field(raw,'response');
    if(!object(payload))return hold('VK_VIDEO_RESPONSE_INVALID');
    let inspected:VkVideoResponseInspection;
    switch(kind){
      case 'allocate':inspected=inspectVkVideoAllocation(payload,owner);break;
      case 'read-video':inspected=inspectVkVideoProcessing(payload,video);break;
      case 'post':inspected=inspectVkVideoWallReceipt(payload,owner);break;
      case 'read-wall':inspected=inspectVkVideoWallReadback(payload,wall,video);break;
      default:return hold('VK_VIDEO_EXPECTATION_INVALID');
    }
    return {...inspected,canRetryMutation:false};
  }catch{return hold('VK_VIDEO_RESPONSE_INVALID');}
}

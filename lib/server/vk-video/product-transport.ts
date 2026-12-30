// Disconnected product VK video transport. No product caller or native activation.
// Reuses the provider wire safety proven in the independent PR162 synthetic pilot.
// Distinct durable CAS leases are mandatory for allocation, upload and each read.
import { createHash, randomUUID } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import { request, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { checkServerIdentity, type TLSSocket } from 'node:tls';
import { encodeVkVideoMethod, isVkVideoTitle } from './wire-format.ts';
import { VK_VIDEO_MAX_BYTES } from './admission-contract.ts';
import { inspectVkVideoMethodReply } from './method-reply.ts';
import type { VkVideoScope, VkVideoStageFence, VkVideoEffectAfterCommit } from './stage-machine.ts';
import type { VkProductVideoCredential } from './product-credentials.ts';

const LIVE_ENABLED=false;
const MAX_JSON=65536,TICKET_MS=90000,API_HOST='api.vk.com';
type Video=Readonly<{ownerId:number;videoId:number}>;
type Wall=Readonly<{ownerId:number;postId:number}>;
type Io=Readonly<{resolve4:(hostname:string)=>Promise<readonly string[]>;makeRequest:(options:RequestOptions,callback:(response:IncomingMessage)=>void)=>ClientRequest;now:()=>number;nowMs:()=>number}>;
const nativeIo:Io=Object.freeze({resolve4,makeRequest:(options,cb)=>request(options,cb),now:()=>performance.now(),nowMs:()=>Date.now()});
const sha=(data:string|Uint8Array)=>createHash('sha256').update(data).digest('hex');
const hex=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const positive=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0;
const record=(o:unknown):o is object=>o!==null&&typeof o==='object'&&!Array.isArray(o);
const owns=(o:unknown,k:string)=>record(o)&&Object.hasOwn(o,k);
function field(o:unknown,k:string):unknown {
  if(!record(o))return undefined;
  const d=Object.getOwnPropertyDescriptor(o,k);
  return d&&Object.hasOwn(d,'value')?d.value:undefined;
}
const validToken=(s:unknown):s is string=>typeof s==='string'&&s.length>0&&s.length<=16000&&!/[\s\x00-\x1f\x7f]/.test(s);
const validLease=(s:unknown)=>typeof s==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(s);

// Deliberately IPv4 only, conservatively deny special-use/nonpublic ranges.
function publicIPv4(value:unknown):value is string {
  if(typeof value!=='string'||!/^\d{1,3}(\.\d{1,3}){3}$/.test(value))return false;
  const parts=value.split('.'),[a,b,c]=parts.map(Number);
  if(parts.some(p=>Number(p)>255||String(Number(p))!==p))return false;
  return !(a===0||a===10||a===127||a>=224||a===100&&b>=64&&b<=127||a===169&&b===254||
    a===172&&b>=16&&b<=31||a===192&&(b===0&&(c===0||c===2)||b===88&&c===99||b===168)||
    a===198&&(b===18||b===19||b===51&&c===100)||a===203&&b===0&&c===113);
}
function publicHostname(s:string):boolean {
  return s.length<=253&&s.split('.').length>=2&&/\.[a-z][a-z0-9-]*$/.test(s)&&
    s.split('.').every(p=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p)&&!p.startsWith('xn--'))&&
    !/(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion|home\.arpa)$/.test(s);
}
function decodedLayers(raw:string):string[]|null {
  const layers=[raw];let s=raw;
  try {
    for(let i=0;i<5;i++){
      if(!/%[a-f0-9]{2}/i.test(s))return layers;
      const next=decodeURIComponent(s);if(next===s)return layers;
      layers.push(next);s=next;
    }
  }catch{return null;}
  return /%[a-f0-9]{2}/i.test(s)?null:layers;
}
type Destination=Readonly<{hostname:string;path:string;hostSha256:string;queryPresent:boolean}>;
// Preserve the provider-returned path/query bytes exactly. The object access_key
// is not an OAuth bearer: never append it separately; an original provider-
// signed query is used unchanged. Actual OAuth tokens are forbidden everywhere.
function destination(raw:unknown,secrets:readonly string[]):Destination|null {
  try {
    if(typeof raw!=='string'||raw.length>8192||/[^\x21-\x7e]/.test(raw)||/[\\#]/.test(raw)||/%(?![a-f0-9]{2})/i.test(raw))return null;
    const match=/^https:\/\/([a-z0-9.-]+)([/?].*)?$/.exec(raw);
    if(!match||!publicHostname(match[1]))return null;
    const parsed=new URL(raw),hostname=match[1];
    if(parsed.protocol!=='https:'||parsed.hostname!==hostname||parsed.port||parsed.username||parsed.password||parsed.hash)return null;
    const layers=decodedLayers(raw);
    if(!layers||layers.some(s=>/[\x00-\x1f\x7f\\]/.test(s)||secrets.some(t=>s.includes(t))||/[?&;](?:access_token|refresh_token|authorization)\s*=/i.test(s)))return null;
    for(const key of parsed.searchParams.keys()){
      const decoded=decodedLayers(key);
      if(!decoded||decoded.some(k=>/^(access_token|refresh_token|authorization)$/i.test(k.trim())))return null;
    }
    let path=match[2]??'/';if(path.startsWith('?'))path='/'+path;
    return Object.freeze({hostname,path,hostSha256:sha(hostname),queryPresent:path.includes('?')});
  }catch{return null;}
}

type Exchange=Readonly<{status:number;raw:unknown;started:boolean}>;
const noExchange:Exchange=Object.freeze({status:0,raw:null,started:false});
async function bounded<T>(fn:()=>T|Promise<T>,ms:number):Promise<T|null> {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([Promise.resolve().then(fn),new Promise<null>(r=>{timer=setTimeout(()=>r(null),ms)})]);}
  catch{return null;}finally{if(timer)clearTimeout(timer);}
}
async function pinnedJson(io:Io,d:{hostname:string;path:string},contentType:string,body:Buffer|readonly Buffer[],beforeWrite:()=>Promise<boolean>,isCancelled:()=>boolean,timeoutMs:number):Promise<Exchange> {
  let started=false;
  try {
    const parts=Buffer.isBuffer(body)?[body]:body;
    const bodyLength=parts.reduce((n,p)=>n+p.length,0);
    if(!Number.isSafeInteger(bodyLength)||bodyLength<1||bodyLength>VK_VIDEO_MAX_BYTES+4096||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)return noExchange;
    const ips=await bounded(()=>io.resolve4(d.hostname),4000);
    if(!Array.isArray(ips)||ips.length<1||ips.length>32||ips.some(ip=>!publicIPv4(ip)))return noExchange;
    const ip=[...new Set(ips)].sort()[0];
    return await new Promise<Exchange>(resolve=>{
      let complete=false,timer:ReturnType<typeof setTimeout>|undefined,req:ClientRequest|undefined;
      const finish=(status:number,raw:unknown=null)=>{
        if(complete)return;complete=true;if(timer)clearTimeout(timer);try{req?.destroy();}catch{/* never lose dispatch classification */}resolve({status,raw,started});
      };
      try {
        // No DNS race or proxy: directly connect selected IPv4, retain exact DNS
        // hostname in SNI, certificate validation and HTTP Host. No redirects.
        req=io.makeRequest({hostname:ip,port:443,path:d.path,method:'POST',family:4,agent:false,servername:d.hostname,rejectUnauthorized:true,
          checkServerIdentity:(_,cert)=>checkServerIdentity(d.hostname,cert),headers:{host:d.hostname,'content-type':contentType,'content-length':String(bodyLength)}},res=>{
          if(!started||res.statusCode!==200){res.destroy();return finish(started?(res.statusCode??0):0);}
          const chunks:Buffer[]=[];let n=0;
          res.on('data',(x:Buffer)=>{n+=x.length;if(n>MAX_JSON){res.destroy();return finish(0);}chunks.push(x);});
          res.once('end',()=>{try{finish(200,JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));}catch{finish(0);}});
          res.once('error',()=>finish(0));res.once('aborted',()=>finish(0));res.once('close',()=>finish(0));
        });
        timer=setTimeout(()=>finish(0),timeoutMs);
        req.once('socket',socket=>{
          const tls=socket as TLSSocket;
          tls.once('secureConnect',async()=>{
            try {
              if(complete||started||!tls.authorized||tls.remoteAddress!==ip||checkServerIdentity(d.hostname,tls.getPeerCertificate()))return finish(0);
              if(await bounded(beforeWrite,4000)!==true||complete||started||tls.destroyed||isCancelled())return finish(0);
              // First HTTP write ONLY after actual certificate+peer and fresh
              // authorization on this socket. Unknown after entering end().
              started=true;
              if(parts.length===1)req?.end(parts[0]);
              else {for(const part of parts.slice(0,-1))req?.write(part);req?.end(parts[parts.length-1]);}
            }catch{finish(0);}
          });
        });
        req.once('error',()=>finish(0));
      }catch{finish(0);}
    });
  }catch{return {status:0,raw:null,started};}
}
function allocation(raw:unknown,groupId:number):Video|undefined {
  const r=field(raw,'response'),id=field(r,'video_id');
  return record(raw)&&!owns(raw,'error')&&record(r)&&field(r,'owner_id')===-groupId&&positive(id)?Object.freeze({ownerId:-groupId,videoId:id}):undefined;
}
function uploadAck(raw:unknown,video:Video):boolean {
  if(!record(raw)||owns(raw,'error'))return false;
  const wrapped=owns(raw,'response');
  if(wrapped&&['video_id','size','owner_id'].some(k=>owns(raw,k)))return false;
  const r=wrapped?field(raw,'response'):raw;
  return record(r)&&!owns(r,'error')&&!owns(r,'response')&&field(r,'video_id')===video.videoId&&positive(field(r,'size'))&&
    (!owns(r,'owner_id')||field(r,'owner_id')===video.ownerId);
}

type Stage='ALLOCATE'|'UPLOAD'|'READ_VIDEO'|'WALL_POST'|'READ_WALL';
// Visibility is a separate external side effect from the wall. It stays off unless
// the current trusted coordinator has an exact user/owner+destination consent.
export type VkOwnerVideoVisibilityAuthorization=Readonly<{kind:'OWNER_AUTHORIZED_VIDEO_VISIBLE';scope:VkVideoScope;videoTitleSha256:string;evidenceSha256:string}>;
export type VkOwnerVideoWallAuthorization=Readonly<{kind:'OWNER_AUTHORIZED_VIDEO_WALL';scope:VkVideoScope;captionSha256:string;videoVisibilityEvidenceSha256:string;contractEvidenceSha256:string}>;
type ScopePolicy=Readonly<{kind:'OWNER_AUTHORIZED_EXACT_DESTINATION';scope:VkVideoScope;mediaReceiptSha256:string;authorizationEvidenceSha256:string;videoTitleSha256:string;providerDataHandlingVerified:true;videoVisibilityAuthorization?:VkOwnerVideoVisibilityAuthorization;wallPublicationAuthorization?:VkOwnerVideoWallAuthorization}>;
type Intent=Readonly<{operationId:string;scope:VkVideoScope;stage:Stage;leaseId:string;untilMs:number;revision:number;credentialGenerationSha256:string;videoTitleSha256:string;autoPublish:0|1;videoVisibilityEvidenceSha256:string|null;video:Video|null;wall:Wall|null;captionSha256:string|null;wallContractEvidenceSha256:string|null;allocationNonce:string|null;hostSha256:string|null;reviewEvidenceSha256:string|null}>;
type DecisionBinding=Readonly<{operationId:string;scopeSha256:string;allocationLeaseId:string;uploadLeaseId:string;ownerId:number;videoId:number;hostSha256:string;mediaSha256:string;mediaBytes:number;mediaReceiptSha256:string;authorizationEvidenceSha256:string;videoTitleSha256:string;autoPublish:0|1;videoVisibilityEvidenceSha256:string|null;credentialGenerationSha256:string;reviewId:string}>;
type Decision=Readonly<DecisionBinding&{kind:'APPROVE_AUTHENTICATED_VK_UPLOAD';providerDataHandlingVerified:true;evidenceSha256:string}>;
export type VkProductVideoTransportOptions=Readonly<{scope:VkVideoScope;bytes?:Uint8Array;videoTitle:string;policy:ScopePolicy;
  // Only a trusted coordinator can supply callbacks: reserve verifies the known
  // committed exclusive stage CAS, not an HTTP/client permission or new claim.
  reserveIntent:(intent:Intent)=>boolean|Promise<boolean>;
  authorize:(intent:Intent)=>boolean|Promise<boolean>;
  reviewOrigin:(review:Readonly<{hostname:string;provider:'AUTHENTICATED_VIDEO_SAVE';decisionBinding:DecisionBinding}>)=>Decision|null|Promise<Decision|null>;
  isCancelled?:()=>boolean}>;
type Observation=Readonly<{kind:'UNKNOWN'}|{kind:'KNOWN';ownerId:number;objectId:number}>;
type Proof=Readonly<{kind:'VERIFIED_IN_MEMORY';allocationNonce:string;ownerId:number;videoId:number;expiresAtMs:number}>;
type HoldCode='TRANSPORT_DISABLED'|'INVALID_PRODUCT_SCOPE'|'LEASE_UNVERIFIED'|'LEASE_SPENT'|'CREDENTIAL_UNVERIFIED'|'INTENT_UNVERIFIED'|'TICKET_SPENT'|'ALLOCATION_NOT_DISPATCHED'|'ALLOCATION_ACK_UNCERTAIN'|'ALLOCATION_IDENTITY_UNVERIFIED'|'ACCESS_KEY_INVALID'|'UPLOAD_URL_INVALID'|'UPLOAD_ORIGIN_UNVERIFIED'|'UPLOAD_NOT_DISPATCHED'|'UPLOAD_ACK_UNCERTAIN'|'WALL_AUTHORIZATION_UNVERIFIED'|'WALL_NOT_DISPATCHED'|'WALL_ACK_UNCERTAIN';
type Hold=Readonly<{kind:'HOLD';code:HoldCode;canRetryMutation:false;observation:Observation;video?:Video}>;
type Allocated=Readonly<{kind:'ALLOCATED';observation:Observation;video:Video;uploadProof:Proof;ticket:object;canRetryMutation:false}>;
type UploadAck=Readonly<{kind:'UPLOAD_ACKNOWLEDGED';observation:Observation;video:Video;canRetryMutation:false}>;
type ReadObservation=Readonly<{kind:'PENDING'|'METADATA_CANDIDATE'|'UNVERIFIED';evidence:Readonly<{kind:'PROCESSING';ownerId:number;videoId:number}|{kind:'UNVERIFIED'}>;playbackVerified:false;canRetryMutation:false}>;
type AttachmentReady=Readonly<{kind:'ATTACHMENT_READY';evidence:Readonly<{kind:'ATTACHMENT_READY';ownerId:number;videoId:number;providerAttachmentReady:true;visibilityConfirmed:true;playbackVerified:false;contractEvidenceSha256:string;readinessEvidenceSha256:string}>;readinessEvidenceSha256:string;playbackVerified:false;canRetryMutation:false}>;
type WallAck=Readonly<{kind:'WALL_ACKNOWLEDGED';wall:Wall;observation:Observation;canRetryMutation:false}>;
type WallRead=Readonly<{kind:'WALL_ATTACHMENT_CONFIRMED';evidence:Readonly<{kind:'WALL_ATTACHMENT_CONFIRMED';ownerId:number;postId:number;fromId:number;attachmentOwnerId:number;attachmentVideoId:number;exactlyOneExpectedVideo:true;captionMatches:true;playbackVerified:false;contractEvidenceSha256:string;readinessEvidenceSha256:string}>;readinessEvidenceSha256:string;playbackVerified:false;canRetryMutation:false}>|Readonly<{kind:'UNVERIFIED';evidence:Readonly<{kind:'UNVERIFIED'}>;playbackVerified:false;canRetryMutation:false}>;
type Loader=(scope:VkVideoScope)=>Promise<VkProductVideoCredential|null>;
type Checked=Readonly<{stage:Stage;leaseId:string;revision:number;untilMs:number;video:Video|null;wall:Wall|null;allocationNonce:string|null}>;
type Runtime=Readonly<{io:Io;loadCredential:Loader}>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const scopeKeys=['publicationId','userId','postId','targetId','accountId','groupId','bindingRevision','connectionGeneration','attempt','mediaId','mediaSha256','mediaBytes','contentFingerprint'] as const;
const unknown=():Observation=>Object.freeze({kind:'UNKNOWN'});
const known=(v:Video):Observation=>Object.freeze({kind:'KNOWN',ownerId:v.ownerId,objectId:v.videoId});
const hold=(code:HoldCode,v?:Video):Hold=>Object.freeze({kind:'HOLD',code,canRetryMutation:false,observation:v?known(v):unknown(),...(v?{video:v}:{})});
function normalizeScope(raw:unknown):VkVideoScope|null {
  try {
    if(!record(raw)||Object.keys(raw).length!==scopeKeys.length)return null;
    const s=Object.fromEntries(scopeKeys.map(k=>[k,field(raw,k)]));
    if(['publicationId','userId','postId','targetId','accountId','mediaId'].some(k=>!validLease(s[k]))||
      !positive(s.groupId)||!positive(s.attempt)||!positive(s.mediaBytes)||s.mediaBytes>VK_VIDEO_MAX_BYTES||
      !Number.isSafeInteger(s.bindingRevision)||Number(s.bindingRevision)<0||!Number.isSafeInteger(s.connectionGeneration)||Number(s.connectionGeneration)<0||
      !hex(s.mediaSha256)||!hex(s.contentFingerprint))return null;
    return Object.freeze(s) as VkVideoScope;
  }catch{return null;}
}
function sameScope(scope:VkVideoScope,raw:unknown):boolean{
  const x=normalizeScope(raw);return !!x&&scopeKeys.every(k=>scope[k]===x[k]);
}
function safeVideo(raw:unknown,group:number):Video|null {
  const ownerId=field(raw,'ownerId'),videoId=field(raw,'videoId');
  return ownerId===-group&&positive(videoId)?Object.freeze({ownerId,videoId}):null;
}
function checkedEffect(scope:VkVideoScope,raw:unknown,stage:Stage,now:number,expectedAutoPublish:0|1,expectedVideo?:unknown):Checked|null {
  try{
    const f=field(raw,'fence'),lease=field(f,'leaseId'),revision=field(f,'revision'),until=field(raw,'untilMs'),phase=field(f,'phase');
    if(field(raw,'kind')!==stage||!sameScope(scope,field(f,'scope'))||typeof lease!=='string'||!uuid.test(lease)||!positive(revision)||!positive(until)||!positive(now)||until<=now||until-now>120000)return null;
    if(stage==='ALLOCATE'){
      if(phase!=='ALLOCATING'||revision!==1||field(raw,'groupId')!==scope.groupId||field(raw,'wallpost')!==0||field(raw,'autoPublish')!==expectedAutoPublish)return null;
      return Object.freeze({stage,leaseId:lease,revision,untilMs:until,video:null,wall:null,allocationNonce:null});
    }
    if(stage==='WALL_POST'||stage==='READ_WALL'){
      const video=safeVideo(expectedVideo,scope.groupId);
      if(!video||revision%2!==1||field(raw,'ownerId')!==video.ownerId)return null;
      if(stage==='WALL_POST'){
        if(phase!=='WALL_IN_FLIGHT'||revision<7||field(raw,'fromGroup')!==1||field(raw,'attachment')!=='video'+video.ownerId+'_'+video.videoId)return null;
        return Object.freeze({stage,leaseId:lease,revision,untilMs:until,video,wall:null,allocationNonce:null});
      }
      const postId=field(raw,'postId');if(phase!=='WALL_READBACK_IN_FLIGHT'||revision<9||until-now>15000||!positive(postId))return null;
      return Object.freeze({stage,leaseId:lease,revision,untilMs:until,video,wall:Object.freeze({ownerId:video.ownerId,postId}),allocationNonce:null});
    }
    const video=safeVideo(raw,scope.groupId),nonce=field(raw,'allocationNonce');
    if(!video)return null;
    if(stage==='UPLOAD'){
      if(phase!=='UPLOAD_IN_FLIGHT'||revision!==3||typeof nonce!=='string'||!uuid.test(nonce)||nonce===lease)return null;
      return Object.freeze({stage,leaseId:lease,revision,untilMs:until,video,wall:null,allocationNonce:nonce});
    }
    if(!['PROCESSING_READ_IN_FLIGHT','UPLOAD_UNCERTAIN_READ_IN_FLIGHT'].includes(String(phase))||revision<5||revision%2!==1||until-now>15000)return null;
    return Object.freeze({stage,leaseId:lease,revision,untilMs:until,video,wall:null,allocationNonce:null});
  }catch{return null;}
}
function credentialValid(c:unknown,scope:VkVideoScope,now:number):c is VkProductVideoCredential{
  const expiry=field(c,'expiresAtMs'),scopes=field(c,'scopes');
  return sameScope(scope,field(c,'scope'))&&validToken(field(c,'accessToken'))&&validToken(field(c,'refreshToken'))&&hex(field(c,'generationSha256'))&&positive(expiry)&&expiry>now+30000&&
    Array.isArray(scopes)&&scopes.length<=64&&['wall','photos','groups','video'].every(x=>scopes.includes(x));
}
function decisionValid(value:unknown,b:DecisionBinding):value is Decision{
  return field(value,'kind')==='APPROVE_AUTHENTICATED_VK_UPLOAD'&&field(value,'providerDataHandlingVerified')===true&&hex(field(value,'evidenceSha256'))&&
    (Object.keys(b) as (keyof DecisionBinding)[]).every(k=>field(value,k)===b[k]);
}
function snapshotBytes(value:unknown,expected:number):Buffer|null {
  try{
    if(!(value instanceof Uint8Array)||!Number.isSafeInteger(expected)||expected<1||expected>VK_VIDEO_MAX_BYTES)return null;
    const proto=Object.getPrototypeOf(Uint8Array.prototype) as object;
    const get=(k:string)=>Object.getOwnPropertyDescriptor(proto,k)?.get?.call(value);
    const size=get('byteLength'),offset=get('byteOffset'),buffer=get('buffer');
    if(size!==expected||!Number.isSafeInteger(offset))return null;
    return Buffer.from(new Uint8Array(buffer,offset,size));
  }catch{return null;}
}
function multipart(bytes:Buffer):{parts:readonly Buffer[];contentType:string}|null{
  // Exactly one retained snapshot; no File/Response copies of the whole
  // product media. A fresh boundary cannot occur in the canonical bytes.
  for(let tries=0;tries<3;tries++){
    const boundary='lentaro-'+randomUUID();if(bytes.includes(boundary))continue;
    return {contentType:'multipart/form-data; boundary='+boundary,parts:[Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="video_file"; filename="video.mp4"\r\nContent-Type: video/mp4\r\n\r\n'),bytes,Buffer.from('\r\n--'+boundary+'--\r\n')]};
  }
  return null;
}
function metadataUrl(value:unknown):boolean{
  try{if(typeof value!=='string'||value.length>8192||/[\s\x00-\x1f\x7f\\]/.test(value))return false;const u=new URL(value);return u.protocol==='https:'&&!!u.hostname&&!u.username&&!u.password;}catch{return false;}
}
function exactCaption(value:unknown):value is string {
  // URLSearchParams and UTF-8 hashing otherwise replace isolated surrogates,
  // making different malformed text appear to match the locked digest.
  return typeof value==='string'&&value.length<=4000&&![...value].some(c=>c.length===1&&/[\uD800-\uDFFF]/.test(c));
}
// Share exact preflight with the native coordinator before any visible allocation.
export { exactCaption as isVkProductWallCaption };
function methodPayload(raw:unknown,keys:readonly string[]):unknown {
  if(!record(raw)||owns(raw,'error')||!owns(raw,'response')||keys.some(k=>owns(raw,k)))return null;
  const payload=field(raw,'response');return record(payload)&&!owns(payload,'error')&&!owns(payload,'response')?payload:null;
}
function readObservation(video:Video,status:number,raw:unknown,wallPolicy?:VkOwnerVideoWallAuthorization,title?:string,operationId?:string,leaseId?:string):ReadObservation|AttachmentReady{
  const reply=inspectVkVideoMethodReply({kind:'read-video',groupId:-video.ownerId,video},status,raw);
  const base={playbackVerified:false as const,canRetryMutation:false as const};
  if(reply.kind==='PENDING'&&reply.code==='VK_VIDEO_PROCESSING')return Object.freeze({...base,kind:'PENDING',evidence:Object.freeze({kind:'PROCESSING',...video})});
  if(reply.code==='VK_VIDEO_READINESS_UNVERIFIED'){
    const items=field(field(raw,'response'),'items');
    const item=Array.isArray(items)&&items.length===1?items[0]:null,duration=field(item,'duration'),files=field(item,'files');
    if(positive(duration)&&(metadataUrl(field(item,'player'))||record(files)&&Object.keys(files).some(k=>metadataUrl(field(files,k))))){
      // Actual V4 same-owner attachment contract: exact named, keyless object,
      // no active processing/private marker and positive metadata. This is
      // readiness to attempt the authorized wall attachment, NOT public or
      // actual playback verification. Never promote generic metadata alone.
      if(wallPolicy&&title&&operationId&&leaseId&&methodPayload(raw,['count','items'])&&field(item,'title')===title&&!owns(item,'access_key')&&(!owns(item,'is_private')||field(item,'is_private')===0)){
        const contractEvidenceSha256=wallPolicy.contractEvidenceSha256;
        const readinessEvidenceSha256=sha(JSON.stringify({kind:'OWNER_EXACT_VIDEO_ATTACHMENT_CANDIDATE',scope:wallPolicy.scope,operationId,leaseId,video,titleSha256:sha(title),duration,contractEvidenceSha256}));
        return Object.freeze({...base,kind:'ATTACHMENT_READY',readinessEvidenceSha256,evidence:Object.freeze({kind:'ATTACHMENT_READY',...video,providerAttachmentReady:true,visibilityConfirmed:true,playbackVerified:false,contractEvidenceSha256,readinessEvidenceSha256})});
      }
      return Object.freeze({...base,kind:'METADATA_CANDIDATE',evidence:Object.freeze({kind:'UNVERIFIED'})});
    }
  }
  return Object.freeze({...base,kind:'UNVERIFIED',evidence:Object.freeze({kind:'UNVERIFIED'})});
}

// Prospective stage-effect variant: current J33 A2 only issues autoPublish=0.
// A future coordinator must durably bind the separate mode before producing 1.
export type VkProductAllocateEffect=VkVideoEffectAfterCommit|Readonly<{kind:'ALLOCATE';groupId:number;wallpost:0;autoPublish:1;fence:VkVideoStageFence;untilMs:number}>;
export type VkProductVideoTransport=Readonly<{
  allocate:(effect:VkProductAllocateEffect)=>Promise<Hold|Allocated>;
  upload:(effect:VkVideoEffectAfterCommit,ticket:unknown)=>Promise<Hold|UploadAck>;
  readVideo:(effect:VkVideoEffectAfterCommit)=>Promise<Hold|ReadObservation|AttachmentReady>;
  wallPost:(effect:VkVideoEffectAfterCommit,expectedVideo:Video,effectiveText:string)=>Promise<Hold|WallAck>;
  readWall:(effect:VkVideoEffectAfterCommit,expectedVideo:Video)=>Promise<Hold|WallRead>;
}>;
function closedTransport(code:HoldCode):VkProductVideoTransport {
  return Object.freeze({allocate:async()=>hold(code),upload:async()=>hold(code),readVideo:async()=>hold(code),wallPost:async()=>hold(code),readWall:async()=>hold(code)});
}
const disabled=()=>closedTransport('TRANSPORT_DISABLED');
function session(input:VkProductVideoTransportOptions,{io,loadCredential}:Runtime,enabled:boolean):VkProductVideoTransport {
  if(!enabled)return disabled();
  const scope=normalizeScope(field(input,'scope')),policy=field(input,'policy'),title=field(input,'videoTitle');
  const reserveIntent=field(input,'reserveIntent'),authorize=field(input,'authorize'),reviewOrigin=field(input,'reviewOrigin'),cancel=field(input,'isCancelled');
  const valid=!!scope&&field(policy,'kind')==='OWNER_AUTHORIZED_EXACT_DESTINATION'&&sameScope(scope,field(policy,'scope'))&&hex(field(policy,'mediaReceiptSha256'))&&hex(field(policy,'authorizationEvidenceSha256'))&&isVkVideoTitle(title)&&field(policy,'videoTitleSha256')===sha(title)&&field(policy,'providerDataHandlingVerified')===true&&
    typeof reserveIntent==='function'&&typeof authorize==='function'&&typeof reviewOrigin==='function'&&(cancel===undefined||typeof cancel==='function');
  if(!valid||!scope)return closedTransport('INVALID_PRODUCT_SCOPE');
  const hasVisibility=owns(policy,'videoVisibilityAuthorization'),rawVisibility=field(policy,'videoVisibilityAuthorization');
  // An explicit but invalid authorization is a hard denial, never downgraded
  // to a different user action. The scope is bound independently of title.
  const visibility=hasVisibility&&record(rawVisibility)&&Object.keys(rawVisibility).length===4&&field(rawVisibility,'kind')==='OWNER_AUTHORIZED_VIDEO_VISIBLE'&&sameScope(scope,field(rawVisibility,'scope'))&&field(rawVisibility,'videoTitleSha256')===sha(title)&&hex(field(rawVisibility,'evidenceSha256'))?
    Object.freeze({kind:'OWNER_AUTHORIZED_VIDEO_VISIBLE' as const,scope,videoTitleSha256:sha(title),evidenceSha256:field(rawVisibility,'evidenceSha256') as string}):undefined;
  if(hasVisibility&&!visibility)return closedTransport('INVALID_PRODUCT_SCOPE');
  const autoPublish:0|1=visibility?1:0,videoVisibilityEvidenceSha256=visibility?.evidenceSha256??null;
  const hasWall=owns(policy,'wallPublicationAuthorization'),rawWall=field(policy,'wallPublicationAuthorization');
  const wallPolicy=hasWall&&visibility&&record(rawWall)&&Object.keys(rawWall).length===5&&field(rawWall,'kind')==='OWNER_AUTHORIZED_VIDEO_WALL'&&sameScope(scope,field(rawWall,'scope'))&&hex(field(rawWall,'captionSha256'))&&field(rawWall,'videoVisibilityEvidenceSha256')===videoVisibilityEvidenceSha256&&hex(field(rawWall,'contractEvidenceSha256'))?
    Object.freeze({kind:'OWNER_AUTHORIZED_VIDEO_WALL' as const,scope,captionSha256:field(rawWall,'captionSha256') as string,videoVisibilityEvidenceSha256:visibility.evidenceSha256,contractEvidenceSha256:field(rawWall,'contractEvidenceSha256') as string}):undefined;
  if(hasWall&&!wallPolicy)return closedTransport('INVALID_PRODUCT_SCOPE');
  const p:ScopePolicy=Object.freeze({kind:'OWNER_AUTHORIZED_EXACT_DESTINATION',scope,mediaReceiptSha256:field(policy,'mediaReceiptSha256') as string,authorizationEvidenceSha256:field(policy,'authorizationEvidenceSha256') as string,videoTitleSha256:field(policy,'videoTitleSha256') as string,providerDataHandlingVerified:true,...(visibility?{videoVisibilityAuthorization:visibility}:{}),...(wallPolicy?{wallPublicationAuthorization:wallPolicy}:{})});
  // Do not change stable operation identity when visibility consent changes;
  // a new mode/lease must never reserve a second allocation of same attempt.
  const operationId=sha(JSON.stringify(scope)),scopeSha256=operationId;
  let bytes=snapshotBytes(field(input,'bytes'),scope.mediaBytes);
  const mediaValid=!!bytes&&bytes.length>=12&&bytes.subarray(4,8).toString('ascii')==='ftyp'&&sha(bytes)===scope.mediaSha256;
  if(!mediaValid)bytes=null;
  const used=new Set<string>();let began=false;
  let pending:{ticket:object;destination:Destination;video:Video;alloc:Checked;generation:string;at:number;proof:Proof;timer:ReturnType<typeof setTimeout>}|null=null;
  const isCancelled=()=>typeof cancel==='function'&&cancel()===true;
  const fresh=(at:number)=>{const age=io.now()-at;return Number.isFinite(age)&&age>=0&&age<TICKET_MS;};
  const get=async()=>{const c=await bounded(()=>loadCredential(scope),4000);return credentialValid(c,scope,io.nowMs())?c:null;};
  const intent=(e:Checked,c:VkProductVideoCredential,hostSha256:string|null=null,reviewEvidenceSha256:string|null=null):Intent=>Object.freeze({operationId,scope,stage:e.stage,leaseId:e.leaseId,untilMs:e.untilMs,revision:e.revision,credentialGenerationSha256:c.generationSha256,videoTitleSha256:p.videoTitleSha256,autoPublish,videoVisibilityEvidenceSha256,video:e.video,wall:e.wall,captionSha256:wallPolicy?.captionSha256??null,wallContractEvidenceSha256:wallPolicy?.contractEvidenceSha256??null,allocationNonce:e.allocationNonce,hostSha256,reviewEvidenceSha256});
  const admit=async(i:Intent)=>io.nowMs()<i.untilMs&&await bounded(()=>authorize(i),4000)===true&&await bounded(()=>reserveIntent(i),4000)===true;
  const recheck=async(i:Intent,c:VkProductVideoCredential)=>{
    if(io.nowMs()>=i.untilMs||await authorize(i)!==true)return false;
    const current=await get();
    if(!current||current.generationSha256!==c.generationSha256||current.accessToken!==c.accessToken||current.refreshToken!==c.refreshToken||io.nowMs()>=i.untilMs)return false;
    // The credential load is asynchronous; current billing, media, title or
    // destination authorization may have changed without rotating the token.
    return await authorize(i)===true&&io.nowMs()<i.untilMs&&credentialValid(current,scope,io.nowMs());
  };
  const apiBody=(op:Parameters<typeof encodeVkVideoMethod>[1],token:string)=>{const form=new URLSearchParams(encodeVkVideoMethod(scope.groupId,op).form);form.set('access_token',token);form.set('v','5.199');return Buffer.from(form.toString());};
  const timeout=(e:Checked,cap:number)=>Math.max(1,Math.min(cap,e.untilMs-io.nowMs()));
  return Object.freeze({
    async allocate(effect:VkProductAllocateEffect):Promise<Hold|Allocated>{
      if(began)return hold('LEASE_SPENT');began=true;
      const e=checkedEffect(scope,effect,'ALLOCATE',io.nowMs(),autoPublish);if(!e)return hold('LEASE_UNVERIFIED');
      if(!bytes||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')return hold('INVALID_PRODUCT_SCOPE');
      used.add(e.leaseId);let v:Video|undefined,attempted=false;
      try{
        const c=await get();if(!c)return hold('CREDENTIAL_UNVERIFIED');
        const i=intent(e,c);if(!await admit(i))return hold('INTENT_UNVERIFIED');
        const body=apiBody({kind:'allocate',name:title,autoPublish},c.accessToken);attempted=true;
        const r=await pinnedJson(io,{hostname:API_HOST,path:'/method/video.save'},'application/x-www-form-urlencoded',body,()=>recheck(i,c),isCancelled,timeout(e,20000));
        if(!r.started)return hold('ALLOCATION_NOT_DISPATCHED');
        if(r.status!==200||!record(r.raw)||owns(r.raw,'error')||!owns(r.raw,'response')||['owner_id','video_id','upload_url','access_key'].some(k=>owns(r.raw,k)))return hold('ALLOCATION_ACK_UNCERTAIN');
        const env=field(r.raw,'response');if(!record(env)||owns(env,'error')||owns(env,'response'))return hold('ALLOCATION_ACK_UNCERTAIN');
        v=allocation(r.raw,scope.groupId);if(!v)return hold('ALLOCATION_IDENTITY_UNVERIFIED');
        const hasKey=owns(env,'access_key'),objectKey=field(env,'access_key');
        if(hasKey&&(typeof objectKey!=='string'||!objectKey.length||objectKey.length>8192||/[\s\x00-\x1f\x7f]/.test(objectKey)||objectKey.includes(c.accessToken)||objectKey.includes(c.refreshToken)))return hold('ACCESS_KEY_INVALID',v);
        const dest=destination(field(env,'upload_url'),[c.accessToken,c.refreshToken]);if(!dest)return hold('UPLOAD_URL_INVALID',v);
        const ticket=Object.freeze(Object.create(null)) as object,at=io.now();
        const proof:Proof=Object.freeze({kind:'VERIFIED_IN_MEMORY',allocationNonce:e.leaseId,...v,expiresAtMs:io.nowMs()+TICKET_MS});
        const timer=setTimeout(()=>{if(pending?.ticket===ticket){pending=null;bytes=null;}},TICKET_MS);timer.unref();
        pending={ticket,destination:dest,video:v,alloc:e,generation:c.generationSha256,at,proof,timer};
        return Object.freeze({kind:'ALLOCATED',observation:known(v),video:v,uploadProof:proof,ticket,canRetryMutation:false});
      }catch{return hold(attempted?'ALLOCATION_ACK_UNCERTAIN':'ALLOCATION_NOT_DISPATCHED',v);}finally{if(!pending)bytes=null;}
    },
    async upload(effect:VkVideoEffectAfterCommit,ticket:unknown):Promise<Hold|UploadAck>{
      if(!pending||pending.ticket!==ticket)return hold('TICKET_SPENT');
      const q=pending;pending=null;clearTimeout(q.timer);
      const media=bytes;bytes=null; // consume capability before all await/validation
      const e=checkedEffect(scope,effect,'UPLOAD',io.nowMs(),autoPublish);
      if(!e||!e.video||e.video.ownerId!==q.video.ownerId||e.video.videoId!==q.video.videoId||e.allocationNonce!==q.alloc.leaseId||e.leaseId===q.alloc.leaseId||used.has(e.leaseId))return hold('LEASE_UNVERIFIED');
      used.add(e.leaseId);
      if(!media||!fresh(q.at)||q.proof.expiresAtMs<=io.nowMs())return hold('UPLOAD_ORIGIN_UNVERIFIED');
      let dispatched=false;
      try{
        const c=await get();if(!c||c.generationSha256!==q.generation)return hold('CREDENTIAL_UNVERIFIED');
        const binding:DecisionBinding=Object.freeze({operationId,scopeSha256,allocationLeaseId:q.alloc.leaseId,uploadLeaseId:e.leaseId,...q.video,hostSha256:q.destination.hostSha256,mediaSha256:scope.mediaSha256,mediaBytes:scope.mediaBytes,mediaReceiptSha256:p.mediaReceiptSha256,authorizationEvidenceSha256:p.authorizationEvidenceSha256,videoTitleSha256:p.videoTitleSha256,autoPublish,videoVisibilityEvidenceSha256,credentialGenerationSha256:c.generationSha256,reviewId:randomUUID()});
        const d=await bounded(()=>reviewOrigin(Object.freeze({hostname:q.destination.hostname,provider:'AUTHENTICATED_VIDEO_SAVE',decisionBinding:binding})),Math.min(TICKET_MS,timeout(e,TICKET_MS)));
        if(!decisionValid(d,binding)||!fresh(q.at))return hold('UPLOAD_ORIGIN_UNVERIFIED');
        const i=intent(e,c,q.destination.hostSha256,d.evidenceSha256);if(!await admit(i))return hold('INTENT_UNVERIFIED');
        const body=multipart(media);if(!body||!fresh(q.at)||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')return hold('UPLOAD_NOT_DISPATCHED');
        const r=await pinnedJson(io,q.destination,body.contentType,body.parts,async()=>fresh(q.at)&&q.proof.expiresAtMs>io.nowMs()&&await recheck(i,c)&&fresh(q.at),isCancelled,timeout(e,100000));
        dispatched=r.started;if(!r.started)return hold('UPLOAD_NOT_DISPATCHED');
        if(r.status!==200||!uploadAck(r.raw,q.video))return hold('UPLOAD_ACK_UNCERTAIN');
        return Object.freeze({kind:'UPLOAD_ACKNOWLEDGED',observation:known(q.video),video:q.video,canRetryMutation:false});
      }catch{return hold(dispatched?'UPLOAD_ACK_UNCERTAIN':'UPLOAD_NOT_DISPATCHED');}
    },
    async readVideo(effect:VkVideoEffectAfterCommit):Promise<Hold|ReadObservation|AttachmentReady>{
      const e=checkedEffect(scope,effect,'READ_VIDEO',io.nowMs(),autoPublish);if(!e||!e.video)return hold('LEASE_UNVERIFIED');
      if(used.has(e.leaseId))return hold('LEASE_SPENT');used.add(e.leaseId);
      try{
        if(process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')return hold('CREDENTIAL_UNVERIFIED');
        const c=await get();if(!c)return hold('CREDENTIAL_UNVERIFIED');
        const i=intent(e,c);if(!await admit(i))return hold('INTENT_UNVERIFIED');
        const r=await pinnedJson(io,{hostname:API_HOST,path:'/method/video.get'},'application/x-www-form-urlencoded',apiBody({kind:'read-video',video:e.video},c.accessToken),()=>recheck(i,c),isCancelled,timeout(e,15000));
        return readObservation(e.video,r.status,r.raw,wallPolicy,title,operationId,e.leaseId);
      }catch{return readObservation(e.video,0,null);}
    },
    async wallPost(effect:VkVideoEffectAfterCommit,expectedVideo:Video,effectiveText:string):Promise<Hold|WallAck>{
      if(!wallPolicy||!exactCaption(effectiveText)||sha(effectiveText)!==wallPolicy.captionSha256)return hold('WALL_AUTHORIZATION_UNVERIFIED');
      const e=checkedEffect(scope,effect,'WALL_POST',io.nowMs(),autoPublish,expectedVideo);if(!e||!e.video)return hold('LEASE_UNVERIFIED');
      if(used.has(e.leaseId))return hold('LEASE_SPENT');used.add(e.leaseId);
      let attempted=false;
      try{
        if(process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')return hold('CREDENTIAL_UNVERIFIED');
        const c=await get();if(!c)return hold('CREDENTIAL_UNVERIFIED');const i=intent(e,c);if(!await admit(i))return hold('INTENT_UNVERIFIED');
        // Stable GUID only supplements the committed one-operation mutation
        // lease. Never replay a wall call after any later uncertainty.
        const form=apiBody({kind:'post',video:e.video,text:effectiveText,publicationId:'lentaro-vk-video-'+operationId},c.accessToken);attempted=true;
        const r=await pinnedJson(io,{hostname:API_HOST,path:'/method/wall.post'},'application/x-www-form-urlencoded',form,()=>recheck(i,c),isCancelled,timeout(e,20000));
        if(!r.started)return hold('WALL_NOT_DISPATCHED');
        if(!methodPayload(r.raw,['post_id','owner_id','items']))return hold('WALL_ACK_UNCERTAIN');
        const reply=inspectVkVideoMethodReply({kind:'post',groupId:scope.groupId},r.status,r.raw);
        if(reply.code!=='VK_VIDEO_WALL_READBACK_REQUIRED'||reply.wall?.ownerId!==-scope.groupId||!positive(reply.wall.postId))return hold('WALL_ACK_UNCERTAIN');
        const wall=Object.freeze({ownerId:reply.wall.ownerId,postId:reply.wall.postId});
        return Object.freeze({kind:'WALL_ACKNOWLEDGED',wall,observation:Object.freeze({kind:'KNOWN',ownerId:wall.ownerId,objectId:wall.postId}),canRetryMutation:false});
      }catch{return hold(attempted?'WALL_ACK_UNCERTAIN':'WALL_NOT_DISPATCHED');}
    },
    async readWall(effect:VkVideoEffectAfterCommit,expectedVideo:Video):Promise<Hold|WallRead>{
      if(!wallPolicy)return hold('WALL_AUTHORIZATION_UNVERIFIED');
      const e=checkedEffect(scope,effect,'READ_WALL',io.nowMs(),autoPublish,expectedVideo);if(!e||!e.video||!e.wall)return hold('LEASE_UNVERIFIED');
      if(used.has(e.leaseId))return hold('LEASE_SPENT');used.add(e.leaseId);
      const unverified=():WallRead=>Object.freeze({kind:'UNVERIFIED',evidence:Object.freeze({kind:'UNVERIFIED'}),playbackVerified:false,canRetryMutation:false});
      try{
        if(process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')return hold('CREDENTIAL_UNVERIFIED');
        const c=await get();if(!c)return hold('CREDENTIAL_UNVERIFIED');const i=intent(e,c);if(!await admit(i))return hold('INTENT_UNVERIFIED');
        const r=await pinnedJson(io,{hostname:API_HOST,path:'/method/wall.getById'},'application/x-www-form-urlencoded',apiBody({kind:'read-wall',wall:e.wall},c.accessToken),()=>recheck(i,c),isCancelled,timeout(e,15000));
        const payload=methodPayload(r.raw,['post_id','owner_id','items']);if(!payload)return unverified();
        const reply=inspectVkVideoMethodReply({kind:'read-wall',groupId:scope.groupId,video:e.video,wall:e.wall},r.status,r.raw),items=field(payload,'items');
        const item=Array.isArray(items)&&items.length===1?items[0]:null,text=field(item,'text');
        if(reply.code!=='VK_VIDEO_PLAYBACK_UNVERIFIED'||reply.wall?.ownerId!==e.wall.ownerId||reply.wall.postId!==e.wall.postId||reply.video?.ownerId!==e.video.ownerId||reply.video.videoId!==e.video.videoId||!exactCaption(text)||sha(text)!==wallPolicy.captionSha256)return unverified();
        const contractEvidenceSha256=wallPolicy.contractEvidenceSha256;
        const readinessEvidenceSha256=sha(JSON.stringify({kind:'EXACT_WALL_ATTACHMENT',scope,operationId,leaseId:e.leaseId,wall:e.wall,video:e.video,captionSha256:wallPolicy.captionSha256,contractEvidenceSha256}));
        return Object.freeze({kind:'WALL_ATTACHMENT_CONFIRMED',readinessEvidenceSha256,playbackVerified:false,canRetryMutation:false,evidence:Object.freeze({kind:'WALL_ATTACHMENT_CONFIRMED',...e.wall,fromId:e.wall.ownerId,attachmentOwnerId:e.video.ownerId,attachmentVideoId:e.video.videoId,exactlyOneExpectedVideo:true,captionMatches:true,playbackVerified:false,contractEvidenceSha256,readinessEvidenceSha256})});
      }catch{return unverified();}
    },
  });
}
// Native path remains hard OFF until actual product admission, customer-media
// policy and full accepted integration separately reviewed. No wall method.
export function createVkProductVideoTransport(options:VkProductVideoTransportOptions):VkProductVideoTransport{
  if(!LIVE_ENABLED)return disabled();
  return session(options,{io:nativeIo,loadCredential:async s=>(await import('./product-credentials.ts')).loadScopedVkProductVideoCredential(s)},true);
}
export function createOfflineVkProductVideoTransport(options:VkProductVideoTransportOptions,runtime:Runtime):VkProductVideoTransport {
  return process.env.NODE_ENV==='test'?session(options,runtime,true):disabled();
}

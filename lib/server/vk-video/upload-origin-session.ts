// Dormant capability for an independently authorized, nonprivate synthetic VK
// upload. No product import/caller, no wall.post, no credentials or URL exposed.
// This native entrypoint is HARD DISABLED pending explicit future integration.
import { createHash, randomUUID } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import { request, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { checkServerIdentity, type TLSSocket } from 'node:tls';
import { encodeVkVideoMethod, encodeVkVideoUpload } from './wire-format.ts';

const LIVE_ENABLED = false;
const MAX_MEDIA = 512 * 1024, MAX_JSON = 65536, TICKET_MS = 90000;
const API_HOST = 'api.vk.com';
type Pin = Readonly<{mediaBytes:number;mediaSha256:string}>;
// Trusted deployment/owner policy, not HTTP/user-supplied input. A stable
// operation ID must be durably unique even if leases/processes later change.
export type SyntheticUploadPolicy = Readonly<Pin & {groupId:number;operationId:string;mediaReceiptSha256:string;nonPrivateSyntheticApproved:true}>;
type Video = Readonly<{ownerId:number;videoId:number}>;
type Intent = Readonly<Pin & {operationId:string;mediaReceiptSha256:string;stage:'ALLOCATE'|'UPLOAD';leaseId:string;groupId:number;video:Video|null;hostSha256:string|null;reviewEvidenceSha256:string|null}>;
type Binding = Readonly<Pin & Video & {operationId:string;mediaReceiptSha256:string;leaseId:string;hostSha256:string;reviewId:string}>;
type Decision = Readonly<Binding & {kind:'APPROVE_SYNTHETIC_ONLY';syntheticOnly:true;evidenceSha256:string}>;
type Review = Readonly<{hostname:string;provider:'AUTHENTICATED_VIDEO_SAVE';decisionBinding:Binding}>;
// Trusted, server-side callbacks only: reserveIntent must durably and uniquely
// reserve each allocation/upload for this stable operationId, regardless of lease;
// authorize rechecks the owner,
// current grant, same lease and exact explicit test scope just before wire I/O.
// reviewOrigin is a PRIVATE reviewer: inspect hostname ownership/provenance and
// return a narrowly authorized decision. Never log Review or expose to clients.
export type SyntheticUploadOptions = Readonly<{
  groupId:number;leaseId:string;bytes:Uint8Array;accessToken:string;refreshToken:string;
  reserveIntent:(intent:Intent)=>boolean|Promise<boolean>;
  authorize:(intent:Intent)=>boolean|Promise<boolean>;
  reviewOrigin:(review:Review)=>Decision|null|Promise<Decision|null>;
  isCancelled?:()=>boolean;
}>;
type Io = Readonly<{
  resolve4:(hostname:string)=>Promise<readonly string[]>;
  makeRequest:(options:RequestOptions,callback:(response:IncomingMessage)=>void)=>ClientRequest;
  now:()=>number;
}>;
const nativeIo:Io = Object.freeze({resolve4,makeRequest:(options,cb)=>request(options,cb),now:()=>performance.now()});
type HoldCode = 'TRANSPORT_DISABLED'|'INVALID_SYNTHETIC_SCOPE'|'TICKET_SPENT'|'INTENT_UNVERIFIED'|
  'ALLOCATION_NOT_DISPATCHED'|'ALLOCATION_ACK_UNCERTAIN'|'ALLOCATION_IDENTITY_UNVERIFIED'|'UPLOAD_URL_INVALID'|'ACCESS_KEY_INVALID'|
  'UPLOAD_ORIGIN_UNVERIFIED'|'UPLOAD_NOT_DISPATCHED'|'UPLOAD_ACK_UNCERTAIN';
type Hold = Readonly<{kind:'HOLD';code:HoldCode;canRetryMutation:false;video?:Video}>;
type ReviewRequired = Readonly<{kind:'REVIEW_REQUIRED';code:'UPLOAD_ORIGIN_UNVERIFIED';canRetryMutation:false;video:Video;ticket:object;decisionBinding:Binding;accessKeyPresent:boolean;queryPresent:boolean}>;
type UploadAck = Readonly<{kind:'UPLOAD_ACKNOWLEDGED';canRetryMutation:false;video:Video}>;
const hold=(code:HoldCode,video?:Video):Hold=>Object.freeze({kind:'HOLD',code,canRetryMutation:false,...(video?{video}:{})});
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
const validToken=(s:unknown):s is string=>typeof s==='string'&&s.length>=16&&s.length<=8192&&!/[\s\x00-\x1f\x7f]/.test(s);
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
async function pinnedJson(io:Io,d:{hostname:string;path:string},contentType:string,body:Buffer,beforeWrite:()=>Promise<boolean>,isCancelled:()=>boolean):Promise<Exchange> {
  let started=false;
  try {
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
          checkServerIdentity:(_,cert)=>checkServerIdentity(d.hostname,cert),headers:{host:d.hostname,'content-type':contentType,'content-length':String(body.length)}},res=>{
          if(!started||res.statusCode!==200){res.destroy();return finish(started?(res.statusCode??0):0);}
          const chunks:Buffer[]=[];let n=0;
          res.on('data',(x:Buffer)=>{n+=x.length;if(n>MAX_JSON){res.destroy();return finish(0);}chunks.push(x);});
          res.once('end',()=>{try{finish(200,JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));}catch{finish(0);}});
          res.once('error',()=>finish(0));res.once('aborted',()=>finish(0));res.once('close',()=>finish(0));
        });
        timer=setTimeout(()=>finish(0),20000);
        req.once('socket',socket=>{
          const tls=socket as TLSSocket;
          tls.once('secureConnect',async()=>{
            try {
              if(complete||started||!tls.authorized||tls.remoteAddress!==ip||checkServerIdentity(d.hostname,tls.getPeerCertificate()))return finish(0);
              if(await bounded(beforeWrite,4000)!==true||complete||started||tls.destroyed||isCancelled())return finish(0);
              // First HTTP write ONLY after actual certificate+peer and fresh
              // authorization on this socket. Unknown after entering end().
              started=true;req?.end(body);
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
function approved(raw:unknown,b:Binding):raw is Decision {
  return field(raw,'kind')==='APPROVE_SYNTHETIC_ONLY'&&field(raw,'syntheticOnly')===true&&hex(field(raw,'evidenceSha256'))&&
    (Object.keys(b) as (keyof Binding)[]).every(k=>field(raw,k)===b[k]);
}

function session(input:SyntheticUploadOptions,policy:SyntheticUploadPolicy,io:Io,enabled:boolean){
  // Pin exact synthetic bytes BEFORE any allocation, canonical snapshot; no
  // caller-provided File, URL, provider response, arbitrary media or host.
  if(!enabled)return Object.freeze({begin:async():Promise<Hold|ReviewRequired>=>hold('TRANSPORT_DISABLED'),upload:async(ticket:unknown):Promise<Hold|UploadAck>=>{void ticket;return hold('TRANSPORT_DISABLED');}});
  const {groupId,leaseId,reserveIntent,authorize,reviewOrigin}=input;
  const isCancelled=input.isCancelled??(()=>false);
  const {operationId,mediaReceiptSha256,mediaBytes,mediaSha256}=policy;
  let access=input.accessToken,refresh=input.refreshToken;
  const valid=enabled&&positive(groupId)&&groupId===policy.groupId&&validLease(operationId)&&hex(mediaReceiptSha256)&&policy.nonPrivateSyntheticApproved===true&&validLease(leaseId)&&validToken(access)&&validToken(refresh)&&
    typeof reserveIntent==='function'&&typeof authorize==='function'&&typeof reviewOrigin==='function'&&
    positive(mediaBytes)&&mediaBytes<=MAX_MEDIA&&hex(mediaSha256)&&input.bytes instanceof Uint8Array&&input.bytes.length===mediaBytes;
  const bytes=valid?Uint8Array.from(input.bytes):new Uint8Array();
  const media=Object.freeze({mediaBytes,mediaSha256});
  let began=false;
  let pending:{ticket:object;destination:Destination;video:Video;binding:Binding;at:number;timer:ReturnType<typeof setTimeout>}|null=null;
  const intent=(stage:Intent['stage'],video:Video|null,hostSha256:string|null,reviewEvidenceSha256:string|null):Intent=>Object.freeze({...media,operationId,mediaReceiptSha256,groupId,leaseId,stage,video,hostSha256,reviewEvidenceSha256});
  const fresh=(at:number)=>{const age=io.now()-at;return Number.isFinite(age)&&age>=0&&age<TICKET_MS;};
  return Object.freeze({
    async begin():Promise<Hold|ReviewRequired>{
      if(!enabled)return hold('TRANSPORT_DISABLED');
      if(began)return hold('TICKET_SPENT');began=true;
      let allocatedVideo:Video|undefined,transportAttempted=false;
      try {
        if(!valid||sha(bytes)!==media.mediaSha256||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')return hold('INVALID_SYNTHETIC_SCOPE');
        // Validate exact media format prior to allocating. No second allocation
        // even when a failure occurred before first wire write.
        try{await encodeVkVideoUpload(new File([bytes],'video.mp4',{type:'video/mp4'}),media);}catch{return hold('INVALID_SYNTHETIC_SCOPE');}
        const i=intent('ALLOCATE',null,null,null);
        if(await bounded(()=>authorize(i),4000)!==true||await bounded(()=>reserveIntent(i),4000)!==true)return hold('INTENT_UNVERIFIED');
        const body=new URLSearchParams(encodeVkVideoMethod(groupId,{kind:'allocate'}).form);
        body.set('access_token',access);body.set('v','5.199');
        transportAttempted=true;
        const r=await pinnedJson(io,{hostname:API_HOST,path:'/method/video.save'},'application/x-www-form-urlencoded',Buffer.from(body.toString()),async()=>await authorize(i)===true,isCancelled);
        if(!r.started)return hold('ALLOCATION_NOT_DISPATCHED');
        if(r.status!==200||!record(r.raw)||owns(r.raw,'error')||!owns(r.raw,'response')||
            ['owner_id','video_id','upload_url','access_key'].some(k=>owns(r.raw,k)))return hold('ALLOCATION_ACK_UNCERTAIN');
        const envelope=field(r.raw,'response');
        if(!record(envelope)||owns(envelope,'error')||owns(envelope,'response'))return hold('ALLOCATION_ACK_UNCERTAIN');
        const video=allocation(r.raw,groupId);if(!video)return hold('ALLOCATION_IDENTITY_UNVERIFIED');allocatedVideo=video;
        const payload=field(r.raw,'response'),keyPresent=owns(payload,'access_key'),key=field(payload,'access_key');
        if(keyPresent&&(typeof key!=='string'||!key.length||key.length>8192||/[\s\x00-\x1f\x7f]/.test(key)||key.includes(access)||key.includes(refresh)))return hold('ACCESS_KEY_INVALID',video);
        const dest=destination(field(payload,'upload_url'),[access,refresh]);
        if(!dest)return hold('UPLOAD_URL_INVALID',video);
        // Never expose raw URL, token or key; don't retain the object key at all.
        const ticket=Object.freeze(Object.create(null)) as object;
        const binding=Object.freeze({...media,...video,operationId,mediaReceiptSha256,leaseId,hostSha256:dest.hostSha256,reviewId:randomUUID()});
        const at=io.now();const timer=setTimeout(()=>{if(pending?.ticket===ticket)pending=null;},TICKET_MS);timer.unref();
        pending={ticket,destination:dest,video,binding,at,timer};
        return Object.freeze({kind:'REVIEW_REQUIRED',code:'UPLOAD_ORIGIN_UNVERIFIED',canRetryMutation:false,video,ticket,decisionBinding:binding,accessKeyPresent:keyPresent,queryPresent:dest.queryPresent});
      }catch{return hold(transportAttempted?'ALLOCATION_ACK_UNCERTAIN':'ALLOCATION_NOT_DISPATCHED',allocatedVideo);}
      finally{access='';refresh='';}
    },
    async upload(ticket:unknown):Promise<Hold|UploadAck>{
      if(!enabled)return hold('TRANSPORT_DISABLED');
      if(!pending||pending.ticket!==ticket)return hold('TICKET_SPENT');
      // Consume actual ticket synchronously before reviewer/transport awaits.
      // A copied/serialized/mismatched ticket is not a capability.
      const p=pending;pending=null;clearTimeout(p.timer);
      let dispatched=false;
      try {
        if(!fresh(p.at))return hold('UPLOAD_ORIGIN_UNVERIFIED',p.video);
        const review=Object.freeze({hostname:p.destination.hostname,provider:'AUTHENTICATED_VIDEO_SAVE' as const,decisionBinding:p.binding});
        const d=await bounded(()=>reviewOrigin(review),TICKET_MS);
        if(!approved(d,p.binding)||!fresh(p.at))return hold('UPLOAD_ORIGIN_UNVERIFIED',p.video);
        const proof=field(d,'evidenceSha256');if(!hex(proof))return hold('UPLOAD_ORIGIN_UNVERIFIED',p.video);
        const i=intent('UPLOAD',p.video,p.destination.hostSha256,proof);
        if(await bounded(()=>authorize(i),4000)!==true||await bounded(()=>reserveIntent(i),4000)!==true)return hold('INTENT_UNVERIFIED',p.video);
        const form=await encodeVkVideoUpload(new File([bytes],'video.mp4',{type:'video/mp4'}),media);
        const encoded=new Response(form),contentType=encoded.headers.get('content-type'),body=Buffer.from(await encoded.arrayBuffer());
        if(!contentType?.startsWith('multipart/form-data; boundary=')||body.length>MAX_MEDIA+4096||!fresh(p.at)||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')return hold('UPLOAD_NOT_DISPATCHED',p.video);
        const r=await pinnedJson(io,p.destination,contentType,body,async()=>fresh(p.at)&&await authorize(i)===true&&fresh(p.at),isCancelled);
        dispatched=r.started;
        if(!r.started)return hold('UPLOAD_NOT_DISPATCHED',p.video);
        if(r.status!==200||!uploadAck(r.raw,p.video))return hold('UPLOAD_ACK_UNCERTAIN',p.video);
        // An ACK is not READY, playback, wall.post, or a published Lentaro row.
        return Object.freeze({kind:'UPLOAD_ACKNOWLEDGED',canRetryMutation:false,video:p.video});
      }catch{return hold(dispatched?'UPLOAD_ACK_UNCERTAIN':'UPLOAD_NOT_DISPATCHED',p.video);}
    },
  });
}

/** No native dispatch in the current source, even if a caller imports this. */
export function createVkSyntheticUploadSession(options:SyntheticUploadOptions,policy:SyntheticUploadPolicy){return session(options,policy,nativeIo,LIVE_ENABLED);}
/** Test seam only. Explicit fake I/O and fixture pin; no default real I/O. */
export function createOfflineVkSyntheticUploadSession(options:SyntheticUploadOptions,fixturePolicy:SyntheticUploadPolicy,io:Io){return session(options,fixturePolicy,io,process.env.NODE_ENV==='test');}

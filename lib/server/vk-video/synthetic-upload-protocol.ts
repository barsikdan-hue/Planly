// Standalone one-shot synthetic protocol, not the product stage repository.
// NO native execution, provider credentials, URLs, keys, tickets or hostnames
// ever persisted here. The approved stable operation marker is never reused.
import { createHash } from 'node:crypto';
import { constants, closeSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createVkSyntheticUploadSession, type SyntheticUploadOptions, type SyntheticUploadPolicy } from './upload-origin-session.ts';
import { journalDirectoryIdentity, journalRootPinDigest, normalizeJournalRootPin, readLinuxJournalChain, sameJournalDirectory, verifyJournalRootPin, type JournalRootPin } from './journal-root-pin.ts';

const LIVE_ENABLED=false;
const MAX_MEDIA=512*1024;
const files=['00-admission.json','10-allocate-intent.json','20-allocation-settlement.json','30-origin-review.json','40-upload-intent.json','50-upload-settlement.json','99-terminal.json'] as const;
type JournalFile=typeof files[number];
type Writer=Readonly<{rootPinSha256:string;isCurrent:()=>boolean;writeExclusive:(name:JournalFile,raw:string)=>boolean;close?:()=>void}>;
type Store=Readonly<{claim:(operationSha256:string)=>Writer|null}>;
type Factory=(options:SyntheticUploadOptions,policy:SyntheticUploadPolicy)=>ReturnType<typeof createVkSyntheticUploadSession>;
type Intent=Parameters<SyntheticUploadOptions['reserveIntent']>[0];
type Review=Parameters<SyntheticUploadOptions['reviewOrigin']>[0];
type Binding=Review['decisionBinding'];
type Decision=NonNullable<Awaited<ReturnType<SyntheticUploadOptions['reviewOrigin']>>>;
type Video=Readonly<{ownerId:number;videoId:number}>;
type OwnerOptions=Readonly<Omit<SyntheticUploadOptions,'reserveIntent'|'reviewOrigin'|'isCancelled'> & {reviewOrigin?:SyntheticUploadOptions['reviewOrigin'];signal?:AbortSignal}>;
const holdCodes=['TRANSPORT_DISABLED','INVALID_SYNTHETIC_SCOPE','TICKET_SPENT','INTENT_UNVERIFIED','ALLOCATION_NOT_DISPATCHED','ALLOCATION_ACK_UNCERTAIN','ALLOCATION_IDENTITY_UNVERIFIED','UPLOAD_URL_INVALID','ACCESS_KEY_INVALID','UPLOAD_ORIGIN_UNVERIFIED','UPLOAD_NOT_DISPATCHED','UPLOAD_ACK_UNCERTAIN'] as const;
type TransportCode=typeof holdCodes[number];
type ProtocolCode=TransportCode|'PROTOCOL_DISABLED'|'OPERATION_MARKER_HOLD'|'JOURNAL_HOLD'|'PROTOCOL_RESULT_INVALID'|'CANCELLED_BEFORE_ALLOCATION'|'CANCELLED_BEFORE_UPLOAD';
type Outcome=Readonly<{kind:'HOLD'|'UPLOAD_ACKNOWLEDGED';code?:ProtocolCode;canRetryMutation:false;video?:Video;journalSettled:boolean;cancellationObserved:boolean}>;
const sha=(x:string|Uint8Array)=>createHash('sha256').update(x).digest('hex');
const hex=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const id=(s:unknown):s is string=>typeof s==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(s);
const positive=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0;
const record=(o:unknown):o is object=>o!==null&&typeof o==='object'&&!Array.isArray(o);
function field(o:unknown,k:string):unknown {
  if(!record(o))return undefined;
  const d=Object.getOwnPropertyDescriptor(o,k);return d&&Object.hasOwn(d,'value')?d.value:undefined;
}
function code(raw:unknown):raw is TransportCode{return typeof raw==='string'&&(holdCodes as readonly string[]).includes(raw);}
function video(raw:unknown,group:number):Video|null {
  const ownerId=field(raw,'ownerId'),videoId=field(raw,'videoId');return ownerId===-group&&positive(videoId)?Object.freeze({ownerId,videoId}):null;
}
const sameVideo=(raw:unknown,v:Video)=>field(raw,'ownerId')===v.ownerId&&field(raw,'videoId')===v.videoId;
function result(kind:Outcome['kind'],c:ProtocolCode|undefined,v:Video|null,settled:boolean,cancelled:boolean):Outcome {
  return Object.freeze({kind,...(c?{code:c}:{}),...(v?{video:v}:{}),canRetryMutation:false,journalSettled:settled,cancellationObserved:cancelled});
}
const disabled=()=>result('HOLD','PROTOCOL_DISABLED',null,false,false);

// Native implementation is Linux/POSIX only. Require a PREVIOUS independently
// reviewed complete root/ancestor pin; never recapture it on start/restart. The
// root is private and its parent chain not writable by any other UID/group.
// Trusted administrator/same-UID writer exclusion is a deployment prerequisite.
function nativeStore(root:string,rawPin:JournalRootPin):Store {
  const pin=normalizeJournalRootPin(rawPin),rootPinSha256=journalRootPinDigest(pin);
  return {claim(operationSha256){
    let rootFd:number|undefined,opFd:number|undefined,closed=false;
    const close=()=>{if(closed)return;closed=true;for(const fd of [opFd,rootFd])if(fd!==undefined){try{closeSync(fd);}catch{/* no replay */}}};
    const fail=()=>{close();return null;};
    try {
      const uid=process.geteuid?.();
      if(process.platform!=='linux'||!pin||!rootPinSha256||uid===undefined||!hex(operationSha256))return fail();
      const chainVerified=()=>verifyJournalRootPin(pin,root,uid,readLinuxJournalChain(root));
      if(!chainVerified())return fail();
      const expected=pin.chain[pin.chain.length-1],canonicalOp=join(root,operationSha256);
      rootFd=openSync(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      // fd anchoring prevents any accidental write to a replacement pathname;
      // repeated canonical pin checks also stop writing to renamed old roots.
      const rootVerified=()=>!closed&&rootFd!==undefined&&chainVerified()&&sameJournalDirectory(journalDirectoryIdentity(root,fstatSync(rootFd,{bigint:true})),expected);
      if(!rootVerified())return fail();
      const anchoredOp=join(`/proc/self/fd/${rootFd}`,operationSha256);
      mkdirSync(anchoredOp,{mode:0o700}); // exclusive across processes
      fsyncSync(rootFd);
      if(!rootVerified())return fail();
      opFd=openSync(anchoredOp,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      const opPin=journalDirectoryIdentity(canonicalOp,fstatSync(opFd,{bigint:true}));
      if(!opPin||opPin.uid!==uid||opPin.mode!==0o700)return fail();
      const opVerified=()=>opFd!==undefined&&rootVerified()&&realpathSync(canonicalOp)===canonicalOp&&
        sameJournalDirectory(journalDirectoryIdentity(canonicalOp,lstatSync(canonicalOp,{bigint:true})),opPin)&&
        sameJournalDirectory(journalDirectoryIdentity(canonicalOp,fstatSync(opFd,{bigint:true})),opPin);
      if(!opVerified())return fail();
      return {rootPinSha256,close,isCurrent:()=>{try{return opVerified();}catch{return false;}},writeExclusive(name,raw){
        try {
          if(!(files as readonly string[]).includes(name)||Buffer.byteLength(raw)>8192||opFd===undefined||!opVerified())return false;
          const fd=openSync(join(`/proc/self/fd/${opFd}`,name),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
          try{writeFileSync(fd,raw,{encoding:'utf8'});fsyncSync(fd);}finally{closeSync(fd);}
          fsyncSync(opFd);return opVerified();
        }catch{return false;}
      }};
    }catch{return fail();}
  }};
}
async function run(input:OwnerOptions,rawPolicy:SyntheticUploadPolicy,store:Store,factory:Factory):Promise<Outcome>{
  let known:Video|null=null,cancelled=()=>false,closeWriter:(()=>void)|undefined;
  try {
    const {groupId,leaseId,signal,authorize,reviewOrigin}=input;
    cancelled=()=>{try{return signal?.aborted===true;}catch{return true;}};
    const {operationId,mediaBytes,mediaSha256,mediaReceiptSha256}=rawPolicy;
    if(!positive(groupId)||groupId!==rawPolicy.groupId||!id(operationId)||!id(leaseId)||!positive(mediaBytes)||mediaBytes>MAX_MEDIA||
       !hex(mediaSha256)||!hex(mediaReceiptSha256)||rawPolicy.nonPrivateSyntheticApproved!==true||typeof authorize!=='function'||
       !(input.bytes instanceof Uint8Array)||input.bytes.length!==mediaBytes)return result('HOLD','INVALID_SYNTHETIC_SCOPE',null,false,cancelled());
    const bytes=Uint8Array.from(input.bytes);
    if(sha(bytes)!==mediaSha256)return result('HOLD','INVALID_SYNTHETIC_SCOPE',null,false,cancelled());
    const policy=Object.freeze({groupId,operationId,mediaBytes,mediaSha256,mediaReceiptSha256,nonPrivateSyntheticApproved:true as const});
    const operationSha256=sha(operationId);
    // Only the stable op hash is the namespace, never raw lease/new process ID.
    let writer:Writer|null;try{writer=store.claim(operationSha256);}catch{writer=null;}
    if(!writer)return result('HOLD','OPERATION_MARKER_HOLD',null,false,cancelled());
    closeWriter=writer.close;
    const rootPinSha256=writer.rootPinSha256;
    if(!hex(rootPinSha256)||typeof writer.isCurrent!=='function')return result('HOLD','OPERATION_MARKER_HOLD',null,false,cancelled());
    const scope=Object.freeze({format:1,operationSha256,leaseSha256:sha(leaseId),rootPinSha256,groupId,mediaBytes,mediaSha256,mediaReceiptSha256,syntheticOnly:true});
    let journalFailed=false,active=true,allocated=false,uploaded=false,allocationSettled=false,allocationWireAuthorized=false,uploadWireAuthorized=false;
    let binding:Binding|null=null,reviewEvidenceSha256:string|null=null;
    const authorized=new Set<Intent['stage']>();
    const pinCurrent=():boolean=>{
      if(journalFailed)return false;
      try{if(writer.isCurrent()===true)return true;}catch{/* pin unavailable */}
      journalFailed=true;return false;
    };
    const persist=(name:JournalFile,normalized:Record<string,unknown>):boolean=>{
      if(!pinCurrent())return false;
      try{if(writer.writeExclusive(name,JSON.stringify({...scope,...normalized})+'\n')===true&&pinCurrent())return true;}
      catch{/* no raw error or data in outcome */}
      journalFailed=true;return false;
    };
    const journalHold=()=>result('HOLD','JOURNAL_HOLD',known,false,cancelled());
    const finish=(kind:Outcome['kind'],c?:ProtocolCode):Outcome=>{
      active=false;if(journalFailed)return journalHold();
      const cancel=cancelled();
      return persist('99-terminal.json',{event:'TERMINAL',kind,code:c??null,video:known,cancellationObserved:cancel,canRetryMutation:false})?
        result(kind,c,known,true,cancel):journalHold();
    };
    if(!persist('00-admission.json',{event:'ADMISSION',canRetryMutation:false}))return journalHold();
    if(cancelled())return finish('HOLD','CANCELLED_BEFORE_ALLOCATION');

    const exactIntent=(i:unknown,stage:Intent['stage']):boolean=>{
      if(!active||journalFailed||field(i,'stage')!==stage||field(i,'operationId')!==operationId||field(i,'leaseId')!==leaseId||field(i,'groupId')!==groupId||
         field(i,'mediaBytes')!==mediaBytes||field(i,'mediaSha256')!==mediaSha256||field(i,'mediaReceiptSha256')!==mediaReceiptSha256)return false;
      if(stage==='ALLOCATE')return !allocationSettled&&!uploaded&&field(i,'video')===null&&field(i,'hostSha256')===null&&field(i,'reviewEvidenceSha256')===null;
      return allocationSettled&&allocated&&binding!==null&&known!==null&&reviewEvidenceSha256!==null&&sameVideo(field(i,'video'),known)&&
        field(i,'hostSha256')===binding.hostSha256&&field(i,'reviewEvidenceSha256')===reviewEvidenceSha256;
    };
    const exactBinding=(v:unknown,allocatedVideo:Video):Binding|null=>{
      const hostSha256=field(v,'hostSha256'),reviewId=field(v,'reviewId');
      if(!sameVideo(v,allocatedVideo)||field(v,'operationId')!==operationId||field(v,'leaseId')!==leaseId||field(v,'mediaBytes')!==mediaBytes||
         field(v,'mediaSha256')!==mediaSha256||field(v,'mediaReceiptSha256')!==mediaReceiptSha256||!hex(hostSha256)||typeof reviewId!=='string'||
         !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(reviewId))return null;
      return Object.freeze({operationId,leaseId,mediaBytes,mediaSha256,mediaReceiptSha256,...allocatedVideo,hostSha256,reviewId});
    };
    const matchesBinding=(raw:unknown,b:Binding)=>(Object.keys(b) as (keyof Binding)[]).every(k=>field(raw,k)===b[k]);
    const wrapped:SyntheticUploadOptions={groupId,leaseId,bytes,accessToken:input.accessToken,refreshToken:input.refreshToken,isCancelled:()=>cancelled()||!pinCurrent(),
      async authorize(i){
        const stage=field(i,'stage');if((stage!=='ALLOCATE'&&stage!=='UPLOAD')||!exactIntent(i,stage)||cancelled()||!pinCurrent())return false;
        if(await authorize(i)!==true||cancelled()||!pinCurrent()||!exactIntent(i,stage))return false;
        authorized.add(stage);
        if(stage==='ALLOCATE'&&allocated)allocationWireAuthorized=true;
        if(stage==='UPLOAD'&&uploaded)uploadWireAuthorized=true;
        return true;
      },
      reserveIntent(i){
        const stage=field(i,'stage');if((stage!=='ALLOCATE'&&stage!=='UPLOAD')||!exactIntent(i,stage)||!authorized.has(stage)||cancelled())return false;
        if(stage==='ALLOCATE'){
          if(allocated||!persist('10-allocate-intent.json',{event:'ALLOCATE_INTENT',canRetryMutation:false}))return false;
          allocated=true;return true;
        }
        if(uploaded||!binding||!known||!reviewEvidenceSha256||!persist('40-upload-intent.json',{event:'UPLOAD_INTENT',video:known,hostSha256:binding.hostSha256,reviewEvidenceSha256,canRetryMutation:false}))return false;
        uploaded=true;return true;
      },
      async reviewOrigin(r){
        // PRIVATE in-memory hostname only. Never persist or expose raw Review.
        const b=binding,hostname=field(r,'hostname');
        if(!active||journalFailed||cancelled()||!allocationSettled||!b||!known||reviewEvidenceSha256!==null||typeof reviewOrigin!=='function'||
           field(r,'provider')!=='AUTHENTICATED_VIDEO_SAVE'||typeof hostname!=='string'||sha(hostname)!==b.hostSha256||!matchesBinding(field(r,'decisionBinding'),b))return null;
        const decision=await reviewOrigin(Object.freeze({hostname,provider:'AUTHENTICATED_VIDEO_SAVE',decisionBinding:b}));
        const evidence=field(decision,'evidenceSha256');
        if(cancelled()||!active||journalFailed||!matchesBinding(decision,b)||field(decision,'kind')!=='APPROVE_SYNTHETIC_ONLY'||field(decision,'syntheticOnly')!==true||!hex(evidence))return null;
        if(!persist('30-origin-review.json',{event:'ORIGIN_REVIEW',video:known,hostSha256:b.hostSha256,reviewIdSha256:sha(b.reviewId),reviewEvidenceSha256:evidence,decision:'SYNTHETIC_ONLY_APPROVED'}))return null;
        reviewEvidenceSha256=evidence;
        const safe:Decision=Object.freeze({...b,kind:'APPROVE_SYNTHETIC_ONLY',syntheticOnly:true,evidenceSha256:evidence});return safe;
      },
    };
    try {
      const session=factory(wrapped,policy),a=await session.begin();
      if(journalFailed)return journalHold();
      const aKind=field(a,'kind'),aCode=field(a,'code'),aVideo=field(a,'video');
      const observed=aVideo===undefined?null:video(aVideo,groupId);
      if(field(a,'canRetryMutation')!==false||(aVideo!==undefined&&!observed))return finish('HOLD','PROTOCOL_RESULT_INVALID');
      if(aKind==='HOLD'){
        if(!code(aCode)||!['TRANSPORT_DISABLED','INVALID_SYNTHETIC_SCOPE','TICKET_SPENT','INTENT_UNVERIFIED','ALLOCATION_NOT_DISPATCHED','ALLOCATION_ACK_UNCERTAIN','ALLOCATION_IDENTITY_UNVERIFIED','UPLOAD_URL_INVALID','ACCESS_KEY_INVALID'].includes(aCode)||
           (!allocated&&['ALLOCATION_ACK_UNCERTAIN','ALLOCATION_IDENTITY_UNVERIFIED','UPLOAD_URL_INVALID','ACCESS_KEY_INVALID'].includes(aCode))||
           (observed!==null&&(!allocated||!allocationWireAuthorized||!['ALLOCATION_ACK_UNCERTAIN','UPLOAD_URL_INVALID','ACCESS_KEY_INVALID'].includes(aCode))))return finish('HOLD','PROTOCOL_RESULT_INVALID');
        known=observed;
        if(allocated&&!persist('20-allocation-settlement.json',{event:'ALLOCATION_SETTLEMENT',kind:'HOLD',code:aCode,video:known,canRetryMutation:false}))return journalHold();
        return finish('HOLD',aCode);
      }
      const b=observed?exactBinding(field(a,'decisionBinding'),observed):null,ticket=field(a,'ticket');
      if(aKind!=='REVIEW_REQUIRED'||aCode!=='UPLOAD_ORIGIN_UNVERIFIED'||!allocated||!allocationWireAuthorized||!observed||!b||!record(ticket)||
         Object.getPrototypeOf(ticket)!==null||!Object.isFrozen(ticket)||typeof field(a,'accessKeyPresent')!=='boolean'||typeof field(a,'queryPresent')!=='boolean')return finish('HOLD','PROTOCOL_RESULT_INVALID');
      known=observed;
      // This exact receipt MUST be fsynced before review/continuation. No ticket,
      // URL or actual hostname ever goes into the settlement or journal.
      if(!persist('20-allocation-settlement.json',{event:'ALLOCATION_SETTLEMENT',kind:'REVIEW_REQUIRED',code:aCode,video:known,hostSha256:b.hostSha256,reviewIdSha256:sha(b.reviewId),canRetryMutation:false}))return journalHold();
      binding=b;allocationSettled=true;
      if(cancelled())return finish('HOLD','CANCELLED_BEFORE_UPLOAD');
      const u=await session.upload(ticket);
      if(journalFailed)return journalHold();
      const uKind=field(u,'kind'),uCode=field(u,'code'),uVideo=field(u,'video');
      if(field(u,'canRetryMutation')!==false||(uVideo!==undefined&&!sameVideo(uVideo,known)))return finish('HOLD','PROTOCOL_RESULT_INVALID');
      if(uKind==='UPLOAD_ACKNOWLEDGED'){
        if(!uploaded||!uploadWireAuthorized||!sameVideo(uVideo,known))return finish('HOLD','PROTOCOL_RESULT_INVALID');
        if(!persist('50-upload-settlement.json',{event:'UPLOAD_SETTLEMENT',kind:uKind,code:null,video:known,canRetryMutation:false}))return journalHold();
        return finish('UPLOAD_ACKNOWLEDGED');
      }
      if(uKind!=='HOLD'||!code(uCode)||!['TRANSPORT_DISABLED','TICKET_SPENT','INTENT_UNVERIFIED','UPLOAD_ORIGIN_UNVERIFIED','UPLOAD_NOT_DISPATCHED','UPLOAD_ACK_UNCERTAIN'].includes(uCode)||
         (!uploaded&&uCode==='UPLOAD_ACK_UNCERTAIN'))return finish('HOLD','PROTOCOL_RESULT_INVALID');
      if(uploaded&&!persist('50-upload-settlement.json',{event:'UPLOAD_SETTLEMENT',kind:'HOLD',code:uCode,video:known,canRetryMutation:false}))return journalHold();
      return finish('HOLD',uCode);
    }catch{return finish('HOLD','PROTOCOL_RESULT_INVALID');}
  }catch{return result('HOLD','PROTOCOL_RESULT_INVALID',known,false,cancelled());}finally{try{closeWriter?.();}catch{/* never remove a marker */}}
}

/** No native execution, even if imported. Fresh owner authority and exact
 * accept runtime plus independent review required before enabling this source. */
export async function runVkSyntheticProtocol(input:OwnerOptions,policy:SyntheticUploadPolicy,privateRoot:string,rootPin:JournalRootPin):Promise<Outcome>{
  return LIVE_ENABLED?run(input,policy,nativeStore(privateRoot,rootPin),createVkSyntheticUploadSession):disabled();
}
/** Test-only, injected fake storage and transport. No default real I/O. */
export async function runOfflineVkSyntheticProtocol(input:OwnerOptions,policy:SyntheticUploadPolicy,store:Store,factory:Factory):Promise<Outcome>{
  return process.env.NODE_ENV==='test'?run(input,policy,store,factory):disabled();
}

/** Only test the real POSIX marker writer, never provider transport. */
export function createOfflinePosixJournalStore(privateRoot:string,rootPin:JournalRootPin):Store {
  return process.env.NODE_ENV==='test'&&process.platform==='linux'?nativeStore(privateRoot,rootPin):{claim:()=>null};
}

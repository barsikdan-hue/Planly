import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { runVkSyntheticProtocol,runOfflineVkSyntheticProtocol } from '../lib/server/vk-video/synthetic-upload-protocol.ts';
import { createOfflineVkSyntheticUploadSession } from '../lib/server/vk-video/upload-origin-session.ts';
process.env.NODE_ENV='test';
const bytes=Uint8Array.of(0,0,0,16,102,116,121,112,105,115,111,109,0,0,0,0);
const sha=x=>createHash('sha256').update(x).digest('hex');
const policy=Object.freeze({groupId:321,operationId:'fixture-operation-stable',mediaBytes:bytes.length,mediaSha256:sha(bytes),mediaReceiptSha256:'a'.repeat(64),nonPrivateSyntheticApproved:true});
const token='access_fixture_secret_987654321',refresh='refresh_fixture_secret_987654321';
const host='new-vk-cdn.example.com',url=`https://${host}/a?signature=opaque_secret&access_key=object-key-123`;
const allocation={response:{owner_id:-321,video_id:123,access_key:'object-key-123',upload_url:url}};
const names=['00-admission.json','10-allocate-intent.json','20-allocation-settlement.json','30-origin-review.json','40-upload-intent.json','50-upload-settlement.json','99-terminal.json'];
function memoryStore({failClaim=false,failFile,throwFile,onWrite,pinLostAfter,pinCheck,rootPinSha256='c'.repeat(64)}={}){
 const records=new Map(),events=[];
 const store={claim(operationHash){
  events.push('claim');if(records.has(operationHash))return null;
  const files=new Map();records.set(operationHash,files);if(failClaim)return null;
  return {rootPinSha256,isCurrent:()=> (!pinLostAfter||!files.has(pinLostAfter))&&(!pinCheck||pinCheck(files,events)),close(){events.push('close');},writeExclusive(name,raw){
   if(files.has(name))return false;
   // Model a crash/partial write by retaining the marker/file but withholding
   // the durable ACK. No fake platform-fsync claims are made.
   files.set(name,raw);events.push('write:'+name);
   if(name===throwFile)throw Error('simulated crash '+token);
   if(name===failFile)return false;
   onWrite?.(name);events.push('durable:'+name);return true;
  }};
 }};
 return {store,events,records,files:()=>records.get(sha(policy.operationId))??new Map()};
}
function fixture(opts={}){
 const controller=opts.controller??new AbortController(),durable=opts.durable??memoryStore(),events=durable.events,requests=[];
 const io={now:()=>1000,async resolve4(h){events.push('dns:'+h);return ['8.8.8.8']},makeRequest(options,onResponse){
  const req=new EventEmitter(),api=options.servername==='api.vk.com';const rec={api,body:null};requests.push(rec);
  req.destroy=()=>{};req.end=body=>{rec.body=Buffer.from(body);events.push(api?'wire:allocate':'wire:upload');
   if(!api&&opts.cancelAfterUploadWrite)controller.abort();
   const res=new EventEmitter();res.statusCode=api?(opts.apiStatus??200):(opts.uploadStatus??200);res.destroy=()=>{};
   queueMicrotask(()=>{onResponse(res);res.emit('data',Buffer.from(JSON.stringify(api?allocation:{video_id:123,size:16})));res.emit('end');});
  };
  queueMicrotask(()=>{const socket=new EventEmitter();socket.authorized=true;socket.remoteAddress=options.hostname;socket.getPeerCertificate=()=>({subjectaltname:`DNS:${options.servername}`});req.emit('socket',socket);socket.emit('secureConnect');});return req;
 }};
 const input={groupId:321,leaseId:opts.leaseId??'fixture-lease-1',bytes:Uint8Array.from(bytes),accessToken:token,refreshToken:refresh,signal:controller.signal,
  async authorize(i){events.push('authorize:'+i.stage);if(opts.cancelAfterUploadIntent&&i.stage==='UPLOAD'&&durable.files().has('40-upload-intent.json'))controller.abort();return true;},
  ...(!opts.defaultHold?{async reviewOrigin(r){events.push('review');assert.equal(r.hostname,host);assert.equal(r.decisionBinding.ownerId,-321);assert.ok(durable.files().has('20-allocation-settlement.json'));return {...r.decisionBinding,kind:'APPROVE_SYNTHETIC_ONLY',syntheticOnly:true,evidenceSha256:'b'.repeat(64),...opts.reviewOverride};}}:{}),...opts.input};
 const factory=opts.factory??((options,pin)=>createOfflineVkSyntheticUploadSession(options,pin,io));
 return {controller,durable,requests,input,events,run:()=>runOfflineVkSyntheticProtocol(input,{...policy,...opts.policy},durable.store,factory)};
}
const resultRecord=(d,name)=>JSON.parse(d.files().get(name));
const assertNoReplay=async f=>{const before=f.requests.length;const x=await f.run();assert.equal(x.kind,'HOLD');assert.equal(x.code,'OPERATION_MARKER_HOLD');assert.equal(x.canRetryMutation,false);assert.equal(f.requests.length,before);};

test('native protocol disabled before inspection, no filesystem or credentials; offline seam disabled outside test',async()=>{
 const never=new Proxy({},{get(){throw Error('MUST_NOT_READ')}});
 const a=await runVkSyntheticProtocol(never,never,never);assert.equal(a.code,'PROTOCOL_DISABLED');
 const prev=process.env.NODE_ENV;process.env.NODE_ENV='production';try{assert.equal((await runOfflineVkSyntheticProtocol(never,never,never,never)).code,'PROTOCOL_DISABLED');}finally{process.env.NODE_ENV=prev;}
});
test('canonical durable phase ordering: allocation intent before wire, settled identity before private review and upload wire',async()=>{
 const f=fixture(),r=await f.run();assert.equal(r.kind,'UPLOAD_ACKNOWLEDGED');assert.equal(r.canRetryMutation,false);assert.equal(r.video.videoId,123);assert.equal(r.journalSettled,true);
 assert.deepEqual([...f.durable.files().keys()],names);assert.deepEqual(f.requests.map(x=>x.api),[true,false]);
 for(const [a,b] of [['durable:10-allocate-intent.json','wire:allocate'],['durable:20-allocation-settlement.json','review'],['durable:30-origin-review.json','durable:40-upload-intent.json'],['durable:40-upload-intent.json','wire:upload'],['wire:upload','durable:50-upload-settlement.json']])assert.ok(f.events.indexOf(a)<f.events.indexOf(b),`${a} before ${b}`);
 const settled=resultRecord(f.durable,'20-allocation-settlement.json');assert.deepEqual(settled.video,{ownerId:-321,videoId:123});assert.equal(settled.hostSha256,sha(host));
 const up=resultRecord(f.durable,'40-upload-intent.json');assert.equal(up.hostSha256,sha(host));assert.equal(up.reviewEvidenceSha256,'b'.repeat(64));assert.equal(up.operationSha256,sha(policy.operationId));assert.equal(up.mediaReceiptSha256,policy.mediaReceiptSha256);assert.equal(up.rootPinSha256,'c'.repeat(64));
 const raw=[...f.durable.files().values()].join('\n');for(const secret of [token,refresh,url,host,'object-key-123','opaque_secret',policy.operationId,f.input.leaseId])assert.equal(raw.includes(secret),false);
 assert.equal(/upload_url|access_key|access_token|refresh_token|ticket|hostname/.test(raw),false);
 await assertNoReplay(f);const newLease=fixture({durable:f.durable,leaseId:'other-valid-lease'});assert.equal((await newLease.run()).code,'OPERATION_MARKER_HOLD');assert.equal(newLease.requests.length,0);
});
test('concurrent same operation and retained partial claim cannot dispatch twice',async()=>{
 const d=memoryStore(),a=fixture({durable:d}),b=fixture({durable:d,leaseId:'second-lease'});const results=await Promise.all([a.run(),b.run()]);assert.equal(results.filter(x=>x.kind==='UPLOAD_ACKNOWLEDGED').length,1);assert.equal(results.filter(x=>x.code==='OPERATION_MARKER_HOLD').length,1);assert.equal(a.requests.length+b.requests.length,2);
 const f=fixture({durable:memoryStore({failClaim:true})});assert.equal((await f.run()).code,'OPERATION_MARKER_HOLD');assert.equal(f.requests.length,0);await assertNoReplay(f);
});
test('crash or missing fsync ACK at any persisted phase never replays or continues past prerequisite',async()=>{
 for(const [file,wireCount] of [['00-admission.json',0],['10-allocate-intent.json',0],['20-allocation-settlement.json',1],['30-origin-review.json',1],['40-upload-intent.json',1],['50-upload-settlement.json',2],['99-terminal.json',2]]){
  const d=memoryStore({failFile:file}),f=fixture({durable:d});const r=await f.run();assert.equal(r.kind,'HOLD');assert.equal(r.code,'JOURNAL_HOLD');assert.equal(r.canRetryMutation,false);assert.equal(f.requests.filter(x=>x.body).length,wireCount,file);await assertNoReplay(f);
 }
 const d=memoryStore({throwFile:'20-allocation-settlement.json'}),f=fixture({durable:d});assert.equal((await f.run()).code,'JOURNAL_HOLD');assert.equal(f.requests.length,1);await assertNoReplay(f);
});
test('default or wrong origin authority never sends file, exact allocated identity durably recorded',async()=>{
 for(const opts of [{defaultHold:true},{reviewOverride:{hostSha256:'0'.repeat(64)}},{reviewOverride:{syntheticOnly:false}}]){
  const f=fixture(opts),r=await f.run();assert.equal(r.code,'UPLOAD_ORIGIN_UNVERIFIED');assert.equal(r.journalSettled,true);assert.equal(f.requests.length,1);assert.equal(resultRecord(f.durable,'20-allocation-settlement.json').video.videoId,123);assert.equal(f.durable.files().has('30-origin-review.json'),false);assert.equal(f.durable.files().has('40-upload-intent.json'),false);await assertNoReplay(f);
 }
});
test('cancellation before allocation or between durable allocation and upload is terminal, no upload wire',async()=>{
 const before=fixture();before.controller.abort();const b=await before.run();assert.equal(b.code,'CANCELLED_BEFORE_ALLOCATION');assert.equal(b.cancellationObserved,true);assert.equal(before.requests.length,0);await assertNoReplay(before);
 const c=new AbortController(),middle=fixture({controller:c,durable:memoryStore({onWrite:name=>{if(name==='20-allocation-settlement.json')c.abort();}})});const m=await middle.run();assert.equal(m.code,'CANCELLED_BEFORE_UPLOAD');assert.equal(m.video.videoId,123);assert.equal(middle.requests.length,1);await assertNoReplay(middle);
 const last=fixture({cancelAfterUploadIntent:true}),u=await last.run();assert.equal(u.code,'UPLOAD_NOT_DISPATCHED');assert.equal(u.cancellationObserved,true);assert.equal(last.requests.filter(x=>x.body).length,1);assert.equal(resultRecord(last.durable,'50-upload-settlement.json').code,'UPLOAD_NOT_DISPATCHED');await assertNoReplay(last);
});
test('cancel after upload wire preserves actual ACK/uncertainty rather than false cancellation or retry',async()=>{
 const yes=fixture({cancelAfterUploadWrite:true});const a=await yes.run();assert.equal(a.kind,'UPLOAD_ACKNOWLEDGED');assert.equal(a.cancellationObserved,true);assert.equal(yes.requests.length,2);await assertNoReplay(yes);
 const unknown=fixture({cancelAfterUploadWrite:true,uploadStatus:429});const u=await unknown.run();assert.equal(u.code,'UPLOAD_ACK_UNCERTAIN');assert.equal(u.cancellationObserved,true);assert.equal(unknown.requests.length,2);await assertNoReplay(unknown);
});
test('unknown allocation receipt is durably terminal; unknown upload receipt retains exact identity and no resend',async()=>{
 const a=fixture({apiStatus:429});const ar=await a.run();assert.equal(ar.code,'ALLOCATION_ACK_UNCERTAIN');assert.equal(resultRecord(a.durable,'20-allocation-settlement.json').code,'ALLOCATION_ACK_UNCERTAIN');assert.equal(a.requests.length,1);await assertNoReplay(a);
 const b=fixture({uploadStatus:429});const br=await b.run();assert.equal(br.code,'UPLOAD_ACK_UNCERTAIN');assert.deepEqual(resultRecord(b.durable,'50-upload-settlement.json').video,{ownerId:-321,videoId:123});assert.equal(b.requests.length,2);await assertNoReplay(b);
});
test('forged stage/binding or allocation receipt without exact prior durable intent cannot reach upload',async()=>{
 let uploadCalls=0;
 const factory=opts=>({async begin(){const ok=await opts.reserveIntent({operationId:policy.operationId,stage:'UPLOAD',groupId:321,leaseId:'fixture-lease-1',mediaReceiptSha256:policy.mediaReceiptSha256,mediaBytes:bytes.length,mediaSha256:policy.mediaSha256,video:{ownerId:-321,videoId:123},hostSha256:sha(host),reviewEvidenceSha256:'b'.repeat(64)});assert.equal(ok,false);return {kind:'REVIEW_REQUIRED',code:'UPLOAD_ORIGIN_UNVERIFIED',canRetryMutation:false,video:{ownerId:-321,videoId:123},ticket:{},decisionBinding:{}};},async upload(){uploadCalls++;throw Error('MUST_NOT_DISPATCH')}});
 const f=fixture({factory});const r=await f.run();assert.equal(r.code,'PROTOCOL_RESULT_INVALID');assert.equal(r.video,undefined);assert.equal(resultRecord(f.durable,'99-terminal.json').video,null);assert.equal(uploadCalls,0);assert.equal(f.requests.length,0);assert.equal(f.durable.files().has('40-upload-intent.json'),false);await assertNoReplay(f);
});
test('scope/media mismatch rejected before any filesystem claim or network',async()=>{
 for(const opts of [{input:{groupId:9}},{input:{bytes:Uint8Array.of(1)}},{policy:{nonPrivateSyntheticApproved:false}},{policy:{mediaReceiptSha256:'bad'}},{policy:{operationId:''}}]){const f=fixture(opts);const r=await f.run();assert.equal(r.code,'INVALID_SYNTHETIC_SCOPE');assert.equal(f.durable.records.size,0);assert.equal(f.requests.length,0);}
});

test('unproved or contradictory allocation identity is never persisted as known video',async()=>{
 const factory=()=>({async begin(){return {kind:'HOLD',code:'ALLOCATION_NOT_DISPATCHED',video:{ownerId:-321,videoId:123},canRetryMutation:false};},async upload(){throw Error('MUST_NOT_DISPATCH')}});
 const f=fixture({factory});const r=await f.run();assert.equal(r.code,'PROTOCOL_RESULT_INVALID');assert.equal(r.video,undefined);assert.equal(resultRecord(f.durable,'99-terminal.json').video,null);assert.equal(f.requests.length,0);
});
test('cancellation while private origin review awaits never records approval or sends upload',async()=>{
 const controller=new AbortController(),f=fixture({controller,input:{async reviewOrigin(r){controller.abort();return {...r.decisionBinding,kind:'APPROVE_SYNTHETIC_ONLY',syntheticOnly:true,evidenceSha256:'b'.repeat(64)};}}});
 const r=await f.run();assert.equal(r.code,'UPLOAD_ORIGIN_UNVERIFIED');assert.equal(r.cancellationObserved,true);assert.equal(f.requests.length,1);assert.equal(f.durable.files().has('30-origin-review.json'),false);assert.equal(f.durable.files().has('40-upload-intent.json'),false);await assertNoReplay(f);
});

test('missing root proof or pin replacement after durable ACK stops before next wire, closes only descriptors',async()=>{
 const invalid=fixture({durable:memoryStore({rootPinSha256:'unverified'})});assert.equal((await invalid.run()).code,'OPERATION_MARKER_HOLD');assert.equal(invalid.requests.length,0);assert.ok(invalid.events.includes('close'));await assertNoReplay(invalid);
 for(const [file,wireCount] of [['00-admission.json',0],['10-allocate-intent.json',0],['20-allocation-settlement.json',1],['30-origin-review.json',1],['40-upload-intent.json',1]]){
  const f=fixture({durable:memoryStore({pinLostAfter:file})});const r=await f.run();assert.equal(r.code,'JOURNAL_HOLD');assert.equal(f.requests.filter(x=>x.body).length,wireCount,file);assert.ok(f.events.includes('close'));await assertNoReplay(f);
 }
 let postLastAuthorization=0;
 const f=fixture({durable:memoryStore({pinCheck:(_files,events)=>events.filter(e=>e==='authorize:ALLOCATE').length!==2||++postLastAuthorization===1})});
 const r=await f.run();assert.equal(r.code,'JOURNAL_HOLD');assert.ok(f.durable.files().has('10-allocate-intent.json'));assert.ok(f.requests.every(x=>!x.body));assert.ok(postLastAuthorization>=2);await assertNoReplay(f);
});

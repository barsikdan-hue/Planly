import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createOfflineVkSyntheticUploadSession, createVkSyntheticUploadSession } from '../lib/server/vk-video/upload-origin-session.ts';

process.env.NODE_ENV='test';
const bytes=Uint8Array.of(0,0,0,16,102,116,121,112,105,115,111,109,0,0,0,0);
const mediaSha256=createHash('sha256').update(bytes).digest('hex');
const token='access_fixture_secret_987654321', refresh='refresh_fixture_secret_987654321';
const host='new-vk-cdn.example.com', url=`https://${host}/a%2fb?signature=a%2BB&access_key=object-key-123&z=%2F`;
const defaultAllocation={response:{owner_id:-321,video_id:123,access_key:'object-key-123',upload_url:url}};
const policy={groupId:321,operationId:'fixture-operation-1',nonPrivateSyntheticApproved:true,mediaReceiptSha256:'a'.repeat(64),mediaBytes:bytes.length,mediaSha256};
const base=()=>({groupId:321,leaseId:'fixture-lease-1',bytes:Uint8Array.from(bytes),accessToken:token,refreshToken:refresh});
function fixture(opts={}){
 const events=[],requests=[],approvals=[],intents=[];
 let now=1000;
 function makeRequest(options,onResponse){
  const req=new EventEmitter();const api=options.servername==='api.vk.com';
  const response=api?(opts.allocation??defaultAllocation):(opts.upload??{video_id:123,size:16});
  const rec={options,body:null,destroyed:false};requests.push(rec);events.push('request:'+options.servername);
  req.destroy=()=>{rec.destroyed=true;};
  req.end=body=>{
   rec.body=Buffer.from(body);events.push('write:'+options.servername);if(api&&opts.apiEndThrows)throw Error('fixture write entered');
   const res=new EventEmitter();res.statusCode=api?(opts.apiStatus??200):(opts.uploadStatus??200);res.destroy=()=>{};
   queueMicrotask(()=>{onResponse(res);res.emit('data',Buffer.from(JSON.stringify(response)));res.emit('end');});
  };
  queueMicrotask(()=>{
   const socket=new EventEmitter();socket.authorized=opts.tlsAuthorized!==false;
   socket.remoteAddress=!api&&opts.wrongPeer?'8.8.4.4':options.hostname;
   socket.getPeerCertificate=()=>({subjectaltname:`DNS:${!api&&opts.badCert?'wrong.example.com':options.servername}`});
   req.emit('socket',socket);socket.emit('secureConnect');
  });
  return req;
 }
 const options={...base(),
  async reserveIntent(i){intents.push(i);events.push('intent:'+i.stage);return opts.denyStage!==i.stage},
  async authorize(i){events.push('authorize:'+i.stage);return opts.denyFresh!==i.stage&&!(opts.apiDenyAfterReserve&&i.stage==='ALLOCATE'&&intents.some(r=>r.stage==='ALLOCATE'))},
  async reviewOrigin(p){approvals.push(p);events.push('review');if(opts.advance)now+=opts.advance;
   if(opts.denyReview)return null;
   return {...p.decisionBinding,kind:'APPROVE_SYNTHETIC_ONLY',evidenceSha256:'c'.repeat(64),syntheticOnly:true,...opts.overrideDecision};
  },...opts.input};
 const io={now:()=>now,async resolve4(h){events.push('resolve:'+h);return h==='api.vk.com'&&opts.apiIps?opts.apiIps:h===host&&opts.ips?opts.ips:['8.8.8.8']},makeRequest};
 const session=createOfflineVkSyntheticUploadSession(options,{...policy,...opts.policy},io);
 return {session,requests,events,approvals,intents,options};
}

test('native entrypoint is disabled before any actual operation',async()=>{
 let calls=0; const session=createVkSyntheticUploadSession({...base(),reserveIntent:()=>{calls++;return true},authorize:()=>{calls++;return true},reviewOrigin:()=>{calls++;return null}},policy);
 assert.equal((await session.begin()).code,'TRANSPORT_DISABLED');assert.equal(calls,0);
});
test('fixed provider call mints opaque ticket; original signed query & object key preserved exactly; exact bytes only',async()=>{
 const f=fixture(),a=await f.session.begin();assert.equal(a.kind,'REVIEW_REQUIRED');assert.equal(a.code,'UPLOAD_ORIGIN_UNVERIFIED');assert.equal(a.video.videoId,123);
 assert.equal(JSON.stringify(a).includes(host),false);assert.equal(JSON.stringify(a).includes('object-key-123'),false);assert.equal(JSON.stringify(a.ticket),'{}');
 assert.equal(f.requests.length,1);const api=f.requests[0];assert.equal(api.options.path,'/method/video.save');assert.equal(api.options.servername,'api.vk.com');
 const form=new URLSearchParams(api.body.toString());assert.equal(form.get('group_id'),'321');assert.equal(form.get('access_token'),token);assert.equal(form.get('wallpost'),'0');assert.equal(form.get('auto_publish'),'0');assert.equal(form.has('refresh_token'),false);
 const u=await f.session.upload(a.ticket);assert.equal(u.kind,'UPLOAD_ACKNOWLEDGED');assert.equal(u.canRetryMutation,false);assert.equal(u.video.videoId,123);
 assert.equal(f.approvals[0].hostname,host);assert.equal(f.requests.length,2);const upload=f.requests[1];assert.equal(upload.options.path,'/a%2fb?signature=a%2BB&access_key=object-key-123&z=%2F');
 assert.equal(upload.options.hostname,'8.8.8.8');assert.equal(upload.options.servername,host);assert.equal(upload.options.rejectUnauthorized,true);assert.equal(upload.options.agent,false);
 assert.deepEqual(Object.keys(upload.options.headers).sort(),['content-length','content-type','host']);assert.equal(upload.options.headers.host,host);
 const multipart=await new Response(upload.body,{headers:{'content-type':upload.options.headers['content-type']}}).formData();assert.deepEqual([...multipart.keys()],['video_file']);assert.deepEqual(new Uint8Array(await multipart.get('video_file').arrayBuffer()),bytes);
 assert.equal(upload.body.includes(token),false);assert.equal(upload.body.includes(refresh),false);assert.equal(upload.body.includes('object-key-123'),false);
 assert.deepEqual(f.intents.map(i=>i.stage),['ALLOCATE','UPLOAD']);assert.equal(JSON.stringify(f.intents).includes(url),false);
 assert.ok(f.events.indexOf('intent:UPLOAD')<f.events.indexOf('write:'+host));assert.ok(f.events.indexOf('authorize:UPLOAD')<f.events.indexOf('write:'+host));
 assert.equal((await f.session.upload(a.ticket)).code,'TICKET_SPENT');assert.equal((await f.session.begin()).code,'TICKET_SPENT');assert.equal(f.requests.length,2);
});
test('known family is not automatic authority: denied/foreign/expired origin review cannot send',async()=>{
 for(const opts of [{denyReview:true},{overrideDecision:{hostSha256:'0'.repeat(64)}},{advance:100001},{overrideDecision:{syntheticOnly:false}}]){
  const f=fixture(opts),a=await f.session.begin();assert.equal((await f.session.upload(a.ticket)).code,'UPLOAD_ORIGIN_UNVERIFIED');assert.equal(f.requests.length,1);assert.equal((await f.session.upload(a.ticket)).code,'TICKET_SPENT');
 }
 const known='https://pu.vk.ru/v?sign=opaque',f=fixture({allocation:{response:{owner_id:-321,video_id:123,upload_url:known}},denyReview:true});const a=await f.session.begin();assert.equal(a.kind,'REVIEW_REQUIRED');assert.equal((await f.session.upload(a.ticket)).code,'UPLOAD_ORIGIN_UNVERIFIED');assert.equal(f.requests.length,1);
});
test('wrong object, envelope, key and unsafe or OAuth-bearing URL never mint upload ticket',async()=>{
 const cases=[
  [{response:{...defaultAllocation.response,owner_id:-1}},'ALLOCATION_IDENTITY_UNVERIFIED'],
  [{...defaultAllocation,error:{error_code:5}},'ALLOCATION_ACK_UNCERTAIN'],
  [{response:{...defaultAllocation.response,error:{error_code:5}}},'ALLOCATION_ACK_UNCERTAIN'],
  [{...defaultAllocation,video_id:999},'ALLOCATION_ACK_UNCERTAIN'],
  [{response:{...defaultAllocation.response,response:{video_id:999}}},'ALLOCATION_ACK_UNCERTAIN'],
  [{response:{...defaultAllocation.response,access_key:null}},'ACCESS_KEY_INVALID'],
  ...['http://a.example.com/a','https://127.0.0.1/a','https://2130706433/a','https://a.example.com:443/a','https://x@a.example.com/a','https://a.example.com/a#x','https://a.example.com/a?%2561ccess_token=secret','https://a.example.com/a?x='+encodeURIComponent(token),'https://a.example.com/'+encodeURIComponent(refresh),'https://a.example.com/a?x=%250d%250a','https://a.example.com/\u00e9?sig=opaque'].map(upload_url=>[{response:{...defaultAllocation.response,upload_url}},'UPLOAD_URL_INVALID'])
 ];
 for(const [allocation,code] of cases){const f=fixture({allocation});const a=await f.session.begin();assert.equal(a.kind,'HOLD');assert.equal(a.code,code);assert.equal(a.ticket,undefined);assert.equal(f.requests.length,1);assert.equal((await f.session.begin()).code,'TICKET_SPENT');}
});
test('public pin, verified TLS peer and durable intent/renewed authorization required before first upload write',async()=>{
 for(const opts of [{ips:['8.8.8.8','127.0.0.1']},{ips:['100.64.0.1']},{ips:['192.0.0.11']},{wrongPeer:true},{badCert:true},{denyStage:'UPLOAD'},{denyFresh:'UPLOAD'}]){
  const f=fixture(opts),a=await f.session.begin();const u=await f.session.upload(a.ticket);assert.equal(u.kind,'HOLD');assert.equal(u.canRetryMutation,false);assert.ok(f.requests.slice(1).every(r=>!r.body));assert.equal((await f.session.upload(a.ticket)).code,'TICKET_SPENT');
 }
});
test('exact wrapped or bare upload ACK only, contradictions or unknown delivery cannot resend',async()=>{
 for(const opts of [{upload:{response:{video_id:123,size:16}}},{upload:{owner_id:-321,video_id:123,size:16}}]){const f=fixture(opts),a=await f.session.begin();assert.equal((await f.session.upload(a.ticket)).kind,'UPLOAD_ACKNOWLEDGED');}
 for(const opts of [{upload:{video_id:124,size:16}},{upload:{owner_id:-1,video_id:123,size:16}},{upload:{video_id:123,size:0}},{upload:{response:{video_id:123,size:16},error:{error_code:1}}},{upload:{response:{video_id:123,size:16},video_id:999}},{uploadStatus:302},{uploadStatus:429}]){const f=fixture(opts),a=await f.session.begin();const u=await f.session.upload(a.ticket);assert.equal(u.code,'UPLOAD_ACK_UNCERTAIN');assert.equal(u.canRetryMutation,false);assert.equal((await f.session.upload(a.ticket)).code,'TICKET_SPENT');assert.equal(f.requests.length,2);}
});
test('wrong media/group/lease, altered inputs, forged tickets and concurrent calls cannot dispatch unsanctioned bytes',async()=>{
 for(const input of [{groupId:3},{bytes:Uint8Array.of(1,2)},{leaseId:''}]){const f=fixture({input});assert.equal((await f.session.begin()).kind,'HOLD');assert.equal(f.requests.length,0);}
 const f=fixture();f.options.bytes[1]=99;const a=await f.session.begin();assert.equal(a.kind,'REVIEW_REQUIRED');const foreign=fixture();assert.equal((await foreign.session.upload(a.ticket)).code,'TICKET_SPENT');assert.equal((await f.session.upload({})).code,'TICKET_SPENT');
 const [x,y]=await Promise.all([f.session.upload(a.ticket),f.session.upload(a.ticket)]);assert.equal([x,y].filter(x=>x.kind==='UPLOAD_ACKNOWLEDGED').length,1);assert.equal(f.requests.length,2);
});

test('native entrypoint never reads supplied credentials, offline seam disabled outside test',async()=>{
 const never=new Proxy({},{get(){throw Error('MUST_NOT_READ')}});
 assert.equal((await createVkSyntheticUploadSession(never,never).begin()).code,'TRANSPORT_DISABLED');
 const prev=process.env.NODE_ENV;process.env.NODE_ENV='production';
 try{assert.equal((await createOfflineVkSyntheticUploadSession(never,never,never).begin()).code,'TRANSPORT_DISABLED');}finally{process.env.NODE_ENV=prev;}
});
test('external durable stable operation survives a new session/lease; exact synthetic policy is mandatory',async()=>{
 const used=new Set();const reserveIntent=async i=>{const key=i.operationId+':'+i.stage;if(used.has(key))return false;used.add(key);return true;};
 const first=fixture({input:{reserveIntent}}),a=await first.session.begin();assert.equal(a.kind,'REVIEW_REQUIRED');
 const second=fixture({input:{reserveIntent,leaseId:'other-valid-lease'}});assert.equal((await second.session.begin()).code,'INTENT_UNVERIFIED');assert.equal(second.requests.length,0);
 const u=await first.session.upload(a.ticket);assert.equal(u.kind,'UPLOAD_ACKNOWLEDGED');assert.deepEqual([...used],['fixture-operation-1:ALLOCATE','fixture-operation-1:UPLOAD']);
 for(const policy of [{nonPrivateSyntheticApproved:false},{mediaReceiptSha256:'n/a'},{operationId:''},{groupId:999}]){const f=fixture({policy});assert.equal((await f.session.begin()).code,'INVALID_SYNTHETIC_SCOPE');assert.equal(f.requests.length,0);}
});
test('allocation pin/certificate failure and a reviewer exception do not leak credentials or dispatch',async()=>{
 const denied=fixture({tlsAuthorized:false});assert.equal((await denied.session.begin()).code,'ALLOCATION_NOT_DISPATCHED');assert.ok(denied.requests.every(r=>!r.body));
 const f=fixture({input:{reviewOrigin:async()=>{throw Error(url+token)}}}),a=await f.session.begin();const u=await f.session.upload(a.ticket);assert.equal(u.code,'UPLOAD_ORIGIN_UNVERIFIED');assert.equal(f.requests.length,1);assert.equal(JSON.stringify(u).includes(token),false);assert.equal(JSON.stringify(u).includes(url),false);
});

test('allocation no wire write is distinct from uncertain acknowledgement, never retry either',async()=>{
 for(const opts of [{apiIps:[]},{apiIps:['127.0.0.1']},{apiDenyAfterReserve:true},{tlsAuthorized:false}]){
  const f=fixture(opts),r=await f.session.begin();assert.equal(r.code,'ALLOCATION_NOT_DISPATCHED');assert.equal(r.canRetryMutation,false);assert.ok(f.requests.every(x=>!x.body));assert.equal((await f.session.begin()).code,'TICKET_SPENT');
 }
 for(const opts of [{apiEndThrows:true},{apiStatus:302},{apiStatus:429},{allocation:{error:{error_code:5}}}]){
  const f=fixture(opts),r=await f.session.begin();assert.equal(r.code,'ALLOCATION_ACK_UNCERTAIN');assert.equal(r.canRetryMutation,false);assert.equal(f.requests.length,1);assert.ok(f.requests[0].body);assert.equal((await f.session.begin()).code,'TICKET_SPENT');
 }
});
test('exact pinned wrong MP4 signature is scope invalid, and percent-encoded Unicode remains exact signed bytes',async()=>{
 const wrong=Uint8Array.of(...bytes);wrong[4]=0;
 const f=fixture({input:{bytes:wrong},policy:{mediaSha256:createHash('sha256').update(wrong).digest('hex')}});assert.equal((await f.session.begin()).code,'INVALID_SYNTHETIC_SCOPE');assert.equal(f.requests.length,0);assert.equal(f.intents.length,0);
 const encoded='https://'+host+'/a%C3%A9?q=%E2%82%AC',g=fixture({allocation:{response:{...defaultAllocation.response,upload_url:encoded}}});const a=await g.session.begin();assert.equal((await g.session.upload(a.ticket)).kind,'UPLOAD_ACKNOWLEDGED');assert.equal(g.requests[1].options.path,'/a%C3%A9?q=%E2%82%AC');
});

test('synchronous cancellation check immediately before first HTTP write defeats late authorization race',async()=>{
 const f=fixture({input:{isCancelled:()=>true}});const a=await f.session.begin();assert.equal(a.code,'ALLOCATION_NOT_DISPATCHED');assert.equal(a.canRetryMutation,false);assert.equal(f.intents.length,1);assert.ok(f.requests.every(r=>!r.body));
 let cancel=false;const g=fixture({input:{isCancelled:()=>cancel,async authorize(i){if(i.stage==='UPLOAD'&&g.intents.some(x=>x.stage==='UPLOAD'))cancel=true;return true;}}});const b=await g.session.begin();const u=await g.session.upload(b.ticket);assert.equal(u.code,'UPLOAD_NOT_DISPATCHED');assert.equal(u.canRetryMutation,false);assert.equal(g.requests.filter(r=>r.body).length,1);assert.equal(g.intents.length,2);
});

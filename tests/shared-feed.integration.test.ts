import './helpers/require-disposable-fixture.ts';
import test,{before,beforeEach,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {Client} from 'pg';
import {eq} from 'drizzle-orm';
import {getDb,closeDb} from '../db/index.ts';
import * as schema from '../db/schema.ts';
import {resetServerEnvForTests} from '../lib/server/env.ts';
import {owner,other,admin,configured,token,seedBatchFixture,removeSession,blocker,waitForBlocked} from './helpers/library-batch-db.ts';
const path='../lib/server/shared-feed.ts';
const api=await import(path).catch(()=>null);
const db=getDb(),bytes=new Map<string,Buffer>();let puts:string[]=[],deletes:string[]=[],failPut=false;
let onGet:(()=>Promise<void>)|undefined;
const server=createServer(async(req,res)=>{
 const key=decodeURIComponent(new URL(req.url!,'http://fixture').pathname.slice('/fixtures/'.length));
 if(req.method==='PUT'){const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));bytes.set(key,Buffer.concat(chunks));puts.push(key);if(failPut){req.socket.destroy();return;}res.end();return;}
 if(req.method==='DELETE'){deletes.push(key);bytes.delete(key);res.end();return;}
 await onGet?.();res.end(bytes.get(key));
});
function request(who=owner,method='POST'){return new Request('http://planly.test/api/shared-feed/decisions',{method,headers:{cookie:`planly_session=${token(who)}`}});}
let shareId:string,revision:string;const mirrors:unknown[][]=[];
const options={mirrorQueue:async(changes:unknown[])=>{assert.equal((await db.select().from(schema.posts)).length,1,'queue only after commit');mirrors.push(changes);}};
function intent(decision='LIKE',expectedActorId=owner){return {expectedActorId,operationId:randomUUID(),shareId,sourceRevision:revision,decision,...(decision==='LIKE'?{approval:{providers:['telegram','max'],scheduledAt:'2030-01-01T10:00:00.000Z',inputMethod:'button'}}:{})};}
async function decide(input:unknown=intent(),who=owner){return api.commitSharedFeedDecision(request(who),input,options);}
const code=(value:string)=>(e:unknown)=>!!e&&typeof e==='object'&&'code'in e&&e.code===value;
async function counts(){return {posts:(await db.select().from(schema.posts)).length,receipts:(await db.select().from(schema.sharedFeedDecisions)).length,publications:(await db.select().from(schema.publications)).length,copies:(await db.select().from(schema.libraryItems)).filter(x=>x.title==='Shared fixture'&&x.userId!==admin).length};}
before(async()=>{assert.ok(api?.commitSharedFeedDecision,'atomic shared feed service must exist');await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const addr=server.address();assert.ok(addr&&typeof addr!=='string');Object.assign(process.env,{S3_ENDPOINT:`http://127.0.0.1:${addr.port}`,S3_REGION:'fixture',S3_BUCKET:'fixtures',S3_ACCESS_KEY_ID:'fixture',S3_SECRET_ACCESS_KEY:'fixture'});delete process.env.S3_PUBLIC_ENDPOINT;resetServerEnvForTests();});
beforeEach(async()=>{
 await seedBatchFixture();bytes.clear();puts=[];deletes=[];mirrors.length=0;onGet=undefined;failPut=false;
 const source='shared-source',body=Buffer.from('independent shared bytes');bytes.set('original',body);shareId=randomUUID();revision='2026-10-19T10:00:00.000Z';
 await db.insert(schema.libraryItems).values({id:source,userId:admin,title:'Shared fixture',bodyText:'Shared body',updatedAt:new Date(revision)});
 await db.insert(schema.mediaAssets).values({id:'shared-media',userId:admin,storageKey:'original',originalName:'image.png',mimeType:'image/png',byteSize:body.length,checksum:createHash('sha256').update(body).digest('hex'),width:100,height:100});
 await db.insert(schema.libraryItemMedia).values({libraryItemId:source,mediaId:'shared-media',position:0});await db.insert(schema.sharedLibraryItems).values({id:shareId,sourceId:source});
});
after(async()=>{try{if(api)await db.delete(schema.users);}finally{await closeDb();if(server.listening)await new Promise<void>(r=>server.close(()=>r()));resetServerEnvForTests();}});
test('publication interlock rejects LIKE before media copy and restores no phantom receipt',async t=>{
 const previous=process.env.LENTARO_PUBLICATION_MODE;
 t.after(()=>{if(previous===undefined)delete process.env.LENTARO_PUBLICATION_MODE;else process.env.LENTARO_PUBLICATION_MODE=previous;});
 process.env.LENTARO_PUBLICATION_MODE='blocked';
 await assert.rejects(decide(),code('PUBLICATION_DISABLED'));
 assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});
 assert.deepEqual(puts,[]);assert.deepEqual(mirrors,[]);
});
test('one direct LIKE atomically copies bytes, creates personal Post, binding publications and swipe receipt',async()=>{
 const saved=await decide();assert.equal(saved.replayed,false);assert.deepEqual(await counts(),{posts:1,receipts:1,publications:2,copies:1});assert.equal(mirrors.length,1);
 const [post]=await db.select().from(schema.posts),[copy]=await db.select().from(schema.libraryItems).where(eq(schema.libraryItems.id,saved.receipt.personalItemId));assert.equal(post.userId,owner);assert.equal(post.sourceLibraryItemId,copy.id);assert.equal(copy.status,'USED');assert.equal(copy.bodyText,'Shared body');
 const [asset]=await db.select().from(schema.mediaAssets).where(eq(schema.mediaAssets.storageKey,puts[0]));assert.equal(asset.userId,owner);assert.deepEqual(bytes.get(asset.storageKey),bytes.get('original'));
 assert.equal((await db.select().from(schema.swipeDecisionReceipts)).length,1);for(const p of await db.select().from(schema.publications))assert.equal(p.socialBindingRevision,1);
 assert.equal((await api.listSharedFeed(request(owner,'GET'))).length,0);assert.equal((await api.listSharedFeed(request(other,'GET'))).length,1);
});
test('DISLIKE creates an independent private archive but no Post, publication or job',async()=>{
 const input=intent('DISLIKE'),saved=await decide(input);assert.deepEqual(await counts(),{posts:0,receipts:1,publications:0,copies:1});assert.equal(puts.length,1);assert.equal(mirrors.length,0);
 const [copy]=await db.select().from(schema.libraryItems).where(eq(schema.libraryItems.id,saved.receipt.personalItemId!));assert.equal(copy.userId,owner);assert.equal(copy.status,'ARCHIVED');
 assert.deepEqual((await decide(input)).receipt,saved.receipt);assert.equal(puts.length,1);
 assert.equal((await api.listSharedFeed(request(owner,'GET'))).length,0);assert.equal((await api.listSharedFeed(request(other,'GET'))).length,1);
 await decide(intent('DISLIKE',other),other);assert.equal((await counts()).receipts,2);assert.equal((await counts()).copies,2);
 await db.delete(schema.sharedLibraryItems).where(eq(schema.sharedLibraryItems.id,shareId));
 assert.equal((await db.select().from(schema.libraryItems).where(eq(schema.libraryItems.id,copy.id)))[0].status,'ARCHIVED');
});
test('same operation concurrent replay is identical; changed payload and different key conflict',async()=>{const input=intent();const [a,b]=await Promise.all([decide(input),decide(input)]);assert.deepEqual(a.receipt,b.receipt);assert.equal(Number(a.replayed)+Number(b.replayed),1);await assert.rejects(decide({expectedActorId:input.expectedActorId,operationId:input.operationId,shareId:input.shareId,sourceRevision:input.sourceRevision,decision:'DISLIKE'}),code('SHARED_FEED_OPERATION_CONFLICT'));await assert.rejects(decide({...input,operationId:randomUUID()}),code('SHARED_FEED_ALREADY_DECIDED'));assert.equal((await counts()).posts,1);assert.equal(puts.length,1);});
test('different concurrent keys produce exactly one outcome',async()=>{const results=await Promise.allSettled([decide(),decide()]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal((await counts()).posts,1);assert.equal(puts.length,1);});
test('stale revision and unshared opaque source fail before copy; historical replay survives source deletion',async()=>{await assert.rejects(decide({...intent(),sourceRevision:'2026-10-18T10:00:00.000Z'}),code('SHARED_FEED_SOURCE_STALE'));const input=intent(),saved=await decide(input);await db.delete(schema.libraryItems).where(eq(schema.libraryItems.id,'shared-source'));assert.deepEqual((await decide(input)).receipt,saved.receipt);await assert.rejects(decide(intent('DISLIKE',other),other),code('SHARED_SOURCE_UNAVAILABLE'));assert.equal(puts.length,1);});
test('deleted personal Post or copy remains terminal and cannot resurrect from source',async()=>{const input=intent(),saved=await decide(input);await db.delete(schema.posts).where(eq(schema.posts.id,saved.receipt.postId));await assert.rejects(decide(input),code('SHARED_FEED_RESULT_DELETED'));await assert.rejects(api.readSharedFeedDecision(request(),input.operationId),code('SHARED_FEED_RESULT_DELETED'));await assert.rejects(decide(),code('SHARED_FEED_ALREADY_DECIDED'));assert.equal(puts.length,1);});
test('operation lookup is private to owner, including ADMIN non-owner',async()=>{const saved=await decide();for(const who of [other,admin])await assert.rejects(api.readSharedFeedDecision(request(who),saved.receipt.operationId),code('SHARED_FEED_RESULT_NOT_FOUND'));});
for(const who of [configured,admin])test(`individual approval rights retained for ${who}`,async()=>{await decide(intent('LIKE',who),who);assert.equal((await counts()).posts,1);});
test('USER missing binding is denied atomically with storage cleanup',async()=>{await db.delete(schema.socialBindings).where(eq(schema.socialBindings.userId,owner));await assert.rejects(decide());assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});assert.equal(mirrors.length,0);for(const key of puts)assert.equal(bytes.has(key),false);});
test('disconnected account cannot silently publish now',async()=>{await db.update(schema.socialAccounts).set({enabled:false}).where(eq(schema.socialAccounts.userId,owner));await assert.rejects(decide());assert.equal((await counts()).posts,0);assert.equal(puts.length,0);});
test('storage failure and checksum corruption roll back all rows and clean attempted writes',async()=>{failPut=true;await assert.rejects(decide(),code('SHARED_FEED_FAILED'));assert.equal((await counts()).copies,0);assert.deepEqual(deletes,puts);failPut=false;bytes.set('original',Buffer.from('corrupt'));await assert.rejects(decide(),code('SHARED_FEED_FAILED'));assert.equal((await counts()).receipts,0);});
test('logout during storage causes final recheck to roll back copied media and Post',async()=>{onGet=async()=>{await removeSession();};await assert.rejects(decide(),e=>e instanceof Error&&e.name==='UnauthorizedError');assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});assert.deepEqual(deletes,puts);});
test('actor lock wait rechecks lifecycle before admission',async()=>{const held=await blocker('select id from users where id=$1 for update',[owner]);const pending=decide();const rejected=assert.rejects(pending);await waitForBlocked(held.pid);await held.client.query("update users set access_state='BLOCKED' where id=$1",[owner]);await held.release();await rejected;assert.equal(puts.length,0);});
test('lost COMMIT acknowledgement preserves committed media and recovers the exact operation',async()=>{const input=intent(),query=Client.prototype.query;let lost=false;const patch=mock.method(Client.prototype,'query',function(this:Client,...args:unknown[]){const command=typeof args[0]==='string'?args[0]:(args[0] as {text:string}).text;const result=Reflect.apply(query,this,args);if(!lost&&/^commit$/i.test(command)){lost=true;return Promise.resolve(result).then(()=>{throw new Error('Lost ack');});}return result;});let saved;try{saved=await decide(input);}finally{patch.mock.restore();}assert.equal(lost,true);assert.equal(deletes.length,0);assert.deepEqual((await decide(input)).receipt,saved.receipt);assert.equal(puts.length,1);assert.equal((await counts()).publications,2);});

test('unreadable COMMIT outcome keeps bytes and is recoverable only by the original operation',async()=>{
 const input=intent(),query=Client.prototype.query;let lost=false;
 const patch=mock.method(Client.prototype,'query',function(this:Client,...args:unknown[]){const command=typeof args[0]==='string'?args[0]:(args[0] as {text:string}).text;if(lost&&/^select/i.test(command)){const error=new Error('Outcome unavailable'),callback=args.at(-1);if(typeof callback==='function'){queueMicrotask(()=>callback(error));return;}return Promise.reject(error);}const result=Reflect.apply(query,this,args);if(!lost&&/^commit$/i.test(command)){lost=true;return Promise.resolve(result).then(()=>{throw new Error('Lost ack');});}return result;});
 try{await assert.rejects(decide(input),code('SHARED_FEED_OUTCOME_UNKNOWN'));}finally{patch.mock.restore();}
 assert.equal(deletes.length,0);assert.equal(bytes.has(puts[0]),true);const saved=await api.readSharedFeedDecision(request(),input.operationId);assert.deepEqual((await decide(input)).receipt,saved.receipt);assert.equal(puts.length,1);
});
test('source edit or unshare that wins source lock invalidates fresh consent',async()=>{
 const held=await blocker('select id from library_items where id=$1 for update',['shared-source']);const pending=decide();const rejected=assert.rejects(pending,code('SHARED_FEED_SOURCE_STALE'));
 await waitForBlocked(held.pid);await held.client.query("update library_items set updated_at=updated_at+interval '1 second' where id=$1",['shared-source']);await held.release();await rejected;assert.equal(puts.length,0);
});
test('unshare that wins source lock fails without personal result',async()=>{
 const held=await blocker('select id from library_items where id=$1 for update',['shared-source']);const pending=decide();const rejected=assert.rejects(pending,code('SHARED_SOURCE_UNAVAILABLE'));
 await waitForBlocked(held.pid);await held.client.query('delete from shared_library_items where id=$1',[shareId]);await held.release();await rejected;assert.equal(puts.length,0);
});
test('logout during historical result row wait prevents a successful replay',async()=>{
 const input=intent(),saved=await decide(input),held=await blocker('select id from posts where id=$1 for update',[saved.receipt.postId]);const pending=decide(input);const rejected=assert.rejects(pending,e=>e instanceof Error&&e.name==='UnauthorizedError');await waitForBlocked(held.pid);await removeSession();await held.release();await rejected;assert.equal((await counts()).posts,1);assert.equal(puts.length,1);
});
test('whole-minute occupied slot rejects fresh revision without another copy',async()=>{
 await decide();await db.update(schema.libraryItems).set({updatedAt:new Date('2026-10-20T10:00:00.000Z')}).where(eq(schema.libraryItems.id,'shared-source'));revision='2026-10-20T10:00:00.000Z';await assert.rejects(decide(),e=>e instanceof Error&&e.name==='PlannerSlotConflictError');assert.equal(puts.length,1);assert.equal((await counts()).posts,1);
});
test('ordered copies retain exact bytes and checksum with distinct private identities',async()=>{
 const second=Buffer.from('second image bytes');bytes.set('second',second);await db.insert(schema.mediaAssets).values({id:'shared-second',userId:admin,storageKey:'second',originalName:'second.png',mimeType:'image/png',byteSize:second.length,checksum:createHash('sha256').update(second).digest('hex'),width:100,height:100});await db.insert(schema.libraryItemMedia).values({libraryItemId:'shared-source',mediaId:'shared-second',position:1});
 const saved=await decide(),links=await db.select().from(schema.postMedia).where(eq(schema.postMedia.postId,saved.receipt.postId));links.sort((a,b)=>a.position-b.position);assert.equal(links.length,2);
 for(const [position,link] of links.entries()){const [asset]=await db.select().from(schema.mediaAssets).where(eq(schema.mediaAssets.id,link.mediaId));assert.equal(asset.userId,owner);assert.deepEqual(bytes.get(asset.storageKey),bytes.get(position?'second':'original'));assert.equal(asset.checksum,createHash('sha256').update(bytes.get(asset.storageKey)!).digest('hex'));}
});
test('queue failure does not erase durable consent and replay never creates duplicate jobs',async()=>{
 const input=intent();let calls=0;const saved=await api.commitSharedFeedDecision(request(),input,{mirrorQueue:async()=>{calls++;throw new Error('Synthetic queue unavailable');}});assert.equal(calls,1);assert.equal((await counts()).publications,2);assert.deepEqual((await decide(input)).receipt,saved.receipt);assert.equal(mirrors.length,0);
});
test('native HTTP routes enforce real session, strict identity and CSRF, and own result shape',async()=>{
 const route=await import('../app/api/shared-feed/decisions/route.ts'),get=await import('../app/api/shared-feed/decisions/[operationId]/route.ts');
 const input=intent('DISLIKE');const send=(body:unknown,cookie=token(),extra={})=>route.POST(new Request('http://planly.test/api/shared-feed/decisions',{method:'POST',headers:{cookie:`planly_session=${cookie}`,'content-type':'application/json',...extra},body:JSON.stringify(body)}));
 assert.equal((await send(input,'')).status,401);assert.equal((await send({...input,userId:other})).status,403);assert.equal((await send({...input,extra:true})).status,422);assert.equal((await send(input,token(),{origin:'https://evil.test','sec-fetch-site':'cross-site'})).status,403);
 const response=await send(input);assert.equal(response.status,201);const saved=await response.json();assert.deepEqual(Object.keys(saved).sort(),['receipt','replayed']);const recovered=await get.GET(request(owner,'GET'),{params:Promise.resolve({operationId:input.operationId})});assert.equal(recovered.status,200);assert.deepEqual((await recovered.json()).receipt,saved.receipt);assert.equal((await get.GET(request(other,'GET'),{params:Promise.resolve({operationId:input.operationId})})).status,404);
});
test('two USER approvals create independent copies, media, Posts and bindings for the same shared revision',async()=>{
 const a=await decide();const b=await api.commitSharedFeedDecision(request(other),intent('LIKE',other),{mirrorQueue:async()=>undefined});
 assert.notEqual(a.receipt.personalItemId,b.receipt.personalItemId);assert.notEqual(a.receipt.postId,b.receipt.postId);assert.equal((await counts()).posts,2);assert.equal((await counts()).publications,4);assert.equal(new Set(puts).size,2);
 for(const [who,result] of [[owner,a],[other,b]] as const){const [post]=await db.select().from(schema.posts).where(eq(schema.posts.id,result.receipt.postId));assert.equal(post.userId,who);const pubs=await db.select().from(schema.publications).where(eq(schema.publications.postId,post.id));assert.equal(pubs.length,2);for(const row of pubs){assert.equal(row.userId,who);assert.equal(row.socialBindingRevision,1);}}
});
test('known pre-COMMIT failure rolls back rows and deletes only uncommitted copied objects',async()=>{
 const query=Client.prototype.query;let failed=false;const patch=mock.method(Client.prototype,'query',function(this:Client,...args:unknown[]){const command=typeof args[0]==='string'?args[0]:(args[0] as {text:string}).text;if(!failed&&/^commit$/i.test(command)){failed=true;return Promise.reject(new Error('Synthetic precommit failure'));}return Reflect.apply(query,this,args);});
 try{await assert.rejects(decide(),code('SHARED_FEED_FAILED'));}finally{patch.mock.restore();}
 assert.equal(failed,true);assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});assert.deepEqual(deletes,puts);assert.equal(bytes.has('original'),true);assert.equal(mirrors.length,0);
});
test('session expiry during copied-byte IO rolls back the whole consent',async()=>{
 onGet=async()=>{await db.update(schema.sessions).set({expiresAt:new Date('2020-01-01')}).where(eq(schema.sessions.userId,owner));};await assert.rejects(decide(),e=>e instanceof Error&&e.name==='UnauthorizedError');assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});assert.deepEqual(deletes,puts);
});
for(const decision of ['LIKE','DISLIKE'])test(`stale owner A ${decision} intent with owner B cookie cannot mutate B or acknowledge A`,async()=>{
 const ownerAIntent=intent(decision);
 const outcome=await api.commitSharedFeedDecision(request(other),ownerAIntent,options).then((result:unknown)=>({result,error:undefined}),(error:unknown)=>({result:undefined,error}));
 assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0},'a stale tab cannot use the replacement session to create another owner result');
 assert.equal(outcome.result,undefined,'old owner journal must never receive a successful other-owner acknowledgement');
 assert.ok(code('SHARED_FEED_ACTOR_CHANGED')(outcome.error));
 assert.deepEqual(puts,[]);assert.deepEqual(mirrors,[]);
});
test('actor precondition wins before historical same-operation replay',async()=>{
 const inputA=intent('DISLIKE'),inputB={...inputA,expectedActorId:other};
 await api.commitSharedFeedDecision(request(other),inputB,options);
 const before=await counts(),beforePuts=[...puts];
 assert.deepEqual(before,{posts:0,receipts:1,publications:0,copies:1});assert.equal(beforePuts.length,1);
 await assert.rejects(api.commitSharedFeedDecision(request(other),inputA,options),code('SHARED_FEED_ACTOR_CHANGED'));
 assert.deepEqual(await counts(),before);assert.deepEqual(puts,beforePuts);assert.deepEqual(mirrors,[]);
});
test('HTTP actor precondition permits matching context but rejects a switched cookie without receipt',async()=>{
 const route=await import('../app/api/shared-feed/decisions/route.ts');
 const inputA=intent('DISLIKE'),send=(body:unknown,who=other)=>route.POST(new Request('http://planly.test/api/shared-feed/decisions',{method:'POST',headers:{cookie:`planly_session=${token(who)}`,'content-type':'application/json'},body:JSON.stringify(body)}));
 const mismatch=await send(inputA);assert.equal(mismatch.status,409);assert.equal((await mismatch.json()).code,'SHARED_FEED_ACTOR_CHANGED');
 assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});
 const missing=structuredClone(inputA) as Partial<typeof inputA>;delete missing.expectedActorId;assert.equal((await send(missing)).status,422);
 const matching=await send({...inputA,expectedActorId:other});assert.equal(matching.status,201);const receipt=(await matching.json()).receipt;assert.equal(receipt.operationId,inputA.operationId);
 const [archived]=await db.select().from(schema.libraryItems).where(eq(schema.libraryItems.id,receipt.personalItemId));assert.equal(archived.userId,other);assert.equal(archived.status,'ARCHIVED');
 assert.equal(puts.length,1);assert.deepEqual(await counts(),{posts:0,receipts:1,publications:0,copies:1});assert.deepEqual(mirrors,[]);
});

test('cancelling a scheduled catalog post returns the private source to available drafts', async () => {
  const { updatePost } = await import('../lib/server/posts.ts');
  const { receipt } = await decide();
  const postId = receipt.postId!;
  const sourceId = receipt.personalItemId!;
  const [post] = await db.select().from(schema.posts).where(eq(schema.posts.id, postId));
  const media = await db.select().from(schema.postMedia).where(eq(schema.postMedia.postId, postId));
  const input = {
    title: post.title, baseText: post.baseText, status: 'DRAFT' as const,
    mediaIds: media.map(row => row.mediaId),
    targets: (['telegram', 'max'] as const).map(provider => ({ provider, textOverride: null, scheduledAt: null })),
  };
  const draft = await updatePost(owner, postId, input, { mirrorQueue: async () => {} });
  assert.equal(draft.status, 'DRAFT');
  assert.deepEqual(draft.mediaIds, input.mediaIds);
  const jobs = await db.select().from(schema.publications).where(eq(schema.publications.postId, postId));
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => job.status === 'CANCELLED' && job.attemptCount === 0));
  const [copy] = await db.select().from(schema.libraryItems).where(eq(schema.libraryItems.id, sourceId));
  assert.equal(copy.status, 'READY');
  assert.equal((await api.listSharedFeed(request(owner, 'GET'))).length, 0);
});

test('expiry also denies direct feed acquisition and keeps previously committed decision replay',async()=>{
 const input=intent('DISLIKE');const saved=await decide(input);assert.equal(saved.replayed,false);
 await db.update(schema.sharedLibraryItems).set({expiresAt:new Date(Date.now()-1000)}).where(eq(schema.sharedLibraryItems.id,shareId));
 assert.deepEqual(await api.listSharedFeed(request(other,'GET')),[]);
 await assert.rejects(decide(intent('DISLIKE',other),other),code('SHARED_SOURCE_UNAVAILABLE'));
 assert.equal((await decide(input)).receipt.personalItemId,saved.receipt.personalItemId);
 assert.equal(puts.length,1);assert.deepEqual(await counts(),{posts:0,receipts:1,publications:0,copies:1});
});

async function seedVk(who:string,extra:Partial<typeof schema.socialAccounts.$inferInsert>={}){
 await db.insert(schema.socialAccounts).values({id:`${who}-VK`,userId:who,provider:'VK',providerAccountId:'-242095689',displayName:'Synthetic community',enabled:true,connectionStatus:'CONNECTED',bindingRevision:4,...extra});
}
function vkIntent(who:string,expectedVkDestinationId='-242095689',providers=['vk']){
 const input=intent('LIKE',who);return {...input,approval:{...input.approval!,providers,expectedVkDestinationId}};
}
const saveVkFlag=()=>{const prior=process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED;return ()=>{if(prior===undefined)delete process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED;else process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED=prior;};};
test('configured owner can schedule actual connected VK without a TG/MAX social_bindings row',async t=>{
 t.after(saveVkFlag());process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED='false';await seedVk(configured);
 const input=vkIntent(configured),saved=await decide(input,configured);assert.equal(saved.receipt.decision,'LIKE');
 const [publication]=await db.select().from(schema.publications).where(eq(schema.publications.userId,configured));assert.equal(publication.provider,'VK');assert.equal(publication.socialBindingRevision,4);assert.equal(publication.socialBindingDestinationId,'-242095689');
 assert.equal((await db.select().from(schema.socialBindings).where(eq(schema.socialBindings.accountId,`${configured}-VK`))).length,0);
 assert.deepEqual((await decide(input,configured)).receipt,saved.receipt);assert.equal(puts.length,1);
});
test('agent without the VK connection flag cannot create VK work or copy bytes',async t=>{
 t.after(saveVkFlag());process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED='false';await seedVk(owner);
 await assert.rejects(decide(vkIntent(owner)),(e:unknown)=>e instanceof Error&&e.name==='ForbiddenError');assert.deepEqual(puts,[]);assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});
});
test('agent with enabled VK access can schedule all three exact destinations once',async t=>{
 t.after(saveVkFlag());process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED='true';await seedVk(owner);
 const saved=await decide(vkIntent(owner,'-242095689',['telegram','max','vk']));assert.ok(saved.receipt.postId);assert.equal((await counts()).publications,3);
 const [vk]=await db.select().from(schema.publications).where(eq(schema.publications.provider,'VK'));assert.equal(vk.socialBindingRevision,4);assert.equal(vk.socialBindingDestinationId,'-242095689');assert.equal(puts.length,1);
});
test('VK stale community or disabled account is rejected before copied objects',async()=>{
 await seedVk(configured,{providerAccountId:'-12345'});
 await assert.rejects(decide(vkIntent(configured),configured),(e:unknown)=>e instanceof Error&&e.constructor.name==='VkDestinationChangedError');
 await db.update(schema.socialAccounts).set({enabled:false}).where(eq(schema.socialAccounts.id,`${configured}-VK`));
 await assert.rejects(decide(vkIntent(configured,'-12345'),configured),(e:unknown)=>e instanceof Error&&e.name==='PlannerAccountUnavailableError');assert.deepEqual(puts,[]);assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});
});
test('VK video remains refused and leaves no copied bytes, Post, publication or decision',async()=>{
 await seedVk(configured);await db.update(schema.mediaAssets).set({mimeType:'video/mp4'}).where(eq(schema.mediaAssets.id,'shared-media'));
 await assert.rejects(decide(vkIntent(configured),configured),code('VK_MEDIA_FORMAT'));assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});assert.deepEqual(deletes,puts);assert.deepEqual(mirrors,[]);
});
test('blocked deployment definitively refuses new VK approval without touching storage; historical replay remains readable',async t=>{
 const [old]=[process.env.LENTARO_PUBLICATION_MODE];t.after(()=>{if(old===undefined)delete process.env.LENTARO_PUBLICATION_MODE;else process.env.LENTARO_PUBLICATION_MODE=old;});
 await seedVk(configured);const input=vkIntent(configured);const saved=await decide(input,configured);process.env.LENTARO_PUBLICATION_MODE='blocked';
 assert.deepEqual((await decide(input,configured)).receipt,saved.receipt);
 await db.update(schema.libraryItems).set({updatedAt:new Date('2026-10-19T10:00:01.000Z')}).where(eq(schema.libraryItems.id,'shared-source'));revision='2026-10-19T10:00:01.000Z';
 const route=await import('../app/api/shared-feed/decisions/route.ts');const response=await route.POST(new Request('http://planly.test/api/shared-feed/decisions',{method:'POST',headers:{cookie:`planly_session=${token(configured)}`,'content-type':'application/json'},body:JSON.stringify(vkIntent(configured))}));assert.equal(response.status,503);assert.equal((await response.json()).commitApplied,false);
 assert.deepEqual(await counts(),{posts:1,receipts:1,publications:1,copies:1});assert.equal(puts.length,1);
});

test('owner-only blocked accept plan-only writes a dated DRAFT, immutable receipt, no publication or queue',async t=>{
 const keys=['PLANLY_PUBLIC_ORIGIN','LENTARO_BILLING_MODE','LENTARO_PUBLICATION_MODE'] as const,prior=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 t.after(()=>{for(const k of keys)if(prior[k]===undefined)delete process.env[k];else process.env[k]=prior[k];});
 Object.assign(process.env,{PLANLY_PUBLIC_ORIGIN:'https://accept.lentaro.ru',LENTARO_BILLING_MODE:'TEST',LENTARO_PUBLICATION_MODE:'blocked'});
 await db.update(schema.users).set({role:'ADMIN'}).where(eq(schema.users.id,configured));
 const plan=(who:string)=>{const i=intent('LIKE',who);return {...i,approval:{...i.approval!,planOnly:true}};};
 const capability=await api.listSharedFeedResult(request(configured,'GET'));assert.equal(capability.planOnlyAvailable,true);assert.equal((await api.listSharedFeedResult(request(owner,'GET'))).planOnlyAvailable,false);
 await assert.rejects(decide(plan(owner),owner),code('SHARED_FEED_PLAN_ONLY_UNAVAILABLE'));
 await assert.rejects(decide(plan(admin),admin),code('SHARED_FEED_PLAN_ONLY_UNAVAILABLE'));
 assert.deepEqual(await counts(),{posts:0,receipts:0,publications:0,copies:0});assert.deepEqual(puts,[]);
 process.env.PLANLY_PUBLIC_ORIGIN='https://lentaro.ru';await assert.rejects(decide(plan(configured),configured),code('SHARED_FEED_PLAN_ONLY_UNAVAILABLE'));process.env.PLANLY_PUBLIC_ORIGIN='https://accept.lentaro.ru';
 const ordinary=intent('LIKE',configured);await assert.rejects(decide(ordinary,configured),code('PUBLICATION_DISABLED'));assert.deepEqual(puts,[]);
 const input=plan(configured),saved=await decide(input,configured);assert.equal(saved.receipt.planOnly,true);assert.equal(saved.receipt.scheduledAt,input.approval.scheduledAt);assert.equal(saved.replayed,false);
 const [post]=await db.select().from(schema.posts),[stored]=await db.select().from(schema.sharedFeedDecisions),targets=await db.select().from(schema.postTargets);assert.equal(post.status,'DRAFT');assert.equal(post.creationKey,'lentaro:test-plan:v1:'+input.operationId);assert.match(stored.inputHash,/^plan-only:[a-f0-9]{64}$/);assert.equal(post.creationInputHash,stored.inputHash);assert.equal(targets.length,2);assert.ok(targets.every(x=>x.scheduledAt?.toISOString()===input.approval.scheduledAt&&x.active));
 assert.deepEqual(await counts(),{posts:1,receipts:1,publications:0,copies:1});assert.equal(puts.length,1);assert.deepEqual(mirrors,[]);assert.equal((await db.select().from(schema.swipeDecisionReceipts)).length,0);
 assert.deepEqual((await decide(input,configured)).receipt,saved.receipt);assert.deepEqual((await api.readSharedFeedDecision(request(configured,'GET'),input.operationId)).receipt,saved.receipt);assert.equal(puts.length,1);
 await assert.rejects(decide({...input,approval:{...input.approval,planOnly:undefined}},configured),code('SHARED_FEED_OPERATION_CONFLICT'));
 const {listPlannerPosts,updatePost}=await import('../lib/server/posts.ts'),{previewPlannerSlot}=await import('../lib/server/planner-slots.ts');
 const projected=(await listPlannerPosts(configured))[0];assert.equal(projected.planOnly,true);assert.equal(projected.status,'DRAFT');assert.ok(projected.targets.every(x=>!x.publication));
 const next=await previewPlannerSlot(configured,{providers:['telegram','max'],startDate:'2030-01-01',endDate:'2030-01-01',weekdays:[1,2,3,4,5,6,7],times:['13:00','18:00']},new Date('2029-12-31T00:00:00Z'));assert.equal(next.scheduledAt,'2030-01-01T15:00:00.000Z');
 const change={title:projected.title,baseText:'Edited draft',status:'DRAFT' as const,mediaIds:projected.mediaIds,targets:projected.targets.map(x=>({provider:x.provider,textOverride:x.textOverride,scheduledAt:x.scheduledAt}))};
 await updatePost(configured,projected.id,change,{mirrorQueue:async changes=>{assert.deepEqual(changes,[]);}});assert.equal((await listPlannerPosts(configured))[0].planOnly,true);
 process.env.LENTARO_PUBLICATION_MODE='live';assert.equal((await api.listSharedFeedResult(request(configured,'GET'))).planOnlyAvailable,false);assert.deepEqual((await decide(input,configured)).receipt,saved.receipt);
 await assert.rejects(updatePost(configured,projected.id,{...change,status:'READY'},options),code('POST_EDIT_BLOCKED'));
 const {readSchedulingSnapshots,schedulingEligibility}=await import('../lib/server/scheduling-plan-snapshot.ts');const [snapshot]=await db.transaction(tx=>readSchedulingSnapshots(tx,configured,[projected.id]));for(const row of snapshot.targets)row.target.scheduledAt=null;assert.equal(schedulingEligibility(snapshot),'POST_INELIGIBLE');
 const {reconcilePostPublications}=await import('../lib/server/publications.ts'),{runDuePublications}=await import('../lib/server/scheduler/tick.ts');assert.deepEqual(await reconcilePostPublications(configured,projected.id),[]);const spy=()=>{throw Error('unexpected provider resolver');};assert.deepEqual(await runDuePublications({resolveConnector:spy,now:new Date('2031-01-01')}),{scanned:0,processed:0,published:0,skipped:0,failed:0});
 // Last common reconciliation barrier also denies an accidentally promoted marked row, even in live mode.
 await db.update(schema.posts).set({status:'READY'}).where(eq(schema.posts.id,projected.id));await assert.rejects(reconcilePostPublications(configured,projected.id),code('POST_EDIT_BLOCKED'));await db.update(schema.posts).set({status:'DRAFT'}).where(eq(schema.posts.id,projected.id));
 const anomaly=randomUUID();await db.insert(schema.publications).values({id:anomaly,userId:configured,postId:projected.id,postTargetId:targets[0].id,provider:'TELEGRAM',status:'CANCELLED',idempotencyKey:'fixture:'+anomaly});
 await assert.rejects(api.readSharedFeedDecision(request(configured,'GET'),input.operationId),code('SHARED_FEED_RESULT_INCONSISTENT'));await db.delete(schema.publications).where(eq(schema.publications.id,anomaly));
 assert.deepEqual(await counts(),{posts:1,receipts:1,publications:0,copies:1});assert.deepEqual(mirrors,[]);
});

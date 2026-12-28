import './helpers/require-disposable-fixture.ts';
import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, or, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { getDb, getPool, closeDb } from '../db/index.ts';
import { users, sessions, libraryItems, libraryItemMedia, mediaAssets, mediaUploadIntents, posts, publications, postTargets, sharedLibraryCopyReceipts, sharedLibraryItems, adminAuditEvents } from '../db/schema.ts';
import { createOwnerSession } from '../lib/server/auth/session.ts';
import { adminAuditUserRef } from '../lib/server/auth/admin-audit.ts';
import { hashOwnerPassword } from '../lib/server/auth/password.ts';
import { resetServerEnvForTests } from '../lib/server/env.ts';
import { updateLibraryItem, deleteLibraryItem, listLibraryItems } from '../lib/server/library-items.ts';
import { createMediaAsset, deleteMediaAsset, listMediaAssetsWithPreview, MediaAttachedError } from '../lib/server/media.ts';
import { getObjectStorage } from '../lib/server/storage.ts';

// All data and HTTP objects belong to this disposable local test fixture.
const database = new URL(process.env.DATABASE_URL!);
assert.ok(['127.0.0.1','localhost'].includes(database.hostname) && database.pathname === '/planly_test');
const db = getDb(), owners = ['shared-admin','shared-a','shared-b'];
const objectBytes = new Map<string, Buffer>();
let failPut = 0, failDelete = false, puts: string[] = [], deletes: string[] = [], gets: string[] = [];
let storageStep: ((method: 'GET'|'PUT', res: ServerResponse)=>boolean) | undefined;
let getEntered: (()=>void) | undefined, finishGet: Promise<void> | undefined;
let stallMutation:'PUT'|'DELETE'|undefined,mutationEntered:(()=>void)|undefined,mutationClosed:(()=>void)|undefined;
const stalledResponses=new Set<ServerResponse>();
function stallResponse(method:'PUT'|'DELETE',res:ServerResponse) {
  if(stallMutation!==method)return false;
  stalledResponses.add(res);res.on('close',()=>{stalledResponses.delete(res);mutationClosed?.();});mutationEntered?.();return true;
}
const server = createServer(async (req, res) => {
  const key = decodeURIComponent(new URL(req.url!, 'http://fixture').pathname.slice('/fixtures/'.length));
  if (req.method === 'PUT') {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    objectBytes.set(key, Buffer.concat(chunks)); puts.push(key);
    if(storageStep?.('PUT',res))return;
    if(stallResponse('PUT',res))return;
    if (failPut && puts.length === failPut) { req.socket.destroy(); return; }
    res.end(); return;
  }
  if (req.method === 'DELETE') { deletes.push(key); if(stallResponse('DELETE',res))return; if(failDelete) {res.writeHead(503);res.end();return;} objectBytes.delete(key);res.end();return; }
  gets.push(key);if(storageStep?.('GET',res))return;
  getEntered?.(); if(finishGet) await finishGet;
  const bytes = objectBytes.get(key); if(!bytes) {res.writeHead(404);res.end();return;} res.end(bytes);
});
type Route = (request: Request, context?: {params:Promise<{id:string}>})=>Promise<Response>;
let sharedGet: Route, adminGet: Route, sharePost: Route, copyPost: Route;
let tokens: string[];
function req(path: string, token = '', method = 'GET', body?: unknown, extra: Record<string,string> = {}) {
  return new Request(`http://planly.test${path}`, {method,headers:{cookie:`planly_session=${token}`,'content-type':'application/json',...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});
}
function context(id: string) {return {params:Promise.resolve({id})};}
async function share(source = 'source-one', shared = true) { return sharePost(req(`/api/admin/shared-library/${source}`, tokens[0], 'POST', {shared}),context(source)); }
async function catalog(token = tokens[1]) {const response=await sharedGet(req('/api/shared-library',token));assert.equal(response.status,200);return (await response.json()).items;}
async function copy(ids: string[], token = tokens[1], key = randomUUID()) {return copyPost(req('/api/shared-library/copy',token,'POST',{ids},{'idempotency-key':key}));}
async function published() {assert.equal((await share()).status,200);return (await catalog())[0].id as string;}
async function fixtureMedia(source='source-one', owner=owners[0], count=2) {
  for(let position=0;position<count;position++) {
    const id=`${source}-asset-${position}`,bytes=Buffer.from(`private-bytes-${source}-${position}`), key=`private/${id}`;
    objectBytes.set(key,bytes);
    await db.insert(mediaAssets).values({id,userId:owner,storageKey:key,originalName:`asset-${position}.${position?'mp4':'png'}`,mimeType:position?'video/mp4':'image/png',byteSize:bytes.length,checksum:createHash('sha256').update(bytes).digest('hex'),width:4,height:5,durationMs:position?1000:null});
    await db.insert(libraryItemMedia).values({libraryItemId:source,mediaId:id,position});
  }
}
before(async()=>{
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address && typeof address!=='string');
  Object.assign(process.env,{OWNER_EMAIL:'owner@example.test',OWNER_PASSWORD_HASH:await hashOwnerPassword('fixture-password'),SESSION_SECRET:'shared-library-fixture-session-secret',S3_ENDPOINT:`http://127.0.0.1:${address.port}`,S3_REGION:'fixture',S3_BUCKET:'fixtures',S3_ACCESS_KEY_ID:'fixture-access',S3_SECRET_ACCESS_KEY:'fixture-secret'});
  delete process.env.S3_PUBLIC_ENDPOINT;resetServerEnvForTests();
  // Assert missing feature as a behavior failure, then exercise real routes.
  const load = async(path:string) => import(path);
  sharedGet=(await load('../app/api/shared-library/route.ts')).GET;
  adminGet=(await load('../app/api/admin/shared-library/route.ts')).GET;
  sharePost=(await load('../app/api/admin/shared-library/[id]/route.ts')).POST;
  copyPost=(await load('../app/api/shared-library/copy/route.ts')).POST;
});
beforeEach(async()=>{
  assert.equal(typeof sharedGet,'function','shared catalog route must exist');
  await db.delete(posts);await db.delete(users);
  await db.insert(users).values(owners.map((id,i)=>({id,email:i?`${id}@example.test`:'owner@example.test',displayName:id,role:i?'USER' as const:'ADMIN' as const,accessState:'ACTIVE' as const,authInitialized:true})));
  tokens=await Promise.all(owners.map(id=>createOwnerSession(id)));
  await db.insert(libraryItems).values([{id:'source-one',userId:owners[0],title:'Shared title',bodyText:'Shared body'},{id:'source-two',userId:owners[0],bodyText:'Second body'},{id:'a-private',userId:owners[1],bodyText:'Private A'},{id:'b-private',userId:owners[2],bodyText:'Private B'}]);
  objectBytes.clear();puts=[];deletes=[];gets=[];storageStep=undefined;failPut=0;failDelete=false;getEntered=undefined;finishGet=undefined;
  stallMutation=undefined;mutationEntered=undefined;mutationClosed=undefined;
});
after(async()=>{await db.delete(posts);await db.delete(users);await closeDb();await new Promise<void>(resolve=>server.close(()=>resolve()));resetServerEnvForTests();});

test('native shared catalog records four exact audit outcomes without raw identifiers',async()=>{
  const actorRef=adminAuditUserRef(owners[0]);
  const before=await db.select({id:adminAuditEvents.operationId}).from(adminAuditEvents).where(eq(adminAuditEvents.actorRef,actorRef));
  const existing=new Set(before.map(row=>row.id));
  for (const shared of [true,true,false,false]) assert.equal((await share('source-one',shared)).status,200);
  assert.equal((await share('a-private',true)).status,404);
  const added=(await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.actorRef,actorRef))).filter(row=>!existing.has(row.operationId));
  assert.equal(added.length,4);
  assert.deepEqual(added.map(row=>row.action+':'+row.outcome).sort(),[
    'LIBRARY_SHARE:DB_COMMITTED','LIBRARY_SHARE:NO_CHANGE','LIBRARY_UNSHARE:DB_COMMITTED','LIBRARY_UNSHARE:NO_CHANGE',
  ]);
  assert.equal(new Set(added.map(row=>row.subjectRef)).size,1);
  assert.ok(added.every(row=>row.targetUserRef===null&&row.reason==='CATALOG_CHANGE'&&/^[a-f0-9]{64}$/.test(row.subjectRef)));
  assert.ok(!JSON.stringify(added).includes('source-one'));
});
test('explicit ADMIN publication uses opaque share identity and exposes only selected ordered previews',async()=>{
  await fixtureMedia();assert.deepEqual(await catalog(),[]);
  const id=await published();assert.notEqual(id,'source-one');
  const [item]=await catalog(tokens[2]);assert.deepEqual(Object.keys(item).sort(),['id','media','text','title','updatedAt']);
  assert.equal(item.title,'Shared title');assert.equal(item.text,'Shared body');
  assert.deepEqual(item.media.map((m:{name:string;mimeType:string})=>[m.name,m.mimeType]),[['asset-0.png','image/png'],['asset-1.mp4','video/mp4']]);
  for(const media of item.media)assert.deepEqual(Object.keys(media).sort(),['mimeType','name','previewUrl']);
  const admin=await adminGet(req('/api/admin/shared-library',tokens[0]));assert.deepEqual(await admin.json(),{sourceIds:['source-one']});
  assert.deepEqual((await listLibraryItems(owners[1])).map(x=>x.id),['a-private']);assert.deepEqual(await listMediaAssetsWithPreview(owners[1]),[]);
});
test('real sessions, ADMIN ownership, strict payloads and CSRF deny unauthorized publication/copy',async()=>{
  for(const token of ['',`forged-${tokens[1]}`])assert.equal((await sharedGet(req('/api/shared-library',token))).status,401);
  assert.equal((await adminGet(req('/api/admin/shared-library',tokens[1]))).status,403);
  assert.equal((await sharePost(req('/api/admin/shared-library/a-private',tokens[1],'POST',{shared:true}),context('a-private'))).status,403);
  assert.equal((await share('a-private')).status,404);
  assert.equal((await sharePost(req('/api/admin/shared-library/source-one',tokens[0],'POST',{shared:true,extra:1}),context('source-one'))).status,422);
  assert.equal((await sharePost(req('/api/admin/shared-library/source-one',tokens[0],'POST',{shared:true},{origin:'https://evil.test','sec-fetch-site':'cross-site'}),context('source-one'))).status,403);
  assert.equal((await sharedGet(req('/api/shared-library?userId=shared-admin',tokens[1]))).status,403);
  const id=await published();
  assert.equal((await copyPost(req('/api/shared-library/copy',tokens[1],'POST',{ids:[id],userId:owners[0]},{'idempotency-key':randomUUID()}))).status,403);
  for(const ids of [[],[id,id],Array.from({length:21},()=>randomUUID())])assert.equal((await copy(ids)).status,422);
  assert.equal((await copyPost(req('/api/shared-library/copy',tokens[1],'POST',{ids:[id]}))).status,422);
  assert.equal((await copy(['source-one'])).status,422);
  assert.equal((await copyPost(req('/api/shared-library/copy',tokens[1],'POST',{ids:[id]},{'idempotency-key':randomUUID(),'sec-fetch-site':'cross-site'}))).status,403);
});
test('copy creates independent USER READY items and fresh private image/video bytes in order, no publication',async()=>{
  await fixtureMedia();const id=await published();const response=await copy([id]);assert.equal(response.status,201);const {items:[item]}=await response.json();
  assert.equal(item.status,'READY');assert.equal(item.sourcePostId,null);assert.equal(item.text,'Shared body');assert.equal(item.mediaIds.length,2);
  assert.ok(!JSON.stringify(item).includes('source-one'));
  const assets=await db.select().from(mediaAssets).where(eq(mediaAssets.userId,owners[1]));
  for(let i=0;i<2;i++){const asset=assets.find(a=>a.id===item.mediaIds[i])!;assert.ok(asset);assert.ok(asset.storageKey.startsWith('users/'));assert.deepEqual(objectBytes.get(asset.storageKey),objectBytes.get(`private/source-one-asset-${i}`));assert.equal(asset.originalName,`asset-${i}.${i?'mp4':'png'}`);}
  assert.equal((await listMediaAssetsWithPreview(owners[2])).length,0);
  for(const table of [posts,postTargets,publications])assert.equal((await db.select().from(table)).length,0);
  await share('source-one',false);await deleteLibraryItem(owners[0],'source-one');assert.equal((await listLibraryItems(owners[1])).find(x=>x.id===item.id)?.text,'Shared body');
});

test('an accepted WebM upload remains visible and copies its private bytes',async()=>{
  const bytes=Buffer.from([0x1a,0x45,0xdf,0xa3,1,2,3,4]);
  const asset=await createMediaAsset(owners[0],new File([bytes],'clip.webm',{type:'video/webm'}));
  await updateLibraryItem(owners[0],'source-one',{text:'WebM',status:'READY',mediaIds:[asset.id]});
  const id=await published();assert.equal((await catalog())[0].media[0].mimeType,'video/webm');
  puts=[];const response=await copy([id]);assert.equal(response.status,201);
  const item=(await response.json()).items[0];assert.equal(item.mediaIds.length,1);
  const [copied]=await db.select().from(mediaAssets).where(eq(mediaAssets.id,item.mediaIds[0]));
  assert.equal(copied.mimeType,'video/webm');assert.equal(copied.originalName,'clip.webm');
  assert.deepEqual(objectBytes.get(copied.storageKey),bytes);
});

// The database really executes COMMIT; only its fulfilled driver response is lost.
// Subsequent SELECT rejection models an unavailable outcome reconciliation read.
function loseCommitResponse(unreadableOutcome=false) {
  let armed=true,lost=false;
  const query=Client.prototype.query;
  return test.mock.method(Client.prototype,'query',function(this:Client,...args:unknown[]) {
    const command=typeof args[0]==='string'?args[0]:(args[0] as {text?:string}).text??'';
    if(lost && unreadableOutcome && /^select/i.test(command)){
      const failure=new Error('fixture reconciliation unavailable'),callback=args.at(-1);
      if(typeof callback==='function'){queueMicrotask(()=>callback(failure));return;}
      return Promise.reject(failure);
    }
    const result=Reflect.apply(query,this,args);
    if(armed && /^commit$/i.test(command)) {
      armed=false;
      return Promise.resolve(result).then(()=>{lost=true;throw new Error('fixture lost COMMIT response');});
    }
    return result;
  });
}

test('lost COMMIT response resolves the durable receipt without deleting committed media',async()=>{
  await fixtureMedia();const id=await published(),key=randomUUID();const fault=loseCommitResponse();
  let response:Response;
  try{response=await copy([id],tokens[1],key);}finally{fault.mock.restore();}
  assert.equal(response.status,201);const first=await response.json();
  assert.equal(puts.length,2);assert.deepEqual(deletes,[]);
  const assets=await db.select().from(mediaAssets).where(eq(mediaAssets.userId,owners[1]));
  assert.equal(assets.length,2);for(const asset of assets)assert.ok(objectBytes.has(asset.storageKey));
  assert.deepEqual(await (await copy([id],tokens[1],key)).json(),first);assert.equal(puts.length,2);
});

test('unreadable COMMIT outcome preserves media and explicitly requires the same retry key',async()=>{
  await fixtureMedia();const id=await published(),key=randomUUID();const fault=loseCommitResponse(true);
  let response:Response;
  try{response=await copy([id],tokens[1],key);}finally{fault.mock.restore();}
  assert.equal(response.status,502);const failure=await response.json();
  assert.equal(failure.code,'SHARED_COPY_OUTCOME_UNKNOWN');assert.match(failure.error,/same.*key/i);
  assert.doesNotMatch(JSON.stringify(failure),/fixture|private\/|users\//);assert.deepEqual(deletes,[]);
  const retried=await copy([id],tokens[1],key);assert.equal(retried.status,201);assert.equal(puts.length,2);
  const assets=await db.select().from(mediaAssets).where(eq(mediaAssets.userId,owners[1]));
  assert.equal(assets.length,2);for(const asset of assets)assert.ok(objectBytes.has(asset.storageKey));
});
test('durable receipt replays before source validation, conflicts on input mismatch and retains deleted-result 410',async()=>{
  const id=await published(),key=randomUUID();const [a,b]=await Promise.all([copy([id],tokens[1],key),copy([id],tokens[1],key)]);assert.equal(a.status,201);assert.equal(b.status,201);const first=await a.json();assert.deepEqual(await b.json(),first);
  await share('source-two');const second=(await catalog()).find((x:{id:string})=>x.id!==id).id;
  assert.equal((await copy([second],tokens[1],key)).status,409);
  await share('source-one',false);await deleteLibraryItem(owners[0],'source-one');assert.deepEqual(await (await copy([id],tokens[1],key)).json(),first);
  await deleteLibraryItem(owners[1],first.items[0].id);assert.equal((await copy([id],tokens[1],key)).status,410);assert.equal((await copy([id],tokens[2],key)).status,404);
});
test('catalog reflects source edit and READY lifecycle, deleted/unshared materials cannot be copied',async()=>{
  const id=await published();await updateLibraryItem(owners[0],'source-one',{text:'Edited',title:'New',status:'READY',mediaIds:[]});assert.equal((await catalog())[0].text,'Edited');
  await updateLibraryItem(owners[0],'source-one',{text:'Archived',status:'ARCHIVED',mediaIds:[]});assert.deepEqual(await catalog(),[]);assert.equal((await copy([id])).status,404);assert.equal((await share()).status,409);
  await updateLibraryItem(owners[0],'source-one',{text:'Ready',status:'READY',mediaIds:[]});await share('source-one',false);assert.deepEqual(await catalog(),[]);assert.equal((await copy([id])).status,404);
});
test('malformed foreign media graph rejects whole catalog and batch before any object writes',async()=>{
  await fixtureMedia('source-one',owners[2]);await published().catch(()=>{});
  assert.equal((await sharedGet(req('/api/shared-library',tokens[1]))).status,409);
  const rows=await getPool().query('SELECT id FROM shared_library_items');const id=rows.rows[0].id;
  assert.equal((await copy([id])).status,409);assert.deepEqual(puts,[]);
});
test('atomic batch rollback compensates even an uncertain successful PUT and returns sanitized cleanup failure',async()=>{
  await fixtureMedia();const id=await published();failPut=2;
  assert.equal((await copy([id])).status,502);assert.equal(puts.length,2);assert.deepEqual(deletes.sort(),[...puts].sort());assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId,owners[1]))).length,0);assert.equal((await listLibraryItems(owners[1])).length,1);
  puts=[];deletes=[];failPut=1;failDelete=true;const response=await copy([id]);assert.equal(response.status,502);const failure=await response.json();assert.equal(failure.code,'SHARED_COPY_CLEANUP_FAILED');assert.doesNotMatch(JSON.stringify(failure),/fixture-secret|private\/|users\//);
});

test('aggregate boundary accepts twenty files and exactly 100 MiB across multiple selected materials',async()=>{
  // Reuse one real 5 MiB payload, but each attachment is copied independently.
  const bytes=Buffer.alloc(5*1024*1024,7),checksum=createHash('sha256').update(bytes).digest('hex');
  for(const source of ['source-one','source-two']){
    await fixtureMedia(source,owners[0],10);
    for(let i=0;i<10;i++){
      const asset=`${source}-asset-${i}`;objectBytes.set(`private/${asset}`,bytes);
      await db.update(mediaAssets).set({byteSize:bytes.length,checksum}).where(eq(mediaAssets.id,asset));
    }
    assert.equal((await share(source)).status,200);
  }
  const ids=(await catalog()).map((item:{id:string})=>item.id);
  const response=await copy(ids);assert.equal(response.status,201);
  const {items}=await response.json();assert.equal(items.length,2);
  assert.equal(items.flatMap((item:{mediaIds:string[]})=>item.mediaIds).length,20);
  assert.equal(gets.length,20);assert.equal(puts.length,20);
  assert.equal(puts.reduce((sum,key)=>sum+objectBytes.get(key)!.length,0),104857600);
  for(const table of [posts,postTargets,publications])assert.equal((await db.select().from(table)).length,0);
});

for(const excess of ['files','bytes'] as const)test(`aggregate ${excess} limit rejects the entire batch with 422 before the first storage I/O`,async()=>{
  await fixtureMedia('source-one',owners[0],excess==='files'?12:5);
  await fixtureMedia('source-two',owners[0],excess==='files'?9:1);
  if(excess==='bytes'){
    await db.update(mediaAssets).set({byteSize:20*1024*1024}).where(eq(mediaAssets.userId,owners[0]));
    await db.update(mediaAssets).set({byteSize:1}).where(eq(mediaAssets.id,'source-two-asset-0'));
  }
  await share();await share('source-two');const ids=(await catalog()).map((item:{id:string})=>item.id);
  const response=await copy(ids);assert.equal(response.status,422);
  const failure=await response.json();assert.equal(failure.code,'SHARED_COPY_LIMIT_EXCEEDED');
  assert.doesNotMatch(JSON.stringify(failure),/private\/|users\/|fixture-secret/);
  assert.deepEqual(gets,[]);assert.deepEqual(puts,[]);assert.deepEqual(deletes,[]);
  assert.deepEqual((await listLibraryItems(owners[1])).map(item=>item.id),['a-private']);
  assert.equal((await getPool().query('SELECT count(*)::int AS n FROM shared_library_copy_receipts')).rows[0].n,0);
});

for(const stalled of ['GET headers','GET body','PUT'] as const)test(`one cumulative 60s storage deadline cancels stalled ${stalled}, rolls back and compensates`,async()=>{
  await fixtureMedia();const id=await published(),key=randomUUID();
  let elapsed=0,enter!:()=>void,closed!:()=>void,bodyRead!:()=>void,held:ServerResponse|undefined;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),cancelled=new Promise<void>(resolve=>{closed=resolve;});
  const readingBody=new Promise<void>(resolve=>{bodyRead=resolve;});
  const timers:{at:number;controller:AbortController}[]=[];
  const timeout=test.mock.method(AbortSignal,'timeout',(ms:number)=>{
    assert.ok(ms===30_000 || ms===60_000);const controller=new AbortController();timers.push({at:elapsed+ms,controller});return controller.signal;
  });
  const tick=(ms:number)=>{elapsed+=ms;for(const timer of timers)if(timer.at<=elapsed)timer.controller.abort(new DOMException('Fixture deadline reached','TimeoutError'));};
  let step=0;
  const read=ReadableStreamDefaultReader.prototype.read;
  const readerObserver=test.mock.method(ReadableStreamDefaultReader.prototype,'read',function(this:ReadableStreamDefaultReader,...args:[]){
    const result=Reflect.apply(read,this,args);
    if(stalled==='GET body' && step===3)bodyRead();
    return result;
  });
  storageStep=(method,res)=>{
    step++;
    // Each completed GET/PUT consumes 20s, below its individual 30s limit.
    // Stall the second GET (40s consumed), or second PUT (60s consumed).
    const target=stalled==='PUT'?4:3;
    if(step<target){tick(stalled==='PUT'?15_000:20_000);return false;}
    held=res;res.on('close',closed);
    if(stalled==='GET body'){res.writeHead(200);res.write(Buffer.from('p'));}
    enter();return true;
  };
  const pending=copy([id],tokens[1],key);
  try{
    // A broken implementation also reaches the fixture; avoid an unbounded test hang.
    await Promise.race([entered,delay(5000).then(()=>assert.fail('storage stall was not reached'))]);
    if(stalled==='GET body')await Promise.race([readingBody,delay(5000).then(()=>assert.fail('the real response body reader was not entered'))]);
    tick(60_000-elapsed);
    // Bound only the diagnostic wait, never the production timeout.
    const result=await Promise.race([pending,delay(1000).then(()=>null)]);
    assert.ok(result,'cumulative budget must abort the in-flight I/O without a fresh per-file budget');
    assert.equal(result.status,504);assert.equal((await result.json()).code,'SHARED_COPY_TIMEOUT');
    await cancelled;
    assert.equal(puts.length,stalled==='PUT'?2:1);assert.deepEqual(deletes.sort(),[...puts].sort());
    assert.ok(puts.every(object=>!objectBytes.has(object)));
    assert.deepEqual((await listLibraryItems(owners[1])).map(item=>item.id),['a-private']);
    assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId,owners[1]))).length,0);
    assert.equal((await getPool().query('SELECT count(*)::int AS n FROM shared_library_copy_receipts')).rows[0].n,0);
    for(const table of [posts,postTargets,publications])assert.equal((await db.select().from(table)).length,0);
  }finally{
    held?.destroy();for(const timer of timers)timer.controller.abort();await pending;timeout.mock.restore();readerObserver.mock.restore();storageStep=undefined;
  }
  assert.equal((await catalog()).length,1);
  assert.equal((await copy([id],tokens[1],key)).status,201,'same key safely retries a confirmed rollback');
});

for(const method of ['PUT','DELETE'] as const)test(`stalled shared-copy ${method} is actually aborted at its scoped deadline and releases source locks`,async()=>{
  await fixtureMedia();const id=await published();stallMutation=method;if(method==='DELETE')failPut=1;
  let enter!:()=>void,closed!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),cancelled=new Promise<void>(resolve=>{closed=resolve;});
  mutationEntered=enter;mutationClosed=closed;
  const deadlines=new Map<AbortSignal,AbortController>();
  let latestIndividual:AbortController|undefined,putDeadline:AbortController|undefined;
  const timeout=test.mock.method(AbortSignal,'timeout',(milliseconds:number)=>{
    assert.ok(milliseconds===30_000 || milliseconds===60_000);const controller=new AbortController();
    if(milliseconds===30_000)latestIndividual=controller;
    deadlines.set(controller.signal,controller);return controller.signal;
  });
  const storage=getObjectStorage(),fetch=globalThis.fetch,remove=storage.delete;
  let putSignal:AbortSignal|undefined,deleteSignal:AbortSignal|undefined;
  const putSpy=test.mock.method(globalThis,'fetch',async(input:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>{
    if(init?.method==='PUT'){putSignal=init.signal??undefined;putDeadline=latestIndividual;}
    return fetch(input,init);
  });
  const deleteSpy=test.mock.method(storage,'delete',async(key:string,signal?:AbortSignal)=>{
    deleteSignal=signal;return Reflect.apply(remove,storage,[key,signal]);
  });
  const pending=copy([id]);let response:Response;
  try{
    await entered;
    const signal=method==='PUT'?putSignal:deleteSignal;
    assert.ok(signal instanceof AbortSignal,`${method} must carry its cancellation signal`);
    const individual=method==='PUT'?putDeadline:deadlines.get(signal);
    assert.ok(individual,'copy mutation must retain its individual 30 second deadline');
    individual.abort(new DOMException('Fixture deadline reached','TimeoutError'));
    assert.equal(signal.aborted,true,'the real transport signal must cancel with the individual deadline');
    await cancelled;response=await pending;
    assert.equal(response.status,502);
    assert.equal((await response.json()).code,method==='PUT'?'SHARED_COPY_FAILED':'SHARED_COPY_CLEANUP_FAILED');
    assert.ok(deleteSignal && deadlines.has(deleteSignal),'compensating DELETE needs an independent deadline');
    assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId,owners[1]))).length,0);
    assert.equal((await listLibraryItems(owners[1])).length,1);
    if(method==='PUT')assert.ok(puts.every(key=>!objectBytes.has(key)),'aborted successful PUT must be compensated');
  }finally{
    for(const res of stalledResponses)res.destroy();await pending;
    timeout.mock.restore();putSpy.mock.restore();deleteSpy.mock.restore();stallMutation=undefined;failPut=0;
  }
  assert.equal((await catalog()).length,1);assert.equal((await copy([id])).status,201);
});
test('checksum mismatch and a missing share roll back the complete multi-item batch',async()=>{
  await fixtureMedia();const id=await published();await share('source-two');const second=(await catalog()).find((x:{id:string})=>x.id!==id).id;
  assert.equal((await copy([second,randomUUID()])).status,404);assert.deepEqual(puts,[]);
  await db.update(mediaAssets).set({checksum:'bad'}).where(eq(mediaAssets.id,'source-one-asset-1'));assert.equal((await copy([second,id])).status,502);assert.equal((await listLibraryItems(owners[1])).length,1);assert.deepEqual(deletes.sort(),[...puts].sort());
});
test('blocked and expired native sessions cannot read/copy',async()=>{
  const id=await published();await db.update(users).set({accessState:'BLOCKED'}).where(eq(users.id,owners[1]));assert.equal((await copy([id])).status,401);assert.equal((await sharedGet(req('/api/shared-library',tokens[1]))).status,401);
  await db.update(sessions).set({expiresAt:new Date(0)}).where(eq(sessions.userId,owners[2]));assert.equal((await copy([id],tokens[2])).status,401);
});
async function waitBlocked(pid:number) {
  const deadline=Date.now()+5000;while(Date.now()<deadline){const result=await getPool().query<{blocked:boolean}>('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked',[pid]);if(result.rows[0].blocked)return;await delay(10);}assert.fail('native lock wait was not observed');
}
test('actor lifecycle is rechecked after waiting for user lock',async()=>{
  const id=await published(),client=await getPool().connect();let pending:Promise<Response>|undefined;
  try{await client.query('BEGIN');await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[owners[1]]);const {rows:[{pid}]}=await client.query('SELECT pg_backend_pid() AS pid');pending=copy([id]);await waitBlocked(pid);await client.query("UPDATE users SET access_state='BLOCKED',session_version=session_version+1 WHERE id=$1",[owners[1]]);await client.query('COMMIT');assert.equal((await pending).status,401);assert.deepEqual(puts,[]);}finally{await client.query('ROLLBACK');client.release();await pending;}
});
for(const mutation of ['unshare','edit','delete'] as const)test(`copy holds source lock through byte copy against concurrent ${mutation}`,async()=>{
  await fixtureMedia();const id=await published();let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>{enter=r;});finishGet=new Promise<void>(r=>{release=r;});getEntered=enter;
  const copying=copy([id]);let changing:Promise<unknown>|undefined;
  try{
    await entered;
    const activity=await db.execute(sql`select pid from pg_stat_activity where datname=current_database() and state='idle in transaction' and query like '%insert into "library_items"%'`);assert.equal(activity.rows.length,1);
    changing=mutation==='unshare'?share('source-one',false):mutation==='edit'?updateLibraryItem(owners[0],'source-one',{text:'Race edit',status:'READY',mediaIds:[]}):deleteLibraryItem(owners[0],'source-one');
    await waitBlocked(Number(activity.rows[0].pid));release();const response=await copying;assert.equal(response.status,201);assert.equal((await response.json()).items[0].text,'Shared body');await changing;
  }finally{release();await copying;await changing;}
});
// Native PostgreSQL regression: independent users may read/copy the SAME
// catalogue rows concurrently, but unshare and media deletion still wait.
// Storage is the existing loopback in-memory fixture, never a cloud bucket.
// C is a third USER, not the administrator (whose own lifecycle lock differs).
// Both writers now serialize on the same administrator lifecycle row. Exercise
// both orders with fresh fixtures so each original data lock is proved directly,
// not merely inferred from the second writer waiting on the owner lock.
for(const firstWriter of ['source','media'] as const)test(`native shared readers overlap held GET/PUT, while ${firstWriter}-first writers wait through the owner lock; isolated rollback and receipts survive`, {timeout:45_000}, async()=>{
  const actorC='shared-c';
  await db.insert(users).values({id:actorC,email:'shared-c@example.test',displayName:actorC,role:'USER',accessState:'ACTIVE',authInitialized:true});
  const tokenC=await createOwnerSession(actorC);
  await fixtureMedia('source-one',owners[0],1);
  const id=await published(), operationId=randomUUID();
  const [originalSource]=await db.select().from(libraryItems).where(eq(libraryItems.id,'source-one'));
  const [originalAsset]=await db.select().from(mediaAssets).where(eq(mediaAssets.id,'source-one-asset-0'));
  const originalLinks=await db.select().from(libraryItemMedia).where(eq(libraryItemMedia.libraryItemId,originalSource.id));
  assert.equal(originalLinks.length,1);assert.equal(originalLinks[0].mediaId,originalAsset.id);
  const originalBytes=Buffer.from(objectBytes.get(originalAsset.storageKey)!);
  const actorPrefix=(actor:string)=>`users/${createHash('sha256').update(actor).digest('hex').slice(0,16)}/`;
  const prefixB=actorPrefix(owners[2]),prefixC=actorPrefix(actorC);
  let enteredGet!:()=>void,enteredPut!:()=>void;
  const onGet=new Promise<void>(r=>{enteredGet=r;}),onPut=new Promise<void>(r=>{enteredPut=r;});
  let heldGet:ServerResponse|undefined,heldPut:ServerResponse|undefined,failedCKey:string|undefined;
  const releaseGet=()=>{if(heldGet&&!heldGet.writableEnded)heldGet.end(originalBytes);};
  const releasePut=()=>{if(heldPut&&!heldPut.writableEnded)heldPut.end();};
  storageStep=(method,res)=>{
    if(method==='GET' && !heldGet){heldGet=res;enteredGet();return true;}
    if(method==='PUT'){
      const key=puts.at(-1)!;
      if(key.startsWith(prefixB) && !heldPut){heldPut=res;enteredPut();return true;}
      if(key.startsWith(prefixC) && !failedCKey){failedCKey=key;res.writeHead(503);res.end();return true;}
    }
    return false;
  };
  // The overlap is defined by observations, NOT by elapsed sleep. One bounded
  // diagnostic window (< real 30s per transport) covers all held phases.
  const deadline=performance.now()+20_000;
  async function bounded<T>(pending:Promise<T>,reason:string):Promise<T>{
    const remaining=Math.max(0,deadline-performance.now());
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([pending,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(reason)),remaining);})]);}
    finally{if(timer!==undefined)clearTimeout(timer);}
  }
  const pending:Promise<unknown>[]=[];
  function track<T>(operation:Promise<T>):Promise<T>{pending.push(operation);void operation.catch(()=>{});return operation;}
  async function copyingPids(){
    const result=await getPool().query<{pid:number}>(`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND state='idle in transaction' AND query LIKE '%insert into "library_items"%' ORDER BY pid`);
    return result.rows.map(row=>row.pid);
  }
  type WriterTarget='source'|'media';
  type WriterWait={pid:number,blockers:number[],target:WriterTarget|'owner'};
  const finishedWriters=new Set<WriterTarget>();
  function startWriter(target:WriterTarget){
    const result=target==='source'
      ? share('source-one',false).then(response=>{assert.equal(response.status,200);})
      : assert.rejects(deleteMediaAsset(owners[0],originalAsset.id),MediaAttachedError);
    return track(result.finally(()=>{finishedWriters.add(target);}));
  }
  async function writerWaits():Promise<WriterWait[]>{
    const result=await getPool().query<WriterWait>(`SELECT pid,pg_blocking_pids(pid) AS blockers,CASE WHEN query LIKE '%from "library_items"%' THEN 'source' WHEN query LIKE '%from "media_assets"%' THEN 'media' ELSE 'owner' END AS target FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND query LIKE '%for update%' AND (query LIKE '%from "library_items"%' OR query LIKE '%from "media_assets"%' OR query LIKE '%from "users"%') ORDER BY pid`);
    return result.rows;
  }
  function directlyBlockedBy(wait:WriterWait,holds:number[]){
    return wait.blockers.length>0 && wait.blockers.every(pid=>holds.includes(pid));
  }
  function assertWritersPending(){
    assert.deepEqual([...finishedWriters],[],'a writer settled before the held reader transactions were released');
  }
  async function awaitFirstWriter(holds:number[],reason:string){
    while(performance.now()<deadline){
      assertWritersPending();
      const waits=await bounded(writerWaits(),reason);
      // Only the first writer has been started. A multi-transaction row lock
      // can report one of its reader blockers at a time.
      if(waits.length===1 && waits[0].target===firstWriter && !holds.includes(waits[0].pid) && directlyBlockedBy(waits[0],holds)){
        assertWritersPending();return waits[0].pid;
      }
      await delay(10);
    }
    assert.fail(reason);
  }
  async function awaitWriterChain(firstPid:number,holds:number[],reason:string,expectedSecondPid?:number){
    while(performance.now()<deadline){
      assertWritersPending();
      const waits=await bounded(writerWaits(),reason);
      const direct=waits.find(w=>w.pid===firstPid && w.target===firstWriter);
      const owner=waits.find(w=>w.target==='owner' && w.pid!==firstPid && !holds.includes(w.pid));
      // Actual PostgreSQL graph: second writer -> first writer (owner row)
      // -> held reader (source/media row). Require the exact distinct sessions,
      // not merely any two blocked queries from the test role.
      if(waits.length===2 && direct && owner && (expectedSecondPid===undefined || owner.pid===expectedSecondPid)
        && directlyBlockedBy(direct,holds) && directlyBlockedBy(owner,[firstPid])){
        assertWritersPending();return owner.pid;
      }
      await delay(10);
    }
    assert.fail(reason);
  }
  async function assertCopied(response:Response,actor:string){
    assert.equal(response.status,201);
    const result=await response.json(),item=result.items[0];
    assert.equal(result.items.length,1);assert.equal(item.status,'READY');assert.equal(item.sourcePostId,null);assert.equal(item.text,originalSource.bodyText);assert.equal(item.mediaIds.length,1);
    const [asset]=await db.select().from(mediaAssets).where(eq(mediaAssets.id,item.mediaIds[0]));
    assert.equal(asset.userId,actor);assert.ok(asset.storageKey.startsWith(actorPrefix(actor)));assert.equal(asset.checksum,originalAsset.checksum);
    assert.deepEqual(objectBytes.get(asset.storageKey),originalBytes);
    return {result,itemId:item.id as string,key:asset.storageKey};
  }
  try{
    const a=track(copy([id],tokens[1],operationId));
    await bounded(onGet,'A did not enter the real media GET barrier');
    const pidsA=await bounded(copyingPids(),'A transaction was not observable');assert.equal(pidsA.length,1);
    const aPid=pidsA[0];
    const b=track(copy([id],tokens[2],operationId));
    // RED on either old FOR UPDATE: B cannot reach its actual PUT while A holds
    // both original rows through GET. Neither operation has been released.
    await bounded(onPut,'B could not reach its real PUT while A held GET (shared-reader regression)');
    assert.ok(heldGet&&!heldGet.writableEnded && heldPut&&!heldPut.writableEnded);
    const pids=await bounded(copyingPids(),'A/B transactions were not observable');assert.equal(pids.length,2);assert.ok(pids.includes(aPid));
    const bPid=pids.find(pid=>pid!==aPid)!;
    const third=await bounded(track(catalog(tokenC)),'C catalogue read blocked behind independent A/B copies');
    assert.equal(third.length,1);assert.equal(third[0].id,id);assert.deepEqual(gets,[originalAsset.storageKey,originalAsset.storageKey]);
    // Simulate a successful object write whose response fails; C alone must be
    // compensated, while A/B remain held and use their own actor-scoped key.
    const failed=await bounded(track(copy([id],tokenC,operationId)),'C failure/compensation blocked behind A/B');
    assert.equal(failed.status,502);assert.equal((await failed.json()).code,'SHARED_COPY_FAILED');
    assert.ok(failedCKey);assert.deepEqual(deletes,[failedCKey]);assert.equal(objectBytes.has(failedCKey),false);
    assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId,actorC))).length,0);
    assert.equal((await db.select().from(libraryItems).where(eq(libraryItems.userId,actorC))).length,0);
    assert.equal((await db.select().from(sharedLibraryCopyReceipts)).length,0,'held A/B and rolled back C have no committed receipt');
    const c=await assertCopied(await bounded(track(copy([id],tokenC,operationId)),'C same-operation retry failed while A/B still held'),actorC);
    assert.ok(heldGet&&!heldGet.writableEnded && heldPut&&!heldPut.writableEnded);
    const first=startWriter(firstWriter);
    const firstPid=await awaitFirstWriter([aPid,bPid],'first writer did not wait directly on the actual held source/media readers');
    const second=startWriter(firstWriter==='source'?'media':'source');
    const secondPid=await awaitWriterChain(firstPid,[aPid,bPid],'second writer did not wait through the first writer on the owner lifecycle lock');
    assert.ok(heldGet&&!heldGet.writableEnded && heldPut&&!heldPut.writableEnded);
    releaseGet();const savedA=await assertCopied(await bounded(a,'A did not finish after GET release'),owners[1]);
    // A committed. Require the same first writer to be blocked directly by B,
    // and the same second writer to remain transitively blocked. Neither may
    // settle merely because one holder of the shared lock has left.
    assert.ok(heldPut&&!heldPut.writableEnded);
    await awaitWriterChain(firstPid,[bPid],'same writers did not remain blocked through the independent B reader',secondPid);
    assert.ok(heldPut&&!heldPut.writableEnded);
    releasePut();const savedB=await assertCopied(await bounded(b,'B did not finish after PUT release'),owners[2]);
    await bounded(Promise.all([first,second]),'source unshare and attached-media rejection did not finish after both reader releases');
    assert.equal(finishedWriters.size,2);
    const saved=[savedA,savedB,c];
    assert.equal(new Set(saved.map(x=>x.itemId)).size,3);assert.equal(new Set(saved.map(x=>x.key)).size,3);
    const receipts=await db.select().from(sharedLibraryCopyReceipts);assert.equal(receipts.length,3);
    for(const [index,actor] of [owners[1],owners[2],actorC].entries()){
      const receipt=receipts.find(r=>r.userId===actor);assert.ok(receipt);assert.equal(receipt.operationId,operationId);assert.deepEqual(receipt.items,saved[index].result.items);
    }
    assert.deepEqual(await db.select().from(libraryItems).where(eq(libraryItems.id,originalSource.id)),[originalSource]);
    assert.deepEqual(await db.select().from(mediaAssets).where(eq(mediaAssets.id,originalAsset.id)),[originalAsset]);
    assert.deepEqual(await db.select().from(libraryItemMedia).where(eq(libraryItemMedia.libraryItemId,originalSource.id)),originalLinks);
    assert.deepEqual(await db.select().from(mediaUploadIntents).where(or(eq(mediaUploadIntents.userId,owners[0]),eq(mediaUploadIntents.storageKey,originalAsset.storageKey))),[],'rejected attached-media deletion must not enroll cleanup');
    assert.deepEqual(objectBytes.get(originalAsset.storageKey),originalBytes);assert.deepEqual(deletes,[failedCKey]);assert.equal(gets.length,4);assert.equal(puts.length,4);
    const counts=[gets.length,puts.length,deletes.length];
    for(const [index,token] of [tokens[1],tokens[2],tokenC].entries()){
      const replay=await bounded(track(copy([id],token,operationId)),'receipt replay did not terminate after unshare');assert.equal(replay.status,201);assert.deepEqual(await replay.json(),saved[index].result);
    }
    assert.deepEqual(await catalog(tokenC),[]);assert.equal((await copy([id],tokenC)).status,404);
    assert.deepEqual([gets.length,puts.length,deletes.length],counts,'replays/new unshared selection must not touch storage');
    for(const table of [posts,postTargets,publications])assert.equal((await db.select().from(table)).length,0,'this is a library copy, not a publication');
  }finally{
    // A RED or unexpected assertion must release BOTH barriers before draining
    // all started operations, so later serial fixture cleanup cannot race them.
    storageStep=undefined;releaseGet();releasePut();await Promise.allSettled(pending);
  }
});

test('native catalog deadline removes future acquisition while preserving committed copy and independent media',async()=>{
  await fixtureMedia('source-one',owners[0],1);
  const expiry=new Date(Date.now()+3600_000).toISOString();
  const create=await sharePost(req('/api/admin/shared-library/source-one',tokens[0],'POST',{shared:true,expiresAt:expiry}),context('source-one'));
  assert.equal(create.status,200);
  const [shared]=await catalog();assert.equal(shared.expiresAt,expiry);
  const admin=await adminGet(req('/api/admin/shared-library',tokens[0]));assert.deepEqual((await admin.json()).expiryBySource,{'source-one':expiry});
  const key=randomUUID();const first=await copy([shared.id],tokens[1],key);assert.equal(first.status,201);const receipt=await first.json();
  const [ownItem]=await db.select().from(libraryItems).where(eq(libraryItems.id,receipt.items[0].id));assert.equal(ownItem.userId,owners[1]);
  const past=new Date(Date.now()-1000);await db.update(sharedLibraryItems).set({expiresAt:past}).where(eq(sharedLibraryItems.id,shared.id));
  assert.deepEqual(await catalog(),[]);
  assert.equal((await copy([shared.id],tokens[2])).status,404);
  const replay=await copy([shared.id],tokens[1],key);assert.equal(replay.status,201);assert.deepEqual(await replay.json(),receipt);
  assert.equal((await db.select().from(libraryItems).where(eq(libraryItems.id,ownItem.id))).length,1);
  assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId,owners[1]))).length,1);
  // An explicit null renews the catalog, an omitted value never replaces expiry.
  const renew=await sharePost(req('/api/admin/shared-library/source-one',tokens[0],'POST',{shared:true,expiresAt:null}),context('source-one'));
  assert.equal(renew.status,200);assert.equal((await catalog())[0].id,shared.id);
  const invalid=await sharePost(req('/api/admin/shared-library/source-one',tokens[0],'POST',{shared:true,expiresAt:past.toISOString()}),context('source-one'));
  assert.equal(invalid.status,422);
});

test('native expiry cleanup retires a dedicated catalog source, preserves user copies and shared attachments, and is idempotent',async()=>{
  await fixtureMedia('source-one',owners[0],2);await fixtureMedia('source-two',owners[0],1);
  await db.insert(libraryItems).values({id:'admin-private',userId:owners[0],bodyText:'Retained'});
  await db.insert(libraryItemMedia).values({libraryItemId:'admin-private',mediaId:'source-one-asset-1',position:0});
  // Source-two is used by a real private owner post; its source and media remain.
  await db.insert(posts).values({id:'protected-post',userId:owners[0],baseText:'Retain post',sourceLibraryItemId:'source-two',status:'DRAFT'});
  const expiry=new Date(Date.now()+3600_000).toISOString();
  for(const id of ['source-one','source-two'])assert.equal((await sharePost(req('/api/admin/shared-library/'+id,tokens[0],'POST',{shared:true,expiresAt:expiry}),context(id))).status,200);
  const listed=await catalog();const one=listed.find((row:{title:string})=>row.title==='Shared title');assert.ok(one);
  const first=await copy([one.id],tokens[1]);assert.equal(first.status,201);const receipt=await first.json();
  await db.update(sharedLibraryItems).set({expiresAt:new Date(Date.now()-1000)});
  const {processExpiredCatalog}=await import('../lib/server/catalog-expiration.ts');
  const before=await db.select().from(adminAuditEvents);const r=await processExpiredCatalog();assert.deepEqual(r,{expired:2,deleted:1,mediaPending:1});
  assert.deepEqual(await processExpiredCatalog(),{expired:0,deleted:0,mediaPending:0});
  assert.deepEqual(await catalog(),[]);
  assert.equal((await db.select().from(libraryItems).where(eq(libraryItems.id,'source-one'))).length,0);
  for(const id of ['source-two','admin-private',receipt.items[0].id])assert.equal((await db.select().from(libraryItems).where(eq(libraryItems.id,id))).length,1);
  assert.equal((await db.select().from(posts).where(eq(posts.id,'protected-post'))).length,1);
  const pending=await db.select().from(mediaUploadIntents);assert.deepEqual(pending.map(x=>[x.userId,x.storageKey,x.cleanupReady]),[[owners[0],'private/source-one-asset-0',true]]);
  assert.ok(objectBytes.has('private/source-one-asset-0'),'object is deleted only by durable cleanup');
  const {processPendingMediaCleanup}=await import('../lib/server/media.ts');await processPendingMediaCleanup();
  assert.equal(objectBytes.has('private/source-one-asset-0'),false);assert.equal(objectBytes.has('private/source-one-asset-1'),true);assert.equal(objectBytes.has('private/source-two-asset-0'),true);
  assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId,owners[1]))).length,2);
  const added=(await db.select().from(adminAuditEvents)).filter(x=>!before.some(y=>y.operationId===x.operationId));
  assert.equal(added.filter(x=>x.action==='LIBRARY_EXPIRE'&&x.reason==='CATALOG_EXPIRY').length,2);
  assert.ok(added.every(x=>x.actorRef!==adminAuditUserRef(owners[0])),'do not impersonate the admin');
});

import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { getDb, getPool, closeDb } from '../db/index.ts';
import { users, posts, postTargets, publications, socialAccounts, mediaAssets, postMedia, vkVideoPublicationStages } from '../db/schema.ts';
import { processPublication } from '../lib/server/scheduler/processor.ts';
import { processPublicationJob } from '../lib/server/scheduler/worker.ts';
import { prepareTemporaryPublicationRetry } from '../lib/server/scheduler/retry.ts';
import { runDuePublications } from '../lib/server/scheduler/tick.ts';
import { createPeriodicPublicationReconciler, reconcileScheduledJobs } from '../lib/server/scheduler/reconcile.ts';
import { reconcilePostPublications } from '../lib/server/publications.ts';
import { PostEditConflictError } from '../lib/server/post-editability.ts';
import type { ConnectorResolver } from '../lib/server/connectors/types.ts';
import type { AuthTransaction } from '../lib/server/auth/admin.ts';
import { hydrateVkVideoStage } from '../lib/server/vk-video/stage-repository.ts';
import { type FixtureRef, insertFixtureStage, advanceFixtureStage } from './helpers/vk-video-stage-fixture.ts';

// Prepared native RED/GREEN only. First import enforces B10 disposable DB.
// All effects are in-process fixture spies. No media bytes, real provider,
// credentials, Redis, worker start, HTTP or real publication.
const db=getDb();
after(closeDb);
type Seed=FixtureRef & {mediaId:string; siblingId:string; due:Date};
async function bounded<T>(work:(tx:AuthTransaction)=>Promise<T>):Promise<T>{
  return db.transaction(async tx=>{
    await tx.execute(sql.raw("SET LOCAL lock_timeout = '2500ms'"));
    await tx.execute(sql.raw("SET LOCAL statement_timeout = '5000ms'"));
    return work(tx);
  });
}
async function seed(attach=true):Promise<Seed>{
  const id=randomUUID(),g:Seed={publicationId:id+'-publication',userId:id+'-user',postId:id+'-post',
    targetId:id+'-target',accountId:id+'-account',mediaId:id+'-media',siblingId:id+'-sibling',
    attempt:1,due:new Date(Date.now()-60_000)};
  await bounded(async tx=>{
    await tx.insert(users).values({id:g.userId,email:id+'@example.test',displayName:'Synthetic G1',role:'USER',accessState:'ACTIVE',authInitialized:true});
    await tx.insert(socialAccounts).values({id:g.accountId,userId:g.userId,provider:'VK',providerAccountId:'-123',
      displayName:'Synthetic G1 VK',enabled:true,connectionStatus:'CONNECTED',bindingRevision:7,connectionGeneration:4});
    await tx.insert(posts).values({id:g.postId,userId:g.userId,baseText:'Synthetic G1',status:'READY'});
    await tx.insert(postTargets).values({id:g.targetId,postId:g.postId,socialAccountId:g.accountId,active:true,scheduledAt:g.due});
    if(attach){
      await tx.insert(mediaAssets).values({id:g.mediaId,userId:g.userId,storageKey:'synthetic-'+id,originalName:'fixture.mp4',
        mimeType:'video/mp4',byteSize:9_000_000,checksum:'a'.repeat(64),width:360,height:640,durationMs:1000});
      await tx.insert(postMedia).values({postId:g.postId,mediaId:g.mediaId,position:0});
    }
    await tx.insert(publications).values({id:g.publicationId,userId:g.userId,postId:g.postId,postTargetId:g.targetId,provider:'VK',
      status:attach?'PUBLISHING':'SCHEDULED',scheduledAt:g.due,attemptCount:attach?1:0,socialBindingRevision:7,
      socialBindingDestinationId:'-123',idempotencyKey:'synthetic-'+g.publicationId});
  });
  return g;
}
function ref(g:Seed):FixtureRef {
  return {publicationId:g.publicationId,userId:g.userId,postId:g.postId,targetId:g.targetId,accountId:g.accountId,attempt:g.attempt};
}
async function insertSibling(g:Seed){
  await bounded(tx=>tx.insert(publications).values({id:g.siblingId,userId:g.userId,postId:g.postId,postTargetId:g.targetId,
    provider:'VK',status:'FAILED',attemptCount:1,normalizedErrorType:'TEMPORARY',scheduledAt:g.due,
    socialBindingRevision:7,socialBindingDestinationId:'-123',idempotencyKey:'synthetic-'+g.siblingId}));
}
async function detach(g:Seed){await bounded(tx=>tx.delete(postMedia).where(eq(postMedia.postId,g.postId)));}
async function patch(id:string,values:Partial<typeof publications.$inferInsert>){
  await bounded(tx=>tx.update(publications).set(values).where(eq(publications.id,id)));
}
async function history(g:Seed){
  return db.select().from(publications).where(eq(publications.postId,g.postId)).orderBy(asc(publications.id));
}
async function stage(g:Seed){
  const [row]=await db.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId));
  assert.ok(row);return row;
}
async function clean(g:Seed){
  await bounded(async tx=>{
    await tx.delete(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId));
    await tx.delete(users).where(eq(users.id,g.userId));
  });
}
function fixtureResolver(){
  let calls=0;
  const resolve:ConnectorResolver=provider=>({provider,async publish(){
    calls++;return {ok:true,remoteId:'fixture-only-confirmation'};
  }});
  return {resolve,calls:()=>calls};
}
function fixtureQueue(){
  const ids:string[]=[];
  return {ids,ops:{ensurePublicationJob:async(id:string)=>{ids.push(id);return true;},removePublicationJob:async()=>{throw Error('UNEXPECTED_QUEUE_REMOVAL');}}};
}
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};}

test('G1 stage observer and queued worker leave current PRECHECK and ALLOCATING history unchanged', {timeout:25_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_FETCH');});
  const g=await seed(),f=fixtureResolver();
  try{
    assert.equal((await bounded(tx=>insertFixtureStage(tx,ref(g)))).kind,'STAGED');
    for(const phase of ['PRECHECK','ALLOCATING']){
      if(phase==='ALLOCATING'){
        const current=hydrateVkVideoStage(await stage(g));assert.ok(current);
        assert.equal((await bounded(tx=>advanceFixtureStage(tx,ref(g),current,{kind:'BEGIN_ALLOCATION',leaseId:randomUUID(),authorization:null}))).kind,'STAGED');
      }
      const before=await history(g),stored=await stage(g);
      assert.equal(stored.phase,phase);
      assert.deepEqual(await processPublication(g.publicationId,f.resolve),{status:'PUBLISHING',skipped:true});
      // No registered transport or real BullMQ job. The only possible action
      // from this stale job should be the harmless finish.
      await processPublicationJob({data:{publicationId:g.publicationId},opts:{attempts:5}} as Parameters<typeof processPublicationJob>[0],f.resolve);
      assert.deepEqual(await history(g),before);assert.deepEqual(await stage(g),stored);
    }
    assert.equal(f.calls(),0);assert.equal(fetches,0);
  }finally{await clean(g);}
});

test('G1 durable same/sibling stage defeats retry, keep/replacement, direct claim, due and both mirror selections', {timeout:40_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_FETCH');});
  const g=await seed(),f=fixtureResolver(),queue=fixtureQueue();
  let other:Seed|undefined;
  try{
    other=await seed(false);
    assert.equal((await bounded(tx=>insertFixtureStage(tx,ref(g)))).kind,'STAGED');
    const stored=await stage(g);
    // Detach only disposable metadata after A3 storage proof. Even the RED
    // implementation can never read a media object or contact storage.
    await detach(g);
    await patch(g.publicationId,{status:'FAILED',normalizedErrorType:'TEMPORARY'});
    let original=await history(g);
    assert.deepEqual(await prepareTemporaryPublicationRetry(g.publicationId,5,[100]),{scheduled:false});
    assert.deepEqual(await history(g),original);
    // A conflicting old stage is retained even when visible status appears
    // safe; do not tombstone it and create another publication UUID.
    await patch(g.publicationId,{normalizedErrorType:'PERMANENT'});
    original=await history(g);
    await assert.rejects(reconcilePostPublications(g.userId,g.postId),PostEditConflictError);
    assert.deepEqual(await history(g),original);
    await insertSibling(g);original=await history(g);
    assert.deepEqual(await prepareTemporaryPublicationRetry(g.siblingId,5,[100]),{scheduled:false});
    assert.deepEqual(await history(g),original);
    await patch(g.siblingId,{status:'QUEUED',normalizedErrorType:null});
    await bounded(tx=>tx.update(postTargets).set({scheduledAt:new Date(g.due.getTime()+1_000)}).where(eq(postTargets.id,g.targetId)));
    original=await history(g);
    await assert.rejects(reconcilePostPublications(g.userId,g.postId),PostEditConflictError);
    assert.deepEqual(await history(g),original);
    assert.deepEqual(await processPublication(g.siblingId,f.resolve),{status:'QUEUED',skipped:true});
    // Same ID open state is also held, not just another history row.
    await patch(g.publicationId,{status:'SCHEDULED',normalizedErrorType:null});
    original=await history(g);
    assert.deepEqual(await processPublication(g.publicationId,f.resolve),{status:'SCHEDULED',skipped:true});
    assert.deepEqual(await runDuePublications({userId:g.userId,postId:g.postId,resolveConnector:f.resolve}),
      {scanned:0,processed:0,published:0,skipped:0,failed:0});
    await reconcileScheduledJobs(new Date(),queue.ops);
    assert.ok(queue.ids.includes(other.publicationId));
    assert.ok(!queue.ids.includes(g.siblingId)&&!queue.ids.includes(g.publicationId));
    queue.ids.length=0;
    const run=createPeriodicPublicationReconciler();
    let done=false;
    for(let i=0;i<20;i++){const result=await run(queue.ops);if(!result.pending){done=true;break;}}
    assert.equal(done,true);assert.ok(queue.ids.includes(other.publicationId));
    assert.ok(!queue.ids.includes(g.siblingId)&&!queue.ids.includes(g.publicationId));
    assert.deepEqual(await history(g),original);assert.deepEqual(await stage(g),stored);
    assert.equal(f.calls(),0);assert.equal(fetches,0);
    // A corrupted copied target is not a way to hide the retained FK-bound
    // stage. Deliberately malformed disposable fixture, never a runtime edit.
    await bounded(tx=>tx.update(vkVideoPublicationStages).set({targetId:randomUUID()})
      .where(eq(vkVideoPublicationStages.publicationId,g.publicationId)));
    const malformed=await stage(g);
    assert.deepEqual(await processPublication(g.siblingId,f.resolve),{status:'QUEUED',skipped:true});
    assert.deepEqual(await history(g),original);assert.deepEqual(await stage(g),malformed);
    // The control Post without a stage remains eligible, with an injected
    // legacy text-only VK sender and no attached media.
    assert.deepEqual(await processPublication(other.publicationId,f.resolve),{status:'PUBLISHED'});
    assert.equal(f.calls(),1);assert.equal(fetches,0);
  }finally{try{await clean(g);}finally{if(other)await clean(other);}}
});

for(const contenderKind of ['observer','sibling'] as const) test(
  'G1 native stage commit wins before waiting legacy '+contenderKind+'; fresh stage read holds', {timeout:25_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_FETCH');});
  const g=await seed(),f=fixtureResolver(),entered=deferred<number>(),release=deferred<void>();
  let writer:Promise<unknown>|undefined,contender:Promise<unknown>|undefined;
  try{
    await insertSibling(g);await patch(g.siblingId,{status:'QUEUED',normalizedErrorType:null});
    const original=await history(g);
    writer=bounded(async tx=>{
      assert.equal((await insertFixtureStage(tx,ref(g))).kind,'STAGED');
      // Atomically remove only fixture attachment so even RED's later media
      // preparation has no bytes to access. Never remove the evidence row.
      await tx.delete(postMedia).where(eq(postMedia.postId,g.postId));
      const pid=await tx.execute<{pid:number}>(sql.raw('select pg_backend_pid() AS pid'));
      entered.resolve(pid.rows[0].pid);await release.promise;
    });
    void writer.catch(()=>{});
    const pid=await Promise.race([entered.promise,writer.then(()=>{throw Error('stage writer exited before gate');})]);
    assert.deepEqual(await db.select({id:vkVideoPublicationStages.publicationId}).from(vkVideoPublicationStages)
      .where(eq(vkVideoPublicationStages.publicationId,g.publicationId)),[]);
    contender=processPublication(contenderKind==='observer'?g.publicationId:g.siblingId,f.resolve);
    void contender.catch(()=>{});
    let waiting=false;const deadline=Date.now()+3_000;
    while(Date.now()<deadline){
      const result=await getPool().query<{waiting:boolean}>(
        "select exists(select 1 from pg_stat_activity where wait_event_type='Lock' and $1=any(pg_blocking_pids(pid))) as waiting",[pid]);
      if(result.rows[0].waiting){waiting=true;break;}
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal(waiting,true,'prove actual DB lock wait, not a timed guess');
    release.resolve(undefined);await writer;
    const stored=await stage(g);
    assert.deepEqual(await contender,{status:contenderKind==='observer'?'PUBLISHING':'QUEUED',skipped:true});
    assert.deepEqual(await history(g),original);assert.deepEqual(await stage(g),stored);
    assert.equal(f.calls(),0);assert.equal(fetches,0);
  }finally{
    release.resolve(undefined);
    await Promise.allSettled([writer,contender].filter((value):value is Promise<unknown>=>value!==undefined));
    await clean(g);
  }
});

import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { getDb, getPool, closeDb } from '../db/index.ts';
import { users, posts, postTargets, publications, socialAccounts, mediaAssets, postMedia, vkVideoPublicationStages, vkVideoMutationIntents } from '../db/schema.ts';
import { processPublication, claimLegacyVkPublicationInTx } from '../lib/server/scheduler/processor.ts';
import { processPublicationJob } from '../lib/server/scheduler/worker.ts';
import { prepareTemporaryPublicationRetry } from '../lib/server/scheduler/retry.ts';
import { runDuePublications } from '../lib/server/scheduler/tick.ts';
import { createPeriodicPublicationReconciler, reconcileScheduledJobs } from '../lib/server/scheduler/reconcile.ts';
import { reconcilePostPublications } from '../lib/server/publications.ts';
import { PostEditConflictError } from '../lib/server/post-editability.ts';
import type { ConnectorResolver } from '../lib/server/connectors/types.ts';
import type { AuthTransaction } from '../lib/server/auth/admin.ts';
import { hydrateVkVideoStage, lockFreshVkVideoStageGraph, lockVkVideoStageGraph, persistVkVideoStageProjection,
  VkVideoStageStorageUnavailable } from '../lib/server/vk-video/stage-repository.ts';
import { type FixtureRef, fixtureInitialProjection, insertFixtureStage, advanceFixtureStage } from './helpers/vk-video-stage-fixture.ts';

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
      status:'SCHEDULED',scheduledAt:g.due,attemptCount:0,socialBindingRevision:7,
      socialBindingDestinationId:'-123',idempotencyKey:'synthetic-'+g.publicationId});
  });
  return g;
}
function ref(g:Seed):FixtureRef {
  return {publicationId:g.publicationId,userId:g.userId,postId:g.postId,targetId:g.targetId,accountId:g.accountId,attempt:g.attempt};
}
async function insertSiblingInTx(tx:AuthTransaction,g:Seed,queued=false){
  await tx.insert(publications).values({id:g.siblingId,userId:g.userId,postId:g.postId,postTargetId:g.targetId,
    provider:'VK',status:queued?'QUEUED':'FAILED',attemptCount:1,normalizedErrorType:queued?null:'TEMPORARY',scheduledAt:g.due,
    socialBindingRevision:7,socialBindingDestinationId:'-123',idempotencyKey:'synthetic-'+g.siblingId});
}
async function insertSibling(g:Seed){await bounded(tx=>insertSiblingInTx(tx,g));}
function legacyIdentity(g:Seed,id=g.publicationId){
  return {id,userId:g.userId,postId:g.postId,postTargetId:g.targetId,provider:'VK' as const};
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
    await tx.delete(vkVideoMutationIntents).where(eq(vkVideoMutationIntents.publicationId,g.publicationId));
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

for(const contenderKind of ['processor','sibling'] as const) test(
  'G1 native stage commit wins before waiting legacy '+contenderKind+'; fresh stage read holds', {timeout:25_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_FETCH');});
  const g=await seed(),f=fixtureResolver(),entered=deferred<number>(),release=deferred<void>();
  let writer:Promise<unknown>|undefined,contender:Promise<unknown>|undefined;
  try{
    let original:typeof publications.$inferSelect[]|undefined;
    writer=bounded(async tx=>{
      assert.equal((await insertFixtureStage(tx,ref(g))).kind,'STAGED');
      // Deliberately interpose synthetic stale sibling AFTER valid fresh claim.
      // Production fresh admission forbids that sibling at initial claim.
      await insertSiblingInTx(tx,g,true);
      original=await tx.select().from(publications).where(eq(publications.postId,g.postId)).orderBy(asc(publications.id));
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
    // The sibling was just inserted inside the uncommitted fixture transaction;
    // use the actual shared locked CAS, not an impossible pre-commit route read.
    contender=contenderKind==='processor'?processPublication(g.publicationId,f.resolve):
      bounded(tx=>claimLegacyVkPublicationInTx(tx,legacyIdentity(g,g.siblingId),new Date(),new Date()));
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
    if(contenderKind==='processor')assert.deepEqual(await contender,{status:'PUBLISHING',skipped:true});
    else assert.equal(await contender,null);
    assert.ok(original);assert.deepEqual(await history(g),original);assert.deepEqual(await stage(g),stored);
    assert.equal(f.calls(),0);assert.equal(fetches,0);
  }finally{
    release.resolve(undefined);
    await Promise.allSettled([writer,contender].filter((value):value is Promise<unknown>=>value!==undefined));
    await clean(g);
  }
});

for(const winner of ['stage','legacy'] as const)test(
  'A4b1 native atomic fresh claim vs actual shared legacy CAS: '+winner+' wins', {timeout:25_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_FETCH');});
  const g=await seed(),entered=deferred<number>(),release=deferred<void>();
  let writer:Promise<unknown>|undefined,contender:Promise<unknown>|undefined;
  const legacy=(tx:AuthTransaction)=>claimLegacyVkPublicationInTx(tx,legacyIdentity(g),new Date(),new Date());
  try{
    writer=bounded(async tx=>{
      if(winner==='stage')assert.equal((await insertFixtureStage(tx,ref(g))).kind,'STAGED');
      else{
        const result=await legacy(tx);
        assert.deepEqual(result,[{id:g.publicationId,attemptCount:1}]);
      }
      const pid=await tx.execute<{pid:number}>(sql.raw('select pg_backend_pid() AS pid'));
      entered.resolve(pid.rows[0].pid);await release.promise;
    });
    void writer.catch(()=>{});
    const pid=await Promise.race([entered.promise,writer.then(()=>{throw Error('winner exited before gate');})]);
    // A competing independent read sees neither half of the atomic stage
    // claim until commit; legacy winner has not committed its claim either.
    const before=await history(g);assert.equal(before.length,1);assert.equal(before[0].status,'SCHEDULED');assert.equal(before[0].attemptCount,0);
    assert.deepEqual(await db.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId)),[]);
    contender=bounded(async tx=>winner==='stage'?legacy(tx):insertFixtureStage(tx,ref(g)));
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
    const rejected=await contender;
    const after=await history(g);assert.equal(after.length,1);assert.equal(after[0].status,'PUBLISHING');assert.equal(after[0].attemptCount,1);
    if(winner==='stage'){
      assert.equal(rejected,null);
      const stored=await stage(g);assert.equal(stored.phase,'PRECHECK');assert.equal(stored.claimedAttempt,1);
      assert.equal(after[0].lastAttemptAt?.getTime(),stored.createdAtMs);
    }else{
      assert.deepEqual(rejected,{kind:'HOLD',code:'GRAPH_CHANGED'});
      assert.deepEqual(await db.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId)),[]);
      // A generic winning claim has exact PUBLISHING/attempt identity but no
      // stage provenance. The continuation lock cannot manufacture PRECHECK.
      assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,ref(g))),{kind:'HOLD',code:'INITIAL_CLAIM_REQUIRED'});
      assert.deepEqual(await history(g),after);
    }
    assert.equal(fetches,0);
  }finally{
    release.resolve(undefined);
    await Promise.allSettled([writer,contender].filter((value):value is Promise<unknown>=>value!==undefined));
    await clean(g);
  }
});


test('A4b1 native rejects unsupported open history and stale same-transaction candidate before any claim', {timeout:45_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_FETCH');});
  const g=await seed();
  const baseline=await history(g);
  try{
    const cases:((tx:AuthTransaction)=>Promise<unknown>)[]=[
      async tx=>{
        const later=new Date(Date.now()+60_000);
        await tx.update(publications).set({scheduledAt:later}).where(eq(publications.id,g.publicationId));
        await tx.update(postTargets).set({scheduledAt:later}).where(eq(postTargets.id,g.targetId));
      },
      tx=>tx.update(publications).set({attemptCount:1}).where(eq(publications.id,g.publicationId)),
      tx=>tx.update(publications).set({providerErrorCode:'SYNTHETIC_ERROR'}).where(eq(publications.id,g.publicationId)),
      tx=>tx.update(publications).set({nextRetryAt:new Date()}).where(eq(publications.id,g.publicationId)),
      tx=>tx.update(publications).set({providerRemoteId:'synthetic-existing-receipt'}).where(eq(publications.id,g.publicationId)),
      tx=>tx.update(socialAccounts).set({bindingRevision:8}).where(eq(socialAccounts.id,g.accountId)),
      tx=>tx.update(postTargets).set({active:false}).where(eq(postTargets.id,g.targetId)),
      tx=>tx.delete(postMedia).where(eq(postMedia.postId,g.postId)),
      tx=>insertSiblingInTx(tx,g),
    ];
    for(const mutate of cases){
      await assert.rejects(bounded(async tx=>{
        await mutate(tx);
        const before=await tx.select().from(publications).where(eq(publications.postId,g.postId)).orderBy(asc(publications.id));
        assert.deepEqual(await insertFixtureStage(tx,ref(g)),{kind:'HOLD',code:'GRAPH_CHANGED'});
        assert.deepEqual(await tx.select().from(publications).where(eq(publications.postId,g.postId)).orderBy(asc(publications.id)),before);
        assert.deepEqual(await tx.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId)),[]);
        throw Error('SYNTHETIC_UNSUPPORTED_ROLLBACK');
      }),/SYNTHETIC_UNSUPPORTED_ROLLBACK/);
      assert.deepEqual(await history(g),baseline);
    }
    await assert.rejects(bounded(async tx=>{
      const locked=await lockFreshVkVideoStageGraph(tx,ref(g));assert.equal(locked.kind,'LOCKED');if(locked.kind!=='LOCKED')throw Error('fixture lock');
      const projection=fixtureInitialProjection(locked.snapshot);
      assert.deepEqual(await persistVkVideoStageProjection(tx,{...locked.snapshot},projection),{kind:'HOLD',code:'STORAGE_CONTEXT'});
      await tx.update(posts).set({baseText:'synthetic change after candidate'}).where(eq(posts.id,g.postId));
      assert.deepEqual(await persistVkVideoStageProjection(tx,locked.snapshot,projection),{kind:'HOLD',code:'STALE_FENCE'});
      assert.deepEqual(await tx.select().from(publications).where(eq(publications.id,g.publicationId)),baseline);
      assert.deepEqual(await tx.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId)),[]);
      throw Error('SYNTHETIC_STALE_ROLLBACK');
    }),/SYNTHETIC_STALE_ROLLBACK/);
    assert.deepEqual(await history(g),baseline);
    const expiredContext=await bounded(tx=>lockFreshVkVideoStageGraph(tx,ref(g)));
    assert.equal(expiredContext.kind,'LOCKED');if(expiredContext.kind!=='LOCKED')throw Error('fixture lock');
    assert.deepEqual(await bounded(tx=>persistVkVideoStageProjection(tx,expiredContext.snapshot,
      fixtureInitialProjection(expiredContext.snapshot))),{kind:'HOLD',code:'STORAGE_CONTEXT'});
    assert.deepEqual(await bounded(tx=>insertFixtureStage(tx,{...ref(g),userId:randomUUID()})),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.deepEqual(await bounded(tx=>insertFixtureStage(tx,{...ref(g),attempt:2})),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.deepEqual(await history(g),baseline);
    assert.equal(fetches,0);
  }finally{await clean(g);}
});

test('A4b1 native insert failure after the real open-row CAS rolls back the whole claim', {timeout:25_000},async()=>{
  const g=await seed(),baseline=await history(g);
  let attemptedInsert=false;
  try{
    await assert.rejects(bounded(async tx=>{
      // Fault only after the actual Postgres update. No trigger/schema mutation.
      const broken=new Proxy(tx,{get(target,key){
        if(key==='insert')return (table:unknown)=>{
          if(table!==vkVideoPublicationStages)throw Error('UNEXPECTED_SYNTHETIC_INSERT_TABLE');
          attemptedInsert=true;throw Error('SYNTHETIC_INSERT_FAILURE');
        };
        const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
      }});
      return insertFixtureStage(broken,ref(g));
    }),VkVideoStageStorageUnavailable);
    assert.equal(attemptedInsert,true);
    assert.deepEqual(await history(g),baseline);
    assert.deepEqual(await db.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId)),[]);
    assert.equal((await bounded(tx=>insertFixtureStage(tx,ref(g)))).kind,'STAGED');
    assert.equal((await history(g))[0].attemptCount,1);
    assert.equal((await stage(g)).phase,'PRECHECK');
  }finally{await clean(g);}
});

test('native default-OFF VK MP4 is refused before legacy claim, connector, media IO or retry',async()=>{
  const g=await seed(),f=fixtureResolver();
  try{
    const result=await processPublication(g.publicationId,f.resolve,new Date());
    assert.equal(result.status,'FAILED');assert.equal(result.errorType,'VALIDATION');assert.equal(f.calls(),0);
    const [pub]=await history(g);assert.equal(pub.attemptCount,0);assert.equal(pub.lastAttemptAt,null);assert.equal(pub.providerErrorCode,'VK_VIDEO_DISABLED');assert.equal(pub.nextRetryAt,null);
    assert.equal((await db.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId))).length,0);
    assert.equal((await prepareTemporaryPublicationRetry(g.publicationId,5,[1000])).scheduled,false);
  }finally{await clean(g);}
});

test('native default-OFF historical VK MP4 never asserts non-delivery for earlier attempt',async()=>{
  const g=await seed(),f=fixtureResolver();
  try{
    await patch(g.publicationId,{status:'QUEUED',attemptCount:1,lastAttemptAt:g.due,normalizedErrorType:'TEMPORARY',providerErrorCode:'SYNTHETIC_OLD_ATTEMPT'});
    const result=await processPublication(g.publicationId,f.resolve,new Date());assert.equal(result.status,'FAILED');assert.equal(result.errorType,'PERMANENT');assert.equal(f.calls(),0);
    const [pub]=await history(g);assert.equal(pub.attemptCount,1);assert.equal(pub.providerErrorCode,'AMBIGUOUS_DELIVERY');assert.equal(pub.nextRetryAt,null);assert.doesNotMatch(pub.providerErrorMessage??'',/Пост не отправлен/);
  }finally{await clean(g);}
});

test('native default-OFF existing worker maintenance quarantines a retained stage without dispatch',async()=>{
  const {maintainVkVideoStages}=await import('../lib/server/vk-video/runtime-coordinator.ts');const g=await seed();
  try{
    assert.equal((await bounded(tx=>insertFixtureStage(tx,ref(g)))).kind,'STAGED');
    const result=await maintainVkVideoStages();assert.ok(result.scanned<=5);assert.equal(result.processed,1);
    const ended=hydrateVkVideoStage(await stage(g));assert.ok(ended);assert.equal(ended.phase,'REVIEW_REQUIRED');assert.equal(ended.reason,'FEATURE_DISABLED');
    const [pub]=await history(g);assert.equal(pub.status,'FAILED');assert.equal(pub.providerRemoteId,null);assert.equal(pub.nextRetryAt,null);
    assert.equal((await db.select().from(vkVideoMutationIntents).where(eq(vkVideoMutationIntents.publicationId,g.publicationId))).length,0);
    await maintainVkVideoStages();assert.deepEqual(hydrateVkVideoStage(await stage(g)),ended);
  }finally{await clean(g);}
});

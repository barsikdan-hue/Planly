import './helpers/require-disposable-fixture.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb, getPool } from '../db/index.ts';
import { posts, postTargets, publications, socialAccounts, users } from '../db/schema.ts';
import { processPublication } from '../lib/server/scheduler/processor.ts';
import { prepareTemporaryPublicationRetry } from '../lib/server/scheduler/retry.ts';
import { publicationBlocked } from '../lib/server/publication-interlock.ts';
import { readM2Features } from '../lib/server/auth/account-config.ts';
import type { ConnectorResolver, PublicationErrorType, PublishResult } from '../lib/server/connectors/types.ts';

// Native PostgreSQL statements, synthetic in-process sender (the same injected
// transport seam as publication-processor.integration). No provider registration,
// media, HTTP, Redis queue, timer/worker start, or actual external publication.
const confirmed={ok:true,remoteId:'fixture-confirmed',remoteUrl:'https://example.test/fixture-confirmed'} as const;
const failure=(errorType:PublicationErrorType):PublishResult=>({ok:false,errorType,code:'FIXTURE_'+errorType,message:'Synthetic fixture result'});
const due=new Date('2030-01-01T09:00:00Z'),cutoff=new Date('2030-01-02T00:00:00Z');
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};}

function makeFixture(){
  const db=getDb(),pool=getPool(),prefix='b13a-'+randomUUID();
  const owner=prefix+'-owner',accountId=prefix+'-account',postId=prefix+'-post',targetId=prefix+'-target',id=prefix+'-publication';
  const started=deferred<void>(),sender=deferred<PublishResult>();
  const pending:Promise<unknown>[]=[];
  let calls=0,undoPause=()=>{},releasePause=()=>{};
  // Single bounded diagnostic window. Barriers and actual DB acknowledgments,
  // not sleeps or timing guesses, establish the requested ordering.
  const deadline=performance.now()+15_000;
  async function bounded<T>(operation:Promise<T>,reason:string):Promise<T>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([operation,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(reason)),Math.max(0,deadline-performance.now()));})]);}
    finally{if(timer!==undefined)clearTimeout(timer);}
  }
  function track<T>(operation:Promise<T>):Promise<T>{pending.push(operation);void operation.catch(()=>{});return operation;}
  const resolver:ConnectorResolver=provider=>({provider,async publish(input){
    calls++;assert.equal(provider,'TELEGRAM');assert.equal(input.publicationId,id);assert.equal(input.destinationId,'-100123');assert.equal(input.text,'Synthetic B13A');assert.deepEqual(input.media,[]);
    started.resolve(undefined);return sender.promise;
  }});
  async function seed(){await db.transaction(async tx=>{
    await tx.insert(users).values({id:owner,email:owner+'@example.test',displayName:'Synthetic B13A',role:'USER',accessState:'ACTIVE',authInitialized:true});
    await tx.insert(socialAccounts).values({id:accountId,userId:owner,provider:'TELEGRAM',providerAccountId:'-100123',displayName:'Synthetic',enabled:true,connectionStatus:'CONNECTED'});
    await tx.insert(posts).values({id:postId,userId:owner,baseText:'Synthetic B13A',status:'READY'});
    await tx.insert(postTargets).values({id:targetId,postId,socialAccountId:accountId,active:true,scheduledAt:due});
    await tx.insert(publications).values({id,userId:owner,postId,postTargetId:targetId,provider:'TELEGRAM',status:'SCHEDULED',scheduledAt:due,idempotencyKey:'publication:'+id});
  });}
  async function cleanup(){await db.transaction(async tx=>{
    await tx.delete(publications).where(eq(publications.id,id));await tx.delete(postTargets).where(eq(postTargets.id,targetId));
    await tx.delete(posts).where(eq(posts.id,postId));await tx.delete(socialAccounts).where(eq(socialAccounts.id,accountId));await tx.delete(users).where(eq(users.id,owner));
  });}
  async function row(){const [value]=await db.select().from(publications).where(eq(publications.id,id));assert.ok(value);return value;}
  async function account(){const [value]=await db.select().from(socialAccounts).where(eq(socialAccounts.id,accountId));assert.ok(value);return value;}
  async function force(patch:Partial<typeof publications.$inferInsert>){const changed=await db.update(publications).set(patch).where(eq(publications.id,id)).returning({id:publications.id});assert.deepEqual(changed,[{id}]);}
  async function publishedAtMicros(){
    const [value]=await db.select({stamp:sql<string>`(extract(epoch from ${publications.publishedAt})*1000000)::bigint::text`}).from(publications).where(eq(publications.id,id));
    assert.ok(value?.stamp);return BigInt(value.stamp);
  }
  async function shiftPublishedAt(){
    const changed=await db.update(publications).set({publishedAt:sql`${publications.publishedAt} + interval '1 microsecond'`}).where(eq(publications.id,id)).returning({id:publications.id});
    assert.deepEqual(changed,[{id}]);
  }
  // Pause only the real stale-observer UPDATE at the Pool dispatch seam, after
  // processor selected PUBLISHING. Never replace SQL, results, locks or rows.
  // After release PostgreSQL executes the exact production predicate and
  // returns its actual rowCount, including zero on the fixed stale CAS.
  function holdObserverFailure(){
    const entered=deferred<void>(),released=deferred<void>();let held=0,dispatched=0,rowCount:number|null|undefined;
    const realQuery=pool.query;
    pool.query=((...args:unknown[])=>{
      const query=args[0] as string|{text?:string;values?:unknown[]}|undefined,text=typeof query==='string'?query:query?.text;
      const values=Array.isArray(args[1])?args[1]:typeof query==='object'?query?.values??[]:[];
      // The confirmed-success CAS ALSO binds AMBIGUOUS_DELIVERY in its WHERE.
      // Match the actual SET placeholders and this exact row's WHERE id, not
      // any occurrence of that value in the bound parameter list.
      const update=/^\s*update\s+"publications"\s+set\s+([\s\S]+?)\s+where\s+([\s\S]+)\s+returning\s+"id"\s*$/i.exec(text??'');
      const arg=(position:string|undefined)=>position===undefined?undefined:values[Number(position)-1];
      if(update && arg(/(?:^|,\s*)"status"\s*=\s*\$(\d+)\s*(?=,|$)/i.exec(update[1])?.[1])==='FAILED'
        && arg(/(?:^|,\s*)"provider_error_code"\s*=\s*\$(\d+)\s*(?=,|$)/i.exec(update[1])?.[1])==='AMBIGUOUS_DELIVERY'
        && arg(/"publications"\."id"\s*=\s*\$(\d+)\b/i.exec(update[2])?.[1])===id){
        held++;assert.equal(held,1,'unexpected second observer update');entered.resolve(undefined);
        return released.promise.then(async()=>{dispatched++;const result=await Reflect.apply(realQuery,pool,args);rowCount=(result as {rowCount:number|null}).rowCount;return result;});
      }
      return Reflect.apply(realQuery,pool,args);
    }) as typeof pool.query;
    undoPause=()=>{pool.query=realQuery;};releasePause=()=>released.resolve(undefined);
    return {entered:()=>bounded(entered.promise,'observer never reached its real failure UPDATE'),release:releasePause,proof:()=>({held,dispatched,rowCount})};
  }
  async function finish(){
    // Release every local barrier even on RED. Drain all started work before
    // exact-ID deletion, while the fetch trap is still installed.
    sender.resolve(failure('PERMANENT'));releasePause();undoPause();await Promise.allSettled(pending);
  }
  return {seed,cleanup,row,account,force,publishedAtMicros,shiftPublishedAt,bounded,holdObserverFailure,finish,calls:()=>calls,
    run:()=>track(processPublication(id,resolver,cutoff)),waitSender:()=>bounded(started.promise,'claimed sender did not enter the fixture barrier'),
    settle:(outcome:PublishResult)=>sender.resolve(outcome),retry:()=>track(prepareTemporaryPublicationRetry(id,5,[100],0,cutoff))};
}

type Fixture=ReturnType<typeof makeFixture>;
async function withFixture(work:(f:Fixture)=>Promise<void>){
  // Ordinary CI already independently provisions the fixture under B10. Never
  // override deployment gates, opt-ins, tokens, or billing settings in this test.
  assert.equal(publicationBlocked(),false,'ordinary admitted fixture must permit its injected sender');
  assert.equal(readM2Features().kind,'LEGACY','this processor regression uses the ordinary CI legacy fixture, not payment data');
  const f=makeFixture(),originalFetch=globalThis.fetch;let fetchCalls=0;
  globalThis.fetch=async()=>{fetchCalls++;throw new Error('B13A fixture forbids HTTP and storage IO');};
  try{await f.seed();await work(f);assert.equal(fetchCalls,0);}
  finally{try{await f.finish();}finally{globalThis.fetch=originalFetch;await f.cleanup();}}
}
after(closeDb);

async function checkReceipt(f:Fixture){
  const row=await f.row();assert.equal(row.status,'PUBLISHED');assert.equal(row.attemptCount,1);
  assert.equal(row.providerRemoteId,confirmed.remoteId);assert.equal(row.providerUrl,confirmed.remoteUrl);assert.equal(row.analyticsDestinationId,'-100123');assert.ok(row.publishedAt instanceof Date);
  assert.equal(row.normalizedErrorType,null);assert.equal(row.providerErrorCode,null);assert.equal(row.providerErrorMessage,null);assert.equal(row.nextRetryAt,null);return row;
}
async function checkNoRetry(f:Fixture,terminal=true){
  assert.deepEqual(await f.bounded(f.retry(),'retry admission did not finish'),{scheduled:false});
  if(terminal){const again=await f.bounded(f.run(),'duplicate contender did not finish');assert.equal(again.skipped,true);assert.equal(again.errorType,undefined);}
  assert.equal(f.calls(),1,'only the initial in-memory sender may run');
}

// Both orderings execute actual PG writes; the first is RED against the old
// id-only predicate, even if a test fake would otherwise report success.
test('native PG: confirmed receipt commits before held stale observer UPDATE, which then affects zero rows', {timeout:45_000}, async()=>withFixture(async f=>{
  const active=f.run();await f.waitSender();
  const before=await f.row();assert.equal(before.status,'PUBLISHING');assert.equal(before.attemptCount,1);
  const held=f.holdObserverFailure(),observer=f.run();await held.entered();
  assert.equal((await f.row()).status,'PUBLISHING');assert.deepEqual(held.proof(),{held:1,dispatched:0,rowCount:undefined});
  f.settle(confirmed);assert.equal((await f.bounded(active,'confirmed native receipt did not commit')).status,'PUBLISHED');
  const persisted=await checkReceipt(f);held.release();
  assert.deepEqual(await f.bounded(observer,'stale native observer did not settle'),{status:'PUBLISHED',skipped:true});
  assert.deepEqual(held.proof(),{held:1,dispatched:1,rowCount:0});assert.deepEqual(await f.row(),persisted);
  await checkNoRetry(f);
}));

test('native PG: observer ambiguity commits before same-attempt confirmed receipt, which still settles', {timeout:45_000}, async()=>withFixture(async f=>{
  const active=f.run();await f.waitSender();
  const observed=await f.bounded(f.run(),'observer ambiguity did not commit');assert.equal(observed.status,'FAILED');assert.equal(observed.errorType,'PERMANENT');
  const ambiguous=await f.row();assert.equal(ambiguous.status,'FAILED');assert.equal(ambiguous.attemptCount,1);assert.equal(ambiguous.providerErrorCode,'AMBIGUOUS_DELIVERY');assert.equal(ambiguous.providerRemoteId,null);
  assert.deepEqual(await f.bounded(f.retry(),'unknown outcome retry check'),{scheduled:false});
  f.settle(confirmed);assert.equal((await f.bounded(active,'late confirmed same attempt did not settle')).status,'PUBLISHED');await checkReceipt(f);await checkNoRetry(f);
}));

for(const errorType of ['AUTH','TEMPORARY'] as const)test(`native PG: late ${errorType} after observer ambiguity neither marks connection nor schedules retry`, {timeout:45_000}, async()=>withFixture(async f=>{
  const active=f.run();await f.waitSender();const account=await f.account();
  assert.equal((await f.bounded(f.run(),'observer did not persist ambiguity')).errorType,'PERMANENT');const observed=await f.row();assert.equal(observed.providerErrorCode,'AMBIGUOUS_DELIVERY');
  f.settle(failure(errorType));assert.deepEqual(await f.bounded(active,'late failure did not settle'),{status:'FAILED',skipped:true});
  assert.deepEqual(await f.row(),observed);assert.deepEqual(await f.account(),account);await checkNoRetry(f);
}));

for(const [label,outcome,patch] of [
  ['newer active claim',confirmed,{attemptCount:2,status:'PUBLISHING'}],
  ['newer active claim AUTH',failure('AUTH'),{attemptCount:2,status:'PUBLISHING'}],
  ['known receipt',confirmed,{attemptCount:2,status:'PUBLISHED',providerRemoteId:'fixture-other-receipt',providerUrl:'https://example.test/other',analyticsDestinationId:'-100999',publishedAt:cutoff}],
  ['same-attempt remote-only receipt',confirmed,{providerRemoteId:'fixture-other-receipt'}],
  ['same-attempt published-at-only marker',failure('AUTH'),{publishedAt:cutoff}],
  ['same-attempt URL-only receipt',confirmed,{providerUrl:'https://example.test/other'}],
  ['same-attempt analytics-only marker',failure('TEMPORARY'),{analyticsDestinationId:'-100999'}],
] as const)test(`native PG: stale outcome cannot replace ${label}`, {timeout:45_000}, async()=>withFixture(async f=>{
  const active=f.run();await f.waitSender();const account=await f.account();
  // This is an explicit synthetic newer DB outcome, not a second actual send.
  await f.force(patch);const winner=await f.row();f.settle(outcome);
  assert.deepEqual(await f.bounded(active,'stale result did not settle'),{status:winner.status,skipped:true});assert.deepEqual(await f.row(),winner);assert.deepEqual(await f.account(),account);
  const historicalMarker=winner.status==='PUBLISHING'&&winner.attemptCount===1;
  if(historicalMarker){
    // The claimed sender may not overwrite a known marker. A subsequent
    // observer who sees that SAME historical marker still diagnoses an
    // interrupted PUBLISHING row, but preserves the entire receipt snapshot.
    const diagnosed=await f.bounded(f.run(),'receipt-bearing observer did not settle');assert.equal(diagnosed.status,'FAILED');assert.equal(diagnosed.errorType,'PERMANENT');assert.notEqual(diagnosed.skipped,true);
    const after=await f.row();assert.ok(after.updatedAt instanceof Date);
    assert.deepEqual(after,{...winner,status:'FAILED',normalizedErrorType:'PERMANENT',providerErrorCode:'AMBIGUOUS_DELIVERY',providerErrorMessage:'Previous delivery outcome is unknown; refusing a blind retry.',nextRetryAt:null,updatedAt:after.updatedAt});
    assert.deepEqual(await f.account(),account);
  }
  await checkNoRetry(f,winner.status==='PUBLISHED'||historicalMarker);
}));

for(const changedMarker of ['remote ID','published-at microsecond'] as const)test(`native PG: held observer cannot reclassify a concurrently changed ${changedMarker} receipt`, {timeout:45_000}, async()=>withFixture(async f=>{
  const active=f.run();await f.waitSender();const account=await f.account();
  if(changedMarker==='remote ID')await f.force({providerRemoteId:'fixture-prior-receipt'});
  else await f.force({publishedAt:cutoff});
  const observed=await f.row();
  const priorMicros=changedMarker==='published-at microsecond'?await f.publishedAtMicros():undefined;
  const held=f.holdObserverFailure(),observer=f.run();await held.entered();
  assert.deepEqual(await f.row(),observed);assert.deepEqual(held.proof(),{held:1,dispatched:0,rowCount:undefined});
  // Advance exactly one receipt field AFTER the observer read, without any
  // second send or claim. The timestamp case changes native PG precision
  // below JS Date's millisecond granularity.
  if(changedMarker==='remote ID')await f.force({providerRemoteId:'fixture-new-receipt'});
  else await f.shiftPublishedAt();
  const winner=await f.row();assert.equal(winner.status,'PUBLISHING');assert.equal(winner.attemptCount,observed.attemptCount);
  let currentMicros:bigint|undefined;
  if(changedMarker==='remote ID')assert.deepEqual(winner,{...observed,providerRemoteId:'fixture-new-receipt'});
  else{
    currentMicros=await f.publishedAtMicros();assert.ok(priorMicros!==undefined);assert.equal(currentMicros,priorMicros+BigInt(1));
    assert.deepEqual(winner,observed,'JS Date cannot see the microsecond change; the native snapshot must');
  }
  held.release();assert.deepEqual(await f.bounded(observer,'changed-receipt observer did not settle'),{status:'PUBLISHING',skipped:true});
  assert.deepEqual(held.proof(),{held:1,dispatched:1,rowCount:0});assert.deepEqual(await f.row(),winner);
  // A claimed sender also cannot replace a known receipt. Neither outcome may
  // authorize another publication, account error, or retry.
  f.settle(confirmed);assert.deepEqual(await f.bounded(active,'stale sender did not settle'),{status:'PUBLISHING',skipped:true});
  assert.deepEqual(await f.row(),winner);assert.deepEqual(await f.account(),account);
  if(currentMicros!==undefined)assert.equal(await f.publishedAtMicros(),currentMicros);
  await checkNoRetry(f,false);
}));

for(const errorType of ['AUTH','TEMPORARY'] as const)test(`native PG: uncontested current ${errorType} still follows existing policy`, {timeout:45_000}, async()=>withFixture(async f=>{
  const active=f.run();await f.waitSender();f.settle(failure(errorType));const response=await f.bounded(active,'current failure did not settle');
  assert.equal(response.errorType,errorType);const row=await f.row();assert.equal(row.attemptCount,1);assert.equal(row.normalizedErrorType,errorType);
  if(errorType==='AUTH'){assert.equal(response.status,'REQUIRES_RECONNECT');assert.equal((await f.account()).connectionStatus,'ERROR');await checkNoRetry(f);}
  else{assert.equal(response.status,'FAILED');assert.equal((await f.account()).connectionStatus,'CONNECTED');assert.deepEqual(await f.bounded(f.retry(),'valid temporary retry was not scheduled'),{scheduled:true,delayMs:100});assert.equal((await f.row()).status,'QUEUED');assert.deepEqual(await f.bounded(f.retry(),'repeat retry check'),{scheduled:false});assert.equal(f.calls(),1);}
}));

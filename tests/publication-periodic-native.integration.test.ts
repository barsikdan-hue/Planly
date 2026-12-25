import './helpers/require-disposable-fixture.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { getDb, getPool, closeDb } from '../db/index.ts';
import { users, posts, postTargets, publications, socialAccounts } from '../db/schema.ts';
import { createPeriodicPublicationReconciler, type PublicationQueueOperations, type PublicationReconcileProgress } from '../lib/server/scheduler/reconcile.ts';
import { reconcileAndSignal } from '../lib/server/scheduler/worker.ts';
import { publicationBlocked } from '../lib/server/publication-interlock.ts';

// Native PostgreSQL keyset proof under existing B10 admission; no live worker,
// provider, queue or storage. The production repair query is intentionally global.
// Refuse unrelated eligible rows, never empty/change another fixture's table.
const due=new Date('2030-01-01T10:00:00Z'),future=new Date('2037-01-01T10:00:00Z'),retry=new Date('2038-01-01T10:00:00Z');
const eligible=()=>and(inArray(publications.status,['SCHEDULED','QUEUED']),isNotNull(publications.scheduledAt));
type Seed={n:number;status?:typeof publications.$inferSelect.status;scheduledAt?:Date|null;nextRetryAt?:Date|null};
function fixture(){
  const db=getDb(),pool=getPool(),owner=randomUUID(),account=randomUUID(),prefix=randomUUID().slice(0,24);
  // Same random UUID prefix, fixed-width decimal suffix: actual PG ordering
  // and high-water comparisons, not random scheduling/timestamp ordering.
  const id=(n:number)=>`${prefix}${String(n).padStart(12,'0')}`;
  const owned=new Set<string>(),postIds:string[]=[],targetIds:string[]=[];
  const visits:{id:string;runAt:number;deadline:number|undefined}[]=[],signals:string[]=[];
  let bad:string|undefined,unexpected=0;
  const operations:PublicationQueueOperations={
    async ensurePublicationJob(publicationId,runAt,deadline){
      if(!owned.has(publicationId)){unexpected++;throw new Error('B13C refuses non-fixture mirror identity');}
      visits.push({id:publicationId,runAt:runAt.getTime(),deadline});
      if(publicationId===bad)throw new Error('synthetic persistent mirror failure');
      return true;
    },
    async removePublicationJob(){throw new Error('B13C periodic test forbids queue removal');},
  };
  async function seedOwner(){
    const [existing]=await db.select({id:publications.id}).from(publications).where(eligible()).limit(1);
    assert.equal(existing,undefined,'B13C needs an admitted fixture with no unrelated eligible publication; do not clear them');
    await db.transaction(async tx=>{
      await tx.insert(users).values({id:owner,email:'b13c-'+owner+'@example.test',displayName:'Synthetic B13C',role:'USER',accessState:'ACTIVE',authInitialized:true});
      await tx.insert(socialAccounts).values({id:account,userId:owner,provider:'TELEGRAM',displayName:'Synthetic only',enabled:false,connectionStatus:'DISCONNECTED'});
    });
  }
  async function insert(rows:Seed[]){
    const entries=rows.map(({n,status='SCHEDULED',scheduledAt=due,nextRetryAt=null})=>({id:id(n),postId:randomUUID(),targetId:randomUUID(),status,scheduledAt,nextRetryAt}));
    await db.transaction(async tx=>{
      await tx.insert(posts).values(entries.map(e=>({id:e.postId,userId:owner,baseText:'Synthetic B13C',status:'READY' as const})));
      await tx.insert(postTargets).values(entries.map(e=>({id:e.targetId,postId:e.postId,socialAccountId:account,active:true,scheduledAt:e.scheduledAt})));
      await tx.insert(publications).values(entries.map(e=>({id:e.id,userId:owner,postId:e.postId,postTargetId:e.targetId,provider:'TELEGRAM' as const,status:e.status,scheduledAt:e.scheduledAt,nextRetryAt:e.nextRetryAt,idempotencyKey:'publication:'+e.id})));
    });
    for(const entry of entries){owned.add(entry.id);postIds.push(entry.postId);targetIds.push(entry.targetId);}
  }
  async function remove(n:number){const deleted=await db.delete(publications).where(and(eq(publications.userId,owner),eq(publications.id,id(n)))).returning({id:publications.id});assert.deepEqual(deleted,[{id:id(n)}]);owned.delete(id(n));}
  async function makeEligible(n:number){assert.ok(owned.has(id(n)));const changed=await db.update(publications).set({status:'QUEUED'}).where(and(eq(publications.userId,owner),eq(publications.id,id(n)))).returning({id:publications.id});assert.deepEqual(changed,[{id:id(n)}]);}
  async function current(){return db.select({id:publications.id,scheduledAt:publications.scheduledAt,nextRetryAt:publications.nextRetryAt}).from(publications).where(and(eq(publications.userId,owner),eligible())).orderBy(asc(publications.id));}
  async function cleanup(){await db.transaction(async tx=>{
    await tx.delete(publications).where(eq(publications.userId,owner));
    if(targetIds.length)await tx.delete(postTargets).where(and(inArray(postTargets.id,targetIds),inArray(postTargets.postId,postIds)));
    await tx.delete(posts).where(eq(posts.userId,owner));await tx.delete(socialAccounts).where(and(eq(socialAccounts.userId,owner),eq(socialAccounts.id,account)));await tx.delete(users).where(eq(users.id,owner));
  });}
  // Capture the actual Drizzle/pg SELECT and result rowCount, do not replace SQL
  // or rows. Restrict instrumentation to a single reconciliation slice.
  type QueryEvidence={text:string;values:unknown[];returned:number|null};
  async function slice(run:ReturnType<typeof createPeriodicPublicationReconciler>){
    const queries:QueryEvidence[]=[],original=pool.query,from=visits.length,signalCount=signals.length;
    pool.query=((...args:unknown[])=>{
      const config=args[0] as string|{text?:string;values?:unknown[]},text=typeof config==='string'?config:config.text;
      assert.ok(text&&/^\s*select\b/i.test(text)&&/from "publications"/i.test(text),'periodic fixture permits only native publications SELECTs');
      const values=Array.isArray(args[1])?args[1]:typeof config==='object'?config.values??[]:[];
      return Promise.resolve(Reflect.apply(original,pool,args)).then(result=>{queries.push({text,values,returned:(result as {rowCount:number|null}).rowCount});return result;});
    }) as typeof pool.query;
    let progress:PublicationReconcileProgress|undefined;
    try{await reconcileAndSignal({isRunning:()=>true,isPaused:()=>false},async()=>{progress=await run(operations);return progress;},line=>signals.push(line),{status:'ready'});}
    finally{pool.query=original;}
    assert.ok(progress,'admitted periodic fixture must return progress');
    assert.equal(signals.length,signalCount+(progress.pending||progress.failed?0:1),'heartbeat only after this complete healthy slice');
    const sent=visits.slice(from);assert.ok(sent.length<=100);assert.equal(progress.scanned,sent.length);
    if(sent.length){assert.ok(Number.isFinite(sent[0].deadline));assert.ok(sent.every(v=>v.deadline===sent[0].deadline),'one shared producer deadline per slice');}
    assert.equal(unexpected,0);
    for(const q of queries){assert.match(q.text,/\blimit\s+\$\d+/i);assert.ok(q.values.at(-1)===1||q.values.at(-1)===101);assert.ok(q.returned!==null&&q.returned<=Number(q.values.at(-1)));}
    return {progress,queries,sent};
  }
  async function finish(run:ReturnType<typeof createPeriodicPublicationReconciler>,max=6){
    const slices=[];for(let i=0;i<max;i++){const value=await slice(run);slices.push(value);if(!value.progress.pending)return slices;}
    assert.fail('finite synthetic high-water cycle did not finish in bounded slices');
  }
  return {id,visits,signals,operations,seedOwner,insert,remove,makeEligible,current,cleanup,slice,finish,bad(n?:number){bad=n===undefined?undefined:id(n);}};
}
after(closeDb);

test('native PG: bounded keyset/high-water across mutations, failed row revisit and heartbeat only on complete healthy cycle',{timeout:45_000},async()=>{
  assert.equal(publicationBlocked(),false,'ordinary admitted fixture must permit its fake mirror; never override deployment guard');
  const f=fixture(),originalFetch=globalThis.fetch;let fetchCalls=0;
  globalThis.fetch=async()=>{fetchCalls++;throw new Error('B13C fixture forbids HTTP and storage IO');};
  try{
    await f.seedOwner();const initial=Array.from({length:205},(_,i)=>10+i*2);
    await f.insert([...initial.map((n,i)=>({n,scheduledAt:i%2?future:due,nextRetryAt:n===310?retry:null})),
      {n:1,status:'PUBLISHED'},{n:2,scheduledAt:null},{n:11,status:'CANCELLED'},{n:301,status:'FAILED'}]);
    assert.deepEqual((await f.current()).map(row=>row.id),initial.map(f.id));
    const run=createPeriodicPublicationReconciler();f.bad(10);
    const first=await f.slice(run);assert.deepEqual(first.progress,{scanned:100,enqueued:99,pending:true,failed:1});
    assert.equal(first.queries.length,2);const [upper,page]=first.queries;assert.equal(upper.returned,1);assert.equal(upper.values.at(-1),1);assert.match(upper.text,/order by "publications"\."id" desc/i);
    assert.equal(page.returned,101);assert.equal(page.values.at(-1),101);assert.match(page.text,/order by "publications"\."id" asc/i);assert.ok(page.values.includes(f.id(418)));assert.deepEqual(first.sent.map(v=>v.id),initial.slice(0,100).map(f.id));assert.deepEqual(f.signals,[]);
    // Remove the cursor itself and one unvisited row. Insert below cursor,
    // ahead inside current upper key, and above it. Newly eligible rows on
    // both sides of the cursor must be seen on the appropriate cycle.
    await f.remove(208);await f.remove(414);await f.insert([{n:9},{n:251},{n:500}]);await f.makeEligible(11);await f.makeEligible(301);
    const tail=await f.finish(run);assert.equal(tail.length,2);assert.equal(tail[0].queries[0].returned,101);
    const cursorQuery=tail[0].queries[0];assert.match(cursorQuery.text,/"publications"\."id"\s*>\s*\$\d+/i);assert.match(cursorQuery.text,/"publications"\."id"\s*<=\s*\$\d+/i);assert.ok(cursorQuery.values.includes(f.id(208))&&cursorQuery.values.includes(f.id(418)));
    const expectedFirst=[...initial.filter(n=>n!==414),251,301].sort((a,b)=>a-b).map(f.id);assert.deepEqual(f.visits.map(v=>v.id),expectedFirst);assert.equal(new Set(expectedFirst).size,expectedFirst.length);assert.equal(f.visits.find(v=>v.id===f.id(310))?.runAt,retry.getTime());assert.deepEqual(f.signals,[]);assert.equal(tail.at(-1)?.progress.failed,1);
    const expectedNext=[...initial.filter(n=>n!==208&&n!==414),9,11,251,301,500].sort((a,b)=>a-b).map(f.id);const actualBefore=await f.current();assert.deepEqual(actualBefore.map(row=>row.id),expectedNext);
    f.visits.length=0;const next=await f.finish(run);assert.deepEqual(f.visits.map(v=>v.id),expectedNext);assert.equal(f.visits.filter(v=>v.id===f.id(10)).length,1);assert.equal(next.at(-1)?.progress.failed,1);assert.deepEqual(f.signals,[]);
    f.bad();f.visits.length=0;const healthy=await f.finish(run);assert.deepEqual(f.visits.map(v=>v.id),expectedNext);assert.ok(healthy.every(s=>s.progress.failed===undefined));assert.equal(healthy.at(-1)?.progress.pending,undefined);assert.deepEqual(f.signals,['LENTARO_PUBLICATION_RECONCILED']);
    assert.deepEqual(await f.current(),actualBefore,'reconciliation must leave eligible identity/deadline snapshot unchanged');assert.equal(fetchCalls,0);
  }finally{try{await f.cleanup();}finally{globalThis.fetch=originalFetch;}}
});

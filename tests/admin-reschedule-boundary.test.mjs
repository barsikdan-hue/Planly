import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { z, ZodError } from 'zod';
import { savePostInputSchema } from '../lib/contracts/planner.ts';
import {hasTestCalendarMarker,testCalendarReadOnlyReason} from '../lib/test-calendar.ts';
import * as combinedAdmission from '../lib/server/vk-video/action-admission.ts';
import * as combinedConsent from '../lib/server/vk-video/action-consent.ts';

// Actual admin route, Post update/projection and reconciliation functions;
// only an in-memory Drizzle-shaped relational model. No real DB, queue or
// provider imports. Native lock/concurrency remains a separate admitted gate.
const compile = path => ts.transpileModule(readFileSync(new URL('../' + path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const table = (name, keys) => Object.assign({ tableName: name }, Object.fromEntries(keys.map(key => [key, { table: name, key }])));
const schema = {
  users: table('users', ['id','role','authInitialized','email']),
  posts: table('posts', ['id','userId','createdAt','sourceLibraryItemId','status','creationKey']),
  postTargets: table('postTargets', ['id','postId','socialAccountId','active','scheduledAt']),
  publications: table('publications', ['id','postId','userId','postTargetId','createdAt','status']),
  vkVideoPublicationStages: table('vkVideoPublicationStages',['publicationId','userId']),
  socialAccounts: table('socialAccounts', ['id','userId','provider']),
  postMedia: table('postMedia', ['postId','mediaId','position']),
  mediaAssets: table('mediaAssets', ['id','userId']),
  libraryItems: table('libraryItems', ['id','userId']),
  adminAuditEvents: table('adminAuditEvents', ['operationId','actorRef','subjectRef','targetUserRef','action','reason','outcome','occurredAt','relatedOperationId']),
};
const value = (env, v) => v?.table ? env[v.table]?.[v.key] : v;
const equal = (a,b) => a instanceof Date && b instanceof Date ? a.getTime()===b.getTime() : a===b;
const eq = (a,b) => env => equal(value(env,a),value(env,b));
const ne = (a,b) => env => !eq(a,b)(env);
const and = (...f) => env => f.filter(Boolean).every(fn=>fn(env));
const or = (...f) => env => f.filter(Boolean).some(fn=>fn(env));
const inArray = (a, v) => env => v.includes(value(env,a));
const asc = field => ({field,sign:1}), desc = field => ({field,sign:-1});
const orm = {eq,ne,and,or,inArray,asc,desc,sql:()=>env=>env.users?.email !== 'owner@example.test'};
const owner='synthetic-agent', admin='synthetic-admin', postId='post', maxTarget='target-max', tgTarget='target-tg';
const oldAt=new Date('2030-01-02T07:00:00Z'), newAt='2030-01-03T07:00:00.000Z', createdAt=new Date('2029-01-01T00:00:00Z');
const never=()=>{throw new Error('Unexpected non-fixture operation');};
const toDbProvider=p=>p.toUpperCase(),fromDbProvider=p=>p.toLowerCase();
class ForbiddenError extends Error {}
function fixture() {
  const account=(id,provider)=>({id,userId:owner,provider,providerAccountId:'synthetic-'+id,enabled:true,connectionStatus:'CONNECTED',bindingRevision:1,connectionGeneration:1,updatedAt:createdAt});
  const max=account('max-account','MAX'),tg=account('tg-account','TELEGRAM');
  const target=(id,account)=>({id,postId,socialAccountId:account.id,active:true,scheduledAt:oldAt,textOverride:null,updatedAt:createdAt,approvalCancelledAt:null});
  const publication=(id,target,account,patch={})=>({id,userId:owner,postId,postTargetId:target.id,provider:account.provider,status:'SCHEDULED',
    scheduledAt:oldAt,publishedAt:null,providerRemoteId:null,providerUrl:null,analyticsDestinationId:null,
    attemptCount:0,lastAttemptAt:null,nextRetryAt:null,normalizedErrorType:null,providerErrorCode:null,providerErrorMessage:null,
    socialBindingRevision:account.bindingRevision,socialBindingDestinationId:account.providerAccountId,
    idempotencyKey:'publication:'+id,createdAt,updatedAt:createdAt,...patch});
  let state={users:[{id:owner,role:'USER',authInitialized:true,email:'agent@example.test'}],
    posts:[{id:postId,userId:owner,title:null,baseText:'Synthetic private text',status:'READY',createdAt,updatedAt:createdAt,sourceLibraryItemId:null}],
    postTargets:[target(maxTarget,max),target(tgTarget,tg)],socialAccounts:[max,tg],postMedia:[],mediaAssets:[],libraryItems:[],adminAuditEvents:[],vkVideoPublicationStages:[],
    publications:[publication('pub-max',target(maxTarget,max),max),publication('pub-tg',target(tgTarget,tg),tg,{
      status:'FAILED',attemptCount:5,lastAttemptAt:new Date('2029-01-02T00:00:00Z'),nextRetryAt:new Date('2030-01-04T00:00:00Z'),
      normalizedErrorType:'TEMPORARY',providerErrorCode:'FIXTURE_TEMPORARY',providerErrorMessage:'Synthetic failure',
    })]};
  const writes=[],queue=[],locks=[],env={};let beforeTx,bindingDenied=false,manualDenied=false,billingDenied=false,auditInsertDenied=false,authDenied=false;
  function dbFor(get,log) {
    function query(primary,kind,fields) {
      let predicate=()=>true,joins=[],sorting=[],limit=Infinity,patch,locked=false,promise;
      async function run() {
        const rows=get();
        if(kind==='select'){
          let joined=rows[primary.tableName].map(row=>({[primary.tableName]:row}));
          for(const [next,on] of joins)joined=joined.flatMap(env=>rows[next.tableName].map(row=>({...env,[next.tableName]:row})).filter(on));
          joined=joined.filter(predicate);
          for(const {field,sign} of [...sorting].reverse())joined.sort((a,b)=>{const x=value(a,field),y=value(b,field);return x<y?-sign:x>y?sign:0;});
          joined=joined.slice(0,limit);
          if(locked)locks.push(primary.tableName);
          return structuredClone(joined.map(env=>fields?Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.tableName?env[v.tableName]:value(env,v)])):env[primary.tableName]));
        }
        const list=rows[primary.tableName];
        if(kind==='insert'){
          const added=Array.isArray(patch)?patch:[patch];
          if(primary.tableName==='adminAuditEvents' && auditInsertDenied)throw new Error('SYNTHETIC_PRIVATE_AUDIT_DRIVER_DETAIL');
          if(primary.tableName==='adminAuditEvents' && added.some(row=>list.some(existing=>existing.operationId===row.operationId)))return [];
          list.push(...structuredClone(added));log.push({kind,table:primary.tableName,ids:added.map(row=>row.id??row.operationId)});return structuredClone(added);
        }
        const selected=list.filter(row=>predicate({[primary.tableName]:row}));
        log.push({kind,table:primary.tableName,ids:selected.map(row=>row.id)});
        if(kind==='update'){selected.forEach(row=>Object.assign(row,structuredClone(patch)));return structuredClone(selected);}
        rows[primary.tableName]=list.filter(row=>!predicate({[primary.tableName]:row}));return structuredClone(selected);
      }
      const q={where(p){predicate=p;return q;},innerJoin(t,on){joins.push([t,on]);return q;},orderBy(...o){sorting=o;return q;},limit(n){limit=n;return q;},for(mode){assert.equal(mode,'update');locked=true;return q;},set(v){patch=v;return q;},values(v){patch=v;return q;},onConflictDoNothing(){return q;},returning(){return q;},then(ok,err){promise??=run();return promise.then(ok,err);}};
      return q;
    }
    return {select:fields=>({from:t=>query(t,'select',fields)}),update:t=>query(t,'update'),delete:t=>query(t,'delete'),insert:t=>query(t,'insert')};
  }
  const db=dbFor(()=>state,writes);
  db.transaction=async work=>{
    if(beforeTx){const action=beforeTx;beforeTx=undefined;action(state);}
    const draft=structuredClone(state),log=[];
    const result=await work(dbFor(()=>draft,log));
    state=draft;writes.push(...log);return result;
  };
  const loader=(file,allowed)=>{
    const instance={exports:{}};
    runInNewContext(compile(file),{module:instance,exports:instance.exports,Error,Date,Map,Set,JSON,Object,Array,Number,Boolean,String,RegExp,Promise,
      process:{env},require:id=>{if(id==='node:crypto')return{createHash,randomUUID};assert.ok(Object.hasOwn(allowed,id),'unexpected real import '+id);return allowed[id];},
      console:{error(){},warn(){},info(){}}},{filename:file});
    return instance.exports;
  };
  const interlock=loader('lib/server/publication-interlock.ts',{});
  const editability=loader('lib/server/post-editability.ts',{});
  const approval=loader('lib/server/publication-approval-history.ts',{});
  const batches=loader('lib/server/read-batches.ts',{});
  const binding={capturePublicationBinding:async(tx,user,id,provider)=>{
    if(bindingDenied)throw new ForbiddenError('fixture missing proof');
    const [row]=await tx.select().from(schema.socialAccounts).where(and(eq(schema.socialAccounts.id,id),eq(schema.socialAccounts.userId,user),eq(schema.socialAccounts.provider,provider)));
    if(!row)throw new ForbiddenError('fixture no account');
    return {socialBindingRevision:row.bindingRevision,socialBindingDestinationId:row.providerAccountId};
  }};
  // Use the real stage-history query over the fixture join, not a hardcoded
  // permit: copied stage owner fields are not authoritative.
  const stageGuard=loader('lib/server/vk-video/legacy-stage-guard.ts',{'drizzle-orm':orm,'../../../db/schema.ts':schema});
  const reconciler=loader('lib/server/publications.ts',{'../test-calendar.ts':{hasTestCalendarMarker,testCalendarReadOnlyReason},'./publication-interlock.ts':interlock,'drizzle-orm':orm,'../../db/index.ts':{getDb:()=>db},'../../db/schema.ts':schema,'./social-connections/publication-authorization.ts':binding,'./planner-slots.ts':{lockOwnerSchedule:never},'./vk-video/legacy-stage-guard.ts':stageGuard,'./post-editability.ts':editability,'./vk-video/action-admission.ts':combinedAdmission,'./vk-video/action-consent.ts':combinedConsent,'./vk-video/action-receipt.ts':{freshVkCombinedPublicationKey:never}});
  const revisionPath='lib/server/admin-reschedule.ts';
  const revision=existsSync(new URL('../'+revisionPath,import.meta.url))?loader(revisionPath,{'./post-editability.ts':editability}):{};
  const adminAuth={withAdmin:async(_req,work)=>{if(authDenied)throw new ForbiddenError('fixture admin denied');return work(db,admin);}};
  const auditContract=loader('lib/contracts/admin-audit.ts',{});
  const audit=loader('lib/server/auth/admin-audit.ts',{'drizzle-orm':orm,'../../../db/schema.ts':schema,'./admin.ts':adminAuth,'../../contracts/admin-audit.ts':auditContract});
  const posts=loader('lib/server/posts.ts',{
    '../test-calendar.ts':{hasTestCalendarMarker,testCalendarReadOnlyReason},'./publication-interlock.ts':interlock,'drizzle-orm':orm,'./auth/access.ts':{ForbiddenError},zod:{ZodError},'../../db/index.ts':{getDb:()=>db},'../../db/schema.ts':schema,
    '../contracts/planner.ts':{fromDbProvider,toDbProvider,savePostInputSchema:{parse:v=>structuredClone(v)},createPostSourceSchema:{parse:never}},
    './vk-video/legacy-stage-guard.ts':stageGuard,'./publications.ts':reconciler,'./scheduler/reconcile.ts':{applyPublicationQueueChanges:async changes=>{queue.push(...structuredClone(changes));}},
    './post-relations.ts':{VkDestinationChangedError:class extends Error{},validatePostRelations:async(_tx,_owner,input)=>new Map(state.socialAccounts.filter(a=>input.targets.some(t=>toDbProvider(t.provider)===a.provider)).map(a=>[a.provider,a.id]))},
    './post-relations-insert.ts':{insertPostRelations:never},'./post-idempotency.ts':{CreationConflictError:Error,creationInputHash:never,creationKeySchema:{parse:never}},
    './post-editability.ts':editability,'./auth/manual-access.ts':{requireManualWrite:async()=>{if(manualDenied)throw new ForbiddenError('fixture access denied');}},
    './billing/access.ts':{requireBillingWrite:async()=>{if(billingDenied)throw new ForbiddenError('fixture billing denied');}},
    './library-conversion-error.ts':{LibrarySourceConflictError:Error},'./planner-slots.ts':{LibrarySourceStaleError:Error,lockOwnerSchedule:async()=>{},occupiedSlotMinutes:never,PlannerSlotConflictError:Error,requirePlannerAccounts:never,SwipeApprovalValidationError:Error},
    '../planner-slots.ts':{slotMinuteKey:never},'./publication-approval-history.ts':approval,'./read-batches.ts':batches,
    './swipe-feedback.ts':{captureSwipeSource:never,readSwipeReceipt:never,recordSwipeDecision:never,DecisionResultDeletedError:Error},
    './admin-reschedule.ts':revision,'./social-connections/publication-authorization.ts':binding,'./auth/admin-audit.ts':audit,'./vk-video/action-admission.ts':combinedAdmission,'./vk-video/action-consent.ts':combinedConsent,
  });
  const managedView=loader('lib/server/managed-post-view.ts',{});
  const http={json:(body,status=200)=>Response.json(body,{status}),readJson:req=>req.json(),apiError:error=>{
    const status=error instanceof ZodError?422:error instanceof editability.PostEditConflictError?409:
      error instanceof interlock.PublicationDisabledError?503:error instanceof ForbiddenError?403:/not found/i.test(error?.message)?404:500;
    if(status===500)throw error;
    return Response.json({error:'fixture safe error',code:error?.code},{status});
  }};
  const route=loader('app/api/admin/users/[id]/posts/route.ts',{
    zod:{z},'../../../../../../lib/server/http.ts':http,
    '../../../../../../lib/server/auth/admin.ts':adminAuth,
    '../../../../../../lib/server/auth/admin-audit.ts':audit,
    '../../../../../../lib/server/posts.ts':posts,
    '../../../../../../lib/server/post-editability.ts':editability,
    '../../../../../../lib/server/managed-post-view.ts':managedView,'drizzle-orm':orm,
    '../../../../../../db/schema.ts':schema,'../../../../../../lib/server/env.ts':{getOwnerEmail:()=> 'owner@example.test'},
  });
  let immediateTicks=0;
  const ownerRoute=loader('app/api/posts/[id]/route.ts',{
    '../../../../lib/contracts/planner.ts':{savePostInputSchema},
    '../../../../lib/server/auth/owner.ts':{requireApiOwner:async()=>({id:owner})},
    '../../../../lib/server/http.ts':http,
    '../../../../lib/server/post-editability.ts':editability,
    '../../../../lib/server/posts.ts':posts,
    // Force positive scheduler eligibility to prove retained PATCHs cannot
    // invoke the synchronous provider path even if the dates are due.
    '../../../../lib/server/scheduler/tick.ts':{shouldProcessImmediately:()=>true,runDuePublications:async()=>{immediateTicks++;}},
  });
  const patchOwner=input=>ownerRoute.PATCH(new Request('https://example.test/api/posts/post',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(input)}),{params:Promise.resolve({id:postId})});
  const ctx={params:Promise.resolve({id:owner})},url='https://example.test/api/admin/users/synthetic-agent/posts';
  async function get(){const response=await route.GET(new Request(url),ctx);assert.equal(response.status,200);return response.json();}
  async function patch(provider='max',scheduledAt=newAt,revisionOverride,omit=false){
    const body=await get();
    const available=body.posts[0]?.targets.find(t=>t.provider===provider)?.rescheduleRevision;
    const token=revisionOverride===undefined?available:revisionOverride;
    const request={postId,provider,scheduledAt,...(!omit&&token!==undefined?{rescheduleRevision:token}:{})};
    return route.PATCH(new Request(url,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(request)}),ctx);
  }
  return {get,patch,patchOwner,get immediateTicks(){return immediateTicks;},writes,queue,locks,env,audit,db,updatePost:input=>posts.updatePost(owner,postId,input),denyAuditInsert(){auditInsertDenied=true;},denyAdmin(){authDenied=true;},get state(){return state;},beforeTx(fn){beforeTx=fn;},
    denyBinding(){bindingDenied=true;},denyManual(){manualDenied=true;},denyBilling(){billingDenied=true;}};
}
test('admin route moves only the same selected open publication; exhausted neighbouring retry stays byte-equivalent',async()=>{
  const f=fixture(), before=structuredClone(f.state);
  const response=await f.patch();assert.equal(response.status,200);
  assert.deepEqual(f.state.publications[1],before.publications[1]);
  assert.deepEqual(f.state.postTargets[1],before.postTargets[1]);
  assert.deepEqual(f.state.posts,before.posts);
  assert.equal(f.state.publications.length,2);
  assert.equal(f.state.publications[0].id,'pub-max');
  assert.equal(f.state.publications[0].scheduledAt.toISOString(),newAt);
  assert.equal(f.state.postTargets[0].scheduledAt.toISOString(),newAt);
  assert.equal(f.state.adminAuditEvents.length,1,'committed reschedule must append one event in the inner transaction');
  const [event]=f.state.adminAuditEvents;
  assert.equal(event.action,'POST_RESCHEDULE');assert.equal(event.outcome,'QUEUE_RECONCILE_PENDING');assert.equal(event.reason,'SCHEDULE_CHANGE');
  assert.equal(event.actorRef,f.audit.adminAuditUserRef(admin));assert.equal(event.targetUserRef,f.audit.adminAuditUserRef(owner));
  assert.match(event.subjectRef,/^[a-f0-9]{64}$/);assert.match(event.operationId,/^[a-f0-9-]{36}$/);
  assert.doesNotMatch(JSON.stringify(event),/Synthetic private text|target-max|synthetic-agent|synthetic-admin/);
  assert.deepEqual(f.writes,[{kind:'update',table:'postTargets',ids:[maxTarget]},{kind:'update',table:'publications',ids:['pub-max']},{kind:'insert',table:'adminAuditEvents',ids:[event.operationId]}]);
  assert.deepEqual(f.queue,[{publicationId:'pub-max',action:'remove'},{publicationId:'pub-max',action:'enqueue',runAt:new Date(newAt)}]);
});
// Synthetic legacy-visible FAILED history can safely coexist with a retained
// stage in storage. The beforeTx case is a committed-stage interposition
// model, not a PostgreSQL lock-race test.
function vkNeighbour(state){
  state.publications[1].provider='VK';
  state.socialAccounts[1].provider='VK';
}
function retainedNeighbour(state){
  vkNeighbour(state);
  state.vkVideoPublicationStages.push({publicationId:'pub-tg',userId:'irrelevant-copied-owner'});
}
test('ADMIN cannot change a sibling date when stage history was present or appeared after the route snapshot',async()=>{
  for(const interposed of [false,true]){
    const f=fixture();let expected;
    vkNeighbour(f.state);
    if(interposed)f.beforeTx(state=>{retainedNeighbour(state);expected=structuredClone(state);});
    else{retainedNeighbour(f.state);expected=structuredClone(f.state);}
    const response=await f.patch();assert.equal(response.status,409);
    assert.deepEqual(f.state,expected);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
  }
});
test('same date with held stage records only NO_CHANGE; unrelated stage cannot block this post',async()=>{
  const f=fixture();retainedNeighbour(f.state);
  const before=structuredClone(f.state);
  assert.equal((await f.patch('max',oldAt.toISOString())).status,200);
  assert.deepEqual(f.state,{...before,adminAuditEvents:f.state.adminAuditEvents});
  assert.equal(f.state.adminAuditEvents.length,1);
  assert.equal(f.state.adminAuditEvents[0].outcome,'NO_CHANGE');
  assert.equal(f.writes.length,1);assert.equal(f.writes[0].table,'adminAuditEvents');assert.deepEqual(f.queue,[]);
  for(const foreignOwner of [true,false]){
    const g=fixture();
    g.state.publications.push({...g.state.publications[1],id:'unrelated-pub',postId:'other-post',
      userId:foreignOwner?'other-owner':owner,postTargetId:'other-target',provider:'VK'});
    g.state.vkVideoPublicationStages.push({publicationId:'unrelated-pub',userId:owner});
    const unchanged=structuredClone(g.state.vkVideoPublicationStages);
    assert.equal((await g.patch()).status,200);
    assert.deepEqual(g.state.vkVideoPublicationStages,unchanged);
  }
});
test('past/current date is rejected at the real route with zero writes or mirror calls',async()=>{
  for(const time of ['2000-01-01T00:00:00.000Z',new Date().toISOString()]){
    const f=fixture(),before=structuredClone(f.state);
    const response=await f.patch('max',time);assert.ok(response.status>=400);
    assert.deepEqual(f.state,before);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
  }
});
test('no existing selected open publication and missing revision never create new work',async()=>{
  const f=fixture();f.state.publications.shift();const before=structuredClone(f.state);
  const response=await f.patch();assert.ok(response.status>=400);
  const invalid=await f.patch('max',newAt,'0'.repeat(64));assert.ok(invalid.status>=400);
  assert.deepEqual(f.state,before);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
  const g=fixture();assert.ok((await g.patch('max',newAt,undefined,true)).status>=400);
  assert.deepEqual(g.writes,[]);assert.deepEqual(g.queue,[]);
});
test('stale revision is rechecked inside the update transaction after the route snapshot',async()=>{
  const f=fixture();let concurrent;
  f.beforeTx(state=>{
    state.postTargets[0].scheduledAt=new Date('2030-01-06T07:00:00Z');
    state.publications[0].scheduledAt=new Date('2030-01-06T07:00:00Z');
    state.postTargets[0].updatedAt=new Date('2029-01-05T00:00:00Z');
    concurrent=structuredClone(state);
  });
  const response=await f.patch();assert.equal(response.status,409);
  assert.deepEqual(f.state,concurrent);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
});
test('interlock, missing binding proof and manual/billing access remain fail-closed',async()=>{
  for(const [configure,status] of [[f=>{f.env.LENTARO_PUBLICATION_MODE='blocked'},503],[f=>f.denyBinding(),403],[f=>f.denyManual(),403],[f=>f.denyBilling(),403]]){
    const f=fixture(),before=structuredClone(f.state);configure(f);
    const response=await f.patch();assert.equal(response.status,status);
    assert.deepEqual(f.state,before);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
  }
});
test('published/ambiguous/duplicate and known receipt targets cannot become editable work',async()=>{
  for(const mutate of [
    f=>{f.state.publications[0].status='PUBLISHED';},
    f=>{f.state.publications[0].status='FAILED';f.state.publications[0].providerErrorCode='AMBIGUOUS_DELIVERY';},
    f=>{f.state.publications.push({...f.state.publications[0],id:'duplicate'});},
    f=>{f.state.publications[0].providerRemoteId='synthetic-existing-receipt';},
  ]){
    const f=fixture();mutate(f);const before=structuredClone(f.state);
    const response=await f.patch();assert.ok(response.status>=400);
    assert.deepEqual(f.state,before);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
  }
});

test('selected retry/attempt or diagnostics cannot be reset by transfer, even with a formerly clean revision',async()=>{
  const retryAt=new Date('2030-01-04T00:00:00Z');
  for(const [status,changes] of [
    ['QUEUED',{attemptCount:5,lastAttemptAt:createdAt,nextRetryAt:retryAt,normalizedErrorType:'TEMPORARY',providerErrorCode:'RATE_LIMIT',providerErrorMessage:'Synthetic Retry-After'}],
    ['SCHEDULED',{attemptCount:1}], ['QUEUED',{lastAttemptAt:createdAt}], ['QUEUED',{nextRetryAt:retryAt}],
    ['QUEUED',{normalizedErrorType:'TEMPORARY'}], ['QUEUED',{providerErrorCode:''}], ['QUEUED',{providerErrorMessage:''}],
  ]){
    const f=fixture(), clean=(await f.get()).posts[0].targets.find(t=>t.provider==='max').rescheduleRevision;
    assert.match(clean,/^[a-f0-9]{64}$/);
    Object.assign(f.state.publications[0],{status,...changes});
    const before=structuredClone(f.state);
    const offered=(await f.get()).posts[0].targets.find(t=>t.provider==='max').rescheduleRevision;
    // Prior bug offered a fresh valid token for retry-bearing rows; try it
    // if present so the regression detects actual writes, not just stale CAS.
    const response=await f.patch('max',newAt,offered??clean);
    assert.equal(response.status,409);
    assert.equal(offered,undefined);
    assert.deepEqual(f.state,before);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
  }
  const f=fixture();let concurrent;
  f.beforeTx(state=>{
    Object.assign(state.publications[0],{status:'QUEUED',attemptCount:1,lastAttemptAt:createdAt,nextRetryAt:retryAt,normalizedErrorType:'TEMPORARY'});
    concurrent=structuredClone(state);
  });
  assert.equal((await f.patch()).status,409);
  assert.deepEqual(f.state,concurrent);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
});

// A06: exercise the exact real route + updatePost + audit capability. A
// failed audit append must roll back both selected rows before any mirror.
test('A06 reschedule audit failure rolls back selected dates, history and queue',async()=>{
  const f=fixture(),before=structuredClone(f.state);f.denyAuditInsert();
  await assert.rejects(f.patch(),/ADMIN_AUDIT_UNAVAILABLE/);
  assert.deepEqual(f.state,before);assert.deepEqual(f.writes,[]);assert.deepEqual(f.queue,[]);
});
test('A06 same-date no-change records audit without changing selected rows or queue',async()=>{
  const f=fixture(),before=structuredClone(f.state);const response=await f.patch('max',oldAt.toISOString());
  assert.equal(response.status,200);assert.equal(f.state.adminAuditEvents.length,1);
  const [event]=f.state.adminAuditEvents;assert.equal(event.outcome,'NO_CHANGE');assert.equal(event.action,'POST_RESCHEDULE');
  assert.deepEqual(f.state.publications,before.publications);assert.deepEqual(f.state.postTargets,before.postTargets);
  assert.deepEqual(f.writes,[{kind:'insert',table:'adminAuditEvents',ids:[event.operationId]}]);assert.deepEqual(f.queue,[]);
});
test('A06 opaque writer is authorised, target-bound, single-use, actual inner tx only and expires with outer actor authorization',async()=>{
  const f=fixture(),req=new Request('https://example.test/api/admin/users/synthetic-agent/posts');let called=0,leaked;
  const mutate=async()=>{called++;return {changed:false,changes:[]};};
  await assert.rejects(f.audit.auditedRescheduleInTx(f.db,{},owner,maxTarget,mutate),/ADMIN_AUDIT_INVALID/);
  await assert.rejects(f.audit.withAdminRescheduleAudit(req,owner,async(outer,_actor,permit)=>{
    await f.audit.auditedRescheduleInTx(outer,permit,owner,maxTarget,mutate);
  }),/ADMIN_AUDIT_INVALID/);
  await assert.rejects(f.audit.withAdminRescheduleAudit(req,owner,async(_outer,_actor,permit)=>{
    await f.db.transaction(tx=>f.audit.auditedRescheduleInTx(tx,permit,'other-agent',maxTarget,mutate));
  }),/ADMIN_AUDIT_INVALID/);
  await assert.rejects(f.audit.withAdminRescheduleAudit(req,owner,async(_outer,_actor,permit)=>{leaked=permit;return true;}),/ADMIN_AUDIT_INVALID/);
  await assert.rejects(f.db.transaction(tx=>f.audit.auditedRescheduleInTx(tx,leaked,owner,maxTarget,mutate)),/ADMIN_AUDIT_INVALID/);
  assert.equal(called,0);assert.deepEqual(f.state.adminAuditEvents,[]);
  await f.audit.withAdminRescheduleAudit(req,owner,async(_outer,_actor,permit)=>f.db.transaction(async tx=>{
    await f.audit.auditedRescheduleInTx(tx,permit,owner,maxTarget,mutate);
    await assert.rejects(f.audit.auditedRescheduleInTx(tx,permit,owner,maxTarget,mutate),/ADMIN_AUDIT_INVALID/);
  }));
  assert.equal(called,1);assert.equal(f.state.adminAuditEvents.length,1);
  f.denyAdmin();await assert.rejects(f.audit.withAdminRescheduleAudit(req,owner,async()=>assert.fail('unauthorised capability')),ForbiddenError);
});

test('ordinary stale editor cannot undo admin target movement under owner lock; zero writes/mirrors',async()=>{
 const f=fixture(), beforeSchedule=[{provider:'max',scheduledAt:oldAt.toISOString()},{provider:'telegram',scheduledAt:oldAt.toISOString()}];
 assert.equal((await f.patch()).status,200);
 const snapshot=structuredClone(f.state), writes=f.writes.length, queued=f.queue.length;
 const desired={baseText:'Corrected',status:'READY',mediaIds:[],targets:beforeSchedule.map(t=>({...t,textOverride:null})),expectedSchedule:beforeSchedule};
 await assert.rejects(()=>f.updatePost(desired),{code:'POST_SCHEDULE_CHANGED'});
 assert.deepEqual(f.state,snapshot); assert.equal(f.writes.length,writes); assert.equal(f.queue.length,queued);
 // Old client omitted precondition: legacy silent mixed-schedule collapse must also be rejected.
 delete desired.expectedSchedule;
 await assert.rejects(()=>f.updatePost(desired),{code:'POST_SCHEDULE_CHANGED'});
 assert.deepEqual(f.state,snapshot); assert.equal(f.writes.length,writes); assert.equal(f.queue.length,queued);
});

test('ordinary text edit with exact current split snapshot keeps both open publications and queue timing',async()=>{
 const f=fixture();
 Object.assign(f.state.publications[1],{status:'SCHEDULED',attemptCount:0,lastAttemptAt:null,nextRetryAt:null,normalizedErrorType:null,providerErrorCode:null,providerErrorMessage:null});
 assert.equal((await f.patch()).status,200);
 const schedule=[{provider:'telegram',scheduledAt:oldAt.toISOString()},{provider:'max',scheduledAt:newAt}];
 const previous=structuredClone(f.state.publications), queued=f.queue.length;
 const saved=await f.updatePost({baseText:'Corrected',status:'READY',mediaIds:[],targets:schedule.map(t=>({...t,textOverride:null})),expectedSchedule:[...schedule].reverse()});
 assert.equal(saved.baseText,'Corrected');
 assert.deepEqual(f.state.publications,previous);
 assert.equal(f.queue.length,queued);
 assert.equal(f.state.postTargets.find(t=>t.id===maxTarget).scheduledAt.toISOString(),newAt);
 assert.equal(f.state.postTargets.find(t=>t.id===tgTarget).scheduledAt.toISOString(),oldAt.toISOString());
});

for (const attemptCount of [2,5]) test('text-only READY edit preserves failed sibling attempt '+attemptCount+' after admin moves MAX',async()=>{
 const f=fixture();
 f.state.publications[1].attemptCount=attemptCount;
 assert.equal((await f.patch()).status,200);
 const previous=structuredClone(f.state.publications), queued=f.queue.length;
 const schedule=[{provider:'telegram',scheduledAt:oldAt.toISOString()},{provider:'max',scheduledAt:newAt}];
 const saved=await f.updatePost({baseText:'Corrected without retry',status:'READY',mediaIds:[],targets:schedule.map(t=>({...t,textOverride:null})),expectedSchedule:schedule});
 assert.equal(saved.baseText,'Corrected without retry');
 assert.deepEqual(f.state.publications,previous,'no terminal history/attempt/retry mutation and no new publication');
 assert.equal(f.queue.length,queued,'no queue operations');
});

test('legacy exact mixed schedule text edit cannot recycle exhausted failure without explicit timing change',async()=>{
 const f=fixture();
 assert.equal((await f.patch()).status,200);
 const previous=structuredClone(f.state.publications), queued=f.queue.length;
 const schedule=[{provider:'telegram',scheduledAt:oldAt.toISOString()},{provider:'max',scheduledAt:newAt}];
 await f.updatePost({baseText:'Legacy exact schedule',status:'READY',mediaIds:[],targets:schedule.map(t=>({...t,textOverride:null}))});
 assert.deepEqual(f.state.publications,previous);
 assert.equal(f.queue.length,queued);
});

test('explicit new time on the failed target may replace it without changing MAX sibling',async()=>{
 const f=fixture();
 assert.equal((await f.patch()).status,200);
 const beforeMax=structuredClone(f.state.publications[0]), queued=f.queue.length;
 const schedule=[{provider:'telegram',scheduledAt:oldAt.toISOString()},{provider:'max',scheduledAt:newAt}];
 const moved='2030-01-05T07:00:00.000Z';
 await f.updatePost({baseText:'Rescheduled',status:'READY',mediaIds:[],targets:schedule.map(t=>({...t,textOverride:null,scheduledAt:t.provider==='telegram'?moved:t.scheduledAt})),expectedSchedule:schedule});
 assert.deepEqual(f.state.publications.find(p=>p.id==='pub-max'),beforeMax);
 assert.equal(f.state.publications.find(p=>p.id==='pub-tg').status,'CANCELLED');
 const replacement=f.state.publications.find(p=>p.id!=='pub-max'&&p.id!=='pub-tg');
 assert.equal(replacement.status,'SCHEDULED');assert.equal(replacement.scheduledAt.toISOString(),moved);
 assert.deepEqual(f.queue.slice(queued).map(c=>c.action),['remove','enqueue']);
});

test('actual owner PATCH suppresses immediate provider tick for exact retained schedule but permits new timing',async()=>{
 const f=fixture();
 assert.equal((await f.patch()).status,200);
 const previous=structuredClone(f.state.publications),queued=f.queue.length;
 const schedule=[{provider:'telegram',scheduledAt:oldAt.toISOString()},{provider:'max',scheduledAt:newAt}];
 const input={baseText:'Content edit, no timing change',status:'READY',mediaIds:[],targets:schedule.map(t=>({...t,textOverride:null})),expectedSchedule:schedule};
 assert.equal((await f.patchOwner(input)).status,200);
 assert.equal(f.immediateTicks,0);assert.deepEqual(f.state.publications,previous);assert.equal(f.queue.length,queued);
 input.baseText='Explicit timing change';
 input.targets[0].scheduledAt='2030-01-05T07:00:00.000Z';
 assert.equal((await f.patchOwner(input)).status,200);
 assert.equal(f.immediateTicks,1);
});

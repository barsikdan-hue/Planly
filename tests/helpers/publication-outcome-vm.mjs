// Pure source-level scheduler tests. Never imports the actual DB, provider registry,
// Redis or storage modules. Run with --experimental-vm-modules in a child Node.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';

const source = path => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a; reject=b;}); return {promise,resolve,reject}; };
const id='fixture-only', deadline=new Date('2026-12-24T11:00:00Z');
const never = () => { throw new Error('Unexpected non-fixture operation'); };
const createTable = name => new Proxy({name},{get:(_,key) => key==='name'?name:key==='then'?undefined:{table:name,key}});
const publications=createTable('publications'),posts=createTable('posts'),postTargets=createTable('postTargets'),socialAccounts=createTable('socialAccounts'),mediaAssets=createTable('mediaAssets'),postMedia=createTable('postMedia'),users=createTable('users');
const prop=(row,column)=>row[column.key];
const eq=(a,b)=>row=>prop(row,a)===(b&&typeof b==='object'&&'key' in b?prop(row,b):b);
const and=(...checks)=>row=>checks.filter(Boolean).every(f=>f(row));
const or=(...checks)=>row=>checks.filter(Boolean).some(f=>f(row));
const inArray=(a,b)=>row=>b.includes(prop(row,a));
const isNull=a=>row=>prop(row,a)==null;
const lte=(a,b)=>row=>prop(row,a)<=b;
const sql=(strings,...args)=>{
  const text=strings.join('?');
  if(text.includes('+ 1'))return {increment:true};
  if(text.includes('is not distinct from'))return row=>prop(row,args[0])===args[1];
  throw new Error('Unexpected SQL fixture operation');
};
const drizzle={eq,and,or,inArray,isNull,lte,asc:a=>a,sql};
const schema={publications,posts,postTargets,socialAccounts,mediaAssets,postMedia,users};

function memoryDb(initial='SCHEDULED',pauseObserver=false) {
  let row={id,userId:'fixture-user',postId:'fixture-post',postTargetId:'fixture-target',provider:'TELEGRAM',status:initial,attemptCount:initial==='PUBLISHING'?1:0,scheduledAt:new Date('2026-12-24T10:00:00Z'),nextRetryAt:null,providerRemoteId:null,providerUrl:null,publishedAt:null,analyticsDestinationId:null,providerErrorCode:null,normalizedErrorType:null};
  const post={id:row.postId,userId:row.userId,status:'READY',baseText:'synthetic only'}, target={id:row.postTargetId,postId:post.id,active:true,scheduledAt:row.scheduledAt,textOverride:null};
  let account={id:'fixture-account',userId:row.userId,provider:'TELEGRAM',enabled:true,connectionStatus:'CONNECTED',providerAccountId:'-1001',bindingRevision:1,connectionGeneration:1};
  const entered=deferred(),release=deferred(),writes=[];
  const read=()=>({...row}); const force=patch=>{row={...row,...patch};};
  const db={
    select(shape) {let table,pred=()=>true,limit;
      const rows=async()=>{if(table===postMedia)return [];if(table===users)return [{id:row.userId}];if(table===posts)return pred(post)?[{...post}]:[];if(table===postTargets)return pred(target)?[{...target}]:[];assert.equal(table,publications);if(!pred(row))return [];
        if(shape?.publication===publications)return [{publication:read(),post:{...post},target:{...target},account:{...account}}];
        if(shape)return [Object.fromEntries(Object.entries(shape).map(([k,c])=>[k,row[c.key]]))];return [read()].slice(0,limit);};
      const q={from(t){table=t;return q;},innerJoin(){return q;},leftJoin(){return q;},where(p){pred=p??(()=>true);return q;},orderBy(){return q;},limit(n){limit=n;return q;},for(){return q;},then(a,b){return rows().then(a,b);}};return q;
    },
    update(table){return {set(patch){let pred=()=>true;const execute=async()=>{
      if(table===socialAccounts){if(!pred(account))return [];writes.push('account');account={...account,...patch};return [{...account}];}
      assert.equal(table,publications);
      if(pauseObserver&&patch.providerErrorCode==='AMBIGUOUS_DELIVERY'){pauseObserver=false;entered.resolve();await release.promise;}
      if(!pred(row))return [];
      const next={...patch};if(next.attemptCount?.increment)next.attemptCount=row.attemptCount+1;
      writes.push({from:row.status,to:next.status,attempt:next.attemptCount??row.attemptCount});force(next);return [read()];
    };const q={where(p){pred=p;return q;},returning(){return execute();},then(a,b){return execute().then(a,b);}};return q;}};},
    transaction:async fn=>fn(db),
  };
  return {db,read,force,writes,entered,release,account:()=>({...account})};
}

async function fixture({initial='SCHEDULED',pauseObserver=false,registered=false,owner=false,blockBeforeStart=false}={}) {
  const memory=memoryDb(initial,pauseObserver), sender=deferred(), started=deferred();let senderCalls=0,authWrites=0,billingChecks=0;
  const ctx=vm.createContext({Date,process:{env:{}},console:{info(){},warn(){},error(){}}});
  const modules=new Map();
  function stub(spec,values){if(modules.has(spec))return modules.get(spec);const m=new vm.SyntheticModule(Object.keys(values),function(){for(const [k,v] of Object.entries(values))this.setExport(k,v);},{context:ctx,identifier:spec});modules.set(spec,m);return m;}
  async function load(path,deps){const m=new vm.SourceTextModule(stripTypeScriptTypes(await source(path),{mode:'strip'}),{context:ctx,identifier:path,importModuleDynamically:never});await m.link(spec=>{assert.ok(Object.hasOwn(deps,spec),'Unexpected import: '+spec);return deps[spec] instanceof vm.Module?deps[spec]:stub(spec,deps[spec]);});await m.evaluate();return m;}
  const interlock=await load('lib/server/publication-interlock.ts',{});
  function resolver(){if(blockBeforeStart)ctx.process.env.LENTARO_PUBLICATION_MODE='blocked';return {provider:'TELEGRAM',publish(){senderCalls++;started.resolve();return sender.promise;}};}
  const registry=registered?resolver:never;
  const handoff=async (start,check)=>{if(check&&!await check(memory.db))return null;return {outcome:start().then(value=>({ok:true,value}),error=>({ok:false,error}))};};
  const deps={'../publication-interlock.ts':interlock,'drizzle-orm':drizzle,'../../../db/index.ts':{getDb:()=>memory.db},'../../../db/schema.ts':schema,
    '../connectors/registry.ts':{resolveConnector:registry},'../storage.ts':{readMediaObjectBytes:never},'../auth/access.ts':{beginOwnerProviderHandoff:(_id,start,check)=>handoff(start,check),hasOwnerProviderAccess:async()=>owner},
    '../social-connections/publication-authorization.ts':{observePublicationAuthorization:async()=>({fixture:true}),beginVerifiedProviderHandoff:(_observed,_input,start,_now,check)=>handoff(start,check),markObservedConnectionError:async()=>{authWrites++;}},
    '../auth/manual-access.ts':{hasCurrentManualAccess:async()=>true},'../vk/agent-access.ts':{beginVkAgentHandoff:never,vkAgentConnectionsEnabled:()=>false},'../auth/account-config.ts':{readM2Features:()=>({kind:'M2'})},'../billing/access.ts':{BillingWriteDenied:class extends Error{},requireBillingWrite:async()=>{billingChecks++;}}};
  const process=(await load('lib/server/scheduler/processor.ts',deps)).namespace.processPublication;
  const retry=(await load('lib/server/scheduler/retry.ts',{'../publication-interlock.ts':interlock,'drizzle-orm':drizzle,'../../../db/index.ts':{getDb:()=>memory.db},'../../../db/schema.ts':{posts,postTargets,publications},'../planner-slots.ts':{lockOwnerSchedule:async()=>{}}})).namespace.prepareTemporaryPublicationRetry;
  return {...memory,sender,started,run:()=>process(id,registered?undefined:resolver,deadline),retry:()=>retry(id,5,[100],0,deadline),block:()=>{ctx.process.env.LENTARO_PUBLICATION_MODE='blocked';},counts:()=>({senderCalls,authWrites,billingChecks,accountWrites:memory.writes.filter(w=>w==='account').length})};
}

const confirmed={ok:true,remoteId:'fixture-confirmed-remote'};
const failure=errorType=>({ok:false,errorType,code:'FIXTURE_'+errorType,message:'Fixture failure'});
const cases={
  'confirmed success before stale observer remains PUBLISHED':async()=>{const f=await fixture({pauseObserver:true});const active=f.run();await f.started.promise;const observer=f.run();await f.entered.promise;f.sender.resolve(confirmed);assert.equal((await active).status,'PUBLISHED');f.release.resolve();const ignored=await observer;assert.equal(ignored.status,'PUBLISHED');assert.equal(ignored.skipped,true);assert.equal(ignored.errorType,undefined);assert.equal(f.read().status,'PUBLISHED');assert.equal(f.read().providerRemoteId,confirmed.remoteId);assert.equal(f.read().providerErrorCode,null);assert.equal((await f.run()).skipped,true);assert.equal(f.counts().senderCalls,1);assert.equal(f.counts().billingChecks,2);},
  'same-attempt confirmed success after observer ambiguity is accepted':async()=>{const f=await fixture();const active=f.run();await f.started.promise;const ambiguous=await f.run();assert.equal(ambiguous.errorType,'PERMANENT');assert.equal(f.read().providerErrorCode,'AMBIGUOUS_DELIVERY');f.sender.resolve(confirmed);assert.equal((await active).status,'PUBLISHED');assert.equal(f.read().providerRemoteId,confirmed.remoteId);assert.equal(f.read().providerErrorCode,null);assert.equal(f.counts().senderCalls,1);},
  'true stale and thrown handoff remain permanent ambiguous without retry':async()=>{const stale=await fixture({initial:'PUBLISHING'});const x=await stale.run();assert.equal(x.errorType,'PERMANENT');assert.equal(stale.read().providerErrorCode,'AMBIGUOUS_DELIVERY');assert.equal((await stale.retry()).scheduled,false);assert.equal(stale.counts().senderCalls,0);const f=await fixture();const active=f.run();await f.started.promise;f.sender.reject(new Error('synthetic unknown outcome'));assert.equal((await active).errorType,'PERMANENT');assert.equal(f.read().providerErrorCode,'AMBIGUOUS_DELIVERY');assert.equal((await f.retry()).scheduled,false);assert.equal(f.counts().senderCalls,1);},
  'late TEMPORARY after ambiguity cannot requeue':async()=>{const f=await fixture();const active=f.run();await f.started.promise;await f.run();f.sender.resolve(failure('TEMPORARY'));const x=await active;assert.equal(x.skipped,true);assert.equal(x.errorType,undefined);assert.equal(f.read().normalizedErrorType,'PERMANENT');assert.equal(f.read().providerErrorCode,'AMBIGUOUS_DELIVERY');assert.equal((await f.retry()).scheduled,false);assert.equal(f.counts().senderCalls,1);},
  'late AUTH after ambiguity does not mutate observed or owner connection':async()=>{for(const owner of [false,true]){const f=await fixture({registered:true,owner});const active=f.run();await f.started.promise;await f.run();f.sender.resolve(failure('AUTH'));const x=await active;assert.equal(x.skipped,true);assert.equal(x.errorType,undefined);assert.equal(f.read().providerErrorCode,'AMBIGUOUS_DELIVERY');assert.equal(f.counts().authWrites,0);assert.equal(f.counts().accountWrites,0);assert.equal(f.counts().senderCalls,1);}},
  'valid current AUTH and TEMPORARY preserve existing failure policy':async()=>{const auth=await fixture({registered:true});const ap=auth.run();await auth.started.promise;auth.sender.resolve(failure('AUTH'));assert.equal((await ap).status,'REQUIRES_RECONNECT');assert.equal(auth.counts().authWrites,1);assert.equal(auth.read().normalizedErrorType,'AUTH');const owner=await fixture({registered:true,owner:true});const op=owner.run();await owner.started.promise;owner.sender.resolve(failure('AUTH'));assert.equal((await op).status,'REQUIRES_RECONNECT');assert.equal(owner.counts().accountWrites,1);assert.equal(owner.account().connectionStatus,'ERROR');const f=await fixture();const active=f.run();await f.started.promise;f.sender.resolve(failure('TEMPORARY'));assert.equal((await active).errorType,'TEMPORARY');assert.equal(f.read().status,'FAILED');assert.equal((await f.retry()).scheduled,true);assert.equal(f.read().status,'QUEUED');assert.equal(f.counts().senderCalls,1);},
  'late outcome cannot overwrite a newer active attempt or different terminal state':async()=>{for(const outcome of [confirmed,failure('TEMPORARY'),failure('AUTH')]){const f=await fixture();const active=f.run();await f.started.promise;f.force({attemptCount:2,status:'PUBLISHING'});f.sender.resolve(outcome);const x=await active;assert.equal(x.status,'PUBLISHING');assert.equal(x.skipped,true);assert.equal(x.errorType,undefined);assert.equal(f.read().attemptCount,2);assert.equal(f.read().providerRemoteId,null);assert.equal(f.counts().senderCalls,1);assert.equal(f.counts().accountWrites,0);}for(const status of ['CANCELLED','REQUIRES_RECONNECT','BILLING_HOLD','FAILED']){const f=await fixture();const active=f.run();await f.started.promise;f.force({status,providerErrorCode:'FIXTURE_OTHER_TERMINAL'});f.sender.resolve(confirmed);assert.equal((await active).skipped,true);assert.equal(f.read().status,status);assert.equal(f.read().providerRemoteId,null);}},
  'known receipt is never reclassified or overwritten':async()=>{const f=await fixture({initial:'PUBLISHING'});f.force({providerRemoteId:'fixture-prior',publishedAt:deadline});const x=await f.run();assert.equal(x.skipped,true);assert.equal(f.read().status,'PUBLISHING');assert.equal(f.read().providerRemoteId,'fixture-prior');assert.equal(f.counts().senderCalls,0);const active=await fixture();const p=active.run();await active.started.promise;active.force({providerRemoteId:'fixture-other-receipt',publishedAt:deadline,status:'PUBLISHED'});active.sender.resolve(confirmed);assert.equal((await p).skipped,true);assert.equal(active.read().providerRemoteId,'fixture-other-receipt');},
  'blocked before claim and after claim cannot call sender or retry':async()=>{const f=await fixture({initial:'PUBLISHING'});f.block();assert.equal((await f.run()).skipped,true);assert.equal(f.read().status,'PUBLISHING');assert.equal(f.counts().senderCalls,0);const claimed=await fixture({blockBeforeStart:true});const x=await claimed.run();assert.equal(x.errorType,'PERMANENT');assert.equal(claimed.read().providerErrorCode,'PUBLICATION_DISABLED');assert.equal(claimed.counts().senderCalls,0);assert.equal((await claimed.retry()).scheduled,false);},
  'stale observer cannot touch a separately advanced attempt':async()=>{const f=await fixture({initial:'PUBLISHING',pauseObserver:true});const old=f.run();await f.entered.promise;f.force({attemptCount:2,status:'PUBLISHING'});f.release.resolve();const x=await old;assert.equal(x.skipped,true);assert.equal(x.errorType,undefined);assert.equal(f.read().attemptCount,2);assert.equal(f.read().status,'PUBLISHING');assert.equal(f.counts().senderCalls,0);},
};
const selected=process.argv[2];assert.ok(Object.hasOwn(cases,selected),'Unknown fixture name');await cases[selected]();console.log('PASS '+selected);

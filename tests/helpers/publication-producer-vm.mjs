// Actual scheduler source in a VM. All Redis/BullMQ/time/DB imports are explicit
// memory doubles. No external service, socket, publication or credentials.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';
import {readFile} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
const source=p=>readFile(new URL(`../../${p}`,import.meta.url),'utf8');
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};
const turn=()=>new Promise(r=>setImmediate(r));
function track(p){const state={done:false,error:null,value:null};p.then(v=>{state.done=true;state.value=v;},e=>{state.done=true;state.error=e;});return state;}
function clock(){let now=0,id=0;const pending=new Map(),wall=Date.parse('2026-12-24T11:00:00Z');
  const schedule=(cb,ms)=>{const ticket={id:++id,unref(){}};pending.set(ticket.id,{at:now+Math.max(0,ms),cb});return ticket;};
  const advance=ms=>{const target=now+ms;while(true){const next=[...pending].sort((a,b)=>a[1].at-b[1].at)[0];if(!next||next[1].at>target)break;now=next[1].at;pending.delete(next[0]);next[1].cb();}now=target;};
  class FakeDate extends Date {constructor(...args){super(...(args.length?args:[wall+now]));}static now(){return wall+now;}}
  return {advance,schedule,clear:t=>pending.delete(t?.id),now:()=>now,wall:()=>wall+now,pending:()=>pending.size,FakeDate};
}
async function fixture({mode='healthy'}={}){
  const time=clock(),state={mode,delay:0,endDelay:0,connections:[],queues:[],vmSets:[],jobs:new Map(),operations:[],adds:[],errors:[],blocked:false,deletionTasks:[],deletionCompletions:0};
  const disconnection=()=>new Error('fixture connection ended; no private data');
  class FakeRedis extends EventEmitter {
    constructor(first,second){super();const url=typeof first==='string'?first:second,options=typeof first==='string'?second:first;assert.equal(url,'fixture-only');this.optionsFirst=typeof first==='object';this.options=options;this.status='wait';this.pending=new Set();this.ready=deferred();this.ready.promise.catch(()=>{});this.disconnects=0;this.quits=0;state.connections.push(this);}
    connect(){if(this.status==='end')return Promise.reject(disconnection());if(this.status==='wait'){this.status='connecting';if(state.mode!=='never-ready'){this.status='ready';this.ready.resolve(this);}}return this.ready.promise;}
    disconnect(){if(this.status==='end'||this.status==='closing')return;this.disconnects++;this.status='closing';const holdCommands=state.holdCommands;const finish=()=>{this.status='end';this.ready.reject(disconnection());if(!holdCommands){for(const p of this.pending)p.reject(disconnection());this.pending.clear();}this.emit('end');};this.finishDisconnect=finish;if(state.holdEnd)return;if(state.endDelay)time.schedule(finish,state.endDelay);else finish();}
    quit(){this.quits++;this.disconnect();return Promise.resolve();}
  }
  class FakeQueue extends EventEmitter {
    constructor(name,{connection}){super();assert.equal(name,'planly-publications');this.connection=connection;this.closes=0;this.closing=false;state.queues.push(this);
      if(state.strictInitErrors){this.inner=new EventEmitter();this.inner.on('error',error=>this.emit('error',error));}
      // Model BullMQ 5.81.5 shared RedisConnection's separate EventEmitter:
      // its initializing.catch emits an error AFTER raw connect rejection.
      connection.connect().catch(error=>{if(this.inner)this.inner.emit('error',error);});
    }
    waitUntilReady(){return this.connection.connect();}
    async command(op,id,apply){await this.waitUntilReady();if(this.closing||this.connection.status!=='ready')throw disconnection();state.operations.push([op,id]);
      if(state.mode==='never-command'||state.mode===`hang-${op}`){const d=deferred();this.connection.pending.add(d);try{return await d.promise;}finally{this.connection.pending.delete(d);}}
      if(state.delay)time.advance(state.delay);if(this.closing||this.connection.status!=='ready')throw disconnection();
      const value=apply();
      if(state.mode==='ack-loss-add'&&op==='add'){const d=deferred();this.connection.pending.add(d);try{return await d.promise;}finally{this.connection.pending.delete(d);}}
      return value;
    }
    job(id){const stored=state.jobs.get(id);if(!stored)return undefined;return {id,timestamp:stored.timestamp,opts:stored.opts,getState:()=>this.command('state',id,()=>stored.state),remove:()=>this.command('remove',id,()=>{if(state.mode==='locked-remove'){stored.state='active';throw new Error(`Job ${id} could not be removed because it is locked by another worker`);}if(state.mode!=='ghost-remove')state.jobs.delete(id);})};}
    getJob(id){return this.command('get',id,()=>this.job(id));}
    add(name,data,opts){assert.equal(name,'publish');assert.equal(data.publicationId,opts.jobId);const timestamp=opts.timestamp||time.wall()+5;return this.command('add',opts.jobId,()=>{state.adds.push(opts.jobId);if(!state.jobs.has(opts.jobId))state.jobs.set(opts.jobId,{timestamp,opts,state:'delayed'});return this.job(opts.jobId);});}
    close(){this.closing=true;this.closes++;if(state.closeEmitsError&&this.listenerCount('error'))this.emit('error',disconnection());this.inner?.removeAllListeners();if(state.holdClose){this.closeGate=deferred();return this.closeGate.promise;}return Promise.resolve();}
  }
  class ProbeSet extends Set {constructor(...args){super(...args);state.vmSets.push(this);}}
  const context=vm.createContext({Error,Set:ProbeSet,Date:time.FakeDate,performance:{now:time.now},process:{env:{}},setTimeout:time.schedule,clearTimeout:time.clear,console:{error(...args){state.errors.push(args[0]);},warn(){},info(){}}});
  const stubs=new Map();const never=()=>{throw new Error('Unexpected non-fixture operation');};
  function stub(spec,values){if(stubs.has(spec))return stubs.get(spec);const m=new vm.SyntheticModule(Object.keys(values),function(){for(const [k,v] of Object.entries(values))this.setExport(k,v);},{context,identifier:spec});stubs.set(spec,m);return m;}
  async function load(path,deps){const m=new vm.SourceTextModule(stripTypeScriptTypes(await source(path),{mode:'strip'}),{context,identifier:path,importModuleDynamically:never});await m.link(spec=>{assert.ok(Object.hasOwn(deps,spec),'Unexpected import: '+spec);return deps[spec] instanceof vm.Module?deps[spec]:stub(spec,deps[spec]);});await m.evaluate();return m;}
  const interlock={'publicationBlocked':()=>state.blocked};
  const redis=await load('lib/server/scheduler/redis.ts',{'ioredis':{default:FakeRedis},'../env.ts':{getRedisEnv:()=>({REDIS_URL:'fixture-only'})}});
  const queue=await load('lib/server/scheduler/queue.ts',{'../publication-interlock.ts':interlock,'bullmq':{Queue:FakeQueue},'./redis.ts':redis});
  const deletionTable={id:'fixture-task-id'},schema={publications:{},vkVideoPublicationStages:{},accountDeletionTasks:deletionTable,billingEntitlements:{},billingInvoices:{},mediaAssets:{},mediaUploadIntents:{},userInvitations:{},users:{}};
  const db={select:()=>({from:t=>{assert.equal(t,deletionTable);return {limit:async()=>state.deletionTasks.map(task=>({...task}))};}}),delete:t=>{assert.equal(t,deletionTable);return {where:async()=>{state.deletionCompletions++;state.deletionTasks=[];}};}};
  // B13C imports its keyset operators from the same reconciliation module.
  // This B13B seam exercises queue changes, not periodic DB queries: any
  // accidental use of the additional operators must fail, not fake a result.
  const orm={inArray:never,and:never,asc:never,desc:never,gt:never,isNotNull:never,lte:never,eq:(a,b)=>{assert.equal(a,deletionTable.id);return b;},ne:never,or:never,sql:never};
  const reconcile=await load('lib/server/scheduler/reconcile.ts',{'../vk-video/legacy-stage-guard.ts':{legacyTargetWithoutVideoStage:never},'../publication-interlock.ts':interlock,'drizzle-orm':orm,'../../../db/index.ts':{getDb:()=>db},'../../../db/schema.ts':schema,'./queue.ts':queue});
  const deletion=await load('lib/server/auth/account-deletion.ts',{'./accept-synthetic-enrollment.ts':{readAcceptSyntheticScope:()=>null},'node:crypto':{randomUUID:never},'drizzle-orm':orm,'../../../db/index.ts':{getDb:()=>db},'../../../db/schema.ts':schema,'../storage.ts':{getObjectStorage:never},'../scheduler/queue.ts':queue});
  const postSource=stripTypeScriptTypes(await source('lib/server/posts.ts'),{mode:'strip'}),from=postSource.indexOf('async function mirrorQueueBestEffort('),to=postSource.indexOf('async function readOwnedPost(',from+1);assert.ok(from>=0&&to>from);context.applyPublicationQueueChanges=reconcile.namespace.applyPublicationQueueChanges;const mirror=vm.runInContext(`(${postSource.slice(from,to).trim()})`,context);
  return {time,state,redis:redis.namespace,queue:queue.namespace,cleanup:deletion.namespace.processAccountDeletionTasks,apply:reconcile.namespace.applyPublicationQueueChanges,mirror,when:()=>new Date(time.wall()+60000),async drained(){await turn();assert.equal(state.connections.reduce((sum,c)=>sum+c.pending.size,0),0);assert.equal(time.pending(),0);}};
}
const cases={
  'producer and blocking consumer have separate lifecycle and finite options':async()=>{const f=await fixture();const consumer=f.redis.getRedisConnection();const q=f.queue.getPublicationQueue();await q.waitUntilReady();assert.equal(f.state.connections.length,2);const p=f.state.connections[1];assert.notEqual(p,consumer);assert.equal(p.optionsFirst,true);assert.equal(consumer.optionsFirst,false);assert.equal(consumer.options.maxRetriesPerRequest,null);assert.equal(consumer.options.commandTimeout,undefined);assert.equal(p.options.enableOfflineQueue,false);assert.equal(p.options.autoResendUnfulfilledCommands,false);assert.equal(p.options.retryStrategy(1),null);assert.ok(p.options.maxRetriesPerRequest!==null);assert.ok(p.options.commandTimeout>0&&p.options.connectTimeout>0&&p.options.disconnectTimeout>0);assert.equal(p.options.maxLoadingRetryTime,100);await f.queue.closePublicationQueue();assert.equal(p.disconnects,1);assert.equal(q.closes,1);assert.equal(consumer.disconnects,0);assert.equal(f.redis.getRedisConnection(),consumer);await f.redis.closeRedisConnection();assert.equal(consumer.quits,1);await f.drained();},
  'never-ready mirror fails within bound and disposes old generation':async()=>{const f=await fixture({mode:'never-ready'});const pending=track(f.queue.ensurePublicationJob('never-ready',f.when()));await turn();assert.equal(pending.done,false);f.time.advance(5000);await turn();assert.equal(pending.done,true);assert.match(pending.error?.message??'',/PUBLICATION_QUEUE_UNAVAILABLE/);assert.equal(f.state.connections[0].disconnects,1);assert.equal(f.state.queues[0].closes,1);assert.equal(f.state.adds.length,0);await f.drained();f.state.mode='healthy';assert.equal(await f.queue.ensurePublicationJob('never-ready',f.when()),true);assert.equal(f.state.connections.length,2);await f.queue.closePublicationQueue();await f.drained();},
  'initializing shared wrapper keeps error forwarding until raw readiness settles':async()=>{
    const f=await fixture({mode:'never-ready'});f.state.strictInitErrors=true;
    const p=track(f.queue.ensurePublicationJob('loading-order',f.when()));await turn();
    const [raw]=f.state.connections,[wrapper]=f.state.queues;assert.equal(wrapper.inner.listenerCount('error'),1);
    f.time.advance(1500);await turn();assert.equal(p.done,true);assert.match(p.error?.message??'',/PUBLICATION_QUEUE_UNAVAILABLE/);
    assert.equal(raw.disconnects,1);assert.equal(raw.status,'end');assert.equal(wrapper.closes,1);assert.equal(wrapper.inner.listenerCount('error'),0);
    assert.equal(f.state.operations.length,0);await f.drained();assert.ok(f.state.vmSets.every(s=>s.size===0));
  },
  'stalled ready and end are bounded, then late initialization safely closes the old wrapper':async()=>{
    const f=await fixture({mode:'never-ready'});f.state.strictInitErrors=true;f.state.holdEnd=true;
    const p=track(f.queue.ensurePublicationJob('stalled-ready',f.when()));await turn();
    const [raw]=f.state.connections,[wrapper]=f.state.queues;
    f.time.advance(1499);await turn();assert.equal(p.done,false);assert.equal(raw.disconnects,0);
    f.time.advance(1);await turn();assert.equal(raw.disconnects,1);assert.equal(raw.status,'closing');assert.equal(wrapper.closes,0);assert.equal(wrapper.inner.listenerCount('error'),1);assert.equal(p.done,false);
    f.time.advance(149);await turn();assert.equal(p.done,false);
    f.time.advance(1);await turn();assert.equal(p.done,true);assert.match(p.error?.message??'',/PUBLICATION_QUEUE_UNAVAILABLE/);
    assert.equal(raw.listenerCount('end'),0);assert.equal(wrapper.closes,0);assert.equal(wrapper.inner.listenerCount('error'),1);assert.ok(f.state.vmSets.every(s=>s.size===0));assert.equal(f.time.pending(),0);
    await f.queue.closePublicationQueue();f.state.mode='healthy';f.state.holdEnd=false;
    assert.equal(await f.queue.ensurePublicationJob('stalled-ready',f.when()),true);assert.equal(f.state.connections.length,2);
    const current=f.state.connections[1];raw.finishDisconnect();await turn();assert.equal(raw.status,'end');assert.equal(wrapper.closes,1);assert.equal(wrapper.inner.listenerCount('error'),0);assert.equal(current.disconnects,0);assert.equal(f.state.adds.length,1);
    await f.queue.closePublicationQueue();await f.drained();assert.ok(f.state.vmSets.every(s=>s.size===0));
  },
  'stalled command and wrapper close cannot pin caller or retired generation':async()=>{
    const f=await fixture({mode:'never-command'});f.state.holdCommands=true;f.state.holdClose=true;
    const p=track(f.queue.ensurePublicationJob('stalled-command',f.when())),q=track(f.queue.ensurePublicationJob('other-waiter',f.when(),6000));await turn();
    const [raw]=f.state.connections,[wrapper]=f.state.queues;assert.equal(raw.pending.size,2);
    f.time.advance(2999);await turn();assert.equal(p.done,false);assert.equal(q.done,false);
    f.time.advance(1);await turn();assert.equal(raw.disconnects,1);assert.equal(raw.status,'end');assert.equal(wrapper.closes,1);assert.ok(wrapper.closeGate);assert.equal(p.done,false);assert.equal(q.done,false);
    f.time.advance(149);await turn();assert.equal(p.done,false);assert.equal(q.done,false);
    f.time.advance(1);await turn();assert.equal(p.done,true);assert.equal(q.done,true);assert.match(p.error?.message??'',/PUBLICATION_QUEUE_UNAVAILABLE/);assert.match(q.error?.message??'',/PUBLICATION_QUEUE_UNAVAILABLE/);
    assert.equal(raw.listenerCount('end'),0);assert.ok(f.state.vmSets.every(s=>s.size===0));assert.equal(f.time.pending(),0);await f.queue.closePublicationQueue();
    f.state.mode='healthy';f.state.holdCommands=false;f.state.holdClose=false;
    const runAt=f.when();assert.equal(await f.queue.ensurePublicationJob('stalled-command',runAt),true);assert.equal(await f.queue.ensurePublicationJob('stalled-command',runAt),false);
    assert.equal(f.state.connections.length,2);assert.ok(f.state.vmSets.every(s=>s.size===0));const current=f.state.connections[1],before=f.state.operations.length;
    // A pathological late command result/rejection and wrapper close are
    // observed but cannot dispatch anything else or touch the new generation.
    const [lateResult,lateError]=[...raw.pending];lateResult.resolve(undefined);lateError.reject(new Error('late fixture error'));wrapper.closeGate.resolve();await turn();
    assert.equal(raw.pending.size,0);assert.equal(f.state.operations.length,before);assert.equal(f.state.adds.length,1);assert.equal(current.disconnects,0);
    await f.queue.closePublicationQueue();await f.drained();assert.ok(f.state.vmSets.every(s=>s.size===0));
  },
  'explicit shutdown retires a never-ready producer and drains waiting operation':async()=>{const f=await fixture({mode:'never-ready'});const p=track(f.queue.ensurePublicationJob('shutdown',f.when()));await turn();assert.equal(p.done,false);await f.queue.closePublicationQueue();await turn();assert.equal(p.done,true);assert.ok(p.error);assert.equal(f.state.connections[0].disconnects,1);assert.equal(f.state.queues[0].closes,1);await f.drained();},
  'raw queue readiness is bounded without a publication request':async()=>{const f=await fixture({mode:'never-ready'});const q=f.queue.getPublicationQueue();const p=track(q.waitUntilReady());await turn();f.time.advance(5000);await turn();assert.equal(p.done,true);assert.ok(p.error);assert.equal(f.state.connections[0].disconnects,1);assert.equal(q.closes,1);await f.drained();},
  'unanswered command disconnects and drains, never adds after deadline':async()=>{const f=await fixture({mode:'never-command'});const p=track(f.queue.ensurePublicationJob('no-command',f.when()));await turn();assert.equal(f.state.connections[0].pending.size,1);f.time.advance(5000);await turn();assert.equal(p.done,true);assert.match(p.error?.message??'',/PUBLICATION_QUEUE_UNAVAILABLE/);assert.equal(f.state.connections[0].disconnects,1);assert.equal(f.state.adds.length,0);assert.equal(f.state.operations.length,1);await f.drained();},
  'deadline awaits actual end and bounded disposer before reporting failure':async()=>{const f=await fixture({mode:'never-command'});f.state.endDelay=100;f.state.closeEmitsError=true;const p=track(f.queue.ensurePublicationJob('slow-disposer',f.when()));await turn();f.time.advance(2999);await turn();assert.equal(p.done,false);assert.equal(f.state.connections[0].disconnects,0);f.time.advance(1);await turn();assert.equal(f.state.connections[0].disconnects,1);assert.equal(f.state.connections[0].pending.size,1);assert.equal(p.done,false);f.time.advance(99);await turn();assert.equal(p.done,false);f.time.advance(1);await turn();assert.equal(p.done,true);assert.match(p.error?.message??'',/PUBLICATION_QUEUE_UNAVAILABLE/);assert.equal(f.state.connections[0].pending.size,0);await f.drained();},
  'actual producer disconnect settles in-flight fake commands and a new generation recovers':async()=>{const f=await fixture({mode:'never-command'});const p=track(f.queue.ensurePublicationJob('lost-connection',f.when()));await turn();const old=f.state.connections[0];assert.equal(old.pending.size,1);old.disconnect();await turn();assert.equal(p.done,true);assert.ok(p.error);assert.equal(old.pending.size,0);assert.equal(old.disconnects,1);await f.drained();f.state.mode='healthy';assert.equal(await f.queue.ensurePublicationJob('lost-connection',f.when()),true);assert.equal(f.state.connections.length,2);assert.equal(f.state.adds.length,1);await f.queue.closePublicationQueue();await f.drained();},
  'generation retirement cancels concurrent mirror waiters without affecting replacement':async()=>{const f=await fixture({mode:'never-command'});const p=track(f.queue.ensurePublicationJob('one',f.when(),500)),q=track(f.queue.ensurePublicationJob('two',f.when(),3000));await turn();assert.equal(f.state.connections.length,1);assert.equal(f.state.connections[0].pending.size,2);f.time.advance(500);await turn();assert.equal(p.done,true);assert.equal(q.done,true);assert.ok(p.error&&q.error);assert.equal(f.state.connections[0].disconnects,1);await f.drained();f.state.mode='healthy';assert.equal(await f.queue.ensurePublicationJob('three',f.when()),true);const current=f.state.connections[1];f.time.advance(5000);await turn();assert.equal(current.disconnects,0);assert.equal(f.state.adds.length,1);await f.queue.closePublicationQueue();await f.drained();},
  'post-commit mirror returns even if queue unavailable; durable data untouched':async()=>{const f=await fixture({mode:'never-command'});const committed={id:'fixture-durable-post',status:'SCHEDULED'};const p=track(f.mirror([{action:'enqueue',publicationId:committed.id,runAt:f.when()}],{}));await turn();assert.equal(p.done,false);f.time.advance(5000);await turn();assert.equal(p.done,true);assert.equal(p.error,null);assert.deepEqual(committed,{id:'fixture-durable-post',status:'SCHEDULED'});assert.equal(f.state.errors.at(-1),'Publication queue mirror failed');assert.equal(f.state.adds.length,0);await f.drained();},
  'unknown enqueue acknowledgement is reconciled by stable job id, not replayed':async()=>{const f=await fixture({mode:'ack-loss-add'});const runAt=f.when();const p=track(f.queue.ensurePublicationJob('fixture-ack',runAt));await turn();assert.equal(f.state.jobs.size,1);assert.equal(f.state.adds.length,1);f.time.advance(5000);await turn();assert.equal(p.done,true);assert.ok(p.error);await f.drained();f.state.mode='healthy';assert.equal(await f.queue.ensurePublicationJob('fixture-ack',runAt),false);assert.equal(f.state.jobs.size,1);assert.equal(f.state.adds.length,1);await f.queue.closePublicationQueue();await f.drained();},
  'all queue changes share one finite mirror budget':async()=>{const f=await fixture();const runAt=f.when();f.state.delay=700;await assert.rejects(f.apply(['a','b','c','d'].map(publicationId=>({action:'enqueue',publicationId,runAt}))),/PUBLICATION_QUEUE_UNAVAILABLE/);assert.ok(f.state.adds.length>0&&f.state.adds.length<4);assert.ok(!f.state.operations.some(([,id])=>id==='d'));assert.equal(f.state.connections[0].disconnects,1);await f.drained();},
  'healthy idempotency, active lock race, and blocked removal remain safe':async()=>{const f=await fixture(),runAt=f.when();assert.equal(await f.queue.ensurePublicationJob('same',runAt),true);assert.equal(await f.queue.ensurePublicationJob('same',runAt),false);assert.equal(f.state.adds.length,1);f.state.mode='locked-remove';assert.equal(await f.queue.ensurePublicationJob('same',new Date(runAt.getTime()+60000)),false);assert.equal(f.state.adds.length,1);assert.ok(f.state.jobs.has('same'));f.state.mode='healthy';f.state.blocked=true;assert.equal(await f.queue.ensurePublicationJob('blocked',runAt),false);assert.equal(f.state.adds.length,1);await f.queue.removePublicationJob('same');assert.equal(f.state.jobs.size,0);await f.queue.closePublicationQueue();await f.drained();},
  'account deletion retains durable task unless inactive job absence is proved':async()=>{const f=await fixture();await f.queue.ensurePublicationJob('deletion-job',f.when());f.state.deletionTasks=[{id:'fixture-task',storageKeys:[],publicationIds:['deletion-job']}];f.state.jobs.get('deletion-job').state='active';assert.equal(await f.cleanup(),0);assert.equal(f.state.deletionCompletions,0);assert.ok(f.state.jobs.has('deletion-job'));assert.ok(!f.state.operations.some(([op])=>op==='remove'));f.state.jobs.get('deletion-job').state='delayed';f.state.mode='ghost-remove';assert.equal(await f.cleanup(),0);assert.equal(f.state.deletionCompletions,0);assert.ok(f.state.jobs.has('deletion-job'));f.state.mode='hang-remove';const p=track(f.cleanup());await turn();f.time.advance(5000);await turn();assert.equal(p.done,true);assert.equal(p.value,0);assert.equal(f.state.deletionTasks.length,1);assert.equal(f.state.deletionCompletions,0);assert.equal(f.state.adds.length,1);await f.drained();f.state.mode='healthy';assert.equal(await f.cleanup(),1);assert.equal(f.state.jobs.size,0);assert.equal(f.state.deletionTasks.length,0);assert.equal(f.state.deletionCompletions,1);assert.equal(f.state.adds.length,1);await f.queue.closePublicationQueue();await f.drained();},
  'uncertain replacement removal stops without a second state read or enqueue':async()=>{const f=await fixture();const runAt=f.when();await f.queue.ensurePublicationJob('replace',runAt);f.state.operations=[];f.state.mode='hang-remove';const p=track(f.queue.ensurePublicationJob('replace',new Date(runAt.getTime()+60000)));await turn();assert.deepEqual(f.state.operations.map(([op])=>op),['get','state','remove']);f.time.advance(5000);await turn();assert.equal(p.done,true);assert.ok(p.error);assert.deepEqual(f.state.operations.map(([op])=>op),['get','state','remove']);assert.equal(f.state.adds.length,1);assert.equal(f.state.jobs.size,1);await f.drained();},
  'cancel mirror with uncertain removal never adds or resumes old producer':async()=>{const f=await fixture();const runAt=f.when();await f.queue.ensurePublicationJob('cancel',runAt);f.state.blocked=true;f.state.mode='hang-remove';const p=track(f.queue.removePublicationJob('cancel'));await turn();assert.equal(f.state.connections[0].pending.size,1);f.time.advance(5000);await turn();assert.equal(p.done,true);assert.ok(p.error);assert.equal(f.state.adds.length,1);await f.drained();f.state.mode='healthy';await f.queue.removePublicationJob('cancel');assert.equal(f.state.jobs.size,0);assert.equal(f.state.adds.length,1);await f.queue.closePublicationQueue();await f.drained();},
};
const name=process.argv[2];assert.ok(Object.hasOwn(cases,name),'Unknown fixture');await cases[name]();console.log('PASS '+name);

// Offline test of the actual locked ioredis and BullMQ constructors. Prevent
// every socket/DNS entry point before importing the packages; use no real URL.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
let transportCalls=0;
const noTransport=()=>{transportCalls++;throw new Error('OFFLINE_FIXTURE_NO_TRANSPORT');};
net.connect=noTransport;net.createConnection=noTransport;net.Socket.prototype.connect=noTransport;
tls.connect=noTransport;dns.lookup=noTransport;dns.resolve=noTransport;
const require=createRequire(import.meta.url);
const installed=process.argv[2];
const lib=name=>require(installed?join(installed,name):name);
const Redis=lib('ioredis'),{Job}=lib('bullmq');
assert.equal(installed?require(join(installed,'ioredis','package.json')).version:require('ioredis/package.json').version,'5.11.1');
assert.equal(installed?require(join(installed,'bullmq','package.json')).version:require('bullmq/package.json').version,'5.81.5');
const expected={lazyConnect:true,maxRetriesPerRequest:0,enableOfflineQueue:false,autoResendUnfulfilledCommands:false,autoResubscribe:false,connectTimeout:1000,commandTimeout:1000,disconnectTimeout:100,maxLoadingRetryTime:100,enableReadyCheck:true,enableAutoPipelining:false,reconnectOnError:null};
const query=new URLSearchParams(Object.entries({lazyConnect:'false',maxRetriesPerRequest:'-1',enableOfflineQueue:'true',retryStrategy:'unbounded',autoResendUnfulfilledCommands:'true',autoResubscribe:'true',connectTimeout:'999999',commandTimeout:'999999',disconnectTimeout:'999999',maxLoadingRetryTime:'999999',enableReadyCheck:'false',enableAutoPipelining:'true',reconnectOnError:'unsafe'}));
const syntheticURL=`rediss://fixture-user:fixture-password@fixture.invalid:6380/15?${query}`;
const ctx=vm.createContext({Date,process:{env:{}},console:{error(){},warn(){},info(){}}});
async function load(path,deps){const m=new vm.SourceTextModule(stripTypeScriptTypes(await readFile(new URL(`../../${path}`,import.meta.url),'utf8'),{mode:'strip'}),{context:ctx,identifier:path,importModuleDynamically:noTransport});await m.link(spec=>{assert.ok(Object.hasOwn(deps,spec));const v=deps[spec];if(v instanceof vm.Module)return v;return new vm.SyntheticModule(Object.keys(v),function(){for(const [k,val] of Object.entries(v))this.setExport(k,val);},{context:ctx,identifier:spec});});await m.evaluate();return m;}
const mode=process.argv[3]??'both';
if(mode==='options'||mode==='both'){
 const redis=await load('lib/server/scheduler/redis.ts',{'ioredis':{default:Redis},'../env.ts':{getRedisEnv:()=>({REDIS_URL:syntheticURL})}});
 const r=redis.namespace.createPublicationProducerConnection();
 try {
  assert.equal(r.status,'wait');for(const [key,value] of Object.entries(expected))assert.equal(r.options[key],value,key);
  assert.equal(typeof r.options.retryStrategy,'function');assert.equal(r.options.retryStrategy(1),null);
  assert.equal(r.options.host,'fixture.invalid');assert.equal(r.options.port,6380);assert.equal(r.options.db,15);assert.equal(r.options.username,'fixture-user');assert.equal(r.options.password,'fixture-password');assert.ok(r.options.tls);
  assert.equal(transportCalls,0);console.log('PASS actual lazy ioredis URL conflict hardness, destination/TLS retained');
 } finally {r.disconnect(false);}
 await new Promise(resolve=>setImmediate(resolve));assert.equal(transportCalls,0);
}
if(mode==='timestamp'||mode==='both'){
 const queue=await load('lib/server/scheduler/queue.ts',{'../publication-interlock.ts':{publicationBlocked:()=>false},'bullmq':{Queue:class {constructor(){noTransport();}}},'./redis.ts':{createPublicationProducerConnection:noTransport}});
 const now=Date.parse('2026-12-24T11:00:00Z'),runAt=new Date(now+60000),opts=queue.namespace.buildPublicationJobOptions('fixture-stable-id',runAt,now);
 const previous=Date.now;let job;try{Date.now=()=>now+5;job=new Job({toKey:id=>'fixture:'+id,qualifiedName:'fixture:queue',scripts:{}},'publish',{publicationId:'fixture-stable-id'},opts,opts.jobId);}finally{Date.now=previous;}
 assert.equal(job.id,'fixture-stable-id');assert.equal(job.timestamp+Number(job.opts.delay),runAt.getTime());assert.equal(job.timestamp,now);
 assert.equal(queue.namespace.buildPublicationJobOptions('overdue',new Date(now-1),now).delay,0);assert.equal(transportCalls,0);console.log('PASS actual BullMQ Job timestamp exact stable future deadline; overdue delay stays zero');
}

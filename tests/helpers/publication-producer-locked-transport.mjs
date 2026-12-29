// Actual locked ioredis/BullMQ over a fresh, memory-only RESP peer.
// No Redis daemon, DB, worker, provider, inherited credentials or external
// destination. The peer deliberately models only the pinned wire commands;
// it does not execute Lua or prove Redis server semantics.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import vm from 'node:vm';

const scenario=process.argv[2];
assert.ok(['loading','command-timeout','connection-loss','lost-add-ack','confirmed-removal','shared-deadline'].includes(scenario));
const prefix='bull:planly-publications:';
const jobId='fixture-e199';
const bulk=v=>{const b=Buffer.from(String(v));return Buffer.concat([Buffer.from('$'+b.length+'\r\n'),b,Buffer.from('\r\n')]);};
const array=values=>Buffer.concat([Buffer.from('*'+values.length+'\r\n'),...values.map(bulk)]);
const info=(loading=false)=>bulk('redis_version:7.2.0\r\nmaxmemory_policy:noeviction\r\nloading:'+(loading?'1':'0')+'\r\nloading_eta_seconds:120\r\n');
const maxFrame=1024*1024;

// Parse only RESP2 arrays of bulk strings; script args remain binary.
function parseFrame(data){
  const readLine=offset=>{const end=data.indexOf('\r\n',offset);return end<0?null:[data.toString('ascii',offset,end),end+2];};
  const first=readLine(0);if(!first)return null;
  assert.match(first[0],/^\*[1-9]\d*$/);
  const count=Number(first[0].slice(1));assert.ok(count<=64);
  let p=first[1];const args=[];
  for(let i=0;i<count;i++){
    const header=readLine(p);if(!header)return null;
    assert.match(header[0],/^\$\d+$/);
    const n=Number(header[0].slice(1));assert.ok(n<=maxFrame);
    p=header[1];if(data.length<p+n+2)return null;
    assert.equal(data.toString('ascii',p+n,p+n+2),'\r\n');
    args.push(data.subarray(p,p+n));p+=n+2;
  }
  return {args,bytes:p};
}

const sockets=new Set(),records=[],stored=new Map(),loadedScripts=new Set();
let peerFailure,connectionCount=0,mode=scenario==='loading'?'loading':scenario==='command-timeout'?'hold-get':scenario==='connection-loss'?'drop-get':'healthy';
const holds=[];
let scriptsByHash,unpack;
const server=net.createServer(socket=>{
  const generation=++connectionCount;
  sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));
  let buffered=Buffer.alloc(0);
  socket.on('data',chunk=>{
    try {
      buffered=Buffer.concat([buffered,chunk]);assert.ok(buffered.length<=maxFrame);
      while(buffered.length){
        const msg=parseFrame(buffered);if(!msg)break;
        buffered=buffered.subarray(msg.bytes);
        handle(socket,generation,msg.args);
      }
    } catch(error){peerFailure=error;socket.destroy();}
  });
});
function handle(socket,generation,args){
  const text=i=>args[i]?.toString('utf8');
  const op=text(0).toLowerCase();
  const reply=payload=>socket.write(payload);
  const record=(name,id)=>records.push({generation,op:name,id});
  if(op==='client'){
    assert.equal(text(1).toLowerCase(),'setinfo');record('client');reply('+OK\r\n');return;
  }
  if(op==='info'){
    record('info');reply(info(mode==='loading'));return;
  }
  if(op==='hset'){
    assert.equal(text(1),prefix+'meta');record('meta');reply(':2\r\n');return;
  }
  if(op==='hgetall'){
    const id=text(1);assert.equal(id,prefix+jobId);record('get',jobId);
    if(mode==='hold-get'||mode==='drop-get'){holds.push({generation,op:'get'});if(mode==='drop-get')socket.destroy();return;}
    const job=stored.get(jobId);reply(array(job?Object.entries(job.fields).flat():[]));return;
  }
  if(op==='eval'||op==='evalsha'){
    const hash=op==='eval'?createHash('sha1').update(args[1]).digest('hex'):text(1);
    const script=scriptsByHash.get(hash);assert.ok(script,'unmodeled pinned BullMQ command');
    assert.equal(Number(text(2)),script.keys);
    if(op==='eval')loadedScripts.add(hash);
    else if(!loadedScripts.has(hash)){record('noscript');reply('-NOSCRIPT No matching script. Please use EVAL.\r\n');return;}
    const argv=3+script.keys;
    for(let i=3;i<argv;i++)assert.ok(text(i).startsWith(prefix));
    if(script.name==='addDelayedJob'){
      const packed=unpack(args[argv]),data=JSON.parse(text(argv+1)),opts=unpack(args[argv+2]);
      assert.equal(packed[0],prefix);assert.equal(packed[1],jobId);assert.equal(packed[2],'publish');
      assert.deepEqual(data,{publicationId:jobId});assert.equal(opts.jobId,jobId);
      assert.ok(Number.isSafeInteger(packed[3])&&Number.isSafeInteger(opts.delay)&&opts.delay>0);
      assert.equal(opts.timestamp,packed[3]);record('add',jobId);
      // Model a commit with the exact bytes the actual driver sent. An unexpected
      // second add is counted independently; the test cannot pass via Map dedup.
      if(!stored.has(jobId))stored.set(jobId,{state:'delayed',fields:{name:'publish',data:text(argv+1),opts:JSON.stringify(opts),timestamp:String(packed[3]),delay:String(opts.delay),priority:'0'}});
      if(mode==='lose-add'){holds.push({generation,op:'add'});return;}
      reply(bulk(jobId));return;
    }
    if(script.name==='getStateV2'||script.name==='getState'){
      assert.equal(text(argv),jobId);record('state',jobId);reply(bulk(stored.get(jobId)?.state??'unknown'));return;
    }
    if(script.name==='removeJob'){
      assert.equal(text(argv),jobId);record('remove',jobId);
      if(mode==='hold-remove'){holds.push({generation,op:'remove'});return;}
      if(mode!=='ghost-remove')stored.delete(jobId);
      reply(':1\r\n');return;
    }
  }
  assert.fail('Unexpected wire operation: '+op);
}
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen({host:'127.0.0.1',port:0,exclusive:true},resolve);});
const ownPort=server.address().port;

// Before requiring the clients, fail closed for every connect not addressed to
// this exact ephemeral listener. Numeric IPv4 avoids any DNS requirement.
const endpoint=args=>{
  let options=args[0];while(Array.isArray(options))options=options[0];
  assert.ok(options&&typeof options==='object'&&!options.path);
  assert.equal(options.host,'127.0.0.1');assert.equal(Number(options.port),ownPort);
};
const originalConnect=net.Socket.prototype.connect,originalCreate=net.createConnection,originalNetConnect=net.connect;
let outboundAttempts=0,forbiddenAttempts=0;
function checkEndpoint(args){try{endpoint(args);}catch{forbiddenAttempts++;throw new Error('FIXTURE_TRANSPORT_DENIED');}}
net.Socket.prototype.connect=function(...args){checkEndpoint(args);outboundAttempts++;return originalConnect.apply(this,args);};
net.createConnection=function(...args){checkEndpoint(args);return originalCreate.apply(this,args);};
net.connect=function(...args){checkEndpoint(args);return originalNetConnect.apply(this,args);};
const noTransport=()=>{forbiddenAttempts++;throw new Error('FIXTURE_TRANSPORT_DENIED');};
tls.connect=noTransport;dns.lookup=noTransport;dns.resolve=noTransport;
dns.promises.lookup=noTransport;dns.promises.resolve=noTransport;

const rawClients=[];
let api;
try {
  const require=createRequire(import.meta.url);
  assert.equal(require('ioredis/package.json').version,'5.11.1');
  assert.equal(require('bullmq/package.json').version,'5.81.5');
  const Redis=require('ioredis'),{Queue}=require('bullmq');
  const fromBullMQ=createRequire(require.resolve('bullmq'));
  unpack=fromBullMQ('msgpackr').unpack;
  const scripts=require('bullmq/dist/cjs/scripts/index.js');
  const selected=['addDelayedJob','getState','getStateV2','removeJob'];
  scriptsByHash=new Map(selected.map(name=>{
    assert.equal(scripts[name].name,name);
    return [createHash('sha1').update(scripts[name].content).digest('hex'),scripts[name]];
  }));

  const ctx=vm.createContext({Error,Date,performance,setTimeout,clearTimeout,process:{env:{}},console:{error(){},warn(){},info(){}}});
  async function load(path,deps){
    const src=await readFile(new URL('../../'+path,import.meta.url),'utf8');
    const m=new vm.SourceTextModule(stripTypeScriptTypes(src,{mode:'strip'}),{context:ctx,identifier:path,importModuleDynamically:noTransport});
    await m.link(spec=>{
      assert.ok(Object.hasOwn(deps,spec),'unmodeled source import');
      const v=deps[spec];if(v instanceof vm.Module)return v;
      return new vm.SyntheticModule(Object.keys(v),function(){for(const [k,val] of Object.entries(v))this.setExport(k,val);},{context:ctx,identifier:spec});
    });
    await m.evaluate();return m;
  }
  const redis=await load('lib/server/scheduler/redis.ts',{'ioredis':{default:Redis},'../env.ts':{getRedisEnv:()=>({REDIS_URL:'redis://127.0.0.1:'+ownPort+'/0'})}});
  // The actual source creates real Redis objects; this wrapper only records
  // identities so assertions can verify their terminal state after rejection.
  const sourceQueue=await load('lib/server/scheduler/queue.ts',{'../publication-interlock.ts':{publicationBlocked:()=>false},'bullmq':{Queue},'./redis.ts':{createPublicationProducerConnection:()=>{const r=redis.namespace.createPublicationProducerConnection();rawClients.push(r);return r;}}});
  api=sourceQueue.namespace;
  const runAt=new Date(Date.now()+60_000);
  const count=op=>records.filter(r=>r.op===op).length;
  async function retired(wrapper,client){
    assert.equal(client.status,'end','raw socket owner not retired');
    assert.equal(wrapper.closed,true,'BullMQ wrapper close not complete');
    assert.equal(client.offlineQueue.length,0);assert.equal(client.commandQueue.length,0);
    const until=performance.now()+800;
    while(sockets.size&&performance.now()<until)await sleep(10);
    assert.equal(sockets.size,0,'peer still has live sockets');
    assert.ifError(peerFailure);
  }
  async function rejectsWithin(p,started,bound){
    await assert.rejects(p,error=>error?.message==='PUBLICATION_QUEUE_UNAVAILABLE');
    const elapsed=performance.now()-started;assert.ok(elapsed<bound,'failed mirror exceeded '+bound+'ms');
    return Math.round(elapsed);
  }
  async function quietAfterRetirement(){
    const n=records.length,c=connectionCount;
    // Longer than the pinned command timeout and loading-poll interval. A
    // reconnect/resend would appear on the peer, even if a Map deduplicated it.
    await sleep(1200);
    assert.equal(records.length,n,'late command after retirement');
    assert.equal(connectionCount,c,'background reconnect after retirement');
    assert.equal(forbiddenAttempts,0);assert.ifError(peerFailure);
  }
  async function recover(expectAdd){
    mode='healthy';
    const oldWireCount=records.filter(r=>r.generation===1).length;
    assert.equal(await api.ensurePublicationJob(jobId,runAt),expectAdd);
    assert.equal(rawClients.length,2,'recovery must use a different producer');
    assert.equal(records.filter(r=>r.generation===1).length,oldWireCount);
    const wrapper=api.getPublicationQueue();assert.equal(rawClients[1].status,'ready');
    assert.equal(await api.ensurePublicationJob(jobId,runAt),false);
    assert.equal(count('add'),1,'stable ID must not re-add a committed future job');
    const job=stored.get(jobId);assert.equal(Number(job.fields.timestamp)+Number(job.fields.delay),runAt.getTime());
    await api.closePublicationQueue();await retired(wrapper,rawClients[1]);
  }

  if(['loading','command-timeout','connection-loss','shared-deadline'].includes(scenario)){
    const shared=scenario==='shared-deadline';
    // Establish a healthy connection first for the short budget case, then
    // hold two real in-flight commands on that same generation. Both must end
    // on retirement, before the independent one-second command timeout.
    if(shared){await api.getPublicationQueue().waitUntilReady();mode='hold-get';}
    const started=performance.now();
    const p=api.ensurePublicationJob(jobId,runAt,shared?started+400:undefined);
    const wrapper=api.getPublicationQueue(),client=rawClients[0];
    let elapsed;
    if(shared){
      const other=api.ensurePublicationJob(jobId,runAt);
      [elapsed]=await Promise.all([rejectsWithin(p,started,950),rejectsWithin(other,started,950)]);
    }else elapsed=await rejectsWithin(p,started,4500);
    await retired(wrapper,client);assert.equal(count('add'),0);
    if(scenario==='loading'){assert.ok(count('info')>0);assert.equal(count('get'),0);}
    if(scenario!=='loading')assert.equal(holds.filter(h=>h.op==='get').length,shared?2:1);
    await quietAfterRetirement();await recover(true);
    console.log('PASS '+scenario+' failed mirror '+elapsed+'ms, drained exact generation, separate recovery');
  } else if(scenario==='lost-add-ack'){
    mode='lose-add';
    const started=performance.now(),p=api.ensurePublicationJob(jobId,runAt);
    const wrapper=api.getPublicationQueue(),client=rawClients[0];
    const elapsed=await rejectsWithin(p,started,4500);await retired(wrapper,client);
    assert.equal(holds.filter(h=>h.op==='add').length,1);assert.equal(stored.size,1);assert.equal(count('add'),1);
    await quietAfterRetirement();await recover(false);
    console.log('PASS lost-add-ack '+elapsed+'ms, actual packed ID/deadline preserved, no retransmission');
  } else {
    await api.ensurePublicationJob(jobId,runAt);
    const first=api.getPublicationQueue(),client=rawClients[0];
    stored.get(jobId).state='active';
    await assert.rejects(api.removePublicationJobConfirmed(jobId),/PUBLICATION_QUEUE_UNAVAILABLE/);
    await retired(first,client);assert.equal(count('remove'),0);assert.equal(stored.size,1);
    stored.get(jobId).state='delayed';mode='hold-remove';
    const started=performance.now(),p=api.removePublicationJobConfirmed(jobId);
    const second=api.getPublicationQueue();
    const elapsed=await rejectsWithin(p,started,4500);await retired(second,rawClients[1]);
    assert.equal(holds.filter(h=>h.op==='remove').length,1);assert.equal(stored.size,1);
    await quietAfterRetirement();
    mode='ghost-remove';
    const ghost=api.removePublicationJobConfirmed(jobId),third=api.getPublicationQueue();
    await assert.rejects(ghost,/PUBLICATION_QUEUE_UNAVAILABLE/);await retired(third,rawClients[2]);assert.equal(stored.size,1);
    mode='healthy';
    const confirmed=api.removePublicationJobConfirmed(jobId),fourth=api.getPublicationQueue();
    await confirmed;assert.equal(stored.size,0);assert.equal(count('remove'),3);assert.equal(count('add'),1);
    assert.equal(records.at(-1).op,'get','absence must be read back');
    await api.closePublicationQueue();await retired(fourth,rawClients[3]);
    console.log('PASS confirmed-removal '+elapsed+'ms, active refusal, timeout/ghost fail closed, actual readback');
  }
  assert.equal(forbiddenAttempts,0);assert.equal(outboundAttempts,connectionCount);
  assert.ok(rawClients.every(r=>r.status==='end'));assert.ifError(peerFailure);
} finally {
  // Child-process watchdog also stops any unexpected unfinished close. Never
  // close a different listener, terminate a service or restore real transport.
  if(api)await api.closePublicationQueue();
  for(const socket of sockets)socket.destroy();
  await new Promise(resolve=>server.close(resolve));
}

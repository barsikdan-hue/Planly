import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';

const path=new URL('../lib/client/shared-feed-recovery.ts',import.meta.url);
const owner='user-a', other='user-b';
const input={operationId:'00000000-0000-4000-8000-000000000001',shareId:'00000000-0000-4000-8000-000000000002',sourceRevision:'2026-10-19T10:00:00.000Z',expectedActorId:owner,decision:'LIKE' as const,approval:{providers:['telegram' as const],scheduledAt:'2030-10-20T10:00:00.000Z',inputMethod:'button' as const}};
const receipt={operationId:input.operationId,shareId:input.shareId,sourceRevision:input.sourceRevision,decision:'LIKE',personalItemId:'private-a',postId:'post-a',scheduledAt:input.approval.scheduledAt};
class Storage {values=new Map<string,string>();get length(){return this.values.size;}key(i:number){return [...this.values.keys()][i]??null;}getItem(k:string){return this.values.get(k)??null;}setItem(k:string,v:string){this.values.set(k,v);}removeItem(k:string){this.values.delete(k);}}
async function api(){assert.ok(existsSync(path),'shared-feed durable recovery implementation exists');return import(path.href);}

test('lost reply preserves exact intent; reload replays same key and confirms one receipt',async()=>{
 const m=await api(),s=new Storage();const sent:string[]=[];
 await assert.rejects(m.submitSharedDecision(s,owner,input,()=>true,async(body:unknown)=>{sent.push(JSON.stringify(body));assert.equal(m.readSharedJournal(s,owner).pending.length,1);throw Error('lost reply');}));
 const pending=m.readSharedJournal(s,owner).pending[0];assert.deepEqual(pending.input,input);assert.equal(m.readSharedJournal(s,other).pending.length,0);
 const result=await m.retrySharedDecision(s,owner,input.operationId,()=>true,async(body:unknown)=>{sent.push(JSON.stringify(body));return new Response(JSON.stringify({receipt,replayed:true}));});
 assert.equal(result.status,'confirmed');assert.deepEqual(sent,[JSON.stringify(input),JSON.stringify(input)]);assert.equal(m.readSharedJournal(s,owner).pending.length,0);assert.equal(m.readSharedJournal(s,owner).history.length,1);
});
test('pending blocks fresh choice; corrupt journal and unwritable storage fail before network',async()=>{
 const m=await api(),s=new Storage();let calls=0;const send=async()=>{calls++;throw Error('network');};
 await assert.rejects(m.submitSharedDecision(s,owner,input,()=>true,send));
 await assert.rejects(m.submitSharedDecision(s,owner,{...input,operationId:'00000000-0000-4000-8000-000000000003'},()=>true,send));assert.equal(calls,1);
 const broken=new Storage();broken.setItem([...s.values.keys()][0],'{broken');assert.throws(()=>m.readSharedJournal(broken,owner));
 const denied=new Storage();denied.setItem=()=>{throw Error('quota');};await assert.rejects(m.submitSharedDecision(denied,owner,input,()=>true,send));assert.equal(calls,1);
});
test('owner switch after request keeps pending and does not announce success',async()=>{
 const m=await api(),s=new Storage();let current=true;
 const result=await m.submitSharedDecision(s,owner,input,()=>current,async()=>{current=false;return new Response(JSON.stringify({receipt,replayed:false}));});
 assert.equal(result.status,'stale');assert.equal(m.readSharedJournal(s,owner).pending.length,1);assert.equal(m.readSharedJournal(s,other).pending.length,0);
});
test('terminal receipt remains history; unrelated future operation may proceed',async()=>{
 const m=await api(),s=new Storage();const result=await m.submitSharedDecision(s,owner,input,()=>true,async()=>new Response(JSON.stringify({code:'DECISION_RESULT_DELETED'}),{status:410}));
 assert.equal(result.status,'terminal');assert.equal(m.readSharedJournal(s,owner).history[0].state,'terminal');
 const dislike={...input,operationId:'00000000-0000-4000-8000-000000000003',shareId:'00000000-0000-4000-8000-000000000004',decision:'DISLIKE' as const};delete (dislike as {approval?:unknown}).approval;
 const saved=await m.submitSharedDecision(s,owner,dislike,()=>true,async()=>new Response(JSON.stringify({receipt:{operationId:dislike.operationId,shareId:dislike.shareId,sourceRevision:dislike.sourceRevision,decision:dislike.decision,personalItemId:null,postId:null,scheduledAt:null},replayed:false})));
 assert.equal(saved.status,'confirmed');assert.equal(m.readSharedJournal(s,owner).history.length,2);
});
test('malformed or mismatching success cannot clear pending; definite stale rejection is retained',async()=>{
 const m=await api(),s=new Storage();await assert.rejects(m.submitSharedDecision(s,owner,input,()=>true,async()=>new Response(JSON.stringify({receipt:{...receipt,shareId:'00000000-0000-4000-8000-000000000005'},replayed:false}))));
 assert.equal(m.readSharedJournal(s,owner).pending.length,1);
 await assert.rejects(m.retrySharedDecision(s,owner,input.operationId,()=>true,async()=>new Response(JSON.stringify({code:'SHARED_FEED_SOURCE_STALE'}),{status:409})));
 assert.equal(m.readSharedJournal(s,owner).pending.length,0);assert.equal(m.readSharedJournal(s,owner).history[0].state,'refused');
});
test('access loss and unknown conflict keep exact intent recoverable',async()=>{
 const m=await api(),s=new Storage();
 await assert.rejects(m.submitSharedDecision(s,owner,input,()=>true,async()=>new Response('{}',{status:403})));
 assert.equal(m.readSharedJournal(s,owner).pending.length,1);
 await assert.rejects(m.retrySharedDecision(s,owner,input.operationId,()=>true,async()=>new Response(JSON.stringify({code:'UNEXPECTED_CONFLICT'}),{status:409})));
 assert.equal(m.readSharedJournal(s,owner).pending.length,1);
});
test('displayed actor mismatch cannot dispatch or discard an uncertain original intent',async()=>{
 const m=await api(),s=new Storage();let calls=0;
 await assert.rejects(m.submitSharedDecision(s,owner,{...input,expectedActorId:other},()=>true,async()=>{calls++;return new Response();}));
 assert.equal(calls,0);assert.equal(s.length,0);
 await assert.rejects(m.submitSharedDecision(s,owner,input,()=>true,async()=>new Response(JSON.stringify({code:'SHARED_FEED_ACTOR_CHANGED'}),{status:409})));
 assert.deepEqual(m.readSharedJournal(s,owner).pending[0].input,input);assert.equal(m.readSharedJournal(s,other).pending.length,0);
});

test('blocked accept fresh refusal releases only the exact pending key and explains no publication',async()=>{
 const m=await api(),s=new Storage();const sent:string[]=[];
 const denied=(body:unknown)=>{sent.push(JSON.stringify(body));return Promise.resolve(new Response(JSON.stringify({code:'PUBLICATION_DISABLED',commitApplied:false}),{status:503}));};
 await assert.rejects(m.submitSharedDecision(s,owner,input,()=>true,denied),e=>{const x=e as Error&{status:number;code:string;definitive:boolean};assert.equal(x.status,503);assert.equal(x.code,'PUBLICATION_DISABLED');assert.equal(x.definitive,true);assert.match(x.message,/Пост не создан/);return true;});
 const journal=m.readSharedJournal(s,owner);assert.equal(journal.pending.length,0);assert.equal(journal.history[0].state,'refused');assert.deepEqual(journal.history[0].input,input);assert.equal(sent.length,1);
});
test('legacy blocked response remains recoverable until exact same-key definitive refusal, never generic 503',async()=>{
 const m=await api(),s=new Storage();const sent:string[]=[];
 await assert.rejects(m.submitSharedDecision(s,owner,input,()=>true,async (body:unknown)=>{sent.push(JSON.stringify(body));return new Response(JSON.stringify({code:'PUBLICATION_DISABLED'}),{status:503});}));
 assert.equal(m.readSharedJournal(s,owner).pending.length,1);
 for(const body of [{code:'PUBLICATION_DISABLED',commitApplied:true},{code:'PUBLICATION_DISABLED',commitApplied:'false'},{code:'OTHER_ERROR',commitApplied:false}]){
  await assert.rejects(m.retrySharedDecision(s,owner,input.operationId,()=>true,async (raw:unknown)=>{sent.push(JSON.stringify(raw));return new Response(JSON.stringify(body),{status:503});}));assert.equal(m.readSharedJournal(s,owner).pending.length,1);
 }
 await assert.rejects(m.retrySharedDecision(s,owner,input.operationId,()=>true,async (raw:unknown)=>{sent.push(JSON.stringify(raw));return new Response(JSON.stringify({code:'PUBLICATION_DISABLED',commitApplied:false}),{status:503});}));
 assert.equal(m.readSharedJournal(s,owner).pending.length,0);assert.equal(m.readSharedJournal(s,owner).history[0].state,'refused');assert.ok(sent.every(x=>x===JSON.stringify(input)));
});
test('VK known destination conflict and media refusal expose exact typed operator errors',async()=>{
 const m=await api();for(const [status,code,copy] of [[409,'VK_DESTINATION_CHANGED',/Сообщество VK изменилось/],[422,'VK_MEDIA_FORMAT',/VK поддерживает/]] as const){
  const s=new Storage();await assert.rejects(m.submitSharedDecision(s,owner,input,()=>true,async()=>new Response(JSON.stringify({code}),{status})),e=>{const x=e as Error&{status:number;code:string;definitive:boolean};assert.equal(x.status,status);assert.equal(x.code,code);assert.equal(x.definitive,true);assert.match(x.message,copy);return true;});
  assert.equal(m.readSharedJournal(s,owner).pending.length,0);assert.equal(m.readSharedJournal(s,owner).history[0].state,'refused');
 }
});

test('plan-only recovery requires exact planOnly receipt, ordinary success cannot acknowledge it',async()=>{
 const m=await api(),s=new Storage(),plan={...input,approval:{...input.approval,planOnly:true as const}};
 await assert.rejects(m.submitSharedDecision(s,owner,plan,()=>true,async()=>new Response(JSON.stringify({receipt,replayed:false}))));
 assert.equal(m.readSharedJournal(s,owner).pending.length,1);
 const result=await m.retrySharedDecision(s,owner,input.operationId,()=>true,async (raw:unknown)=>{assert.deepEqual(raw,plan);return new Response(JSON.stringify({receipt:{...receipt,planOnly:true},replayed:true}));});
 assert.equal(result.status,'confirmed');assert.equal(m.readSharedJournal(s,owner).pending.length,0);
});
test('specific plan-only capability refusal releases the exact pending operation',async()=>{
 const m=await api(),s=new Storage(),plan={...input,approval:{...input.approval,planOnly:true as const}};
 await assert.rejects(m.submitSharedDecision(s,owner,plan,()=>true,async()=>new Response(JSON.stringify({code:'SHARED_FEED_PLAN_ONLY_UNAVAILABLE'}),{status:409})),e=>{assert.match((e as Error).message,/Пост не создан/);return true;});
 assert.equal(m.readSharedJournal(s,owner).pending.length,0);assert.equal(m.readSharedJournal(s,owner).history[0].state,'refused');
});

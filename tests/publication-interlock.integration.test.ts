import './helpers/require-disposable-fixture.ts';
import test, { after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getDb, closeDb } from '../db/index.ts';
import { publications, posts } from '../db/schema.ts';
import { POST as post, GET as listing } from '../app/api/posts/route.ts';
import { PATCH as patch } from '../app/api/posts/[id]/route.ts';
import { GET as adminGet, PATCH as adminPatch } from '../app/api/admin/users/[id]/posts/route.ts';
import { POST as tick } from '../app/api/scheduler/tick/route.ts';
import { createPost } from '../lib/server/posts.ts';
import { processPublication } from '../lib/server/scheduler/processor.ts';
import { reconcileScheduledJobs } from '../lib/server/scheduler/reconcile.ts';
import { startPublicationWorker, processPublicationJob } from '../lib/server/scheduler/worker.ts';
import { prepareTemporaryPublicationRetry } from '../lib/server/scheduler/retry.ts';
import { closeRedisConnection } from '../lib/server/scheduler/redis.ts';
import { closePublicationQueue } from '../lib/server/scheduler/queue.ts';
import { previewLibraryBatch, commitLibraryBatch } from '../lib/server/library-batch.ts';
import { owner, admin, token, seedBatchFixture, counts, input, options } from './helpers/library-batch-db.ts';

const path = '/api/posts';
const due = '2000-01-01T10:00:00Z', later = '2030-01-02T10:00:00Z';
const scheduled = (when:string) => ({baseText:'fixture',status:'READY' as const,targets:[{provider:'telegram' as const,scheduledAt:when,textOverride:null}],mediaIds:[]});
const draft = {baseText:'fixture',status:'DRAFT' as const,targets:[],mediaIds:[]};
function request(path:string, method:string, data?:unknown, actor=owner, extra:Record<string,string>={}) {
  return new Request('http://planly.test'+path,{method,headers:{'content-type':'application/json',cookie:'planly_session='+token(actor),...extra},body:data===undefined?undefined:JSON.stringify(data)});
}
async function denied(res:Response) {
  assert.equal(res.status,503); const body=await res.json(); assert.equal(body.code,'PUBLICATION_DISABLED'); return body;
}
const mode = process.env.LENTARO_PUBLICATION_MODE, secret = process.env.SCHEDULER_TICK_SECRET;
beforeEach(async()=>{delete process.env.LENTARO_PUBLICATION_MODE;await seedBatchFixture();});
afterEach(()=>{if(mode===undefined)delete process.env.LENTARO_PUBLICATION_MODE;else process.env.LENTARO_PUBLICATION_MODE=mode;
 if(secret===undefined)delete process.env.SCHEDULER_TICK_SECRET;else process.env.SCHEDULER_TICK_SECRET=secret;});
after(async()=>{await closePublicationQueue();await closeRedisConnection();await closeDb();});

test('accept rejects immediate/future POST and PATCH; drafts, list and authentication still work',async t=>{
  let io=0; t.mock.method(globalThis,'fetch',async()=>{io++;throw Error('unexpected network');});
  process.env.LENTARO_PUBLICATION_MODE='blocked';
  const saved=await post(request(path,'POST',draft)); assert.equal(saved.status,201);
  const {id}=await saved.json(), ctx={params:Promise.resolve({id})};
  const baseline=await counts();
  for(const time of [due,later]){
    assert.equal((await denied(await post(request(path,'POST',scheduled(time),owner,{'idempotency-key':randomUUID()})))).commitApplied,false);
    await denied(await patch(request(path+'/'+id,'PATCH',scheduled(time)),ctx));
    assert.deepEqual(await counts(),baseline);
    assert.equal((await getDb().select().from(posts))[0].status,'DRAFT');
  }
  assert.equal((await patch(request(path+'/'+id,'PATCH',{...draft,baseText:'edited'}),ctx)).status,200);
  assert.equal((await post(new Request('http://planly.test/api/posts',{method:'POST'}))).status,401);
  assert.equal((await listing(request(path,'GET'))).status,200); assert.equal(io,0);
});

test('existing rows: replay/reschedule refused, authenticated tick explicitly blocked, worker cannot claim, retry or enqueue',async t=>{
  let io=0; t.mock.method(globalThis,'fetch',async()=>{io++;throw Error('unexpected network');});
  const key=randomUUID();
  const saved=await createPost(owner,scheduled(due),{creationKey:key,mirrorQueue:async()=>{}});
  const before=await getDb().select().from(publications); assert.equal(before.length,1);
  process.env.LENTARO_PUBLICATION_MODE='typo';
  assert.notEqual((await denied(await post(request(path,'POST',scheduled(due),owner,{'idempotency-key':key})))).commitApplied,false);
  await denied(await patch(request(path+'/'+saved.id,'PATCH',scheduled(due)),{params:Promise.resolve({id:saved.id})}));
  const adminPath='/api/admin/users/'+owner+'/posts',adminContext={params:Promise.resolve({id:owner})};
  const adminSnapshot=await adminGet(request(adminPath,'GET',undefined,admin),adminContext);assert.equal(adminSnapshot.status,200);
  const rescheduleRevision=(await adminSnapshot.json()).posts.find((post:{id:string})=>post.id===saved.id)?.targets[0]?.rescheduleRevision;
  assert.match(rescheduleRevision,/^[a-f0-9]{64}$/);
  await denied(await adminPatch(request(adminPath,'PATCH',{postId:saved.id,provider:'telegram',scheduledAt:later,rescheduleRevision},admin),adminContext));
  process.env.SCHEDULER_TICK_SECRET='fixture-for-test';
  assert.equal((await tick(new Request('http://planly.test/api/scheduler/tick',{method:'POST'}))).status,401);
  const res=await tick(new Request('http://planly.test/api/scheduler/tick',{method:'POST',headers:{authorization:'Bearer fixture-for-test'}}));
  const result=await res.json();assert.equal(result.blocked,true);assert.equal(result.published,0);assert.equal(result.scanned,0);
  const row=before[0]; const spy=()=>{io++;throw Error('unexpected resolver');};
  assert.deepEqual(await processPublication(row.id,spy),{status:row.status,skipped:true});
  await assert.rejects(processPublicationJob({data:{publicationId:row.id}} as Parameters<typeof processPublicationJob>[0],spy),{code:'PUBLICATION_DISABLED'});
  await assert.rejects(startPublicationWorker(spy,{reconcileIntervalMs:0}),{code:'PUBLICATION_DISABLED'});
  assert.deepEqual(await reconcileScheduledJobs(new Date(),{ensurePublicationJob:async()=>{io++;return true;},removePublicationJob:async()=>{io++;}}),{scanned:0,enqueued:0});
  assert.deepEqual(await prepareTemporaryPublicationRetry(row.id,3,[100]),{scheduled:false});
  assert.deepEqual(await getDb().select().from(publications),before);assert.equal(io,0);
  const cancel=await patch(request(path+'/'+saved.id,'PATCH',draft),{params:Promise.resolve({id:saved.id})});
  assert.equal(cancel.status,200);assert.equal((await getDb().select().from(publications))[0].status,'CANCELLED');
});

test('batch preview remains readable; blocked consent creates no Post, publication or receipt',async()=>{
  process.env.LENTARO_PUBLICATION_MODE='blocked';
  const preview=await previewLibraryBatch(token(),input,options);assert.equal(preview.complete,true);
  const baseline=await counts();
  const {intent,snapshotFingerprint,previewProof}=preview.descriptor;
  await assert.rejects(commitLibraryBatch(token(),{operationId:randomUUID(),intent,snapshotFingerprint,previewProof},options),{code:'PUBLICATION_DISABLED'});
  assert.deepEqual(await counts(),baseline);
});

for (const mode of [undefined,'live']) test(`default/explicit live dispatch remains functional using only injected transport (${mode})`,async()=>{
  if(mode)process.env.LENTARO_PUBLICATION_MODE=mode;
  await createPost(owner,scheduled(due),{mirrorQueue:async()=>{}});
  const [row]=await getDb().select().from(publications); let sends=0;
  const result=await processPublication(row.id,p=>({provider:p,publish:async()=>{sends++;return {ok:true,remoteId:'fixture-id'};}}));
  assert.equal(result.status,'PUBLISHED');assert.equal(sends,1);
});

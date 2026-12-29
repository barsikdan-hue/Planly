// Real compiled Next/auth/storage/queue, disposable users only, no running worker.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {eq,and,inArray} from 'drizzle-orm';
import {startLibraryBatchRuntime} from './helpers/library-batch-http.mjs';
import {runCatalogImport} from '../scripts/import-catalog.mjs';
import {libraryItems,posts,postTargets,publications,sharedFeedDecisions} from '../db/schema.ts';

export async function runSharedFeedHttpSmoke(){
 const f=await startLibraryBatchRuntime(),{api,db,ids,a,b,admin}=f;
 const read=async(response,status)=>{assert.equal(response.status,status);assert.match(response.headers.get('cache-control')||'',/no-store/);return response.json();};
 const feed=async cookie=>(await read(await api('/api/shared-feed',cookie),200)).items;
 const post=async(cookie,id)=>(await read(await api('/api/posts',cookie),200)).find(row=>row.id===id);
 const decide=(cookie,input)=>api('/api/shared-feed/decisions',cookie,'POST',input);
 const decision=(item,kind='LIKE',time='2030-01-02T10:00:00.000Z',expectedActorId=ids[1])=>({expectedActorId,operationId:randomUUID(),shareId:item.id,sourceRevision:item.updatedAt,decision:kind,...(kind==='LIKE'?{approval:{providers:['telegram','max'],scheduledAt:time,inputMethod:'gesture'}}:{})});
 try{
  await read(await api('/api/shared-feed'),401);
  // Exercise the existing editorial loading path via actual HTTP, not direct DB inserts.
  const form=new FormData();form.set('file',new File([f.media[1].bytes],'editorial-fixture.png',{type:'image/png'}));
  const uploaded=await read(await fetch(f.backend+'/api/media',{method:'POST',headers:{cookie:admin},body:form}),201);
  const text='Synthetic editorial upload — exact first line\nFull second line retained.';
  const createKey=randomUUID(),body={title:'Editorial API fixture',text,mediaIds:[uploaded.id]};
  const source=await read(await api('/api/library-items',admin,'POST',body,{'idempotency-key':createKey}),201);
  assert.equal((await read(await api('/api/library-items',admin,'POST',body,{'idempotency-key':createKey}),201)).id,source.id);
  await read(await api('/api/admin/shared-library/'+source.id,admin,'POST',{shared:true}),200);
  const item=(await feed(a)).find(row=>row.title===body.title);assert.ok(item);assert.equal(item.text,text);assert.equal(item.media.length,1);
  assert.equal((await feed(b)).find(row=>row.id===item.id).text,text);
  await read(await api('/api/admin/shared-library/'+source.id,a,'POST',{shared:false}),403);
  const before=(await db.select().from(posts).where(eq(posts.userId,ids[1]))).length;
  const input=decision(item);
  const mismatch=await read(await decide(b,input),409);assert.equal(mismatch.code,'SHARED_FEED_ACTOR_CHANGED');
  assert.equal((await db.select().from(posts).where(eq(posts.userId,ids[2]))).length,0);
  const response=await read(await decide(a,input),201);
  assert.equal(response.replayed,false);assert.ok(response.receipt.postId&&response.receipt.personalItemId);
  const receipt=response.receipt;
  assert.equal((await db.select().from(posts).where(eq(posts.userId,ids[1]))).length,before+1);
  const duplicate=await Promise.all([decide(a,input),decide(a,input)]);
  for(const retry of duplicate)assert.deepEqual((await read(retry,201)).receipt,receipt);
  assert.equal((await db.select().from(posts).where(eq(posts.userId,ids[1]))).length,before+1);
  const lookup='/api/shared-feed/decisions/'+input.operationId;
  assert.deepEqual((await read(await api(lookup,a),200)).receipt,receipt);
  await read(await api(lookup,b),404);await read(await api(lookup,admin),404);
  assert.equal(await post(b,receipt.postId),undefined);assert.equal(await post(admin,receipt.postId),undefined);
  assert.ok(!(await feed(a)).some(row=>row.id===item.id));assert.ok((await feed(b)).some(row=>row.id===item.id));
  const reject=decision(item,'DISLIKE',undefined,ids[2]),postCount=(await db.select().from(posts).where(eq(posts.userId,ids[2]))).length;
  const rejected=await read(await decide(b,reject),201);assert.equal(rejected.receipt.postId,null);assert.ok(rejected.receipt.personalItemId);
  const [archived]=await db.select().from(libraryItems).where(eq(libraryItems.id,rejected.receipt.personalItemId));
  assert.equal(archived.userId,ids[2]);assert.equal(archived.status,'ARCHIVED');assert.equal(archived.bodyText,text);
  assert.deepEqual((await read(await decide(b,reject),201)).receipt,rejected.receipt);
  assert.equal((await db.select().from(posts).where(eq(posts.userId,ids[2]))).length,postCount);assert.ok(!(await feed(b)).some(row=>row.id===item.id));
  const releaseDir=await mkdtemp(join(tmpdir(),'lentaro-editorial-smoke-'));
  try{
   const session=admin.match(/(?:^|;\s*)planly_session=([^;]+)/)?.[1];
   assert.ok(session);
   const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
   await writeFile(join(releaseDir,'cover.png'),f.media[1].bytes);
   const titles=['January editorial release','February editorial release'];
   for(const [index,title] of titles.entries()){
    const period=`2030-0${index+1}`, manifestPath=join(releaseDir,`${period}.json`);
    const textPath=`${period}.txt`;
    await writeFile(join(releaseDir,textPath),title);
    const expiry=index===0?new Date(Date.now()+24*60*60*1000).toISOString():null;
    await writeFile(manifestPath,JSON.stringify({period,items:[{id:'L01',title,expiresAt:expiry,text:{path:textPath,sha256:sha256(title)},media:[{path:'cover.png',sha256:sha256(f.media[1].bytes)}]}]}));
    const writes=[];
    const options={manifestPath,journalPath:join(releaseDir,`${period}.journal.json`),apply:true,baseUrl:f.backend,session,fetchImpl:(url,init)=>{
     if(init.method==='POST')writes.push(url.pathname);
     return fetch(url,init);
    }};
    assert.equal((await runCatalogImport(options)).complete,1);
    assert.equal((await runCatalogImport(options)).complete,1);
    assert.equal(writes.length,3);
    const sharedSourceId=decodeURIComponent(writes[2].split('/').at(-1));
    const shares=await read(await api('/api/admin/shared-library',admin),200);
    assert.ok(shares.sourceIds.includes(sharedSourceId));
    assert.equal(shares.expiryBySource?.[sharedSourceId]??null,expiry);
    for(const cookie of [a,b]){
     const visible=await feed(cookie);
     for(const expected of titles.slice(0,index+1)){
      const entries=visible.filter(entry=>entry.title===expected);
      assert.equal(entries.length,1);
      assert.equal(entries[0].text,expected);
      assert.equal(entries[0].media.length,1);
     }
     assert.ok(!visible.some(entry=>entry.id===item.id));
    }
   }
   const [preserved]=await db.select().from(libraryItems).where(eq(libraryItems.id,archived.id));
   assert.deepEqual(preserved,archived);
  }finally{await rm(releaseDir,{recursive:true,force:true});}
  const own=await post(a,receipt.postId);assert.equal(own.baseText,text);assert.equal(own.mediaIds.length,1);assert.notEqual(own.mediaIds[0],uploaded.id);
  const bootstrap=await read(await api('/api/bootstrap',a),200);assert.ok(bootstrap.posts.some(post=>post.id===receipt.postId));
  const privateAsset=bootstrap.media.find(asset=>asset.id===own.mediaIds[0]);assert.ok(privateAsset);assert.deepEqual(Buffer.from(await (await api(privateAsset.previewUrl,a)).arrayBuffer()),f.media[1].bytes);
  for(const cookie of [b,admin]){const other=await read(await api('/api/media',cookie),200);assert.ok(!JSON.stringify(other).includes(privateAsset.id));await read(await api('/api/media/'+privateAsset.id,cookie,'DELETE'),404);}
  // Removing/changing the shared original cannot rewrite approved private content.
  await read(await api('/api/admin/shared-library/'+source.id,admin,'POST',{shared:false}),200);
  await read(await api('/api/library-items/'+source.id,admin,'PATCH',{...body,text:'Changed original',status:'READY'}),200);
  assert.deepEqual((await read(await decide(a,input),201)).receipt,receipt);assert.equal((await post(a,receipt.postId)).baseText,text);
  // The special cancel-approval route is AUTH-history-only, not a general
  // scheduled-post cancellation. The normal editor cancels by saving a draft.
  assert.ok(own.targets.every(target=>target.cancelApproval.reason==='UNSUPPORTED_HISTORY'&&!target.cancelApproval.eligible));
  // A prior successful use of the same personal source is history, not an active reservation.
  const historicalPostId=randomUUID(),historicalTargetId=randomUUID(),historicalPublicationId=randomUUID();
  const historicalTime=new Date('2020-01-02T10:00:00Z');
  await db.insert(posts).values({
   id:historicalPostId,userId:ids[1],title:'Published historical use',baseText:text,
   status:'READY',sourceLibraryItemId:receipt.personalItemId,
  });
  await db.insert(postTargets).values({
   id:historicalTargetId,postId:historicalPostId,socialAccountId:f.accounts[1][0],scheduledAt:historicalTime,
  });
  await db.insert(publications).values({
   id:historicalPublicationId,userId:ids[1],postId:historicalPostId,postTargetId:historicalTargetId,
   provider:'TELEGRAM',status:'PUBLISHED',scheduledAt:historicalTime,publishedAt:historicalTime,
   providerRemoteId:'1234',attemptCount:1,idempotencyKey:randomUUID(),
  });
  const draft={title:own.title,baseText:own.baseText,status:'DRAFT',mediaIds:own.mediaIds,targets:own.targets.map(target=>({provider:target.provider,textOverride:target.textOverride,scheduledAt:null}))};
  await read(await api('/api/posts/'+receipt.postId,a,'PATCH',draft),200);
  const after=await post(a,receipt.postId);assert.equal(after.status,'DRAFT');assert.equal(after.baseText,text);assert.deepEqual(after.mediaIds,own.mediaIds);assert.ok(after.targets.every(target=>target.scheduledAt===null&&target.publication.status==='CANCELLED'));
  const rows=await db.select().from(publications).where(and(eq(publications.userId,ids[1]),eq(publications.postId,receipt.postId)));
  assert.equal(rows.length,2);assert.ok(rows.every(row=>row.status==='CANCELLED'&&row.attemptCount===0&&row.providerRemoteId===null));
  assert.equal((await db.select().from(sharedFeedDecisions).where(inArray(sharedFeedDecisions.userId,ids))).length,2);
  assert.equal((await db.select().from(libraryItems).where(eq(libraryItems.id,receipt.personalItemId)))[0].status,'READY');
  const [history]=await db.select().from(publications).where(eq(publications.id,historicalPublicationId));
  assert.equal(history.status,'PUBLISHED');assert.equal(history.providerRemoteId,'1234');assert.equal(history.attemptCount,1);
  console.log('PASS compiled Lentaro: ADMIN upload/create/share, independent A/B feed decisions, exact recovery, private media, calendar and pre-send draft cancellation; provider IO 0');
 }finally{await f.cleanup();}
}
await runSharedFeedHttpSmoke();

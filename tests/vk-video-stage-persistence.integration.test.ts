import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { getDb, closeDb } from '../db/index.ts';
import { users, posts, postTargets, publications, socialAccounts, mediaAssets, postMedia,
  vkVideoPublicationStages, accountDeletionTasks, userInvitations, mediaUploadIntents } from '../db/schema.ts';
import { prepareAccountDeletion, AccountDeletionConflictError } from '../lib/server/auth/account-deletion.ts';
import { deletePost } from '../lib/server/posts.ts';
import { PostEditConflictError } from '../lib/server/post-editability.ts';
import { apiError } from '../lib/server/http.ts';
import { deleteMediaAsset, MediaNotFoundError, MediaStageHeldError } from '../lib/server/media.ts';
import type { AuthTransaction } from '../lib/server/auth/admin.ts';
import { encodeVkVideoStage, hydrateVkVideoStage, lockFreshVkVideoStageGraph, lockVkVideoStageGraph,
  persistVkVideoStageProjection } from '../lib/server/vk-video/stage-repository.ts';
import type { VkVideoStage, VkVideoStageCommand } from '../lib/server/vk-video/stage-machine.ts';
import { type FixtureRef, fixtureInitialProjection, fixtureTransitionProjection, insertFixtureStage,
  advanceFixtureStage, fixtureCommit } from './helpers/vk-video-stage-fixture.ts';

// Native PREPARED ONLY. B10 fixture guard first. Synthetic rows only, no
// actual provider/storage/queue/worker access, no real authorization or app
// flag, no provider credentials. Not a real VK delivery/authorization test.
const db=getDb();
after(closeDb);
const fk='vk_video_publication_stages_publication_id_publications_id_fk';
type Seed=FixtureRef & { email:string; mediaId:string; inviteId:string; groupId:number };
const owned:Seed[]=[];
const independentUsers:string[]=[];
async function bounded<T>(work:(tx:AuthTransaction)=>Promise<T>):Promise<T>{
  return db.transaction(async tx=>{
    await tx.execute(sql.raw("SET LOCAL lock_timeout = '2500ms'"));
    await tx.execute(sql.raw("SET LOCAL statement_timeout = '5000ms'"));
    return work(tx);
  });
}
function ref(g:Seed):FixtureRef {
  return {publicationId:g.publicationId,userId:g.userId,postId:g.postId,targetId:g.targetId,accountId:g.accountId,attempt:g.attempt};
}
async function seed(groupId=123):Promise<Seed>{
  const id=randomUUID(),g:Seed={publicationId:id+'-publication',userId:id+'-user',postId:id+'-post',
    targetId:id+'-target',accountId:id+'-account',mediaId:id+'-media',inviteId:id+'-invite',
    email:id+'@example.test',attempt:1,groupId};
  owned.push(g);
  await bounded(async tx=>{
    const when=new Date(Date.now()-60_000);
    await tx.insert(users).values({id:g.userId,email:g.email,displayName:'Synthetic fixture',role:'USER',accessState:'ACTIVE',authInitialized:true});
    await tx.insert(socialAccounts).values({id:g.accountId,userId:g.userId,provider:'VK',providerAccountId:String(-g.groupId),
      displayName:'Synthetic fixture VK',enabled:true,connectionStatus:'CONNECTED',bindingRevision:7,connectionGeneration:4});
    await tx.insert(posts).values({id:g.postId,userId:g.userId,baseText:'Synthetic content fixture',status:'READY'});
    await tx.insert(postTargets).values({id:g.targetId,postId:g.postId,socialAccountId:g.accountId,active:true,scheduledAt:when});
    await tx.insert(mediaAssets).values({id:g.mediaId,userId:g.userId,storageKey:'synthetic-'+id,originalName:'fixture.mp4',
      mimeType:'video/mp4',byteSize:9_000_000,checksum:'a'.repeat(64),width:360,height:640,durationMs:1000});
    await tx.insert(postMedia).values({postId:g.postId,mediaId:g.mediaId,position:0});
    await tx.insert(publications).values({id:g.publicationId,userId:g.userId,postId:g.postId,postTargetId:g.targetId,provider:'VK',
      status:'SCHEDULED',scheduledAt:when,attemptCount:0,socialBindingRevision:7,
      socialBindingDestinationId:String(-g.groupId),idempotencyKey:'synthetic-'+id});
  });
  return g;
}
async function rawStage(g:Seed){
  const [row]=await db.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId));return row;
}
async function stage(g:Seed):Promise<VkVideoStage>{
  const result=hydrateVkVideoStage(await rawStage(g));assert.ok(result);return result;
}
function beginAllocation():VkVideoStageCommand{return {kind:'BEGIN_ALLOCATION',leaseId:randomUUID(),authorization:null};}
function sqlCode(error:unknown):{code:string;constraint?:string}|null{
  let current=error;
  for(let i=0;i<4;i++){
    if(!current||typeof current!=='object')return null;
    const value=current as {code?:unknown;constraint?:unknown;cause?:unknown};
    if(typeof value.code==='string'&&/^[0-9A-Z]{5}$/.test(value.code))
      return {code:value.code,constraint:typeof value.constraint==='string'?value.constraint:undefined};
    current=value.cause;
  }
  return null;
}
async function expectFk(operation:()=>Promise<unknown>){
  await assert.rejects(operation,error=>{
    const e=sqlCode(error);return e?.code==='23503'&&e.constraint===fk;
  },'exact restrictive stage FK must reject deletion');
}
async function expectCheck(operation:()=>Promise<unknown>){
  await assert.rejects(operation,error=>{
    const e=sqlCode(error);return e?.code==='23514'&&!!e.constraint?.startsWith('vkvs_');
  },'exact stage check must reject malformed data');
}
async function rowsFor(g:Seed){
  return {
    pub:await db.select().from(publications).where(eq(publications.id,g.publicationId)),
    post:await db.select().from(posts).where(eq(posts.id,g.postId)),
    target:await db.select().from(postTargets).where(eq(postTargets.id,g.targetId)),
    account:await db.select().from(socialAccounts).where(eq(socialAccounts.id,g.accountId)),
    media:await db.select().from(mediaAssets).where(eq(mediaAssets.id,g.mediaId)),
  };
}

test('A3 storage-only native fixture: one winner, exact immutable facts, stale/changed graph containment and restrictive lifecycle', {timeout:60_000},async t=>{
  let externalFetch=0;t.mock.method(globalThis,'fetch',async()=>{externalFetch++;throw Error('UNEXPECTED_SYNTHETIC_FETCH');});
  try{
    const g=await seed(), openGraph=await rowsFor(g);
    // Two independently acquired transactions on one row; no nested pool or
    // real provider work. Only acknowledged DB commits become known storage.
    const starts=await Promise.all([0,1].map(()=>fixtureCommit(()=>bounded(tx=>insertFixtureStage(tx,ref(g))))));
    assert.deepEqual(starts.map(x=>x.kind).sort(),['COMMITTED_STORAGE_ONLY','HOLD']);
    assert.ok(starts.some(x=>x.kind==='HOLD'&&x.code==='GRAPH_CHANGED'));
    const initialGraph=await rowsFor(g);
    assert.equal(initialGraph.pub[0].status,'PUBLISHING');assert.equal(initialGraph.pub[0].attemptCount,1);
    assert.ok(initialGraph.pub[0].lastAttemptAt);
    assert.deepEqual({...initialGraph,pub:openGraph.pub},openGraph);
    assert.deepEqual({...initialGraph.pub[0],status:openGraph.pub[0].status,attemptCount:0,lastAttemptAt:null,updatedAt:openGraph.pub[0].updatedAt},openGraph.pub[0]);
    assert.ok(starts.every(x=>!Object.hasOwn(x,'effectAfterCommit')));
    const original=await stage(g);
    assert.equal(original.phase,'PRECHECK');assert.equal(original.revision,0);
    assert.equal(initialGraph.pub[0].lastAttemptAt?.getTime(),original.createdAtMs);
    assert.equal(original.scope.groupId,g.groupId);assert.match(original.scope.contentFingerprint,/^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(original),/Synthetic content fixture|fixture.mp4|storageKey|providerUrl|token/);
    const moves=await Promise.all([0,1].map(()=>fixtureCommit(()=>bounded(tx=>advanceFixtureStage(tx,ref(g),original,beginAllocation())))));
    assert.deepEqual(moves.map(x=>x.kind).sort(),['COMMITTED_STORAGE_ONLY','HOLD']);
    assert.ok(moves.some(x=>x.kind==='HOLD'&&x.code==='STALE_FENCE'));
    assert.ok(moves.every(x=>!Object.hasOwn(x,'effectAfterCommit')));
    const inflight=await stage(g);assert.equal(inflight.phase,'ALLOCATING');assert.equal(inflight.revision,1);assert.ok(inflight.lease);
    const wrongLease={...inflight,lease:{...inflight.lease!,id:randomUUID()}};
    const forgedReceipt:VkVideoStageCommand={kind:'ALLOCATION_RESULT',leaseId:wrongLease.lease.id,evidence:{kind:'UNKNOWN'}};
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),wrongLease,forgedReceipt)),{kind:'HOLD',code:'STALE_FENCE'});
    const receipt:VkVideoStageCommand={kind:'ALLOCATION_RESULT',leaseId:inflight.lease!.id,evidence:{
      kind:'CONFIRMED',ownerId:-g.groupId,videoId:789,uploadProof:{kind:'VERIFIED_IN_MEMORY',
        allocationNonce:inflight.lease!.id,ownerId:-g.groupId,videoId:789,expiresAtMs:inflight.lease!.untilMs},
    }};
    // Changed graph containment, NOT a real late-response policy or receipt
    // loss acceptance. No real dispatch exists; original fence remains.
    await bounded(tx=>tx.update(socialAccounts).set({connectionGeneration:5}).where(eq(socialAccounts.id,g.accountId)));
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),inflight,receipt)),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.deepEqual(await stage(g),inflight);
    await bounded(tx=>tx.update(socialAccounts).set({connectionGeneration:4}).where(eq(socialAccounts.id,g.accountId)));
    assert.equal((await fixtureCommit(()=>bounded(tx=>advanceFixtureStage(tx,ref(g),inflight,receipt)))).kind,'COMMITTED_STORAGE_ONLY');
    const allocated=await stage(g);assert.equal(allocated.phase,'ALLOCATED');assert.equal(allocated.video?.videoId,789);
    const upload:VkVideoStageCommand={kind:'BEGIN_UPLOAD',leaseId:randomUUID(),authorization:null,
      uploadProof:{kind:'VERIFIED_IN_MEMORY',allocationNonce:allocated.video!.allocationNonce,ownerId:-g.groupId,
        videoId:789,expiresAtMs:allocated.deadlineAtMs}};
    // A coherent-shaped replacement ID is nevertheless rejected by stored
    // immutable facts. Foreign user/attempt/target never creates a snapshot.
    await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(lock.snapshot,allocated,upload);assert.ok(p);
      const changed={...p.next,video:{...p.next.video!,videoId:790}};
      assert.deepEqual(await persistVkVideoStageProjection(tx,lock.snapshot,{previous:allocated,next:changed}),{kind:'HOLD',code:'INVALID_PROJECTION'});
    });
    assert.deepEqual(await stage(g),allocated);
    for(const bad of [{...ref(g),userId:randomUUID()},{...ref(g),targetId:randomUUID()},{...ref(g),attempt:2}]){
      assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,bad)),{kind:'HOLD',code:'GRAPH_CHANGED'});
    }
    await bounded(tx=>tx.update(publications).set({socialBindingRevision:null}).where(eq(publications.id,g.publicationId)));
    assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,ref(g))),{kind:'HOLD',code:'GRAPH_CHANGED'});
    await bounded(tx=>tx.update(publications).set({socialBindingRevision:7,socialBindingDestinationId:'-999'}).where(eq(publications.id,g.publicationId)));
    assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,ref(g))),{kind:'HOLD',code:'GRAPH_CHANGED'});
    await bounded(tx=>tx.update(publications).set({socialBindingDestinationId:String(-g.groupId)}).where(eq(publications.id,g.publicationId)));
    assert.deepEqual(await stage(g),allocated);
    assert.deepEqual(await rowsFor(g),initialGraph);
    // Specific FK must reject every parent deletion, not merely an unrelated
    // user constraint. Original stage + complete graph survive.
    for(const action of [
      ()=>bounded(tx=>tx.delete(publications).where(eq(publications.id,g.publicationId))),
      ()=>bounded(tx=>tx.delete(posts).where(eq(posts.id,g.postId))),
      ()=>bounded(tx=>tx.delete(postTargets).where(eq(postTargets.id,g.targetId))),
      ()=>bounded(tx=>tx.delete(users).where(eq(users.id,g.userId))),
    ]){await expectFk(action);assert.deepEqual(await stage(g),allocated);assert.deepEqual(await rowsFor(g),initialGraph);}
    // Application deletion should report a typed conflict (the route uses
    // apiError), not the raw DB FK error proven above. No graph changes.
    const attachedBefore=await db.select().from(postMedia).where(eq(postMedia.postId,g.postId));
    const rejectedDelete=await deletePost(g.userId,g.postId).then(()=>null,error=>error);
    assert.ok(rejectedDelete instanceof PostEditConflictError);
    const deleteResponse=apiError(rejectedDelete);
    assert.equal(deleteResponse.status,409);
    const deleteBody=await deleteResponse.json();
    assert.equal(deleteBody.code,'POST_EDIT_BLOCKED');
    assert.ok(!JSON.stringify(deleteBody).includes(g.publicationId));
    assert.deepEqual(await stage(g),allocated);
    assert.deepEqual(await rowsFor(g),initialGraph);
    assert.deepEqual(await db.select().from(postMedia).where(eq(postMedia.postId,g.postId)),attachedBefore);
    // Foreign-owner denial cannot reveal the stage. An unrelated post can
    // still be removed, including a different post by the same held owner.
    const deletionControl=await seed();
    const foreignDelete=await deletePost(deletionControl.userId,g.postId).then(()=>null,error=>error);
    assert.ok(foreignDelete instanceof Error && foreignDelete.message==='Post not found');
    assert.equal(apiError(foreignDelete).status,404);
    // Preserve prior no-stage PUBLISHING deletion coverage independently of
    // the fresh-open seed used by the stage admission tests.
    await bounded(tx=>tx.update(publications).set({status:'PUBLISHING',attemptCount:1}).where(eq(publications.id,deletionControl.publicationId)));
    await deletePost(deletionControl.userId,deletionControl.postId);
    const deletionGraph=await rowsFor(deletionControl);
    assert.equal(deletionGraph.pub.length,0);assert.equal(deletionGraph.post.length,0);assert.equal(deletionGraph.target.length,0);
    const ownUnrelatedPostId=randomUUID();
    await bounded(tx=>tx.insert(posts).values({id:ownUnrelatedPostId,userId:g.userId,baseText:'Synthetic unrelated draft',status:'DRAFT'}));
    await deletePost(g.userId,ownUnrelatedPostId);
    assert.equal((await db.select({id:posts.id}).from(posts).where(eq(posts.id,ownUnrelatedPostId))).length,0);
    assert.deepEqual(await rowsFor(g),initialGraph);assert.deepEqual(await stage(g),allocated);

    // The existing application deletion primitive rejects active/ambiguous
    // visible statuses. A safe-looking publication status must still give a
    // typed lifecycle conflict, not a raw foreign-key failure/HTTP 500.
    const inviter=randomUUID();independentUsers.push(inviter);
    await bounded(tx=>tx.insert(users).values({id:inviter,email:inviter+'@example.test',displayName:'Synthetic fixture admin',role:'ADMIN',accessState:'ACTIVE',authInitialized:true}));
    const prepareFixtureDeletion=(owner=g)=>bounded(async tx=>{
      await tx.select({id:users.id}).from(users).where(eq(users.id,inviter)).for('update');
      await tx.select({id:users.id}).from(users).where(eq(users.id,owner.userId)).for('update');
      return prepareAccountDeletion(tx,owner.userId,owner.email);
    });
    await assert.rejects(prepareFixtureDeletion(),AccountDeletionConflictError);
    await bounded(tx=>tx.update(publications).set({status:'FAILED',providerErrorCode:'AMBIGUOUS_DELIVERY'}).where(eq(publications.id,g.publicationId)));
    await assert.rejects(prepareFixtureDeletion(),AccountDeletionConflictError);
    await bounded(async tx=>{
      await tx.insert(userInvitations).values({id:g.inviteId,email:g.email,createdBy:inviter,
        tokenHash:createHash('sha256').update(randomUUID()).digest('hex'),expiresAt:new Date(Date.now()+60_000)});
      await tx.update(publications).set({status:'FAILED',providerErrorCode:null}).where(eq(publications.id,g.publicationId));
    });
    const inviteBefore=await db.select().from(userInvitations).where(eq(userInvitations.id,g.inviteId));
    const userBefore=await db.select().from(users).where(eq(users.id,g.userId));
    const taskBefore=await db.select().from(accountDeletionTasks).where(eq(accountDeletionTasks.userId,g.userId));
    await assert.rejects(prepareFixtureDeletion(),error=>error instanceof AccountDeletionConflictError && /VK/.test(error.message));
    assert.deepEqual(await db.select().from(userInvitations).where(eq(userInvitations.id,g.inviteId)),inviteBefore);
    assert.deepEqual(await db.select().from(users).where(eq(users.id,g.userId)),userBefore);
    assert.deepEqual(await db.select().from(accountDeletionTasks).where(eq(accountDeletionTasks.userId,g.userId)),taskBefore);
    assert.deepEqual(await stage(g),allocated);

    // Another account with a similar visible FAILED row and no stage may be
    // deleted while the protected stage remains. Do not execute its cleanup.
    const deletable=await seed();
    await bounded(tx=>tx.update(publications).set({status:'FAILED',providerErrorCode:null}).where(eq(publications.id,deletable.publicationId)));
    const deleted=await prepareFixtureDeletion(deletable);
    assert.equal(deleted.cleanupPending,true);
    assert.equal((await db.select({id:users.id}).from(users).where(eq(users.id,deletable.userId))).length,0);
    const [queued]=await db.select().from(accountDeletionTasks).where(eq(accountDeletionTasks.id,deleted.deletionId));
    assert.deepEqual(queued.publicationIds,[deletable.publicationId]);
    assert.deepEqual(await stage(g),allocated);

    // Prior rollback vs deliberately lost known-commit acknowledgement. Test
    // helper produces no effect on either. Reread can describe storage only.
    const r=await seed(),rollbackBefore=await rowsFor(r);
    await assert.rejects(bounded(async tx=>{
      const out=await insertFixtureStage(tx,ref(r));assert.equal(out.kind,'STAGED');throw Error('SYNTHETIC_ROLLBACK');
    }),/SYNTHETIC_ROLLBACK/);
    assert.equal(await rawStage(r),undefined);assert.deepEqual(await rowsFor(r),rollbackBefore);
    const unknown=await fixtureCommit(async()=>{
      const out=await bounded(tx=>insertFixtureStage(tx,ref(r)));assert.equal(out.kind,'STAGED');
      throw Error('SYNTHETIC_COMMIT_ACK_LOST');
    });
    assert.deepEqual(unknown,{kind:'HOLD',code:'COMMIT_NOT_CONFIRMED'});
    assert.equal((await stage(r)).phase,'PRECHECK');
    assert.equal((await rowsFor(r)).pub[0].attemptCount,1);assert.equal((await rowsFor(r)).pub[0].status,'PUBLISHING');
    assert.deepEqual(await bounded(tx=>insertFixtureStage(tx,ref(r))),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.equal((await rowsFor(r)).pub[0].attemptCount,1);
    // SQL coarse shape permits otherwise safe scalar revision; A2 codec
    // must reject an unreachable row before any projection.
    await bounded(tx=>tx.update(vkVideoPublicationStages).set({revision:9}).where(eq(vkVideoPublicationStages.publicationId,r.publicationId)));
    assert.equal((await rawStage(r)).revision,9);
    assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,ref(r))),{kind:'HOLD',code:'INVALID_STAGE'});
    assert.equal((await rawStage(r)).revision,9);

    // Actual bigint mapping at safe maximum; malformed optional tuple,
    // enum, identity, clock and overflow fail SQL checks, no partial insert.
    const max=await seed(Number.MAX_SAFE_INTEGER);
    const candidate=await bounded(async tx=>{
      const locked=await lockFreshVkVideoStageGraph(tx,ref(max));assert.equal(locked.kind,'LOCKED');
      if(locked.kind!=='LOCKED')throw Error('fixture lock');
      const row=encodeVkVideoStage(fixtureInitialProjection(locked.snapshot).next);assert.ok(row);return row;
    });
    for(const bad of [
      {...candidate,leaseId:randomUUID()}, {...candidate,videoId:1}, {...candidate,wallPostId:1},
      {...candidate,confirmedAtMs:candidate.updatedAtMs}, {...candidate,nextReadAt:candidate.updatedAtMs},
      {...candidate,phase:'UNKNOWN'}, {...candidate,reason:'UNKNOWN'}, {...candidate,groupId:Number.MAX_SAFE_INTEGER+1},
      {...candidate,createdAtMs:-1}, {...candidate,mediaSha256:'not-sha256'}, {...candidate,deadlineAtMs:candidate.deadlineAtMs+1},
    ]){
      // Negative tests explicitly bypass row codec, constrained DB write only.
      await expectCheck(()=>bounded(tx=>tx.insert(vkVideoPublicationStages).values(bad as typeof vkVideoPublicationStages.$inferInsert)));
      assert.equal(await rawStage(max),undefined);
    }
    assert.equal((await bounded(tx=>insertFixtureStage(tx,ref(max)))).kind,'STAGED');
    assert.equal((await stage(max)).scope.groupId,Number.MAX_SAFE_INTEGER);

    // Foreign attachment never filtered away. Changed scope returns HOLD.
    const other=await seed(), foreign=await seed();
    await bounded(async tx=>{
      await tx.delete(postMedia).where(eq(postMedia.postId,other.postId));
      await tx.insert(postMedia).values({postId:other.postId,mediaId:foreign.mediaId,position:0});
    });
    assert.deepEqual(await bounded(tx=>lockFreshVkVideoStageGraph(tx,ref(other))),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.equal(await rawStage(other),undefined);

    // A4a detached-original guard: inject graph staleness only inside this
    // disposable fixture. No application detach or real provider is implied.
    const detachedMedia=await seed();
    assert.equal((await bounded(tx=>insertFixtureStage(tx,ref(detachedMedia)))).kind,'STAGED');
    const beforeAllocation=await stage(detachedMedia);
    assert.equal((await bounded(tx=>advanceFixtureStage(tx,ref(detachedMedia),beforeAllocation,beginAllocation()))).kind,'STAGED');
    const duringAllocation=await stage(detachedMedia);
    assert.equal((await bounded(tx=>advanceFixtureStage(tx,ref(detachedMedia),duringAllocation,{kind:'STOP',reason:'CANCEL_REQUESTED'}))).kind,'STAGED');
    const heldMediaStage=await stage(detachedMedia);assert.equal(heldMediaStage.phase,'AMBIGUOUS_DELIVERY');
    await bounded(tx=>tx.delete(postMedia).where(eq(postMedia.postId,detachedMedia.postId)));
    const detachedGraph=await rowsFor(detachedMedia),stageBytes=await rawStage(detachedMedia),removedKeys:string[]=[];
    const fakeStorage={
      put:async()=>{throw Error('UNEXPECTED_SYNTHETIC_PUT');},
      signedGetUrl:async()=>{throw Error('UNEXPECTED_SYNTHETIC_GET');},
      delete:async(key:string)=>{removedKeys.push(key);},
    };
    await assert.rejects(deleteMediaAsset(detachedMedia.userId,detachedMedia.mediaId,fakeStorage),MediaStageHeldError);
    await assert.rejects(deleteMediaAsset(g.userId,detachedMedia.mediaId,fakeStorage),MediaNotFoundError);
    assert.deepEqual(await rowsFor(detachedMedia),detachedGraph);assert.deepEqual(await rawStage(detachedMedia),stageBytes);
    assert.equal((await db.select().from(mediaUploadIntents).where(eq(mediaUploadIntents.userId,detachedMedia.userId))).length,0);
    assert.deepEqual(removedKeys,[]);
    // Same owner, different unused media: retained stage must not block it.
    const unusedMediaId=randomUUID(),unusedKey='synthetic-'+unusedMediaId;
    await bounded(tx=>tx.insert(mediaAssets).values({id:unusedMediaId,userId:detachedMedia.userId,storageKey:unusedKey,
      originalName:'unused.png',mimeType:'image/png',byteSize:100,checksum:'a'.repeat(64)}));
    await deleteMediaAsset(detachedMedia.userId,unusedMediaId,fakeStorage);
    assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.id,unusedMediaId))).length,0);
    assert.deepEqual(removedKeys,[unusedKey]);assert.deepEqual(await rawStage(detachedMedia),stageBytes);
    // Terminal PRECHECK cancellation proves no intent was sent. Do not retain
    // its already-detached file additionally: existing deletion is unchanged.
    // Stage record itself remains, and future legal retention is NOT authorized.
    const cancelledMedia=await seed();
    assert.equal((await bounded(tx=>insertFixtureStage(tx,ref(cancelledMedia)))).kind,'STAGED');
    const preCancel=await stage(cancelledMedia);
    assert.equal((await bounded(tx=>advanceFixtureStage(tx,ref(cancelledMedia),preCancel,{kind:'STOP',reason:'CANCEL_REQUESTED'}))).kind,'STAGED');
    const cancelledMediaStage=await stage(cancelledMedia);assert.equal(cancelledMediaStage.phase,'CANCELLED');
    await bounded(tx=>tx.delete(postMedia).where(eq(postMedia.postId,cancelledMedia.postId)));
    const [cancelledAsset]=await db.select().from(mediaAssets).where(eq(mediaAssets.id,cancelledMedia.mediaId));
    assert.ok(cancelledAsset);
    await deleteMediaAsset(cancelledMedia.userId,cancelledMedia.mediaId,fakeStorage);
    assert.deepEqual(removedKeys,[unusedKey,cancelledAsset.storageKey]);
    assert.equal((await rowsFor(cancelledMedia)).media.length,0);
    assert.deepEqual(await stage(cancelledMedia),cancelledMediaStage);
    assert.equal((await db.select().from(mediaUploadIntents).where(eq(mediaUploadIntents.userId,cancelledMedia.userId))).length,0);
    assert.deepEqual(await rowsFor(detachedMedia),detachedGraph);assert.deepEqual(await rawStage(detachedMedia),stageBytes);

    // Same exact four legacy delete shapes still work with NO stage on
    // their fresh synthetic graph. No broad delete in fixtures.
    for(const entity of ['publication','post','target','user'] as const){
      const old=await seed();
      await bounded(async tx=>{
        if(entity==='publication')await tx.delete(publications).where(eq(publications.id,old.publicationId));
        else if(entity==='post')await tx.delete(posts).where(eq(posts.id,old.postId));
        else if(entity==='target')await tx.delete(postTargets).where(eq(postTargets.id,old.targetId));
        else await tx.delete(users).where(eq(users.id,old.userId));
      });
      const remaining=await rowsFor(old);assert.equal(remaining.pub.length,0);
      if(entity==='post'||entity==='user')assert.equal(remaining.post.length,0);
      if(entity==='target'||entity==='post'||entity==='user')assert.equal(remaining.target.length,0);
      if(entity==='user')assert.equal((await db.select({id:users.id}).from(users).where(eq(users.id,old.userId))).length,0);
    }
    assert.equal(externalFetch,0);
  }finally{
    // B10 already admitted this disposable fixture. Cleanup precise synthetic
    // stages first (not an app cleanup policy), then only the fixture rows.
    for(const g of owned)await bounded(async tx=>{
      await tx.delete(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId));
      await tx.delete(accountDeletionTasks).where(eq(accountDeletionTasks.userId,g.userId));
      await tx.delete(userInvitations).where(eq(userInvitations.id,g.inviteId));
      await tx.delete(users).where(eq(users.id,g.userId));
    });
    for(const id of independentUsers)await bounded(tx=>tx.delete(users).where(eq(users.id,id)));
  }
});

import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { getDb, getPool, closeDb } from '../db/index.ts';
import { users, posts, postTargets, publications, socialAccounts, mediaAssets, postMedia,
  vkVideoPublicationStages, vkVideoMutationIntents, accountDeletionTasks, userInvitations, mediaUploadIntents } from '../db/schema.ts';
import { prepareAccountDeletion, AccountDeletionConflictError } from '../lib/server/auth/account-deletion.ts';
import { deletePost } from '../lib/server/posts.ts';
import { PostEditConflictError } from '../lib/server/post-editability.ts';
import { apiError } from '../lib/server/http.ts';
import { deleteMediaAsset, MediaNotFoundError, MediaStageHeldError } from '../lib/server/media.ts';
import type { AuthTransaction } from '../lib/server/auth/admin.ts';
import { encodeVkVideoStage, hydrateVkVideoStage, lockFreshVkVideoStageGraph, lockVkVideoStageGraph,
  persistVkVideoStageProjection, persistVkVideoMutationObservationStorage, recordVkVideoOriginalObservationStorage, formatLockedVkVideoEffectForReview,
  type VkVideoOriginalMutation, type VkVideoMutationObservation, VkVideoStageStorageUnavailable } from '../lib/server/vk-video/stage-repository.ts';
import { advanceVkVideoStage, vkVideoStageFence, type VkVideoStage, type VkVideoStageCommand } from '../lib/server/vk-video/stage-machine.ts';
import { prepareVkVideoReplyReview, consumeVkVideoReplyReview } from '../lib/server/vk-video/reply-storage-bridge.ts';
import { type FixtureRef, fixtureInitialProjection, fixtureTransitionProjection, insertFixtureStage,
  advanceFixtureStage, fixtureCommit, fixtureOriginal, fixtureActiveObservation } from './helpers/vk-video-stage-fixture.ts';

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
async function cleanOwnedFixtures(){
  // B10 already admitted this disposable fixture. Journal then stage, then
  // only precisely owned fixture rows; this is NOT app retention policy.
  for(const g of owned.splice(0))await bounded(async tx=>{
    await tx.delete(vkVideoMutationIntents).where(eq(vkVideoMutationIntents.publicationId,g.publicationId));
    await tx.delete(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId));
    await tx.delete(accountDeletionTasks).where(eq(accountDeletionTasks.userId,g.userId));
    await tx.delete(userInvitations).where(eq(userInvitations.id,g.inviteId));
    await tx.delete(users).where(eq(users.id,g.userId));
  });
  for(const id of independentUsers.splice(0))await bounded(tx=>tx.delete(users).where(eq(users.id,id)));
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
    await cleanOwnedFixtures();
  }
});


// A4b2 native storage-only evidence. All synthetic graph rows are created in
// the admitted disposable fixture and removed in exact journal-first order.
async function intents(g:Seed){
  return db.select().from(vkVideoMutationIntents).where(eq(vkVideoMutationIntents.publicationId,g.publicationId))
    .orderBy(asc(vkVideoMutationIntents.kind));
}
type IntentRow=typeof vkVideoMutationIntents.$inferSelect;
function assertIntent(row:IntentRow,head:VkVideoStage){
  assert.ok(head.lease);const s=head.scope;
  assert.deepEqual(row,{
    publicationId:s.publicationId,kind:head.lease.kind,nonce:head.lease.id,intentRevision:head.revision,
    issuedAtMs:head.updatedAtMs,leaseUntilMs:head.lease.untilMs,
    scopeDigest:createHash('sha256').update(JSON.stringify([
      'lentaro-vk-intent-scope-v1',s.publicationId,s.userId,s.postId,s.targetId,s.accountId,s.attempt,s.groupId,
      s.bindingRevision,s.connectionGeneration,s.mediaId,s.mediaSha256,s.mediaBytes,s.contentFingerprint,
    ])).digest('hex'),
    expectedGroupId:s.groupId,expectedVideoOwnerId:head.video?.ownerId??null,expectedVideoId:head.video?.videoId??null,
    expectedAllocationNonce:head.video?.allocationNonce??null,unknownObservedAtMs:null,knownObservedAtMs:null,
    receiptOwnerId:null,receiptObjectId:null,conflictObservedAtMs:null,
  });
}
async function start(g:Seed){
  assert.equal((await bounded(tx=>insertFixtureStage(tx,ref(g)))).kind,'STAGED');return stage(g);
}
async function move(g:Seed,prior:VkVideoStage,command:VkVideoStageCommand){
  const result=await bounded(tx=>advanceFixtureStage(tx,ref(g),prior,command));
  assert.equal(result.kind,'STAGED');assert.ok(!Object.hasOwn(result,'effectAfterCommit'));
  return stage(g);
}
function allocationResult(head:VkVideoStage):VkVideoStageCommand{
  assert.ok(head.lease);
  return {kind:'ALLOCATION_RESULT',leaseId:head.lease.id,evidence:{kind:'CONFIRMED',ownerId:-head.scope.groupId,videoId:789,
    uploadProof:{kind:'VERIFIED_IN_MEMORY',allocationNonce:head.lease.id,ownerId:-head.scope.groupId,videoId:789,
      expiresAtMs:head.deadlineAtMs}}};
}
function beginUpload(head:VkVideoStage,until=head.deadlineAtMs):VkVideoStageCommand{
  assert.ok(head.video);
  return {kind:'BEGIN_UPLOAD',leaseId:randomUUID(),authorization:null,uploadProof:{kind:'VERIFIED_IN_MEMORY',
    allocationNonce:head.video.allocationNonce,ownerId:head.video.ownerId,videoId:head.video.videoId,expiresAtMs:until}};
}
async function waitPast(at:number){
  // Synthetic DB clock, no external sleep/worker. Hold no transaction/locks.
  const clock=await db.execute<{ms:string}>(sql.raw('select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms'));
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,at-Number(clock.rows[0].ms))+100));
}
test('A4b2/A4b3 native durable identities and first receipts through synthetic mutation/read decisions, stale clock and historical HOLD', {timeout:60_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_SYNTHETIC_FETCH');});
  try{
    const g=await seed(), pre=await start(g);
    assert.deepEqual(await intents(g),[]);
    const originalGraph=await rowsFor(g);
    const allocating=await move(g,pre,beginAllocation());
    const [issuedAllocation]=await intents(g);assertIntent(issuedAllocation,allocating);
    const allocated=await move(g,allocating,allocationResult(allocating));
    const allocation={...issuedAllocation,knownObservedAtMs:allocated.updatedAtMs,receiptOwnerId:-g.groupId,receiptObjectId:789};
    assert.deepEqual(await intents(g),[allocation]);assert.equal(allocated.lease,null);
    // Historical ALLOCATED head with missing or wrong scoped predecessor
    // must not reconstruct the ledger from its stored video allocationNonce.
    await bounded(tx=>tx.delete(vkVideoMutationIntents).where(eq(vkVideoMutationIntents.publicationId,g.publicationId)));
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),allocated,beginUpload(allocated))),{kind:'HOLD',code:'INTENT_MISMATCH'});
    assert.deepEqual(await stage(g),allocated);assert.deepEqual(await intents(g),[]);
    await bounded(tx=>tx.insert(vkVideoMutationIntents).values({...allocation,scopeDigest:'c'.repeat(64)}));
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),allocated,beginUpload(allocated))),{kind:'HOLD',code:'INTENT_MISMATCH'});
    assert.deepEqual(await stage(g),allocated);
    await bounded(tx=>tx.update(vkVideoMutationIntents).set({scopeDigest:allocation.scopeDigest})
      .where(eq(vkVideoMutationIntents.publicationId,g.publicationId)));
    // A later matching observation on a historical positive-looking
    // head is not the atomic active successor clock. No wall/upload work.
    await bounded(tx=>tx.update(vkVideoMutationIntents).set({knownObservedAtMs:allocated.updatedAtMs+1})
      .where(eq(vkVideoMutationIntents.publicationId,g.publicationId)));
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),allocated,beginUpload(allocated))),{kind:'HOLD',code:'INTENT_MISMATCH'});
    assert.deepEqual(await stage(g),allocated);
    await bounded(tx=>tx.update(vkVideoMutationIntents).set({knownObservedAtMs:allocation.knownObservedAtMs})
      .where(eq(vkVideoMutationIntents.publicationId,g.publicationId)));
    // A2 proposal was valid when created; rechecking after time passes
    // must prevent *issuance*, on the same real Postgres transaction.
    await bounded(async tx=>{
      const locked=await lockVkVideoStageGraph(tx,ref(g));assert.equal(locked.kind,'LOCKED');if(locked.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(locked.snapshot,allocated,beginUpload(allocated,locked.snapshot.nowMs+300));assert.ok(p);
      await tx.execute(sql.raw('select pg_sleep(0.35)'));
      assert.deepEqual(await persistVkVideoStageProjection(tx,locked.snapshot,p),{kind:'HOLD',code:'STALE_FENCE'});
    });
    assert.deepEqual(await intents(g),[allocation]);assert.deepEqual(await stage(g),allocated);
    await assert.rejects(bounded(async tx=>{
      const locked=await lockVkVideoStageGraph(tx,ref(g));assert.equal(locked.kind,'LOCKED');if(locked.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(locked.snapshot,allocated,beginUpload(allocated));assert.ok(p);
      await tx.update(posts).set({baseText:'Synthetic change within locked transaction'}).where(eq(posts.id,g.postId));
      assert.deepEqual(await persistVkVideoStageProjection(tx,locked.snapshot,p),{kind:'HOLD',code:'STALE_FENCE'});
      throw Error('SYNTHETIC_GRAPH_ROLLBACK');
    }),/SYNTHETIC_GRAPH_ROLLBACK/);
    assert.deepEqual(await intents(g),[allocation]);assert.deepEqual(await stage(g),allocated);
    const uploading=await move(g,allocated,beginUpload(allocated));
    const [a,u]=await intents(g);assert.deepEqual(a,allocation);assertIntent(u,uploading);assert.notEqual(a.nonce,u.nonce);
    const processing=await move(g,uploading,{kind:'UPLOAD_RESULT',leaseId:uploading.lease!.id,
      evidence:{kind:'CONFIRMED',ownerId:-g.groupId,videoId:789,uploadAccepted:true}});
    const uploaded={...u,knownObservedAtMs:processing.updatedAtMs,receiptOwnerId:-g.groupId,receiptObjectId:789};
    assert.deepEqual(await intents(g),[a,uploaded]);assert.equal(processing.lease,null);
    assert.ok(processing.nextReadAt);await waitPast(processing.nextReadAt);
    const observing=await move(g,processing,{kind:'BEGIN_VIDEO_READ',leaseId:randomUUID(),authorization:null});
    assert.deepEqual(await intents(g),[a,uploaded]);
    const readResult:VkVideoStageCommand={kind:'VIDEO_READ_RESULT',leaseId:observing.lease!.id,authorization:null,
      evidence:{kind:'READY',ownerId:-g.groupId,videoId:789,playbackVerified:true}};
    await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(lock.snapshot,observing,readResult);assert.ok(p);
      assert.deepEqual(await persistVkVideoStageProjection(tx,lock.snapshot,p),{kind:'HOLD',code:'INVALID_PROJECTION'});
    });
    const ready=await move(g,observing,readResult);
    const walling=await move(g,ready,{kind:'BEGIN_WALL',leaseId:randomUUID(),authorization:null});
    const [aa,uu,w]=await intents(g);assert.deepEqual([aa,uu],[a,uploaded]);assertIntent(w,walling);
    assert.equal(new Set([a.nonce,u.nonce,w.nonce]).size,3);
    const wall=await move(g,walling,{kind:'WALL_RESULT',leaseId:walling.lease!.id,
      evidence:{kind:'CONFIRMED',ownerId:-g.groupId,postId:456}});
    const posted={...w,knownObservedAtMs:wall.updatedAtMs,receiptOwnerId:-g.groupId,receiptObjectId:456};
    assert.deepEqual(await intents(g),[a,uploaded,posted]);assert.equal(wall.lease,null);
    assert.ok(wall.nextReadAt);await waitPast(wall.nextReadAt);
    const reading=await move(g,wall,{kind:'BEGIN_WALL_READ',leaseId:randomUUID(),authorization:null});
    assert.deepEqual(await intents(g),[a,uploaded,posted]);
    const wallResult:VkVideoStageCommand={kind:'WALL_READ_RESULT',leaseId:reading.lease!.id,authorization:null,
      evidence:{kind:'VERIFIED',ownerId:-g.groupId,postId:456,fromId:-g.groupId,attachmentOwnerId:-g.groupId,
        attachmentVideoId:789,exactlyOneExpectedVideo:true,playbackVerified:true}};
    await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(lock.snapshot,reading,wallResult);assert.ok(p);
      assert.deepEqual(await persistVkVideoStageProjection(tx,lock.snapshot,p),{kind:'HOLD',code:'INVALID_PROJECTION'});
    });
    const final=await move(g,reading,wallResult);
    assert.equal(final.phase,'PUBLISHED'); // synthetic A2 storage shape ONLY
    assert.deepEqual(await intents(g),[a,uploaded,posted]);assert.deepEqual(await rowsFor(g),originalGraph);
    assert.ok((await rowsFor(g)).pub[0].providerRemoteId===null);

    // Existing in-flight lease with no historical journal row cannot be
    // cleared even by STOP or a coherent result. Wrong nonce also fails.
    const orphan=await seed(),old=await start(orphan),active=await move(orphan,old,beginAllocation());
    const [saved]=await intents(orphan);
    await bounded(tx=>tx.delete(vkVideoMutationIntents).where(eq(vkVideoMutationIntents.publicationId,orphan.publicationId)));
    for(const command of [{kind:'STOP',reason:'CANCEL_REQUESTED'} as const,allocationResult(active)]){
      assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(orphan),active,command)),{kind:'HOLD',code:'INTENT_MISMATCH'});
      assert.deepEqual(await stage(orphan),active);assert.deepEqual(await intents(orphan),[]);
    }
    await bounded(tx=>tx.insert(vkVideoMutationIntents).values({...saved,nonce:randomUUID()}));
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(orphan),active,{kind:'STOP',reason:'CANCEL_REQUESTED'})),{kind:'HOLD',code:'INTENT_MISMATCH'});
    assert.deepEqual(await stage(orphan),active);
    await bounded(tx=>tx.update(vkVideoMutationIntents).set({nonce:saved.nonce}).where(eq(vkVideoMutationIntents.publicationId,orphan.publicationId)));
    const stopped=await move(orphan,active,{kind:'STOP',reason:'CANCEL_REQUESTED'});
    assert.equal(stopped.phase,'AMBIGUOUS_DELIVERY');assert.equal(stopped.lease,null);assert.deepEqual(await intents(orphan),[saved]);

    // Exact expired journal permits valid STOP and EXPIRE: these clear the
    // head but neither lose the original nonce nor create another mutation.
    const expiredCases: {g:Seed;head:VkVideoStage;before:IntentRow[];command:VkVideoStageCommand}[]=[];
    for(const command of [{kind:'EXPIRE'} as const,{kind:'STOP',reason:'CANCEL_REQUESTED'} as const]){
      const e=await seed(),initial=await start(e),active=await move(e,initial,beginAllocation());
      const allocated=await move(e,active,allocationResult(active));
      await bounded(async tx=>{
        const lock=await lockVkVideoStageGraph(tx,ref(e));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
        const p=fixtureTransitionProjection(lock.snapshot,allocated,beginUpload(allocated,lock.snapshot.nowMs+1500));assert.ok(p);
        assert.equal((await persistVkVideoStageProjection(tx,lock.snapshot,p)).kind,'STAGED');
      });
      const head=await stage(e);assert.ok(head.lease);expiredCases.push({g:e,head,before:await intents(e),command});
    }
    await waitPast(Math.max(...expiredCases.map(e=>e.head.lease!.untilMs)));
    for(const e of expiredCases){
      const ended=await move(e.g,e.head,e.command);
      assert.equal(ended.lease,null);assert.equal(ended.phase,e.command.kind==='EXPIRE'?'UPLOAD_UNCERTAIN':'AMBIGUOUS_DELIVERY');
      assert.deepEqual(await intents(e.g),e.before);
    }
    assert.equal(fetches,0);
  }finally{await cleanOwnedFixtures();}
});


function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};}
test('A4b2 native atomic CAS and journal insert: real lock contender, cross-owner UUID collision, fault rollback, unknown ack', {timeout:45_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_SYNTHETIC_FETCH');});
  const entered=deferred<number>(),release=deferred<void>();
  let writer:Promise<unknown>|undefined,contender:Promise<unknown>|undefined;
  try{
    const g=await seed(),pre=await start(g),originalGraph=await rowsFor(g);
    const cmd=beginAllocation(),loser=beginAllocation();
    writer=bounded(async tx=>{
      const result=await advanceFixtureStage(tx,ref(g),pre,cmd);assert.equal(result.kind,'STAGED');
      const pid=await tx.execute<{pid:number}>(sql.raw('select pg_backend_pid() AS pid'));
      entered.resolve(pid.rows[0].pid);await release.promise;
    });
    void writer.catch(()=>{});
    const pid=await Promise.race([entered.promise,writer.then(()=>{throw Error('writer exited before gate');})]);
    // Independent read sees neither half until the actual COMMIT.
    assert.deepEqual(await stage(g),pre);assert.deepEqual(await intents(g),[]);
    contender=bounded(tx=>advanceFixtureStage(tx,ref(g),pre,loser));void contender.catch(()=>{});
    let waiting=false;const deadline=Date.now()+3_000;
    while(Date.now()<deadline){
      const result=await getPool().query<{waiting:boolean}>(
        "select exists(select 1 from pg_stat_activity where wait_event_type='Lock' and $1=any(pg_blocking_pids(pid))) as waiting",[pid]);
      if(result.rows[0].waiting){waiting=true;break;}
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal(waiting,true,'prove actual DB lock wait, not a timed guess');
    release.resolve(undefined);await writer;
    assert.deepEqual(await contender,{kind:'HOLD',code:'STALE_FENCE'});
    const active=await stage(g),[allocation]=await intents(g);assertIntent(allocation,active);
    assert.deepEqual(await rowsFor(g),originalGraph);
    // Global UUID uniqueness must roll the stage CAS back for another owner
    // without surfacing the foreign publication/nonce or unique violation.
    const foreign=await seed(),foreignPre=await start(foreign);
    const foreignGraph=await rowsFor(foreign);
    const collision=await bounded(tx=>advanceFixtureStage(tx,ref(foreign),foreignPre,cmd)).then(()=>null,e=>e);
    assert.ok(collision instanceof VkVideoStageStorageUnavailable);assert.equal(collision.message,'VK_VIDEO_STAGE_STORAGE_UNAVAILABLE');
    assert.deepEqual(await stage(foreign),foreignPre);assert.deepEqual(await intents(foreign),[]);
    assert.deepEqual(await rowsFor(foreign),foreignGraph);assert.deepEqual(await intents(g),[allocation]);

    let observedActualUpdate=false;
    await assert.rejects(bounded(async tx=>{
      // Intercept only journal INSERT, after the real stage UPDATE. Inspect
      // exact tx-local row; throw instead of forwarding an unknown table.
      const broken=new Proxy(tx,{get(target,key){
        if(key==='insert')return (table:unknown)=>{
          if(table!==vkVideoMutationIntents)throw Error('UNEXPECTED_SYNTHETIC_INSERT_TABLE');
          return {values:()=>({returning:async()=>{
            const [inside]=await target.select().from(vkVideoPublicationStages)
              .where(eq(vkVideoPublicationStages.publicationId,foreign.publicationId));
            observedActualUpdate=inside.phase==='ALLOCATING'&&inside.revision===1&&inside.leaseId!==null;
            throw Error('SYNTHETIC_JOURNAL_INSERT_FAILURE');
          }})};
        };
        const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
      }});
      return advanceFixtureStage(broken,ref(foreign),foreignPre,beginAllocation());
    }),VkVideoStageStorageUnavailable);
    assert.equal(observedActualUpdate,true);assert.deepEqual(await stage(foreign),foreignPre);
    assert.deepEqual(await intents(foreign),[]);
    const unknown=await fixtureCommit(async()=>{
      assert.equal((await bounded(tx=>advanceFixtureStage(tx,ref(foreign),foreignPre,beginAllocation()))).kind,'STAGED');
      throw Error('SYNTHETIC_COMMIT_ACK_LOST');
    });
    assert.deepEqual(unknown,{kind:'HOLD',code:'COMMIT_NOT_CONFIRMED'});
    const persisted=await stage(foreign),[stored]=await intents(foreign);assertIntent(stored,persisted);
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(foreign),foreignPre,beginAllocation())),{kind:'HOLD',code:'STALE_FENCE'});
    assert.deepEqual(await stage(foreign),persisted);assert.deepEqual(await intents(foreign),[stored]);
    assert.deepEqual(await rowsFor(foreign),foreignGraph);assert.equal(fetches,0);
  }finally{
    release.resolve(undefined);
    await Promise.allSettled([writer,contender].filter((value):value is Promise<unknown>=>value!==undefined));
    await cleanOwnedFixtures();
  }
});

test('A4b2 native additive journal enforces restrictive FK, bounded uniqueness and explicit NULL-safe observation tuples', {timeout:45_000},async()=>{
  try{
    const g=await seed(),pre=await start(g);
    // Direct test-only rows prove schema constraints; runtime never writes
    // these observation fields or manufactures any late provider evidence.
    const at=pre.updatedAtMs, nonce=randomUUID();
    const alloc:IntentRow={publicationId:g.publicationId,kind:'ALLOCATE',nonce,intentRevision:1,issuedAtMs:at,
      leaseUntilMs:at+1000,scopeDigest:'a'.repeat(64),expectedGroupId:g.groupId,expectedVideoOwnerId:null,
      expectedVideoId:null,expectedAllocationNonce:null,unknownObservedAtMs:null,knownObservedAtMs:null,
      receiptOwnerId:null,receiptObjectId:null,conflictObservedAtMs:null};
    const upload:IntentRow={...alloc,kind:'UPLOAD',nonce:randomUUID(),intentRevision:3,expectedVideoOwnerId:-g.groupId,
      expectedVideoId:789,expectedAllocationNonce:nonce};
    const validKnown={...upload,unknownObservedAtMs:at+1500,knownObservedAtMs:at+2000,receiptOwnerId:-g.groupId,
      receiptObjectId:789,conflictObservedAtMs:at+2500}; // late shape accepted, not evidence
    for(const bad of [
      {...alloc,kind:'READ_VIDEO'},{...alloc,nonce:'00000000-0000-1000-8000-000000000001'},
      {...alloc,scopeDigest:'not-sha256'},{...alloc,intentRevision:0},{...alloc,intentRevision:47},
      {...alloc,expectedGroupId:0},{...alloc,expectedGroupId:Number.MAX_SAFE_INTEGER+1},
      {...alloc,issuedAtMs:-1},{...alloc,leaseUntilMs:at},{...alloc,leaseUntilMs:at+120001},
      {...alloc,expectedVideoId:1},{...upload,expectedVideoOwnerId:null},{...upload,expectedVideoId:null},
      {...upload,expectedAllocationNonce:null},{...upload,expectedVideoOwnerId:g.groupId},
      {...upload,expectedAllocationNonce:upload.nonce},{...upload,expectedVideoId:0},
      {...alloc,unknownObservedAtMs:at-1},{...alloc,knownObservedAtMs:at+1},
      {...alloc,receiptOwnerId:-g.groupId,receiptObjectId:789},{...alloc,conflictObservedAtMs:at+1},
      {...validKnown,receiptOwnerId:null},{...validKnown,receiptObjectId:null},{...validKnown,knownObservedAtMs:null},
      {...validKnown,receiptOwnerId:-g.groupId-1},{...validKnown,receiptObjectId:790},
      {...validKnown,unknownObservedAtMs:at+3000},{...validKnown,conflictObservedAtMs:at+1999},
      {...validKnown,knownObservedAtMs:at-1},{...validKnown,conflictObservedAtMs:Number.MAX_SAFE_INTEGER+1},
    ]){
      await assert.rejects(bounded(tx=>tx.insert(vkVideoMutationIntents).values(bad as typeof vkVideoMutationIntents.$inferInsert)),
        error=>{const e=sqlCode(error);return e?.code==='23514'&&!!e.constraint?.startsWith('vkvi_');});
      assert.deepEqual(await intents(g),[]);
    }
    await assert.rejects(bounded(tx=>tx.insert(vkVideoMutationIntents).values({...alloc,publicationId:randomUUID()})),
      error=>{const e=sqlCode(error);return e?.code==='23503'&&e.constraint==='vkvi_stage_fk';});
    await bounded(tx=>tx.insert(vkVideoMutationIntents).values([alloc,validKnown]));
    assert.deepEqual(await intents(g),[alloc,validKnown]);
    await assert.rejects(bounded(tx=>tx.insert(vkVideoMutationIntents).values({...alloc,nonce:randomUUID()})),
      error=>{const e=sqlCode(error);return e?.code==='23505'&&e.constraint==='vkvi_publication_kind_pk';});
    await assert.rejects(bounded(tx=>tx.delete(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,g.publicationId))),
      error=>{const e=sqlCode(error);return e?.code==='23503'&&e.constraint==='vkvi_stage_fk';});
    assert.deepEqual(await intents(g),[alloc,validKnown]);assert.deepEqual(await stage(g),pre);
    // Stage writer does not accept a pre-existing duplicate kind even
    // before the CAS; observation slots lack an actual evidence authority.
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),pre,beginAllocation())),{kind:'HOLD',code:'INTENT_MISMATCH'});
    assert.deepEqual(await stage(g),pre);assert.deepEqual(await intents(g),[alloc,validKnown]);
  }finally{await cleanOwnedFixtures();}
});


// A4b3 originals and observations are synthetic fixture values. No runtime
// proof maker, provider access, actual playback or customer publication.
type MutationKind=IntentRow['kind'];
async function prepareMutation(g:Seed,kind:MutationKind){
  const pre=await start(g),allocating=await move(g,pre,beginAllocation());
  if(kind==='ALLOCATE')return allocating;
  const allocated=await move(g,allocating,allocationResult(allocating));
  const uploading=await move(g,allocated,beginUpload(allocated));
  if(kind==='UPLOAD')return uploading;
  const processing=await move(g,uploading,{kind:'UPLOAD_RESULT',leaseId:uploading.lease!.id,
    evidence:{kind:'CONFIRMED',ownerId:-g.groupId,videoId:789,uploadAccepted:true}});
  assert.ok(processing.nextReadAt);await waitPast(processing.nextReadAt);
  const reading=await move(g,processing,{kind:'BEGIN_VIDEO_READ',leaseId:randomUUID(),authorization:null});
  const ready=await move(g,reading,{kind:'VIDEO_READ_RESULT',leaseId:reading.lease!.id,authorization:null,
    evidence:{kind:'READY',ownerId:-g.groupId,videoId:789,playbackVerified:true}});
  return move(g,ready,{kind:'BEGIN_WALL',leaseId:randomUUID(),authorization:null});
}
function knownFor(head:VkVideoStage){
  return {kind:'KNOWN' as const,ownerId:-head.scope.groupId,objectId:head.lease?.kind==='WALL_POST'?456:789};
}
function proofFor(head:VkVideoStage){
  return head.lease?.kind==='ALLOCATE'?{kind:'VERIFIED_IN_MEMORY',allocationNonce:head.lease.id,
    ownerId:-head.scope.groupId,videoId:789,expiresAtMs:head.deadlineAtMs}:undefined;
}
async function activeOriginal(tx:AuthTransaction,g:Seed,original:VkVideoOriginalMutation,value:unknown,proof?:unknown){
  const lock=await lockVkVideoStageGraph(tx,ref(g));if(lock.kind==='HOLD')return lock;
  return fixtureActiveObservation(tx,lock.snapshot,original,value,proof);
}
function commandFor(head:VkVideoStage):VkVideoStageCommand{
  if(head.lease?.kind==='ALLOCATE')return allocationResult(head);
  if(head.lease?.kind==='UPLOAD')return {kind:'UPLOAD_RESULT',leaseId:head.lease.id,
    evidence:{kind:'CONFIRMED',ownerId:-head.scope.groupId,videoId:789,uploadAccepted:true}};
  assert.equal(head.lease?.kind,'WALL_POST');
  return {kind:'WALL_RESULT',leaseId:head.lease!.id,evidence:{kind:'CONFIRMED',ownerId:-head.scope.groupId,postId:456}};
}
function knownRow(before:IntentRow,head:VkVideoStage,objectId:number):IntentRow{
  return {...before,knownObservedAtMs:head.updatedAtMs,receiptOwnerId:-head.scope.groupId,receiptObjectId:objectId};
}
test('A4b3 native all three mutations actual active-vs-original late CAS, both lock orders, duplicate and conflict nonreplay',{timeout:75_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_SYNTHETIC_FETCH');});
  try{
    // Independent fixtures, two wall readiness waits occur in parallel.
    const cases=await Promise.all((['ALLOCATE','UPLOAD','WALL_POST'] as const).flatMap(kind=>
      (['active','late'] as const).map(async first=>{
        const g=await seed(),head=await prepareMutation(g,kind);return {g,head,kind,first};
      })));
    const wallConflicts:{g:Seed;head:VkVideoStage;before:IntentRow[]}[]=[];
    for(const {g,head,kind,first} of cases){
      const original=fixtureOriginal(head),known=knownFor(head),proof=proofFor(head),before=await intents(g),graph=await rowsFor(g);
      const entered=deferred<number>(),release=deferred<void>();
      let writer:Promise<unknown>|undefined,contender:Promise<unknown>|undefined;
      const active=(tx:AuthTransaction)=>activeOriginal(tx,g,original,known,proof);
      const late=(tx:AuthTransaction)=>recordVkVideoOriginalObservationStorage(tx,original,known);
      try{
        writer=bounded(async tx=>{
          const outcome=await (first==='active'?active(tx):late(tx));
          assert.equal(outcome.kind,first==='active'?'STAGED':'RECORDED');
          const pid=await tx.execute<{pid:number}>(sql.raw('select pg_backend_pid() AS pid'));
          entered.resolve(pid.rows[0].pid);await release.promise;
        });
        void writer.catch(()=>{});
        const pid=await Promise.race([entered.promise,writer.then(()=>{throw Error('writer exited before gate');})]);
        assert.deepEqual(await stage(g),head);assert.deepEqual(await intents(g),before);
        contender=bounded(async tx=>first==='active'?late(tx):active(tx));void contender.catch(()=>{});
        let waiting=false;const deadline=Date.now()+3_000;
        while(Date.now()<deadline){
          const result=await getPool().query<{waiting:boolean}>(
            "select exists(select 1 from pg_stat_activity where wait_event_type='Lock' and $1=any(pg_blocking_pids(pid))) as waiting",[pid]);
          if(result.rows[0].waiting){waiting=true;break;}
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        assert.equal(waiting,true,kind+' '+first+' actual PostgreSQL lock wait');
        release.resolve(undefined);await writer;
        const actual=await stage(g),rows=await intents(g),observed=rows.at(-1),issued=before.at(-1);
        assert.ok(observed&&issued);
        assert.deepEqual(rows.slice(0,-1),before.slice(0,-1));assert.ok(observed.knownObservedAtMs!==null);
        assert.deepEqual(observed,{...issued,knownObservedAtMs:observed.knownObservedAtMs,
          receiptOwnerId:known.ownerId,receiptObjectId:known.objectId});
        if(first==='active'){
          assert.deepEqual(await contender,{kind:'UNCHANGED',state:'KNOWN'});
          assert.equal(actual.phase,kind==='ALLOCATE'?'ALLOCATED':kind==='UPLOAD'?'PROCESSING':'WALL_READBACK');
          assert.deepEqual(observed,knownRow(issued,actual,known.objectId));
        }else{
          assert.deepEqual(await contender,{kind:'HOLD',code:'OBSERVATION_ALREADY_RECORDED'});
          assert.deepEqual(actual,head);
          // Even exact A2 positive result shape from the old leased row
          // cannot bypass the combined first-observation gate.
          await bounded(async tx=>{
            const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
            const projection=fixtureTransitionProjection(lock.snapshot,head,commandFor(head));assert.ok(projection);
            assert.deepEqual(await persistVkVideoStageProjection(tx,lock.snapshot,projection),{kind:'HOLD',code:'INVALID_PROJECTION'});
          });
          assert.deepEqual(await stage(g),head);assert.deepEqual(await intents(g),rows);
        }
        assert.deepEqual(await bounded(late),{kind:'UNCHANGED',state:'KNOWN'});
        assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,{kind:'UNKNOWN'})),{kind:'UNCHANGED',state:'KNOWN'});
        assert.deepEqual(await intents(g),rows);
        const differing={...known,objectId:known.objectId+1};
        if(kind==='UPLOAD'){
          assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,differing)),{kind:'HOLD',code:'OBSERVATION_INVALID'});
          assert.deepEqual(await intents(g),rows);
        }else{
          assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,differing)),{kind:'RECORDED',state:'CONFLICT'});
          const conflicted=await intents(g),last=conflicted.at(-1);assert.ok(last&&last.conflictObservedAtMs!==null);
          assert.deepEqual(last,{...observed,conflictObservedAtMs:last.conflictObservedAtMs});
          for(const again of [known,differing,{...known,objectId:known.objectId+2},{kind:'UNKNOWN'}])
            assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,again)),{kind:'UNCHANGED',state:'CONFLICT'});
          assert.deepEqual(await intents(g),conflicted);
          if(first==='active'&&kind==='ALLOCATE')
            assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),actual,beginUpload(actual))),{kind:'HOLD',code:'INTENT_MISMATCH'});
          if(first==='active'&&kind==='WALL_POST')wallConflicts.push({g,head:actual,before:conflicted});
        }
        if(first==='late'){
          const retained=await intents(g),stopped=await move(g,head,{kind:'STOP',reason:'CANCEL_REQUESTED'});
          assert.equal(stopped.phase,'AMBIGUOUS_DELIVERY');assert.deepEqual(await intents(g),retained);
        }
        assert.deepEqual(await rowsFor(g),graph);
      }finally{
        release.resolve(undefined);
        await Promise.allSettled([writer,contender].filter((v):v is Promise<unknown>=>v!==undefined));
      }
    }
    for(const {g,head,before} of wallConflicts){
      assert.ok(head.nextReadAt);await waitPast(head.nextReadAt);
      assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),head,{kind:'BEGIN_WALL_READ',leaseId:randomUUID(),authorization:null})),{kind:'HOLD',code:'INTENT_MISMATCH'});
      assert.deepEqual(await stage(g),head);assert.deepEqual(await intents(g),before);
    }
    assert.equal(fetches,0);
  }finally{await cleanOwnedFixtures();}
});

test('A4b3 native unknown first, late known, wrong identity/clock, revoked/rebound graph and exact expiry preservation',{timeout:65_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_SYNTHETIC_FETCH');});
  try{
    const g=await seed(),head=await prepareMutation(g,'UPLOAD'),original=fixtureOriginal(head),before=await intents(g);
    // Active uncertainty is a real synthetic A2 decision, not a proof of
    // upload acceptance. Later positive observation never upgrades it.
    assert.equal((await bounded(tx=>activeOriginal(tx,g,original,{kind:'UNKNOWN'}))).kind,'STAGED');
    const uncertain=await stage(g),[allocation,unknown]=await intents(g);
    assert.equal(uncertain.phase,'UPLOAD_UNCERTAIN');assert.equal(uncertain.uploadConfirmed,false);
    assert.deepEqual(allocation,before[0]);assert.deepEqual(unknown,{...before[1],unknownObservedAtMs:uncertain.updatedAtMs});
    assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,knownFor(head))),{kind:'RECORDED',state:'KNOWN'});
    const enriched=await intents(g);assert.ok(enriched[1].knownObservedAtMs!==null);
    assert.deepEqual(enriched[1],{...unknown,knownObservedAtMs:enriched[1].knownObservedAtMs,receiptOwnerId:-g.groupId,receiptObjectId:789});
    assert.deepEqual(await stage(g),uncertain);
    assert.ok(uncertain.nextReadAt);await waitPast(uncertain.nextReadAt);
    const reading=await move(g,uncertain,{kind:'BEGIN_VIDEO_READ',leaseId:randomUUID(),authorization:null});
    const reviewed=await move(g,reading,{kind:'VIDEO_READ_RESULT',leaseId:reading.lease!.id,authorization:null,
      evidence:{kind:'READY',ownerId:-g.groupId,videoId:789,playbackVerified:true}});
    assert.equal(reviewed.phase,'REVIEW_REQUIRED');assert.equal(reviewed.uploadConfirmed,false);
    assert.deepEqual(await intents(g),enriched);

    const orphan=await seed(),active=await prepareMutation(orphan,'ALLOCATE'),origin=fixtureOriginal(active),known=knownFor(active);
    const other=await seed(),foreign=await prepareMutation(other,'ALLOCATE'),foreignBefore=await intents(other);
    const baseline=await intents(orphan);
    // Direct active entry does not accept a missing or nonliteral live
    // authority even though the underlying A2 finish accepts shape.
    for(const mode of [null,'blocked','LIVE','live','stale']){
      await bounded(async tx=>{
        const lock=await lockVkVideoStageGraph(tx,ref(orphan));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
        const auth=mode===null?null:{scope:lock.snapshot.scope,checkedAtMs:lock.snapshot.nowMs-(mode==='stale'?1:0),
          publicationStatus:'PUBLISHING',publicationMode:mode==='stale'?'live':mode,featureEnabled:true,appVideoApproved:true,
          videoGrantVerified:mode!=='live',communityControlVerified:true,connectionVerified:true,
          manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
        assert.deepEqual(await persistVkVideoMutationObservationStorage(tx,lock.snapshot,origin,known,auth,proofFor(active)),
          {kind:'HOLD',code:'AUTHORIZATION_REQUIRED'});
      });
    }
    await assert.rejects(bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(orphan));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      await tx.update(posts).set({baseText:'Synthetic stale receipt graph'}).where(eq(posts.id,orphan.postId));
      assert.deepEqual(await fixtureActiveObservation(tx,lock.snapshot,origin,known,proofFor(active)),{kind:'HOLD',code:'STALE_FENCE'});
      throw Error('SYNTHETIC_ACTIVE_GRAPH_ROLLBACK');
    }),/SYNTHETIC_ACTIVE_GRAPH_ROLLBACK/);
    for(const bad of [
      {...origin,scope:{...origin.scope,userId:other.userId}},
      {...origin,scope:{...origin.scope,targetId:randomUUID()}},
      {...origin,scope:{...origin.scope,attempt:2}},
      {...origin,scope:{...origin.scope,contentFingerprint:'e'.repeat(64)}},
      {...origin,identity:{...origin.identity,nonce:randomUUID()}},
      {...origin,identity:{...origin.identity,expectedGroupId:44}},
      {...origin,identity:{...origin.identity,kind:'UPLOAD' as const}},
    ])assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,bad,known)),{kind:'HOLD',code:'INTENT_MISMATCH'});
    for(const bad of [{...known,ownerId:-orphan.groupId-1},{...known,objectId:0},{...known,objectId:'789'},{...known,providerProof:true}])
      assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,origin,bad)),{kind:'HOLD',code:'OBSERVATION_INVALID'});
    assert.deepEqual(await intents(orphan),baseline);assert.deepEqual(await intents(other),foreignBefore);assert.deepEqual(await stage(other),foreign);
    // Valid shape but future first unknown time: no rewriting or clamping
    // to fabricate a chronological known receipt (test-only raw setup).
    const future=Date.now()+60_000;
    await bounded(tx=>tx.update(vkVideoMutationIntents).set({unknownObservedAtMs:future}).where(eq(vkVideoMutationIntents.publicationId,orphan.publicationId)));
    const futureRow=await intents(orphan);
    assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,origin,known)),{kind:'HOLD',code:'OBSERVATION_INVALID'});
    assert.deepEqual(await intents(orphan),futureRow);
    await bounded(tx=>tx.update(vkVideoMutationIntents).set({unknownObservedAtMs:null}).where(eq(vkVideoMutationIntents.publicationId,orphan.publicationId)));
    // Original receipt still recordable after actual graph invalidation or
    // different visible attempt. Do not query current destination/media.
    await bounded(async tx=>{
      await tx.update(users).set({accessState:'BLOCKED'}).where(eq(users.id,orphan.userId));
      await tx.update(socialAccounts).set({enabled:false,connectionGeneration:5,providerAccountId:'-999'}).where(eq(socialAccounts.id,orphan.accountId));
      await tx.delete(postMedia).where(eq(postMedia.postId,orphan.postId));
      await tx.update(publications).set({status:'FAILED',attemptCount:2}).where(eq(publications.id,orphan.publicationId));
    });
    const detached=await rowsFor(orphan);
    assert.deepEqual(await bounded(tx=>activeOriginal(tx,orphan,origin,known,proofFor(active))),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,origin,known)),{kind:'RECORDED',state:'KNOWN'});
    assert.deepEqual(await stage(orphan),active);assert.deepEqual(await rowsFor(orphan),detached);
    assert.deepEqual(await intents(other),foreignBefore);

    // Short valid A2 upload proof; wait beyond actual lease, then authentic
    // original observation is journal-only. Exact EXPIRE retains its fact.
    const e=await seed(),pre=await start(e),allocating=await move(e,pre,beginAllocation());
    const allocated=await move(e,allocating,allocationResult(allocating));
    await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(e));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(lock.snapshot,allocated,beginUpload(allocated,lock.snapshot.nowMs+1500));assert.ok(p);
      assert.equal((await persistVkVideoStageProjection(tx,lock.snapshot,p)).kind,'STAGED');
    });
    const expired=await stage(e),expiredOrigin=fixtureOriginal(expired);assert.ok(expired.lease);await waitPast(expired.lease.untilMs);
    assert.deepEqual(await bounded(tx=>activeOriginal(tx,e,expiredOrigin,knownFor(expired))),{kind:'HOLD',code:'STALE_FENCE'});
    assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,expiredOrigin,knownFor(expired))),{kind:'RECORDED',state:'KNOWN'});
    const kept=await intents(e),ended=await move(e,expired,{kind:'EXPIRE'});
    assert.equal(ended.phase,'UPLOAD_UNCERTAIN');assert.deepEqual(await intents(e),kept);assert.equal(ended.uploadConfirmed,false);
    assert.equal(fetches,0);
  }finally{await cleanOwnedFixtures();}
});


test('A4b3 native observation CAS fault rollback after actual stage update and unknown commit nonreplay',{timeout:35_000},async()=>{
  try{
    const g=await seed(),head=await prepareMutation(g,'ALLOCATE'),original=fixtureOriginal(head),before=await intents(g);
    const known=knownFor(head),proof=proofFor(head),graph=await rowsFor(g);
    for(const mode of ['zero','throw'] as const){
      let sawRealUpdate=false;
      await assert.rejects(bounded(async tx=>{
        const broken=new Proxy(tx,{get(target,key){
          if(key==='update')return (table:unknown)=>{
            if(table===vkVideoPublicationStages)return target.update(vkVideoPublicationStages);
            if(table!==vkVideoMutationIntents)throw Error('UNEXPECTED_SYNTHETIC_UPDATE_TABLE');
            return {set:()=>({where:()=>({returning:async()=>{
              const [inside]=await target.select().from(vkVideoPublicationStages)
                .where(eq(vkVideoPublicationStages.publicationId,g.publicationId));
              sawRealUpdate=inside.phase==='ALLOCATED'&&inside.revision===2&&inside.leaseId===null;
              if(mode==='throw')throw Error('SYNTHETIC_OBSERVATION_CAS_FAILURE');
              return []; // inject lost journal CAS outcome after actual stage CAS
            }})})};
          };
          const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
        }});
        return activeOriginal(broken,g,original,known,proof);
      }),VkVideoStageStorageUnavailable);
      assert.equal(sawRealUpdate,true);assert.deepEqual(await stage(g),head);
      assert.deepEqual(await intents(g),before);assert.deepEqual(await rowsFor(g),graph);
    }
    const unknown=await fixtureCommit(async()=>{
      assert.equal((await bounded(tx=>activeOriginal(tx,g,original,known,proof))).kind,'STAGED');
      throw Error('SYNTHETIC_COMMIT_ACK_LOST');
    });
    assert.deepEqual(unknown,{kind:'HOLD',code:'COMMIT_NOT_CONFIRMED'});
    const selected=await stage(g),rows=await intents(g);
    assert.deepEqual(rows,[knownRow(before[0],selected,known.objectId)]);
    assert.equal(selected.phase,'ALLOCATED');
    assert.deepEqual(await bounded(tx=>activeOriginal(tx,g,original,known,proof)),{kind:'HOLD',code:'STALE_FENCE'});
    assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,known)),{kind:'UNCHANGED',state:'KNOWN'});
    assert.deepEqual(await stage(g),selected);assert.deepEqual(await intents(g),rows);assert.deepEqual(await rowsFor(g),graph);

    const other=await seed(),leased=await prepareMutation(other,'ALLOCATE'),late=fixtureOriginal(leased);
    await assert.rejects(async()=>{
      assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,late,{kind:'UNKNOWN'})),{kind:'RECORDED',state:'UNKNOWN'});
      throw Error('SYNTHETIC_LATE_ACK_LOST');
    },/SYNTHETIC_LATE_ACK_LOST/);
    const stored=await intents(other);assert.ok(stored[0].unknownObservedAtMs!==null);
    assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,late,{kind:'UNKNOWN'})),{kind:'UNCHANGED',state:'UNKNOWN'});
    assert.deepEqual(await intents(other),stored);assert.deepEqual(await stage(other),leased);
    // Late UNKNOWN means subsequent active first-known cannot promote,
    // even if the exact active scope and unexpired lease still match.
    assert.deepEqual(await bounded(tx=>activeOriginal(tx,other,late,knownFor(leased),proofFor(leased))),
      {kind:'HOLD',code:'OBSERVATION_ALREADY_RECORDED'});
    assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,late,knownFor(leased))),{kind:'RECORDED',state:'KNOWN'});
    const enriched=await intents(other);assert.equal(enriched[0].unknownObservedAtMs,stored[0].unknownObservedAtMs);
    assert.ok(enriched[0].knownObservedAtMs!==null);assert.deepEqual(await stage(other),leased);
    assert.deepEqual(await bounded(tx=>activeOriginal(tx,other,late,knownFor(leased),proofFor(leased))),
      {kind:'HOLD',code:'OBSERVATION_ALREADY_RECORDED'});
    const stopped=await move(other,leased,{kind:'STOP',reason:'CANCEL_REQUESTED'});
    assert.equal(stopped.phase,'AMBIGUOUS_DELIVERY');assert.deepEqual(await intents(other),enriched);
  }finally{await cleanOwnedFixtures();}
});


// Regression for real A4b2 historical heads: the prior implementation
// could write late KNOWN rows on a positive-looking old A2 head, then a
// valid EXPIRE moved updatedAtMs and accidentally certified those rows.
// Emulate only the old journal shape in admitted synthetic fixtures;
// none of these are actual provider observations or user records.
async function clearHistoricalObservations(g:Seed){
  await bounded(tx=>tx.update(vkVideoMutationIntents).set({
    unknownObservedAtMs:null,knownObservedAtMs:null,receiptOwnerId:null,receiptObjectId:null,conflictObservedAtMs:null,
  }).where(eq(vkVideoMutationIntents.publicationId,g.publicationId)));
}
async function historicalVideoHead(ready:boolean){
  const g=await seed(),initial=await start(g),allocating=await move(g,initial,beginAllocation());
  const allocated=await move(g,allocating,allocationResult(allocating));
  const uploading=await move(g,allocated,beginUpload(allocated));
  const processing=await move(g,uploading,commandFor(uploading));
  assert.ok(processing.nextReadAt);await waitPast(processing.nextReadAt);
  const reading=await move(g,processing,{kind:'BEGIN_VIDEO_READ',leaseId:randomUUID(),authorization:null});
  const head=ready?await move(g,reading,{kind:'VIDEO_READ_RESULT',leaseId:reading.lease!.id,authorization:null,
    evidence:{kind:'READY',ownerId:-g.groupId,videoId:789,playbackVerified:true}}):reading;
  await clearHistoricalObservations(g);
  return {g,head,originals:[fixtureOriginal(allocating),fixtureOriginal(uploading)],
    observations:[knownFor(allocating),knownFor(uploading)],rows:await intents(g),graph:await rowsFor(g)};
}
test('A4b3 historical positive heads cannot acquire first late receipts or launder them through actual read EXPIRE',{timeout:90_000},async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_SYNTHETIC_FETCH');});
  try{
    // One old A4b2 PROCESSING_READ_IN_FLIGHT and one VIDEO_READY; prepare
    // the initial 10s read delay independently in parallel.
    const [reading,ready]=await Promise.all([historicalVideoHead(false),historicalVideoHead(true)]);
    for(const fixture of [reading,ready]){
      assert.equal(fixture.rows.length,2);
      assert.ok(fixture.rows.every(row=>row.unknownObservedAtMs===null&&row.knownObservedAtMs===null&&row.receiptOwnerId===null));
      for(let index=0;index<fixture.originals.length;index++){
        const original=fixture.originals[index],known=fixture.observations[index];
        // The fresh late observation is rejected independently of time.
        for(const value of [known,{kind:'UNKNOWN'}])
          assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,value)),
            {kind:'HOLD',code:'HISTORICAL_PROGRESS_UNPROVEN'});
      }
      assert.deepEqual(await intents(fixture.g),fixture.rows);
      assert.deepEqual(await stage(fixture.g),fixture.head);
    }
    await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(ready.g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(lock.snapshot,ready.head,{kind:'BEGIN_WALL',leaseId:randomUUID(),authorization:null});
      assert.ok(p,'actual A2 wall proposal exists; journal gate must deny it');
      assert.deepEqual(await persistVkVideoStageProjection(tx,lock.snapshot,p),{kind:'HOLD',code:'INTENT_MISMATCH'});
    });
    assert.deepEqual(await intents(ready.g),ready.rows);assert.deepEqual(await stage(ready.g),ready.head);

    // Immediate-successor same-ms potential: historical ALLOCATED head
    // with an unobserved allocation journal. Its first late observation
    // cannot be written even if the storage clock were identical to the
    // head's updatedAt (the exact-time collision is also replayed in the
    // hosted pure helper witness; gate runs before DB observation clock).
    const g=await seed(),pre=await start(g),allocating=await move(g,pre,beginAllocation());
    const allocated=await move(g,allocating,allocationResult(allocating)),original=fixtureOriginal(allocating);
    await clearHistoricalObservations(g);
    const originalRows=await intents(g);
    assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,knownFor(allocating))),
      {kind:'HOLD',code:'HISTORICAL_PROGRESS_UNPROVEN'});
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(g),allocated,beginUpload(allocated))),
      {kind:'HOLD',code:'INTENT_MISMATCH'});
    assert.deepEqual(await stage(g),allocated);assert.deepEqual(await intents(g),originalRows);

    // Real model EXPIRE after original read lease duration, no raw clock
    // changes. This moves the scalar head updatedAt exactly as the RED.
    assert.equal(reading.head.phase,'PROCESSING_READ_IN_FLIGHT');assert.ok(reading.head.lease);
    await waitPast(reading.head.lease.untilMs);
    const afterExpiry=await move(reading.g,reading.head,{kind:'EXPIRE'});
    assert.equal(afterExpiry.phase,'PROCESSING');assert.ok(afterExpiry.updatedAtMs>reading.head.updatedAtMs);
    assert.ok(afterExpiry.nextReadAt);
    assert.deepEqual(await intents(reading.g),reading.rows);
    for(let index=0;index<reading.originals.length;index++)
      assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,reading.originals[index],reading.observations[index])),
        {kind:'HOLD',code:'HISTORICAL_PROGRESS_UNPROVEN'});
    await waitPast(afterExpiry.nextReadAt);
    await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(reading.g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(lock.snapshot,afterExpiry,{kind:'BEGIN_VIDEO_READ',leaseId:randomUUID(),authorization:null});
      assert.ok(p,'actual A2 due read proposal exists after EXPIRE; journal gate must deny it');
      assert.deepEqual(await persistVkVideoStageProjection(tx,lock.snapshot,p),{kind:'HOLD',code:'INTENT_MISMATCH'});
    });
    assert.deepEqual(await stage(reading.g),afterExpiry);assert.deepEqual(await intents(reading.g),reading.rows);
    assert.deepEqual(await rowsFor(reading.g),reading.graph);assert.deepEqual(await rowsFor(ready.g),ready.graph);

    // Terminal manual-review path can preserve genuinely received original
    // late facts without activating anything. No fabricated UNKNOWN times.
    const stopped=await move(reading.g,afterExpiry,{kind:'STOP',reason:'CANCEL_REQUESTED'});
    assert.equal(stopped.phase,'REVIEW_REQUIRED');
    for(let index=0;index<reading.originals.length;index++)
      assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,reading.originals[index],reading.observations[index])),
        {kind:'RECORDED',state:'KNOWN'});
    const terminalRows=await intents(reading.g);
    assert.ok(terminalRows.every(row=>row.unknownObservedAtMs===null&&row.knownObservedAtMs!==null));
    assert.deepEqual(await stage(reading.g),stopped);assert.deepEqual(await rowsFor(reading.g),reading.graph);
    assert.deepEqual(await bounded(tx=>advanceFixtureStage(tx,ref(reading.g),stopped,{kind:'BEGIN_WALL',leaseId:randomUUID(),authorization:null})),
      {kind:'HOLD',code:'INVALID_PROJECTION'});
    assert.deepEqual(await intents(reading.g),terminalRows);
    assert.equal(fetches,0);
  }finally{await cleanOwnedFixtures();}
});


// Uses the admitted disposable fixture only. This proves an exact stored
// stage can be formatted from its locked graph, NOT a provider dispatch.
test('native locked graph wrapper formats after durable stage commit and cannot become send authority',async()=>{
  try{
    const g=await seed();
    assert.equal((await fixtureCommit(()=>bounded(tx=>insertFixtureStage(tx,ref(g))))).kind,'COMMITTED_STORAGE_ONLY');
    const effect=await bounded(async tx=>{
      const locked=await lockVkVideoStageGraph(tx,ref(g));assert.equal(locked.kind,'LOCKED');
      const snapshot=locked.snapshot,current=snapshot.current;assert.ok(current);
      const authorization={scope:snapshot.scope,checkedAtMs:snapshot.nowMs,publicationStatus:'PUBLISHING',publicationMode:'live',
        featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,
        manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
      const d=advanceVkVideoStage(current,vkVideoStageFence(current),snapshot.nowMs,{kind:'BEGIN_ALLOCATION',leaseId:randomUUID(),authorization});
      assert.equal(d.kind,'APPLY');assert.ok(d.effectAfterCommit);
      assert.equal((await persistVkVideoStageProjection(tx,snapshot,{previous:current,next:d.next})).kind,'STAGED');
      assert.deepEqual(await formatLockedVkVideoEffectForReview(tx,snapshot,d.effectAfterCommit),{kind:'HOLD',code:'VK_VIDEO_WIRE_FENCE'});
      return d.effectAfterCommit; // formatting only; transaction resolves first
    });
    await bounded(async tx=>{
      const locked=await lockVkVideoStageGraph(tx,ref(g));assert.equal(locked.kind,'LOCKED');
      assert.doesNotMatch(JSON.stringify(locked.snapshot),/Synthetic content fixture|fixture.mp4|storageKey|token/);
      const formatted=await formatLockedVkVideoEffectForReview(tx,locked.snapshot,effect);
      assert.equal(formatted.kind,'FORMAT_ONLY');assert.equal(formatted.sendAllowed,false);
      assert.equal(formatted.request.kind,'METHOD');
      assert.equal(formatted.request.method,'video.save');
      assert.deepEqual(Object.fromEntries(new URLSearchParams(formatted.request.form)),{group_id:String(g.groupId),wallpost:'0',auto_publish:'0'});
      assert.deepEqual(await formatLockedVkVideoEffectForReview(tx,locked.snapshot,effect),{kind:'HOLD',code:'VK_VIDEO_WIRE_FENCE'});
    });
    assert.equal((await stage(g)).phase,'ALLOCATING');
  }finally{await cleanOwnedFixtures();}
});

// The parser-to-storage bridge is exercised only with a synthetic admitted
// fixture response and explicit fixture-only authority. The matching
// reservation fact is retained even though upload transport is still HOLD.
test('native exact response review persists original reservation identity without authorizing upload or late progression',async t=>{
  let fetches=0;t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('UNEXPECTED_SYNTHETIC_FETCH');});
  try {
    for(const late of [false,true]){
      const g=await seed(),pre=await start(g);
      // Actual transaction resolution precedes construction of the process-
      // local response expectation. Still no real handoff or provider proof.
      const d=await bounded(async tx=>{
        const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
        const snap=lock.snapshot;assert.deepEqual(snap.current,pre);
        const authority={scope:snap.scope,checkedAtMs:snap.nowMs,publicationStatus:'PUBLISHING',publicationMode:'live',
          featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,
          manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
        const decision=advanceVkVideoStage(pre,vkVideoStageFence(pre),snap.nowMs,{kind:'BEGIN_ALLOCATION',leaseId:randomUUID(),authorization:authority});
        assert.equal(decision.kind,'APPLY');if(decision.kind!=='APPLY')throw Error('fixture decision');
        assert.ok(decision.effectAfterCommit);
        assert.equal((await persistVkVideoStageProjection(tx,snap,{previous:pre,next:decision.next})).kind,'STAGED');
        return decision;
      });
      const head=d.next;assert.deepEqual(await stage(g),head);
      const review=prepareVkVideoReplyReview(head,d.effectAfterCommit,head.updatedAtMs);
      assert.equal(review.kind,'REVIEW_ONLY');if(review.kind!=='REVIEW_ONLY')throw Error('fixture reply review');
      const original=fixtureOriginal(head),before=await rowsFor(g),originalJournal=await intents(g);
      assert.equal(originalJournal.length,1);assertIntent(originalJournal[0],head);
      const terminal=late?await move(g,head,{kind:'STOP',reason:'AUTHORIZATION_CHANGED'}):null;
      const secret='SYNTHETIC_SIGNED_UPLOAD_DO_NOT_STORE';
      const observed=consumeVkVideoReplyReview(review.ticket,200,{response:{owner_id:-g.groupId,video_id:789,
        upload_url:'https://synthetic.invalid/upload?opaque='+secret}});
      assert.equal(observed.kind,'MUTATION_REVIEW');if(observed.kind!=='MUTATION_REVIEW')throw Error('fixture response observation');
      assert.equal(observed.mutation,'ALLOCATE');assert.deepEqual(observed.fence,vkVideoStageFence(head));
      assert.equal(observed.sendAllowed,false);assert.equal(observed.canRetryMutation,false);
      assert.equal(observed.diagnostic,'VK_VIDEO_UPLOAD_ORIGIN_UNVERIFIED');
      const fact:VkVideoMutationObservation=observed.observation;
      assert.deepEqual(fact,{kind:'KNOWN',ownerId:-g.groupId,objectId:789});
      assert.doesNotMatch(JSON.stringify(observed),new RegExp(secret+'|uploadProof|upload_url'));
      assert.equal(consumeVkVideoReplyReview(review.ticket,200,{}).kind,'HOLD');
      if(late){
        assert.equal(terminal?.phase,'AMBIGUOUS_DELIVERY');
        assert.deepEqual(await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,fact)),{kind:'RECORDED',state:'KNOWN'});
        assert.deepEqual(await stage(g),terminal,'terminal stage must not be revived by original late fact');
      }else{
        assert.equal((await bounded(tx=>activeOriginal(tx,g,original,fact))).kind,'STAGED');
        const retained=await stage(g);
        assert.equal(retained.phase,'REVIEW_REQUIRED');assert.equal(retained.reason,'ALLOCATION_UPLOAD_PROOF_MISSING');assert.equal(retained.video?.videoId,789);
      }
      const journal=await intents(g);assert.equal(journal.length,1);assert.equal(journal[0].nonce,head.lease?.id);
      assert.equal(journal[0].receiptOwnerId,-g.groupId);assert.equal(journal[0].receiptObjectId,789);
      assert.notEqual(journal[0].knownObservedAtMs,null);assert.equal(journal[0].unknownObservedAtMs,null);
      assert.doesNotMatch(JSON.stringify(journal),new RegExp(secret));
      const after=await rowsFor(g);assert.deepEqual(after,before);
      assert.equal(after.pub[0].status,'PUBLISHING');assert.equal(after.pub[0].providerRemoteId,null);
      assert.equal(fetches,0);
    }
  }finally{await cleanOwnedFixtures();}
});

// Product-shell storage tests. Same admitted disposable DB; the proof object
// is fixture-only. No runtime grant issuer, transport or real publication.
test('native fresh runtime claim requires actual SCHEDULED/QUEUED state and atomically claims attempt one',async()=>{
  const runtime=await import('../lib/server/vk-video/stage-repository.ts');
  try{
    const g=await seed();
    const first=await bounded(async tx=>{
      const lock=await lockFreshVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const fresh=runtime.readVkVideoFreshClaimContext(tx,lock.snapshot);assert.equal(fresh?.publicationStatus,'SCHEDULED');assert.equal(fresh?.priorAttempt,0);
      const a={...fresh,publicationStatus:'PUBLISHING',publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
      return runtime.persistFreshVkVideoStageClaim(tx,lock.snapshot,a);
    });
    assert.deepEqual(first,{kind:'HOLD',code:'AUTHORIZATION_REQUIRED'});assert.equal(await rawStage(g),undefined);assert.equal((await rowsFor(g)).pub[0].attemptCount,0);
    const claimed=await bounded(async tx=>{
      const lock=await lockFreshVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const fresh=runtime.readVkVideoFreshClaimContext(tx,lock.snapshot);assert.ok(fresh);
      const a={...fresh,publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
      return runtime.persistFreshVkVideoStageClaim(tx,lock.snapshot,a);
    });
    assert.deepEqual(claimed,{kind:'STAGED',phase:'PRECHECK',revision:0});assert.equal((await rowsFor(g)).pub[0].status,'PUBLISHING');assert.equal((await rowsFor(g)).pub[0].attemptCount,1);assert.equal((await intents(g)).length,0);
    assert.equal((await bounded(tx=>lockFreshVkVideoStageGraph(tx,ref(g)))).kind,'HOLD');
  }finally{await cleanOwnedFixtures();}
});
test('native original-only quarantine survives owner block, settles terminal and retains late allocation journal without retry',async()=>{
  const runtime=await import('../lib/server/vk-video/stage-repository.ts');
  try{
    const g=await seed(),pre=await start(g),a=await move(g,pre,beginAllocation()),original=fixtureOriginal(a);assert.equal(a.phase,'ALLOCATING');
    await bounded(tx=>tx.update(users).set({accessState:'BLOCKED'}).where(eq(users.id,g.userId)));
    assert.equal((await bounded(tx=>lockVkVideoStageGraph(tx,ref(g)))).kind,'HOLD');
    assert.equal((await bounded(tx=>runtime.quarantineOriginalVkVideoStage(tx,g.publicationId,'AUTHORIZATION_CHANGED'))).kind,'STAGED');
    const ended=await stage(g);assert.equal(ended.phase,'AMBIGUOUS_DELIVERY');const pub=(await rowsFor(g)).pub[0];assert.equal(pub.status,'FAILED');assert.equal(pub.providerErrorCode,'AMBIGUOUS_DELIVERY');assert.equal(pub.nextRetryAt,null);assert.equal(pub.providerRemoteId,null);
    assert.equal((await bounded(tx=>recordVkVideoOriginalObservationStorage(tx,original,{kind:'KNOWN',ownerId:-g.groupId,objectId:789}))).kind,'RECORDED');
    assert.deepEqual(await stage(g),ended);assert.equal((await rowsFor(g)).pub[0].status,'FAILED');assert.equal((await intents(g)).length,1);
    assert.equal((await bounded(tx=>runtime.quarantineOriginalVkVideoStage(tx,g.publicationId,'AUTHORIZATION_CHANGED'))).kind,'HOLD');
  }finally{await cleanOwnedFixtures();}
});
test('native product terminal projection failure rolls back stage and publication together',async()=>{
  const runtime=await import('../lib/server/vk-video/stage-repository.ts');
  try{
    const g=await seed(),pre=await start(g);const before=(await rowsFor(g)).pub[0];
    await assert.rejects(bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const p=fixtureTransitionProjection(lock.snapshot,pre,{kind:'STOP',reason:'FEATURE_DISABLED'});assert.ok(p);
      const stored=await persistVkVideoStageProjection(tx,lock.snapshot,p);assert.equal(stored.kind,'STAGED');
      // Deliberately conflict with the original publication CAS after the stage write.
      await tx.update(publications).set({providerErrorCode:'SYNTHETIC_CONFLICT',providerRemoteId:'SYNTHETIC_RECEIPT'}).where(eq(publications.id,g.publicationId));
      await runtime.projectVkVideoRuntimeTerminal(tx,lock.snapshot,stored);
    }),VkVideoStageStorageUnavailable);
    assert.deepEqual(await stage(g),pre);assert.deepEqual((await rowsFor(g)).pub[0],before);
  }finally{await cleanOwnedFixtures();}
});

test('native final exact synthetic wall read projects PUBLISHED and canonical wall receipt atomically',{timeout:35_000},async()=>{
  const runtime=await import('../lib/server/vk-video/stage-repository.ts');
  try{
    const g=await seed(),wall=await prepareMutation(g,'WALL_POST'),waiting=await move(g,wall,commandFor(wall));
    const reading=await move(g,waiting,{kind:'BEGIN_WALL_READ',leaseId:randomUUID(),authorization:null});
    await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const snap=lock.snapshot,authority={scope:snap.scope,checkedAtMs:snap.nowMs,publicationStatus:'PUBLISHING',publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
      const stored=await runtime.persistVkVideoReadObservationStorage(tx,snap,reading,{kind:'WALL_READ_RESULT',leaseId:reading.lease!.id,evidence:{kind:'VERIFIED',ownerId:-g.groupId,postId:456,fromId:-g.groupId,attachmentOwnerId:-g.groupId,attachmentVideoId:789,exactlyOneExpectedVideo:true,playbackVerified:true}},authority);
      assert.equal(stored.kind,'STAGED');assert.equal((await runtime.projectVkVideoRuntimeTerminal(tx,snap,stored)).kind,'STAGED');
    });
    const final=await stage(g),pub=(await rowsFor(g)).pub[0];assert.equal(final.phase,'PUBLISHED');assert.equal(pub.status,'PUBLISHED');assert.equal(pub.providerRemoteId,`-${g.groupId}_456`);assert.equal(pub.providerUrl,`https://vk.com/wall-${g.groupId}_456`);assert.equal(pub.analyticsDestinationId,String(-g.groupId));assert.equal(pub.publishedAt?.getTime(),final.confirmedAtMs);assert.equal(pub.nextRetryAt,null);
    assert.equal((await intents(g)).length,3);assert.equal((await bounded(tx=>runtime.quarantineOriginalVkVideoStage(tx,g.publicationId,'FEATURE_DISABLED'))).kind,'HOLD');
  }finally{await cleanOwnedFixtures();}
});

test('native committed effect verification binds durable journal and derived title even without a timestamp change',async()=>{
  const runtime=await import('../lib/server/vk-video/stage-repository.ts');
  try{
    const g=await seed();await bounded(tx=>tx.update(posts).set({title:'Synthetic initial title'}).where(eq(posts.id,g.postId)));
    const pre=await start(g);
    const effect=await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      const snap=lock.snapshot,material=runtime.readLockedVkVideoRuntimeMaterial(tx,snap);assert.equal(material?.videoTitle,'Synthetic initial title');
      const a={scope:snap.scope,checkedAtMs:snap.nowMs,publicationStatus:'PUBLISHING',publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
      const decision=advanceVkVideoStage(pre,vkVideoStageFence(pre),snap.nowMs,{kind:'BEGIN_ALLOCATION',leaseId:randomUUID(),authorization:a});
      assert.equal(decision.kind,'APPLY');if(decision.kind!=='APPLY'||!decision.effectAfterCommit)throw Error('fixture effect');
      assert.equal((await persistVkVideoStageProjection(tx,snap,{previous:pre,next:decision.next})).kind,'STAGED');
      assert.ok(runtime.originalVkVideoMutationForStage(decision.next));return decision.effectAfterCommit;
    });
    await bounded(async tx=>{const lock=await lockVkVideoStageGraph(tx,ref(g));assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture lock');
      assert.equal(await runtime.verifyLockedVkVideoCommittedEffect(tx,lock.snapshot,effect),true);
      assert.equal(await runtime.verifyLockedVkVideoCommittedEffect(tx,lock.snapshot,{...effect,fence:{...effect.fence,leaseId:randomUUID()}}),false);});
    const prior=(await rowsFor(g)).post[0];
    // Deliberately keep updated_at exactly unchanged; title must still be
    // independently and durably bound, not inferred from a timestamp alone.
    await bounded(tx=>tx.execute(sql`UPDATE ${posts} SET title='Synthetic changed title' WHERE id=${g.postId}`));
    assert.equal((await rowsFor(g)).post[0].updatedAt.getTime(),prior.updatedAt.getTime());
    assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,ref(g))),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.equal((await bounded(tx=>runtime.quarantineOriginalVkVideoStage(tx,g.publicationId,'AUTHORIZATION_CHANGED'))).kind,'STAGED');
    assert.equal((await stage(g)).phase,'AMBIGUOUS_DELIVERY');assert.equal((await intents(g)).length,1);assert.equal((await rowsFor(g)).pub[0].providerRemoteId,null);
  }finally{await cleanOwnedFixtures();}
});

test('native J33 visible scope is durable, exact-mode only and cannot be adopted after consent changes',async()=>{
  const runtime=await import('../lib/server/vk-video/stage-repository.ts');
  try{
    const g=await seed();let consentDigest='b'.repeat(64),contractDigest='d'.repeat(64);
    const select:import('../lib/server/vk-video/stage-repository.ts').VkVideoVisibilitySelection=(base,title)=>({kind:'OWNER_AUTHORIZED_VIDEO_VISIBLE',scope:base,videoTitleSha256:title,evidenceSha256:consentDigest,wallContractEvidenceSha256:contractDigest});
    const privateScope=await bounded(async tx=>{const r=await lockFreshVkVideoStageGraph(tx,ref(g));assert.equal(r.kind,'LOCKED');if(r.kind!=='LOCKED')throw Error('fixture lock');return r.snapshot.scope;});
    const visiblePre=await bounded(async tx=>{
      const lock=await lockFreshVkVideoStageGraph(tx,ref(g),select);assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture visible lock');
      const snap=lock.snapshot,material=runtime.readLockedVkVideoRuntimeMaterial(tx,snap),fresh=runtime.readVkVideoFreshClaimContext(tx,snap);assert.ok(material?.visibilityBinding);assert.ok(fresh);
      assert.notEqual(snap.scope.contentFingerprint,privateScope.contentFingerprint);assert.equal(material.visibilityBinding.evidenceSha256,consentDigest);assert.equal(material.visibilityBinding.wallContractEvidenceSha256,contractDigest);
      const a={scope:snap.scope,checkedAtMs:snap.nowMs,publicationStatus:fresh.publicationStatus,priorAttempt:0,publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
      assert.equal((await runtime.persistFreshVkVideoStageClaim(tx,snap,a)).kind,'STAGED');return snap.scope;
    });
    assert.deepEqual((await stage(g)).scope,visiblePre);assert.equal((await bounded(tx=>lockVkVideoStageGraph(tx,ref(g)))).kind,'HOLD');
    const effect=await bounded(async tx=>{
      const lock=await lockVkVideoStageGraph(tx,ref(g),select);assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture visible lock');
      const snap=lock.snapshot,material=runtime.readLockedVkVideoRuntimeMaterial(tx,snap),pre=snap.current;assert.ok(pre);assert.ok(material?.visibilityBinding);
      const a={scope:snap.scope,checkedAtMs:snap.nowMs,publicationStatus:'PUBLISHING',publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
      const decision=advanceVkVideoStage(pre,vkVideoStageFence(pre),snap.nowMs,{kind:'BEGIN_ALLOCATION',leaseId:randomUUID(),authorization:a,visibilityAuthorization:material.visibilityBinding});
      assert.equal(decision.kind,'APPLY');if(decision.kind!=='APPLY'||decision.effectAfterCommit?.kind!=='ALLOCATE')throw Error('fixture visible effect');
      assert.equal(decision.effectAfterCommit.autoPublish,1);assert.equal(decision.effectAfterCommit.wallpost,0);
      assert.equal((await persistVkVideoStageProjection(tx,snap,{previous:pre,next:decision.next})).kind,'STAGED');return decision.effectAfterCommit;
    });
    const journal=(await intents(g))[0],current=await stage(g);assert.equal(journal.scopeDigest,runtime.originalVkVideoMutationForStage(current)?.identity.scopeDigest);assert.equal(journal.nonce,effect.fence.leaseId);
    await bounded(async tx=>{const lock=await lockVkVideoStageGraph(tx,ref(g),select);assert.equal(lock.kind,'LOCKED');if(lock.kind!=='LOCKED')throw Error('fixture visible lock');
      assert.equal(await runtime.verifyLockedVkVideoCommittedEffect(tx,lock.snapshot,effect),true);
      assert.equal(await runtime.verifyLockedVkVideoCommittedEffect(tx,lock.snapshot,{...effect,autoPublish:0}),false);});
    contractDigest='e'.repeat(64);assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,ref(g),select)),{kind:'HOLD',code:'GRAPH_CHANGED'});
    contractDigest='d'.repeat(64);consentDigest='c'.repeat(64);assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,ref(g),select)),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.equal((await bounded(tx=>runtime.quarantineOriginalVkVideoStage(tx,g.publicationId,'AUTHORIZATION_CHANGED'))).kind,'STAGED');assert.equal((await stage(g)).phase,'AMBIGUOUS_DELIVERY');assert.equal((await intents(g)).length,1);assert.equal((await rowsFor(g)).pub[0].providerRemoteId,null);
  }finally{await cleanOwnedFixtures();}
});

test('native synthetic immutable ordinary publication receipt admits only exact locked combined graph, old READY does not consent',async()=>{
  const runtime=await import('../lib/server/vk-video/stage-repository.ts'),consent=await import('../lib/server/vk-video/action-consent.ts');
  try{
    const g=await seed(),contract='a'.repeat(64);const selector:import('../lib/server/vk-video/stage-repository.ts').VkVideoVisibilitySelection=(scope,title,action)=>consent.vkVideoVisibilityConsentFromReceipt(scope,title,action,contract);
    // Existing legacy key must not acquire visible proof. Build a synthetic
    // original fixture receipt only inside the disposable native DB test.
    const key=await bounded(async tx=>{const r=await lockFreshVkVideoStageGraph(tx,ref(g),selector);assert.equal(r.kind,'LOCKED');if(r.kind!=='LOCKED')throw Error('fixture lock');
      const snap=r.snapshot,material=runtime.readLockedVkVideoRuntimeMaterial(tx,snap);assert.ok(material);assert.equal(material.visibilityBinding,null);const s=snap.scope;
      const receipt=consent.createVkVideoConsentKey({publicationId:s.publicationId,userId:s.userId,postId:s.postId,targetId:s.targetId,accountId:s.accountId,groupId:s.groupId,bindingRevision:s.bindingRevision,connectionGeneration:s.connectionGeneration,attempt:s.attempt,
        mediaId:s.mediaId,mediaSha256:s.mediaSha256,mediaBytes:s.mediaBytes,videoTitleSha256:consent.vkVideoConsentSha256(material.videoTitle),captionSha256:consent.vkVideoConsentSha256(material.effectiveText),scheduledEpoch:consent.scheduledEpochForVkConsent(material.dueAt)},contract);assert.ok(receipt);
      await tx.update(publications).set({idempotencyKey:receipt}).where(eq(publications.id,g.publicationId));return receipt;});
    const claimed=await bounded(async tx=>{const r=await lockFreshVkVideoStageGraph(tx,ref(g),selector);assert.equal(r.kind,'LOCKED');if(r.kind!=='LOCKED')throw Error('fixture lock');const snap=r.snapshot,material=runtime.readLockedVkVideoRuntimeMaterial(tx,snap),fresh=runtime.readVkVideoFreshClaimContext(tx,snap);assert.ok(material?.visibilityBinding);assert.ok(fresh);assert.equal(material.visibilityBinding.wallContractEvidenceSha256,contract);
      return runtime.persistFreshVkVideoStageClaim(tx,snap,{scope:snap.scope,checkedAtMs:snap.nowMs,publicationStatus:fresh.publicationStatus,priorAttempt:0,publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true});});
    assert.deepEqual(claimed,{kind:'STAGED',phase:'PRECHECK',revision:0});assert.equal((await rowsFor(g)).pub[0].idempotencyKey,key);
    // Any actual caption mutation must fail before any provider lease.
    await bounded(tx=>tx.execute(sql`UPDATE ${posts} SET base_text='Changed synthetic caption' WHERE id=${g.postId}`));
    assert.deepEqual(await bounded(tx=>lockVkVideoStageGraph(tx,ref(g),selector)),{kind:'HOLD',code:'GRAPH_CHANGED'});
    assert.equal((await bounded(tx=>runtime.quarantineOriginalVkVideoStage(tx,g.publicationId,'AUTHORIZATION_CHANGED'))).kind,'STAGED');assert.equal((await intents(g)).length,0);assert.equal((await rowsFor(g)).pub[0].idempotencyKey,key);
  }finally{await cleanOwnedFixtures();}
});

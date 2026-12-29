import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createVkVideoStage,advanceVkVideoStage,vkVideoStageFence} from '../lib/server/vk-video/stage-machine.ts';
import {prepareVkVideoReplyReview,consumeVkVideoReplyReview} from '../lib/server/vk-video/reply-storage-bridge.ts';

const t=1_800_000_000_000;
const scope={publicationId:'fixture-publication',userId:'fixture-user',postId:'fixture-post',targetId:'fixture-target',accountId:'fixture-account',groupId:123,bindingRevision:1,connectionGeneration:2,attempt:1,mediaId:'fixture-media',mediaSha256:'a'.repeat(64),mediaBytes:16,contentFingerprint:'b'.repeat(64)};
const auth=at=>({scope,checkedAtMs:at,publicationStatus:'PUBLISHING',publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true});
function move(s,at,command){
 const d=advanceVkVideoStage(s,vkVideoStageFence(s),at,command);assert.equal(d.kind,'APPLY',JSON.stringify(d));return d;
}
function begin(s,at,kind,extra={}){return move(s,at,{kind,leaseId:randomUUID(),authorization:auth(at),...extra});}
const pre=()=>createVkVideoStage(scope,auth(t),t);
function allocation(){return begin(pre(),t+1,'BEGIN_ALLOCATION');}
function syntheticUploaded(){
 const a=allocation(), proof={kind:'VERIFIED_IN_MEMORY',allocationNonce:a.next.lease.id,ownerId:-123,videoId:444,expiresAtMs:t+100000};
 const allocated=move(a.next,t+2,{kind:'ALLOCATION_RESULT',leaseId:a.next.lease.id,evidence:{kind:'CONFIRMED',ownerId:-123,videoId:444,uploadProof:proof}}).next;
 return begin(allocated,t+3,'BEGIN_UPLOAD',{uploadProof:proof});
}
function syntheticProcessing(){
 const u=syntheticUploaded();
 return move(u.next,t+4,{kind:'UPLOAD_RESULT',leaseId:u.next.lease.id,evidence:{kind:'CONFIRMED',ownerId:-123,videoId:444,uploadAccepted:true}}).next;
}
function syntheticWall(){
 const p=syntheticProcessing(),r=begin(p,p.nextReadAt,'BEGIN_VIDEO_READ');
 const ready=move(r.next,r.next.updatedAtMs+1,{kind:'VIDEO_READ_RESULT',leaseId:r.next.lease.id,authorization:auth(r.next.updatedAtMs+1),evidence:{kind:'READY',ownerId:-123,videoId:444,playbackVerified:true}}).next;
 return begin(ready,ready.updatedAtMs+1,'BEGIN_WALL');
}
function ticket(d){const r=prepareVkVideoReplyReview(d.next,d.effectAfterCommit,d.next.updatedAtMs);assert.equal(r.kind,'REVIEW_ONLY');assert.equal(r.sendAllowed,false);return r.ticket;}
function observe(d,status,raw){const r=consumeVkVideoReplyReview(ticket(d),status,raw);assert.equal(r.kind,d.next.lease.kind.startsWith('READ_')?'READ_REVIEW':'MUTATION_REVIEW');assert.equal(r.sendAllowed,false);assert.equal(r.canRetryMutation,false);assert.deepEqual(r.fence,vkVideoStageFence(d.next));return r;}
function applyMutation(d,review){
 const kind={ALLOCATE:'ALLOCATION_RESULT',UPLOAD:'UPLOAD_RESULT',WALL_POST:'WALL_RESULT'}[review.mutation];
 const value=review.observation;
 const evidence=value.kind==='UNKNOWN'?{kind:'UNKNOWN'}:kind==='WALL_RESULT'?{kind:'CONFIRMED',ownerId:value.ownerId,postId:value.objectId}:{kind:'CONFIRMED',ownerId:value.ownerId,videoId:value.objectId};
 return move(d.next,d.next.updatedAtMs+1,{kind,leaseId:d.next.lease.id,evidence});
}
function applyRead(d,review){
 const at=d.next.updatedAtMs+1;return move(d.next,at,{...review.command,authorization:auth(at)});
}
const secret='PRIVATE_SIGNED_FIXTURE_VALUE';
test('exact allocation identity survives unsafe signed URL without making upload possible',()=>{
 const d=allocation(),result=observe(d,200,{response:{owner_id:-123,video_id:444,upload_url:'https://vk.example.invalid/path?secret='+secret}});
 assert.deepEqual(result.observation,{kind:'KNOWN',ownerId:-123,objectId:444});
 assert.equal(result.diagnostic,'VK_VIDEO_UPLOAD_ORIGIN_UNVERIFIED');
 assert.doesNotMatch(JSON.stringify(result),new RegExp(secret+'|uploadProof|upload_url'));
 const applied=applyMutation(d,result);
 assert.equal(applied.next.phase,'REVIEW_REQUIRED');assert.equal(applied.next.reason,'ALLOCATION_UPLOAD_PROOF_MISSING');assert.equal(applied.next.video.videoId,444);assert.equal(applied.effectAfterCommit,null);
 assert.equal(advanceVkVideoStage(applied.next,vkVideoStageFence(applied.next),applied.next.updatedAtMs+1,{kind:'BEGIN_UPLOAD',leaseId:randomUUID(),authorization:auth(applied.next.updatedAtMs+1)}).kind,'DENIED');
});
test('allocation timeout, wrong owner, partial/contradictory envelope and rate limit remain unknown; no replay',()=>{
 for(const [status,raw] of [[504,{}],[200,{response:{owner_id:-2,video_id:444,upload_url:'https://vk.example.invalid'}}],[200,{response:{owner_id:-123}}],[200,{response:{owner_id:-123,video_id:444},error:{error_code:6}}],[200,{error:{error_code:29,error_msg:secret}}]]){
  const d=allocation(),r=observe(d,status,raw);assert.deepEqual(r.observation,{kind:'UNKNOWN'});assert.doesNotMatch(JSON.stringify(r),new RegExp(secret));
  const result=applyMutation(d,r);assert.equal(result.next.phase,'AMBIGUOUS_DELIVERY');assert.equal(result.effectAfterCommit,null);
 }
});
test('an apparently successful upload reply is not verified acceptance and cannot start another upload',()=>{
 const d=syntheticUploaded(),r=observe(d,200,{response:{owner_id:-123,video_id:444},size:16,success:true});
 assert.equal(r.diagnostic,'VK_VIDEO_UPLOAD_CONTRACT_UNVERIFIED');assert.deepEqual(r.observation,{kind:'UNKNOWN'});
 const applied=applyMutation(d,r);assert.equal(applied.next.phase,'UPLOAD_UNCERTAIN');assert.equal(applied.next.uploadConfirmed,false);assert.ok(applied.next.nextReadAt);assert.equal(applied.effectAfterCommit,null);
 assert.equal(advanceVkVideoStage(applied.next,vkVideoStageFence(applied.next),applied.next.updatedAtMs+1,{kind:'BEGIN_UPLOAD',leaseId:randomUUID(),authorization:auth(applied.next.updatedAtMs+1)}).kind,'DENIED');
});
test('exact processing read schedules bounded read-only work; missing readiness never grants wall post',()=>{
 const processing=syntheticProcessing(),d=begin(processing,processing.nextReadAt,'BEGIN_VIDEO_READ');
 const r=observe(d,200,{response:{count:1,items:[{owner_id:-123,id:444,processing:1}]}});assert.deepEqual(r.command.evidence,{kind:'PROCESSING',ownerId:-123,videoId:444});assert.equal(r.command.kind,'VIDEO_READ_RESULT');assert.ok(!Object.hasOwn(r.command,'authorization'));
 const next=applyRead(d,r);assert.equal(next.next.phase,'PROCESSING');assert.equal(next.next.readyObserved,false);assert.equal(next.effectAfterCommit,null);
 const nextRead=begin(next.next,next.next.nextReadAt,'BEGIN_VIDEO_READ');
 for(const input of [{count:1,items:[{owner_id:-123,id:444,converting:0,files:{mp4_360:'https://example.invalid/'+secret},player:secret,duration:12}]},{count:1,items:[{owner_id:-9,id:444,processing:1}]}]){
  const rejected=observe(nextRead,200,{response:input});assert.deepEqual(rejected.command.evidence,{kind:'UNVERIFIED'});assert.doesNotMatch(JSON.stringify(rejected),new RegExp(secret));
  assert.equal(applyRead(nextRead,rejected).next.phase,'REVIEW_REQUIRED');
 }
});
test('known wall ID cannot be treated as published; exact matching video readback lacks playback proof',()=>{
 const d=syntheticWall(),r=observe(d,200,{response:{post_id:77}});
 assert.equal(r.mutation,'WALL_POST');assert.deepEqual(r.observation,{kind:'KNOWN',ownerId:-123,objectId:77});
 const saved=applyMutation(d,r);assert.equal(saved.next.phase,'WALL_READBACK');assert.equal(saved.next.confirmedAtMs,null);
 const reading=begin(saved.next,saved.next.nextReadAt,'BEGIN_WALL_READ');
 const read=observe(reading,200,{response:{items:[{owner_id:-123,from_id:-123,id:77,attachments:[{type:'video',video:{owner_id:-123,id:444,player:secret}}]}]}});
 assert.equal(read.diagnostic,'VK_VIDEO_PLAYBACK_UNVERIFIED');assert.deepEqual(read.command.evidence,{kind:'UNVERIFIED'});assert.doesNotMatch(JSON.stringify(read),new RegExp(secret));
 const result=applyRead(reading,read);assert.equal(result.next.phase,'REVIEW_REQUIRED');assert.equal(result.next.wall.postId,77);assert.equal(result.next.confirmedAtMs,null);
});
test('the review ticket is process-local, single response only, tied to the exact original checked lease; it cannot grant dispatch or reconstruct late authority',()=>{
 const d=allocation(),e={...d.effectAfterCommit};
 for(const [s,effect,at] of [[pre(),e,t+1],[d.next,{...e,groupId:9},t+1],[d.next,{...e,fence:{...e.fence,revision:0}},t+1],[d.next,e,e.untilMs]]){
  const r=prepareVkVideoReplyReview(s,effect,at);assert.equal(r.kind,'HOLD');assert.equal(r.sendAllowed,false);
 }
 let reads=0;const bad={...e};Object.defineProperty(bad,'kind',{enumerable:true,get(){reads++;return 'ALLOCATE';}});
 assert.equal(prepareVkVideoReplyReview(d.next,bad,t+1).kind,'HOLD');assert.equal(reads,0);
 const review=prepareVkVideoReplyReview(d.next,e,t+1);assert.equal(review.kind,'REVIEW_ONLY');assert.equal(JSON.stringify(review.ticket),'{}');assert.equal(consumeVkVideoReplyReview({},200,{}).kind,'HOLD');
 e.kind='WALL_POST';e.groupId=9;
 const observed=consumeVkVideoReplyReview(review.ticket,200,{response:{owner_id:-123,video_id:444,upload_url:'https://fixture.invalid/u'}});
 assert.equal(observed.kind,'MUTATION_REVIEW');assert.equal(observed.mutation,'ALLOCATE');assert.deepEqual(observed.observation,{kind:'KNOWN',ownerId:-123,objectId:444});assert.equal(observed.leaseUntilMs,d.next.lease.untilMs);
 assert.equal(consumeVkVideoReplyReview(review.ticket,200,{response:{owner_id:-123,video_id:555}}).kind,'HOLD');
 // Original late mutation fact can be recorded by the already-existing
 // original-only storage path; it cannot advance its expired execution lease.
 const late=advanceVkVideoStage(d.next,vkVideoStageFence(d.next),observed.leaseUntilMs,{kind:'ALLOCATION_RESULT',leaseId:observed.fence.leaseId,evidence:{kind:'CONFIRMED',ownerId:-123,videoId:444}});
 assert.equal(late.kind,'DENIED');assert.equal(late.code,'EXPIRED');
});

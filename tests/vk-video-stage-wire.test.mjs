import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {createVkVideoStage,advanceVkVideoStage,vkVideoStageFence} from '../lib/server/vk-video/stage-machine.ts';
import {formatVkVideoStageEffect} from '../lib/server/vk-video/stage-wire.ts';
import {inspectVkVideoMethodReply} from '../lib/server/vk-video/method-reply.ts';

const t=1_800_000_000_000;
const bytes=Uint8Array.of(0,0,0,16,102,116,121,112,105,115,111,109,0,0,0,0);
const file=new File([bytes],'fixture.mp4',{type:'video/mp4'});
const scope={publicationId:'fixture-publication',userId:'fixture-user',postId:'fixture-post',targetId:'fixture-target',accountId:'fixture-account',groupId:123,bindingRevision:1,connectionGeneration:0,attempt:1,mediaId:'fixture-media',mediaSha256:createHash('sha256').update(bytes).digest('hex'),mediaBytes:bytes.length,contentFingerprint:'b'.repeat(64)};
const auth=at=>({scope,checkedAtMs:at,publicationStatus:'PUBLISHING',publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true});
function move(state,at,command){
 const d=advanceVkVideoStage(state,vkVideoStageFence(state),at,command);
 assert.equal(d.kind,'APPLY',JSON.stringify(d));return d;
}
function begin(state,at,kind,extra={}){return move(state,at,{kind,leaseId:randomUUID(),authorization:auth(at),...extra});}
function allocated(){
 const init=createVkVideoStage(scope,auth(t),t),a=begin(init,t+1,'BEGIN_ALLOCATION');
 const proof={kind:'VERIFIED_IN_MEMORY',allocationNonce:a.next.lease.id,ownerId:-123,videoId:444,expiresAtMs:t+100000};
 const state=move(a.next,t+2,{kind:'ALLOCATION_RESULT',leaseId:a.next.lease.id,evidence:{kind:'CONFIRMED',ownerId:-123,videoId:444,uploadProof:proof}}).next;
 return {init,a,state,proof};
}
const fields=r=>Object.fromEntries(new URLSearchParams(r.request.form));
test('allocation can format only its exact in-flight stage and lease; not pre-CAS or expired',async()=>{
 const {init,a}=allocated();const effect=a.effectAfterCommit;
 const result=await formatVkVideoStageEffect(a.next,effect,t+2,'');
 assert.equal(result.kind,'FORMAT_ONLY');assert.equal(result.sendAllowed,false);assert.equal(result.request.method,'video.save');
 assert.deepEqual(fields(result),{group_id:'123',wallpost:'0',auto_publish:'0'});
 assert.deepEqual(result.expectedReply,{kind:'allocate',groupId:123});
 for(const [state,e,now] of [[init,effect,t+2],[a.next,{...effect,groupId:9},t+2],[a.next,{...effect,wallpost:1},t+2],[a.next,{...effect,fence:{...effect.fence,revision:0}},t+2],[a.next,{...effect,fence:{...effect.fence,scope:{...scope,mediaId:'wrong'}}},t+2],[a.next,effect,effect.untilMs]])assert.equal((await formatVkVideoStageEffect(state,e,now,'')).kind,'HOLD');
});
test('upload formats exact immutable bytes only and includes no signed url or secret',async()=>{
 const {state,proof}=allocated(),u=begin(state,t+3,'BEGIN_UPLOAD',{uploadProof:proof});
 const r=await formatVkVideoStageEffect(u.next,u.effectAfterCommit,t+4,'',file);
 assert.equal(r.kind,'FORMAT_ONLY');assert.equal(r.sendAllowed,false);assert.equal(r.request.kind,'MULTIPART');assert.deepEqual([...r.request.body.keys()],['video_file']);
 assert.deepEqual(r.expectedReply,{kind:'upload',groupId:123,video:{ownerId:-123,videoId:444}});
 const wrong=new File([new Uint8Array(bytes.length)],'x.mp4',{type:'video/mp4'});
 assert.equal((await formatVkVideoStageEffect(u.next,u.effectAfterCommit,t+4,'',wrong)).kind,'HOLD');
 assert.equal((await formatVkVideoStageEffect(u.next,{...u.effectAfterCommit,allocationNonce:randomUUID()},t+4,'',file)).kind,'HOLD');
});
test('synthetic stage sequence reaches the exact read/post/read wire forms without authorizing transport',async()=>{
 const {state,proof}=allocated(),u=begin(state,t+3,'BEGIN_UPLOAD',{uploadProof:proof});
 const processing=move(u.next,t+4,{kind:'UPLOAD_RESULT',leaseId:u.next.lease.id,evidence:{kind:'CONFIRMED',ownerId:-123,videoId:444,uploadAccepted:true}}).next;
 const readAt=processing.nextReadAt,v=begin(processing,readAt,'BEGIN_VIDEO_READ');
 const r=await formatVkVideoStageEffect(v.next,v.effectAfterCommit,readAt,'');
 assert.equal(r.kind,'FORMAT_ONLY');assert.equal(r.request.method,'video.get');assert.deepEqual(fields(r),{videos:'-123_444'});
 const receipt=inspectVkVideoMethodReply(r.expectedReply,200,{response:{count:1,items:[{owner_id:-123,id:444,player:'synthetic'}]}});
 assert.equal(receipt.kind,'HOLD');assert.equal(receipt.code,'VK_VIDEO_READINESS_UNVERIFIED');
 // Only a synthetic model fixture exercises subsequent formatting; parser above did NOT issue READY.
 const ready=move(v.next,readAt+1,{kind:'VIDEO_READ_RESULT',leaseId:v.next.lease.id,authorization:auth(readAt+1),evidence:{kind:'READY',ownerId:-123,videoId:444,playbackVerified:true}}).next;
 const w=begin(ready,readAt+2,'BEGIN_WALL');
 const wplan=await formatVkVideoStageEffect(w.next,w.effectAfterCommit,readAt+2,'Exact fixture caption');
 assert.equal(wplan.kind,'FORMAT_ONLY');assert.deepEqual(fields(wplan),{owner_id:'-123',from_group:'1',attachments:'video-123_444',guid:scope.publicationId,message:'Exact fixture caption'});
 assert.equal((await formatVkVideoStageEffect(w.next,{...w.effectAfterCommit,attachment:'video-999_1'},readAt+2,'fixture')).kind,'HOLD');
 const saved=move(w.next,readAt+3,{kind:'WALL_RESULT',leaseId:w.next.lease.id,evidence:{kind:'CONFIRMED',ownerId:-123,postId:77}}).next;
 const rb=begin(saved,readAt+4,'BEGIN_WALL_READ');
 const rplan=await formatVkVideoStageEffect(rb.next,rb.effectAfterCommit,readAt+4,'');
 assert.equal(rplan.kind,'FORMAT_ONLY');assert.deepEqual(fields(rplan),{posts:'-123_77'});assert.deepEqual(rplan.expectedReply,{kind:'read-wall',groupId:123,wall:{ownerId:-123,postId:77},video:{ownerId:-123,videoId:444}});
 const checked=inspectVkVideoMethodReply(rplan.expectedReply,200,{response:{items:[{owner_id:-123,from_id:-123,id:77,attachments:[{type:'video',video:{owner_id:-123,id:444}}]}]}});
 assert.equal(checked.kind,'HOLD');assert.equal(checked.code,'VK_VIDEO_PLAYBACK_UNVERIFIED');
});


test('accessor kind cannot format wall.post from a READ_VIDEO in-flight stage or be invoked',async()=>{
 const {state,proof}=allocated(),u=begin(state,t+3,'BEGIN_UPLOAD',{uploadProof:proof});
 const processing=move(u.next,t+4,{kind:'UPLOAD_RESULT',leaseId:u.next.lease.id,evidence:{kind:'CONFIRMED',ownerId:-123,videoId:444,uploadAccepted:true}}).next;
 const at=processing.nextReadAt,v=begin(processing,at,'BEGIN_VIDEO_READ');
 assert.equal(v.next.readyObserved,false);
 let reads=0;const tricky={...v.effectAfterCommit};
 Object.defineProperty(tricky,'kind',{enumerable:true,get(){return ++reads===1?'READ_VIDEO':'WALL_POST';}});
 const got=await formatVkVideoStageEffect(v.next,tricky,at,'Unverified caption');
 assert.deepEqual(got,{kind:'HOLD',code:'VK_VIDEO_WIRE_FENCE'});assert.equal(reads,0);
});
test('nested effect fence metadata must also be plain own data, never invoke getters',async()=>{
 const {a}=allocated(),effect=a.effectAfterCommit;
 let reads=0;const trickyScope={...effect.fence.scope};
 Object.defineProperty(trickyScope,'groupId',{enumerable:true,get(){reads++;return scope.groupId;}});
 const got=await formatVkVideoStageEffect(a.next,{...effect,fence:{...effect.fence,scope:trickyScope}},t+2,'');
 assert.deepEqual(got,{kind:'HOLD',code:'VK_VIDEO_WIRE_FENCE'});assert.equal(reads,0);
});

test('proxy get trap cannot change the already checked method or get invoked by formatter',async()=>{
 const {state,proof}=allocated(),u=begin(state,t+3,'BEGIN_UPLOAD',{uploadProof:proof});
 const processing=move(u.next,t+4,{kind:'UPLOAD_RESULT',leaseId:u.next.lease.id,evidence:{kind:'CONFIRMED',ownerId:-123,videoId:444,uploadAccepted:true}}).next;
 const at=processing.nextReadAt,v=begin(processing,at,'BEGIN_VIDEO_READ');
 let reads=0;
 const unstable=new Proxy({...v.effectAfterCommit},{get(target,key){reads++;return key==='kind'?'WALL_POST':Reflect.get(target,key);}});
 const got=await formatVkVideoStageEffect(v.next,unstable,at,'Unverified caption');
 assert.equal(got.kind,'FORMAT_ONLY');assert.equal(got.request.method,'video.get');assert.equal(got.sendAllowed,false);
 assert.equal(reads,0);
});

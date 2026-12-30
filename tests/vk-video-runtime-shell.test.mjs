import test from 'node:test';
import assert from 'node:assert/strict';
import * as machine from '../lib/server/vk-video/stage-machine.ts';
const shell=await import('../lib/server/vk-video/runtime-shell.ts').catch(()=>null);
const t0=1_800_000_000_000;
const scope={publicationId:'fixture-pub',userId:'fixture-user',postId:'fixture-post',targetId:'fixture-target',accountId:'fixture-account',groupId:42,bindingRevision:1,connectionGeneration:2,attempt:1,mediaId:'fixture-media',mediaSha256:'a'.repeat(64),mediaBytes:16,contentFingerprint:'b'.repeat(64)};
const authority=(now,patch={})=>({scope,checkedAtMs:now,publicationStatus:'PUBLISHING',publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true,...patch});
let n=0;const nonce=()=>`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`;
const step=(s,now,c)=>{const a=machine.advanceVkVideoStage(s,machine.vkVideoStageFence(s),now,c);assert.equal(a.kind,'APPLY');return a.next;};
const begin=(s,now,kind,extra={})=>step(s,now,{kind,leaseId:nonce(),authorization:authority(now),...extra});
const init=()=>machine.createVkVideoStage(scope,authority(t0),t0);
const allocating=()=>begin(init(),t0+1,'BEGIN_ALLOCATION');
const allocated=()=>{const s=allocating();return step(s,t0+2,{kind:'ALLOCATION_RESULT',leaseId:s.lease.id,evidence:{kind:'CONFIRMED',ownerId:-42,videoId:123,uploadProof:{kind:'VERIFIED_IN_MEMORY',allocationNonce:s.lease.id,ownerId:-42,videoId:123,expiresAtMs:t0+80000}}});};
const uploading=()=>{const s=allocated();return begin(s,t0+3,'BEGIN_UPLOAD',{uploadProof:{kind:'VERIFIED_IN_MEMORY',allocationNonce:s.video.allocationNonce,ownerId:-42,videoId:123,expiresAtMs:t0+80000}});};
const processing=()=>{const s=uploading();return step(s,t0+4,{kind:'UPLOAD_RESULT',leaseId:s.lease.id,evidence:{kind:'CONFIRMED',ownerId:-42,videoId:123,uploadAccepted:true}});};
const ready=()=>{const s=processing(),a=begin(s,s.nextReadAt,'BEGIN_VIDEO_READ');return step(a,s.nextReadAt+1,{kind:'VIDEO_READ_RESULT',leaseId:a.lease.id,authorization:authority(s.nextReadAt+1),evidence:{kind:'READY',ownerId:-42,videoId:123,playbackVerified:true}});};
const wall=()=>{const s=ready(),a=begin(s,s.updatedAtMs+1,'BEGIN_WALL');return step(a,a.updatedAtMs+1,{kind:'WALL_RESULT',leaseId:a.lease.id,evidence:{kind:'CONFIRMED',ownerId:-42,postId:456}});};
const published=()=>{const s=wall(),a=begin(s,s.nextReadAt,'BEGIN_WALL_READ');return step(a,a.updatedAtMs+1,{kind:'WALL_READ_RESULT',leaseId:a.lease.id,authorization:authority(a.updatedAtMs+1),evidence:{kind:'VERIFIED',ownerId:-42,postId:456,fromId:-42,attachmentOwnerId:-42,attachmentVideoId:123,exactlyOneExpectedVideo:true,playbackVerified:true}});};

test('fresh preclaim models actual scheduled/queued attempt zero, never invents PUBLISHING authority',()=>{
 assert.equal(typeof machine.createFreshVkVideoStage,'function');
 for(const status of ['SCHEDULED','QUEUED']){const a=authority(t0,{publicationStatus:status,priorAttempt:0});assert.equal(machine.createFreshVkVideoStage(scope,a,t0)?.phase,'PRECHECK');}
 for(const a of [authority(t0,{priorAttempt:0}),authority(t0,{publicationStatus:'SCHEDULED',priorAttempt:1}),authority(t0,{publicationStatus:'SCHEDULED',priorAttempt:0,publicationMode:'blocked'}),authority(t0,{publicationStatus:'SCHEDULED',priorAttempt:0,mediaVerified:false})])assert.equal(machine.createFreshVkVideoStage(scope,a,t0),null);
 assert.equal(machine.createFreshVkVideoStage({...scope,attempt:2},authority(t0,{scope:{...scope,attempt:2},publicationStatus:'SCHEDULED',priorAttempt:0}),t0),null);
});
test('VK video never falls back to legacy; source runtime is OFF even if env flag would be enabled',()=>{
 assert.ok(shell);const mp4={mimeType:'video/mp4',byteSize:16};const jpg={mimeType:'image/jpeg',byteSize:16};
 assert.equal(shell.selectVkVideoRoute('TELEGRAM',[mp4],true,true,'worker'),'LEGACY');assert.equal(shell.selectVkVideoRoute('VK',[jpg],true,true,'worker'),'LEGACY');
 assert.equal(shell.selectVkVideoRoute('VK',[mp4],true,false,'worker'),'DISABLED');assert.equal(shell.selectVkVideoRoute('VK',[mp4],false,true,'worker'),'DISABLED');
 assert.equal(shell.selectVkVideoRoute('VK',[mp4],true,true,'tick'),'DEFER_TO_WORKER');assert.equal(shell.selectVkVideoRoute('VK',[mp4],true,true,'worker'),'STAGE');
 for(const files of [[mp4,jpg],[mp4,mp4],[{mimeType:'video/webm',byteSize:16}],[{mimeType:'video/mp4',byteSize:0}],[{mimeType:'video/mp4',byteSize:21*1024*1024}]])assert.equal(shell.selectVkVideoRoute('VK',files,true,true,'worker'),'UNSUPPORTED');
 assert.equal(shell.vkVideoRuntimeAvailable({LENTARO_VK_VIDEO_DELIVERY_ENABLED:'true',LENTARO_PUBLICATION_MODE:'live'}),false);
 assert.equal(shell.registeredVkVideoRuntime(),null);
});
test('continuation never reissues mutation leases or reconstructed upload proof',()=>{
 assert.ok(shell);const a=allocating(),u=uploading(),v=allocated();
 assert.deepEqual(shell.planVkVideoContinuation(a,a.updatedAtMs,true),{kind:'WAIT'});assert.deepEqual(shell.planVkVideoContinuation(a,a.lease.untilMs,true),{kind:'EXPIRE'});
 assert.deepEqual(shell.planVkVideoContinuation(u,u.lease.untilMs,true),{kind:'EXPIRE'});
 assert.deepEqual(shell.planVkVideoContinuation(v,v.updatedAtMs,true),{kind:'WAIT'});
 assert.deepEqual(shell.planVkVideoContinuation(v,v.updatedAtMs+machine.VK_VIDEO_STAGE_POLICY.mutationLeaseMs,true),{kind:'STOP',reason:'UPLOAD_PROOF_LOST'});
 assert.deepEqual(shell.planVkVideoContinuation(init(),t0,true),{kind:'BEGIN_ALLOCATION'});
 assert.deepEqual(shell.planVkVideoContinuation(a,a.updatedAtMs,false),{kind:'STOP',reason:'FEATURE_DISABLED'});
});
test('bounded processing/readback uses DB due, positive ready wall only, terminal never resumes',()=>{
 assert.ok(shell);const p=processing(),w=wall(),r=ready(),done=published();
 assert.deepEqual(shell.planVkVideoContinuation(p,p.nextReadAt-1,true),{kind:'WAIT'});assert.deepEqual(shell.planVkVideoContinuation(p,p.nextReadAt,true),{kind:'BEGIN_VIDEO_READ'});
 assert.deepEqual(shell.planVkVideoContinuation(r,r.updatedAtMs,true),{kind:'BEGIN_WALL'});
 assert.deepEqual(shell.planVkVideoContinuation(w,w.nextReadAt,true),{kind:'BEGIN_WALL_READ'});
 assert.deepEqual(shell.planVkVideoContinuation(p,p.deadlineAtMs,true),{kind:'EXPIRE'});
 assert.deepEqual(shell.planVkVideoContinuation(done,done.updatedAtMs,true),{kind:'WAIT'});
});
test('terminal projection proves wall identity only from exact published stage, ambiguity and review are no retry',()=>{
 assert.ok(shell);const r=published(),p=shell.vkVideoTerminalPublication(r);assert.equal(p.status,'PUBLISHED');assert.equal(p.providerRemoteId,'-42_456');assert.equal(p.providerUrl,'https://vk.com/wall-42_456');assert.equal(p.analyticsDestinationId,'-42');assert.equal(p.publishedAt.getTime(),r.confirmedAtMs);assert.equal(p.nextRetryAt,null);
 const a=allocating(),amb=step(a,a.lease.untilMs,{kind:'EXPIRE'}),unc=shell.vkVideoTerminalPublication(amb);assert.equal(unc.status,'FAILED');assert.equal(unc.normalizedErrorType,'PERMANENT');assert.equal(unc.providerErrorCode,'AMBIGUOUS_DELIVERY');assert.equal(unc.nextRetryAt,null);assert.ok(!unc.providerRemoteId);
 const v=allocated(),stopped=step(v,v.updatedAtMs+1,{kind:'STOP',reason:'UPLOAD_PROOF_LOST'}),hold=shell.vkVideoTerminalPublication(stopped);assert.equal(hold.status,'FAILED');assert.equal(hold.providerErrorCode,'VK_VIDEO_REVIEW_REQUIRED');assert.equal(hold.nextRetryAt,null);
 assert.equal(shell.vkVideoTerminalPublication(processing()),null);assert.equal(shell.vkVideoTerminalPublication({...r,wall:{...r.wall,ownerId:-43}}),null);
});

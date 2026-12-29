import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createVkVideoStage, advanceVkVideoStage, vkVideoStageFence,
  VK_VIDEO_STAGE_POLICY,
} from '../lib/server/vk-video/stage-machine.ts';

// No connector, DB, Redis, worker, credentials, timers, or provider. The
// simulated compare-and-set below is NOT native transaction evidence.
const t0 = 1_800_000_000_000;
const scope = Object.freeze({
  publicationId: 'pub-fixture', userId: 'user-fixture', postId: 'post-fixture',
  targetId: 'target-fixture', accountId: 'account-fixture', groupId: 123,
  bindingRevision: 7, connectionGeneration: 4, attempt: 1,
  mediaId: 'media-fixture', mediaSha256: 'a'.repeat(64), mediaBytes: 9_000_000,
  contentFingerprint: 'b'.repeat(64),
});
const auth = (now, patch = {}) => ({
  scope, checkedAtMs: now, publicationStatus: 'PUBLISHING',
  publicationMode: 'live', featureEnabled: true, appVideoApproved: true,
  videoGrantVerified: true, communityControlVerified: true, connectionVerified: true,
  manualAccessAllowed: true, billingAccessAllowed: true, mediaVerified: true, ...patch,
});
let sequence = 0;
const nonce = () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0');
const newState = () => {
  const state = createVkVideoStage(scope, auth(t0), t0);
  assert.ok(state); return state;
};
function step(state, at, command, expected = vkVideoStageFence(state)) {
  return advanceVkVideoStage(state, expected, at, command);
}
function applied(state, at, command, expectedPhase, effect = null) {
  const decision = step(state, at, command);
  assert.equal(decision.kind, 'APPLY', JSON.stringify(decision));
  assert.equal(decision.next.phase, expectedPhase);
  assert.equal(decision.next.revision, state.revision + 1);
  assert.equal(decision.effectAfterCommit?.kind ?? null, effect);
  assert.deepEqual(decision.next.scope, scope);
  return decision;
}
function denied(state, at, command, expected = vkVideoStageFence(state)) {
  const frozen = structuredClone(state);
  const decision = step(state, at, command, expected);
  assert.equal(decision.kind, 'DENIED');
  assert.equal(Object.hasOwn(decision, 'effectAfterCommit'), false);
  assert.equal(Object.hasOwn(decision, 'next'), false);
  assert.deepEqual(state, frozen);
}
const begin = (kind, at, patch = {}) => ({ kind, leaseId: nonce(), authorization: auth(at), ...patch });
const result = (kind, state, evidence, extra = {}) => ({ kind, leaseId: state.lease.id, evidence, ...extra });
const signedOwner = -scope.groupId;
const videoId = 876;
const wallId = 543;
function uploadProof(state, expiresAtMs = t0 + 80_000) {
  return { kind: 'VERIFIED_IN_MEMORY', allocationNonce: state.video?.allocationNonce ?? state.lease.id,
    ownerId: signedOwner, videoId, expiresAtMs };
}
function allocating() {
  const at = t0 + 1, initial = newState();
  return applied(initial, at, begin('BEGIN_ALLOCATION', at), 'ALLOCATING', 'ALLOCATE').next;
}
function allocated() {
  const state = allocating(), at = t0 + 2;
  return applied(state, at, result('ALLOCATION_RESULT', state, {
    kind: 'CONFIRMED', ownerId: signedOwner, videoId, uploadProof: uploadProof(state),
  }), 'ALLOCATED').next;
}
function uploading() {
  const state = allocated(), at = t0 + 3;
  return applied(state, at, begin('BEGIN_UPLOAD', at, { uploadProof: uploadProof(state) }), 'UPLOAD_IN_FLIGHT', 'UPLOAD').next;
}
function processing() {
  const state = uploading(), at = t0 + 4;
  return applied(state, at, result('UPLOAD_RESULT', state, { kind:'CONFIRMED', ownerId: signedOwner, videoId, uploadAccepted: true }), 'PROCESSING').next;
}
function videoReady() {
  const state = processing(), at = state.nextReadAt;
  const reading = applied(state, at, begin('BEGIN_VIDEO_READ', at), 'PROCESSING_READ_IN_FLIGHT', 'READ_VIDEO').next;
  return applied(reading, at + 1, result('VIDEO_READ_RESULT', reading,
    { kind:'READY', ownerId: signedOwner, videoId, playbackVerified: true },
    { authorization: auth(at + 1) }), 'VIDEO_READY').next;
}
function wallInFlight() {
  const state = videoReady(), at = state.updatedAtMs + 1;
  const decision = applied(state, at, begin('BEGIN_WALL', at), 'WALL_IN_FLIGHT', 'WALL_POST');
  assert.equal(decision.effectAfterCommit.ownerId, signedOwner);
  assert.equal(decision.effectAfterCommit.attachment, 'video-123_876');
  assert.equal(decision.effectAfterCommit.fromGroup, 1);
  return decision.next;
}
function wallReadback() {
  const state = wallInFlight(), at = state.updatedAtMs + 1;
  return applied(state, at, result('WALL_RESULT', state, {
    kind:'CONFIRMED', ownerId:signedOwner, postId:wallId,
  }), 'WALL_READBACK').next;
}

test('creation and every begin require exact fresh explicit authorization; mode never inherits legacy enablement', () => {
  for (const patch of [
    { publicationMode: undefined }, { publicationMode: 'blocked' }, { publicationMode: 'typo' },
    { featureEnabled: false }, { featureEnabled: 'true' }, { appVideoApproved: false },
    { videoGrantVerified: false }, { connectionVerified: false }, { communityControlVerified: false },
    { manualAccessAllowed: false }, { billingAccessAllowed: false }, { mediaVerified: false },
    { publicationStatus: 'QUEUED' }, { checkedAtMs: t0 - 1 },
    { scope: { ...scope, connectionGeneration: 5 } }, { scope: { ...scope, contentFingerprint: 'c'.repeat(64) } },
  ]) assert.equal(createVkVideoStage(scope, auth(t0, patch), t0), null);
  const state = newState(), at = t0 + 1;
  denied(state, at, begin('BEGIN_ALLOCATION', at, { authorization: auth(at, { appVideoApproved: false }) }));
  denied(state, at, begin('BEGIN_ALLOCATION', at, { authorization: auth(at, { scope: { ...scope, attempt: 2 } }) }));
  const ready = videoReady(), later = ready.updatedAtMs + 1;
  for (const patch of [{ featureEnabled: false }, { videoGrantVerified: false }, { billingAccessAllowed: false },
    { scope: { ...scope, groupId: 124 } }, { scope: { ...scope, bindingRevision: 8 } }])
    denied(ready, later, begin('BEGIN_WALL', later, { authorization: auth(later, patch) }));
});

test('one known CAS winner only receives an effect intent; stale, wrong lease and wrong scope cannot advance', () => {
  const initial = newState(), at = t0 + 1, fence = vkVideoStageFence(initial);
  const a = step(initial, at, begin('BEGIN_ALLOCATION', at), fence);
  const b = step(initial, at, begin('BEGIN_ALLOCATION', at), fence);
  assert.equal(a.kind, 'APPLY'); assert.equal(b.kind, 'APPLY'); // pure proposals before DB CAS
  let stored = initial, effects = 0;
  const commit = proposal => {
    if (JSON.stringify(proposal.expected) !== JSON.stringify(vkVideoStageFence(stored))) return false;
    stored = proposal.next;
    if (proposal.effectAfterCommit) effects++;
    return true;
  };
  assert.equal(commit(a), true); assert.equal(commit(b), false); assert.equal(effects, 1);
  denied(stored, at, begin('BEGIN_ALLOCATION', at), fence);
  denied(stored, at + 1, { kind:'ALLOCATION_RESULT', leaseId: nonce(), evidence:{kind:'UNKNOWN'} });
  denied(stored, at + 1, result('ALLOCATION_RESULT', stored, {kind:'UNKNOWN'}),
    { ...vkVideoStageFence(stored), scope:{ ...scope,userId:'other' } });
  denied(stored, at + 1, begin('BEGIN_ALLOCATION', at + 1));
  assert.equal(a.effectAfterCommit.groupId, scope.groupId);
  assert.equal(a.effectAfterCommit.wallpost, 0); assert.equal(a.effectAfterCommit.autoPublish, 0);
});

test('successful path persists selected identities, conversion and wall receipt are not final success', () => {
  const pending = processing();
  assert.equal(pending.wall, null); assert.equal(pending.confirmedAtMs, null);
  denied(pending, pending.nextReadAt - 1, begin('BEGIN_VIDEO_READ', pending.nextReadAt - 1));
  const readAt = pending.nextReadAt;
  const reading = applied(pending, readAt, begin('BEGIN_VIDEO_READ', readAt), 'PROCESSING_READ_IN_FLIGHT', 'READ_VIDEO').next;
  const wait = applied(reading, readAt + 1, result('VIDEO_READ_RESULT', reading,
    {kind:'PROCESSING', ownerId:signedOwner, videoId}, {authorization:auth(readAt+1)}), 'PROCESSING').next;
  assert.equal(wait.nextReadAt, readAt + 1 + VK_VIDEO_STAGE_POLICY.pollDelayMs);
  assert.equal(wait.readAttempts, 1);
  const known = wallReadback();
  assert.equal(known.wall.ownerId, signedOwner); assert.equal(known.wall.postId, wallId);
  assert.equal(known.confirmedAtMs, null);
  const at = known.nextReadAt;
  const verifying = applied(known, at, begin('BEGIN_WALL_READ', at), 'WALL_READBACK_IN_FLIGHT', 'READ_WALL').next;
  const published = applied(verifying, at + 1, result('WALL_READ_RESULT', verifying, {
    kind:'VERIFIED', ownerId:signedOwner, postId:wallId, fromId:signedOwner,
    attachmentOwnerId:signedOwner, attachmentVideoId:videoId, exactlyOneExpectedVideo:true, playbackVerified:true,
  }, {authorization:auth(at+1)}), 'PUBLISHED').next;
  assert.equal(published.confirmedAtMs, at + 1);
  denied(published, at + 2, begin('BEGIN_WALL', at+2));
  denied(published, at + 2, result('WALL_READ_RESULT', verifying, {kind:'UNKNOWN'}));
  assert.doesNotMatch(JSON.stringify(published), /uploadUrl|accessToken|signedUrl|access_key/i);
});

test('invalid or unknown allocation never reallocates and never retains foreign receipt', () => {
  for (const evidence of [undefined, {kind:'UNKNOWN'}, {kind:'CONFIRMED',ownerId:123,videoId},
      {kind:'CONFIRMED',ownerId:signedOwner,videoId:0}, {kind:'CONFIRMED',ownerId:signedOwner,videoId:1.5}]) {
    const s = allocating(), stopped = applied(s,t0+2,result('ALLOCATION_RESULT',s,evidence),'AMBIGUOUS_DELIVERY').next;
    assert.equal(stopped.video,null);
    denied(stopped,t0+3,begin('BEGIN_ALLOCATION',t0+3));
  }
  const s = allocating();
  const stopped = applied(s,t0+2,result('ALLOCATION_RESULT',s,{kind:'CONFIRMED',ownerId:signedOwner,videoId}),'REVIEW_REQUIRED').next;
  assert.equal(stopped.video.videoId,videoId); assert.equal(stopped.wall,null);
  denied(stopped,t0+3,begin('BEGIN_ALLOCATION',t0+3));
});

test('allocation restart without live validated upload proof and expired/wrong proof cannot upload or allocate again', () => {
  const s = allocated(), at=t0+3;
  for(const proof of [undefined, {...uploadProof(s), allocationNonce:nonce()}, {...uploadProof(s), videoId:videoId+1},
    {...uploadProof(s), expiresAtMs:at}, {...uploadProof(s), kind:'UNKNOWN'}])
    denied(s,at,begin('BEGIN_UPLOAD',at,{uploadProof:proof}));
  denied(s,at,begin('BEGIN_ALLOCATION',at));
  const short=applied(s,at,begin('BEGIN_UPLOAD',at,{uploadProof:uploadProof(s,at+5)}),'UPLOAD_IN_FLIGHT','UPLOAD');
  assert.equal(short.effectAfterCommit.untilMs,at+5);assert.equal(short.next.lease.untilMs,at+5);
  denied(short.next,at+5,result('UPLOAD_RESULT',short.next,{kind:'CONFIRMED',ownerId:signedOwner,videoId,uploadAccepted:true}));
  const stopped=applied(s,at,{kind:'STOP',reason:'UPLOAD_PROOF_LOST'},'REVIEW_REQUIRED').next;
  assert.equal(stopped.video.videoId,videoId); denied(stopped,at+1,begin('BEGIN_UPLOAD',at+1,{uploadProof:uploadProof(s)}));
});

test('unknown upload completion permits only bounded read-only inspection; even verified ready cannot send wall', () => {
  const s=uploading(), at=t0+4;
  const quarantine=applied(s,at,result('UPLOAD_RESULT',s,{kind:'UNKNOWN'}),'UPLOAD_UNCERTAIN').next;
  denied(quarantine,at+1,begin('BEGIN_UPLOAD',at+1,{uploadProof:uploadProof(s)}));
  denied(quarantine,at+1,begin('BEGIN_ALLOCATION',at+1));
  denied(quarantine,at+1,begin('BEGIN_WALL',at+1));
  const due=quarantine.nextReadAt;
  const read=applied(quarantine,due,begin('BEGIN_VIDEO_READ',due),'UPLOAD_UNCERTAIN_READ_IN_FLIGHT','READ_VIDEO').next;
  const hold=applied(read,due+1,result('VIDEO_READ_RESULT',read,
    {kind:'READY',ownerId:signedOwner,videoId,playbackVerified:true},{authorization:auth(due+1)}),'REVIEW_REQUIRED').next;
  assert.equal(hold.video.videoId,videoId); assert.equal(hold.readyObserved,true); assert.equal(hold.wall,null);
  denied(hold,due+2,begin('BEGIN_WALL',due+2));
});

test('crash or lost commit acknowledgement never authorizes re-dispatch of a mutation; late completion fenced', () => {
  for (const [s, kind, expectedPhase] of [[allocating(),'BEGIN_ALLOCATION','AMBIGUOUS_DELIVERY'],
      [uploading(),'BEGIN_UPLOAD','UPLOAD_UNCERTAIN'],[wallInFlight(),'BEGIN_WALL','AMBIGUOUS_DELIVERY']]) {
    const expires=s.lease.untilMs;
    denied(s,s.updatedAtMs+1,begin(kind,s.updatedAtMs+1));
    denied(s,expires-1,{kind:'EXPIRE'});
    const hold=applied(s,expires,{kind:'EXPIRE'},expectedPhase).next;
    assert.equal(hold.lease,null); assert.deepEqual(hold.video,s.video); assert.deepEqual(hold.wall,s.wall);
    denied(hold,expires+1,{kind:'ALLOCATION_RESULT',leaseId:s.lease.id,evidence:{kind:'UNKNOWN'}},vkVideoStageFence(s));
    denied(hold,expires+1,begin(kind,expires+1));
  }
});

test('read leases are bounded, expire to read-only retry, and deadlines quarantine with exact receipts', () => {
  const s=processing(), due=s.nextReadAt;
  const reading=applied(s,due,begin('BEGIN_VIDEO_READ',due),'PROCESSING_READ_IN_FLIGHT','READ_VIDEO').next;
  const expired=applied(reading,reading.lease.untilMs,{kind:'EXPIRE'},'PROCESSING').next;
  assert.equal(expired.readAttempts,1); assert.equal(expired.video.videoId,videoId);
  denied(expired,expired.nextReadAt-1,begin('BEGIN_VIDEO_READ',expired.nextReadAt-1));
  let current=expired;
  while(current.phase==='PROCESSING'){
    const at=current.nextReadAt;
    if(at>=current.deadlineAtMs){current=applied(current,at,{kind:'EXPIRE'},'REVIEW_REQUIRED').next;break;}
    const rd=applied(current,at,begin('BEGIN_VIDEO_READ',at),'PROCESSING_READ_IN_FLIGHT','READ_VIDEO').next;
    const when=at+1, decision=step(rd,when,result('VIDEO_READ_RESULT',rd,
      {kind:'PROCESSING',ownerId:signedOwner,videoId},{authorization:auth(when)}));
    assert.equal(decision.kind,'APPLY');
    current=decision.next;
    assert.ok(current.readAttempts <= VK_VIDEO_STAGE_POLICY.maxReads);
  }
  assert.equal(current.phase,'REVIEW_REQUIRED'); denied(current,current.updatedAtMs+1,begin('BEGIN_WALL',current.updatedAtMs+1));
});

test('missing/mismatched readiness and wall playback never assert publication or retry wall', () => {
  for (const evidence of [{kind:'READY',ownerId:signedOwner,videoId}, {kind:'READY',ownerId:-999,videoId,playbackVerified:true}, {kind:'UNKNOWN'}]) {
    const s=processing(), at=s.nextReadAt;
    const read=applied(s,at,begin('BEGIN_VIDEO_READ',at),'PROCESSING_READ_IN_FLIGHT','READ_VIDEO').next;
    const stopped=applied(read,at+1,result('VIDEO_READ_RESULT',read,evidence,{authorization:auth(at+1)}),'REVIEW_REQUIRED').next;
    assert.equal(stopped.confirmedAtMs,null); denied(stopped,at+2,begin('BEGIN_WALL',at+2));
  }
  const w=wallInFlight(), at=w.updatedAtMs+1;
  const ambiguous=applied(w,at,result('WALL_RESULT',w,{kind:'UNKNOWN'}),'AMBIGUOUS_DELIVERY').next;
  denied(ambiguous,at+1,begin('BEGIN_WALL',at+1));
  for (const evidence of [
    {kind:'UNKNOWN'},
    {kind:'VERIFIED', ownerId:signedOwner, postId:wallId, fromId:signedOwner, attachmentOwnerId:signedOwner, attachmentVideoId:videoId, exactlyOneExpectedVideo:true},
    {kind:'VERIFIED', ownerId:signedOwner, postId:wallId, fromId:123, attachmentOwnerId:signedOwner, attachmentVideoId:videoId, exactlyOneExpectedVideo:true, playbackVerified:true},
    {kind:'VERIFIED', ownerId:signedOwner, postId:wallId, fromId:signedOwner, attachmentOwnerId:123, attachmentVideoId:videoId, exactlyOneExpectedVideo:true, playbackVerified:true},
  ]) {
    const s=wallReadback(), due=s.nextReadAt;
    const reading=applied(s,due,begin('BEGIN_WALL_READ',due),'WALL_READBACK_IN_FLIGHT','READ_WALL').next;
    const hold=applied(reading,due+1,result('WALL_READ_RESULT',reading,evidence,{authorization:auth(due+1)}),'REVIEW_REQUIRED').next;
    assert.deepEqual(hold.wall,s.wall); assert.equal(hold.confirmedAtMs,null);
    denied(hold,due+2,begin('BEGIN_WALL',due+2));
  }
});

test('cancel/reconnect/flag change cannot erase known media or wall receipts or restart old generation', () => {
  const p=newState();
  const cancelled=applied(p,t0+1,{kind:'STOP',reason:'CANCEL_REQUESTED'},'CANCELLED').next;
  denied(cancelled,t0+2,begin('BEGIN_ALLOCATION',t0+2));
  const v=allocated();
  const held=applied(v,t0+3,{kind:'STOP',reason:'AUTHORIZATION_CHANGED'},'REVIEW_REQUIRED').next;
  assert.deepEqual(held.video,v.video);
  denied(held,t0+4,begin('BEGIN_UPLOAD',t0+4,{uploadProof:uploadProof(v),authorization:auth(t0+4,{scope:{...scope,connectionGeneration:5}})}));
  const w=wallReadback(), at=w.updatedAtMs+1;
  const stopped=applied(w,at,{kind:'STOP',reason:'FEATURE_DISABLED'},'REVIEW_REQUIRED').next;
  assert.deepEqual(stopped.wall,w.wall); assert.deepEqual(stopped.video,w.video);
  denied(stopped,at+1,begin('BEGIN_WALL',at+1));
});

test('corrupt persisted phase, forged receipt, stale clocks and unsupported transitions fail closed', () => {
  const ready=videoReady(), at=ready.updatedAtMs+1;
  for (const malformed of [{...ready, video:null}, {...ready, video:{...ready.video,ownerId:123}},
    {...ready, scope:{...ready.scope,groupId:0}}, {...ready, phase:'WALL_READBACK',wall:null},
    {...ready, revision:-1}, {...ready, readAttempts:0}, {...ready, sensitive:'TEST_SENTINEL'}]) {
    const decision=advanceVkVideoStage(malformed,vkVideoStageFence(ready),at,begin('BEGIN_WALL',at));
    assert.equal(decision.kind,'DENIED'); assert.equal(Object.hasOwn(decision,'effectAfterCommit'),false);
  }
  denied(ready,ready.updatedAtMs-1,begin('BEGIN_WALL',ready.updatedAtMs-1));
  denied(ready,at,{kind:'UNSUPPORTED'});
  denied(ready,at,begin('BEGIN_WALL_READ',at));
  const resetPhase={...newState(),revision:9};
  denied(resetPhase,t0+1,begin('BEGIN_ALLOCATION',t0+1));
});

test('unreachable persisted phase/revision/read count rejects matching fence and authorization, never wall send', () => {
  const ready=videoReady(), now=ready.updatedAtMs+1;
  for(const revision of [7,100]) {
    const corrupt={...ready,revision};
    const decision=step(corrupt,now,begin('BEGIN_WALL',now),vkVideoStageFence(corrupt));
    assert.deepEqual(decision,{kind:'DENIED',code:'INVALID_STATE'});
  }
  const p=processing(), pv=applied(p,p.nextReadAt,begin('BEGIN_VIDEO_READ',p.nextReadAt),'PROCESSING_READ_IN_FLIGHT','READ_VIDEO').next;
  const u=uploading(), uncertain=applied(u,t0+4,result('UPLOAD_RESULT',u,{kind:'UNKNOWN'}),'UPLOAD_UNCERTAIN').next;
  const uv=applied(uncertain,uncertain.nextReadAt,begin('BEGIN_VIDEO_READ',uncertain.nextReadAt),'UPLOAD_UNCERTAIN_READ_IN_FLIGHT','READ_VIDEO').next;
  const w=wallReadback(), wr=applied(w,w.nextReadAt,begin('BEGIN_WALL_READ',w.nextReadAt),'WALL_READBACK_IN_FLIGHT','READ_WALL').next;
  for(const state of [newState(),allocating(),allocated(),uploading(),p,pv,uncertain,uv,ready,wallInFlight(),w,wr]){
    const invalid={...state,revision:state.revision+1};
    const decision=step(invalid,state.updatedAtMs,{kind:'STOP',reason:'CANCEL_REQUESTED'},vkVideoStageFence(invalid));
    assert.deepEqual(decision,{kind:'DENIED',code:'INVALID_STATE'},state.phase);
  }
  for(const state of [p,pv,uncertain,uv,ready,wallInFlight(),w,wr]){
    const invalid={...state,readAttempts:state.readAttempts+1};
    const decision=step(invalid,state.updatedAtMs,{kind:'STOP',reason:'CANCEL_REQUESTED'},vkVideoStageFence(invalid));
    assert.deepEqual(decision,{kind:'DENIED',code:'INVALID_STATE'},state.phase);
  }
});

test('reachable repeated video and wall read leases keep exact revision relation; final impossible receipt shape rejected', () => {
  const p=processing();
  assert.equal(p.revision,4+2*p.readAttempts);
  const a=applied(p,p.nextReadAt,begin('BEGIN_VIDEO_READ',p.nextReadAt),'PROCESSING_READ_IN_FLIGHT','READ_VIDEO').next;
  assert.equal(a.revision,3+2*a.readAttempts);
  const b=applied(a,a.lease.untilMs,{kind:'EXPIRE'},'PROCESSING').next;
  assert.equal(b.revision,4+2*b.readAttempts);
  const c=applied(b,b.nextReadAt,begin('BEGIN_VIDEO_READ',b.nextReadAt),'PROCESSING_READ_IN_FLIGHT','READ_VIDEO').next;
  const at=c.updatedAtMs+1;
  const d=applied(c,at,result('VIDEO_READ_RESULT',c,{kind:'READY',ownerId:signedOwner,videoId,playbackVerified:true},{authorization:auth(at)}),'VIDEO_READY').next;
  assert.equal(d.revision,4+2*d.readAttempts);
  const e=applied(d,at+1,begin('BEGIN_WALL',at+1),'WALL_IN_FLIGHT','WALL_POST').next;
  assert.equal(e.revision,5+2*e.readAttempts);
  const f=applied(e,at+2,result('WALL_RESULT',e,{kind:'CONFIRMED',ownerId:signedOwner,postId:wallId}),'WALL_READBACK').next;
  assert.equal(f.revision,6+2*f.readAttempts);
  const g=applied(f,f.nextReadAt,begin('BEGIN_WALL_READ',f.nextReadAt),'WALL_READBACK_IN_FLIGHT','READ_WALL').next;
  assert.equal(g.revision,5+2*g.readAttempts);
  const h=applied(g,g.lease.untilMs,{kind:'EXPIRE'},'WALL_READBACK').next;
  assert.equal(h.revision,6+2*h.readAttempts);
  const i=applied(h,h.nextReadAt,begin('BEGIN_WALL_READ',h.nextReadAt),'WALL_READBACK_IN_FLIGHT','READ_WALL').next;
  const verifiedAt=i.updatedAtMs+1;
  const published=applied(i,verifiedAt,result('WALL_READ_RESULT',i,{
    kind:'VERIFIED',ownerId:signedOwner,postId:wallId,fromId:signedOwner,attachmentOwnerId:signedOwner,
    attachmentVideoId:videoId,exactlyOneExpectedVideo:true,playbackVerified:true,
  },{authorization:auth(verifiedAt)}),'PUBLISHED').next;
  assert.equal(published.revision,6+2*published.readAttempts);
  const impossible={...published,revision:published.revision+1};
  assert.deepEqual(step(impossible,verifiedAt,{kind:'STOP',reason:'CANCEL_REQUESTED'},vkVideoStageFence(impossible)),
    {kind:'DENIED',code:'INVALID_STATE'});
});

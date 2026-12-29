// Test-only synthetic model authority. No app/runtime importer; the native
// test has the existing literal first-import disposable fixture admission.
// No code here runs at import time or creates/activates real authorization.
import { createHash } from 'node:crypto';
import { createVkVideoStage, advanceVkVideoStage, vkVideoStageFence,
  type VkVideoStage, type VkVideoScope, type VkVideoStageCommand } from '../../lib/server/vk-video/stage-machine.ts';
import { lockFreshVkVideoStageGraph, lockVkVideoStageGraph, persistVkVideoStageProjection,
  persistVkVideoMutationObservationStorage, persistVkVideoReadObservationStorage,
  type VkVideoOriginalMutation, type LockedVkVideoStage, type VkVideoStageProjection, type StoreStageResult } from '../../lib/server/vk-video/stage-repository.ts';
import type { AuthTransaction } from '../../lib/server/auth/admin.ts';

export type FixtureRef=Pick<VkVideoScope,'publicationId'|'userId'|'postId'|'targetId'|'accountId'|'attempt'>;
function fixtureAuthority(snapshot:LockedVkVideoStage) {
  return {scope:snapshot.scope,checkedAtMs:snapshot.nowMs,publicationStatus:'PUBLISHING',
    publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,
    communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
}
// Test-only original request context. No runtime proof maker or transport;
// fixtures simulate the same original nonce from an exact synthetic head.
export function fixtureOriginal(head:VkVideoStage):VkVideoOriginalMutation {
  const lease=head.lease,s=head.scope;
  if(!lease||lease.kind==='READ_VIDEO'||lease.kind==='READ_WALL')throw Error('SYNTHETIC_MUTATION_HEAD_REQUIRED');
  return {scope:s,identity:{publicationId:s.publicationId,kind:lease.kind,nonce:lease.id,intentRevision:head.revision,
    issuedAtMs:head.updatedAtMs,leaseUntilMs:lease.untilMs,
    scopeDigest:createHash('sha256').update(JSON.stringify([
      'lentaro-vk-intent-scope-v1',s.publicationId,s.userId,s.postId,s.targetId,s.accountId,s.attempt,s.groupId,
      s.bindingRevision,s.connectionGeneration,s.mediaId,s.mediaSha256,s.mediaBytes,s.contentFingerprint,
    ])).digest('hex'),
    expectedGroupId:s.groupId,expectedVideoOwnerId:head.video?.ownerId??null,expectedVideoId:head.video?.videoId??null,
    expectedAllocationNonce:head.video?.allocationNonce??null}};
}
export async function fixtureActiveObservation(tx:AuthTransaction,snapshot:LockedVkVideoStage,original:VkVideoOriginalMutation,
  observation:unknown,uploadProof?:unknown):Promise<StoreStageResult>{
  return persistVkVideoMutationObservationStorage(tx,snapshot,original,observation,fixtureAuthority(snapshot),uploadProof);
}

export function fixtureInitialProjection(snapshot:LockedVkVideoStage):VkVideoStageProjection {
  const stage=createVkVideoStage(snapshot.scope,fixtureAuthority(snapshot),snapshot.nowMs);
  if(!stage)throw Error('SYNTHETIC_MODEL_INITIAL_DENIED');
  return {previous:null,next:stage};
}
export function fixtureTransitionProjection(snapshot:LockedVkVideoStage,previous:VkVideoStage,
  command:VkVideoStageCommand):VkVideoStageProjection|null {
  // Do not refresh an old expected fence. Use the original expected state,
  // and inject fixture-only authority for the synthetic model in this test
  // helper. effectAfterCommit is intentionally discarded and not passed to storage.
  const authorizedCommand=command.kind==='STOP'||command.kind==='EXPIRE'?command:
    {...command,authorization:fixtureAuthority(snapshot)};
  const decision=advanceVkVideoStage(previous,vkVideoStageFence(previous),snapshot.nowMs,authorizedCommand);
  return decision.kind==='APPLY'?{previous,next:decision.next}:null;
}
// Fresh open claim and PRECHECK commit together; fixture does not adopt a
// generic PUBLISHING row or grant any provider permission.
export async function insertFixtureStage(tx:AuthTransaction,ref:FixtureRef):Promise<StoreStageResult> {
  const locked=await lockFreshVkVideoStageGraph(tx,ref);
  if(locked.kind==='HOLD')return locked;
  if(locked.snapshot.current!==null)return {kind:'HOLD',code:'ALREADY_EXISTS'};
  return persistVkVideoStageProjection(tx,locked.snapshot,fixtureInitialProjection(locked.snapshot));
}
export async function advanceFixtureStage(tx:AuthTransaction,ref:FixtureRef,previous:VkVideoStage,
  command:VkVideoStageCommand):Promise<StoreStageResult> {
  const locked=await lockVkVideoStageGraph(tx,ref);
  if(locked.kind==='HOLD')return locked;
  if(command.kind==='ALLOCATION_RESULT'||command.kind==='UPLOAD_RESULT'||command.kind==='WALL_RESULT'){
    const lease=previous.lease;
    if(!lease||lease.id!==command.leaseId||lease.kind!==({ALLOCATION_RESULT:'ALLOCATE',UPLOAD_RESULT:'UPLOAD',WALL_RESULT:'WALL_POST'}[command.kind]))
      return {kind:'HOLD',code:'INVALID_PROJECTION'};
    const raw=command.evidence as {kind?:unknown;ownerId?:unknown;videoId?:unknown;postId?:unknown;uploadAccepted?:unknown;uploadProof?:unknown}|null;
    const known=raw?.kind==='CONFIRMED'&&(command.kind!=='UPLOAD_RESULT'||raw.uploadAccepted===true);
    const observation=known?{kind:'KNOWN',ownerId:raw?.ownerId,objectId:command.kind==='WALL_RESULT'?raw?.postId:raw?.videoId}:{kind:'UNKNOWN'};
    return fixtureActiveObservation(tx,locked.snapshot,fixtureOriginal(previous),observation,
      known&&command.kind==='ALLOCATION_RESULT'?raw?.uploadProof:undefined);
  }
  if(command.kind==='VIDEO_READ_RESULT'||command.kind==='WALL_READ_RESULT')
    return persistVkVideoReadObservationStorage(tx,locked.snapshot,previous,command,fixtureAuthority(locked.snapshot));
  const projection=fixtureTransitionProjection(locked.snapshot,previous,command);
  if(!projection)return {kind:'HOLD',code:'INVALID_PROJECTION'};
  return persistVkVideoStageProjection(tx,locked.snapshot,projection);
}
export type FixtureCommitResult=Exclude<StoreStageResult,{kind:'STAGED'}>|
  {kind:'COMMITTED_STORAGE_ONLY';revision:number;phase:VkVideoStage['phase']}|
  {kind:'HOLD';code:'COMMIT_NOT_CONFIRMED'};
// execute must actually resolve from the owned transaction before known
// confirmation. The test can deliberately lose that acknowledgement. No
// returned result carries executable work or a network dispatch permission.
export async function fixtureCommit(execute:()=>Promise<StoreStageResult>):Promise<FixtureCommitResult>{
  try{
    const result=await execute();
    return result.kind==='STAGED'?{kind:'COMMITTED_STORAGE_ONLY',revision:result.revision,phase:result.phase}:result;
  }catch{return {kind:'HOLD',code:'COMMIT_NOT_CONFIRMED'};}
}

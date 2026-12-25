// Test-only synthetic model authority. No app/runtime importer; the native
// test has the existing literal first-import disposable fixture admission.
// No code here runs at import time or creates/activates real authorization.
import { createVkVideoStage, advanceVkVideoStage, vkVideoStageFence,
  type VkVideoStage, type VkVideoScope, type VkVideoStageCommand } from '../../lib/server/vk-video/stage-machine.ts';
import { lockFreshVkVideoStageGraph, lockVkVideoStageGraph, persistVkVideoStageProjection,
  type LockedVkVideoStage, type VkVideoStageProjection, type StoreStageResult } from '../../lib/server/vk-video/stage-repository.ts';
import type { AuthTransaction } from '../../lib/server/auth/admin.ts';

export type FixtureRef=Pick<VkVideoScope,'publicationId'|'userId'|'postId'|'targetId'|'accountId'|'attempt'>;
function fixtureAuthority(snapshot:LockedVkVideoStage) {
  return {scope:snapshot.scope,checkedAtMs:snapshot.nowMs,publicationStatus:'PUBLISHING',
    publicationMode:'live',featureEnabled:true,appVideoApproved:true,videoGrantVerified:true,
    communityControlVerified:true,connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};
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

// Native J33 product adapter. No HTTP entry point, user-supplied URL, injected
// production grant or new DB service. Deliberately unregistered and OFF until
// a separately verified product approval and full video-to-wall contract exist.
import { createHash, randomUUID } from 'node:crypto';
import { and,asc,eq,gt,notInArray } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { publications,socialAccounts,users,vkCredentials,vkVideoPublicationStages } from '../../../db/schema.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { getVkConfig } from '../vk/config.ts';
import { canManageVkConnections } from '../vk/agent-access.ts';
import { requireBillingWrite } from '../billing/access.ts';
import { publicationBlocked } from '../publication-interlock.ts';
import { readMediaObjectBytes } from '../storage.ts';
import { inspectScopedVkCredential } from './product-credentials.ts';
import { currentCombinedVkContract } from './action-admission.ts';
import { vkVideoVisibilityConsentFromReceipt } from './action-consent.ts';
import { createVkProductOriginReviewer } from './product-contract.ts';
import { createVkProductVideoTransport, isVkProductWallCaption, type VkProductVideoTransportOptions } from './product-transport.ts';
import { advanceVkVideoStage, vkVideoStageFence, type VkVideoAuthorization, type VkVideoStage, type VkVideoScope,type VkVideoVisibilityBinding } from './stage-machine.ts';
import { hydrateVkVideoStage,lockFreshVkVideoStageGraph,lockVkVideoStageGraph,originalVkVideoMutationForStage,persistFreshVkVideoStageClaim,
  persistVkVideoStageProjection,persistVkVideoMutationObservationStorage,persistVkVideoReadObservationStorage,projectVkVideoRuntimeTerminal,
  quarantineOriginalVkVideoStage,readLockedVkVideoRuntimeMaterial,readVkVideoFreshClaimContext,recordVkVideoOriginalObservationStorage,
  verifyLockedVkVideoCommittedEffect,VkVideoStageStorageUnavailable,type LockedVkVideoStage,type StoreStageResult,type VkVideoVisibilitySelection } from './stage-repository.ts';
import { runCommittedVkVideoProductStage,type ProductStageContext,type ProductStagePorts,type CommittedProductEffect,type ProductWorkflowStart } from './product-stage-driver.ts';
import { planVkVideoContinuation,vkVideoRuntimeAvailable,type VkVideoRegisteredRuntime,type VkVideoStartReference,type VkVideoStageDispatchResult } from './runtime-shell.ts';
const sha=(x:string|Uint8Array)=>createHash('sha256').update(x).digest('hex');
const validDigest=(x:string)=>/^[a-f0-9]{64}$/.test(x);
const scopeKeys=['publicationId','userId','postId','targetId','accountId','attempt','groupId','bindingRevision','connectionGeneration','mediaId','mediaSha256','mediaBytes','contentFingerprint'] as const;
const sameScope=(a:VkVideoScope,b:VkVideoScope)=>scopeKeys.every(k=>a[k]===b[k]);
// A real product grant also needs reviewed customer-media handling and verified
// exact app/community permission. The synthetic owner clip cannot supply this.
// This is an explicit absent proof, NOT a configurable boolean or fake digest.
type Approval=Readonly<{authorizationEvidenceSha256:string;reviewOrigin:VkProductVideoTransportOptions['reviewOrigin'];appVideoApproved:true;communityControlVerified:true;providerDataHandlingVerified:true;wallContractEvidenceSha256?:string}>;
// A real normal-post receipt is the only consent source. Old READY rows,
// synthetic provider proof and env flags cannot issue this consent.
const currentVideoVisibilityConsent:VkVideoVisibilitySelection=(scope,videoTitleSha256,action)=>{
  const contract=currentCombinedVkContract();if(!contract)return null;
  return vkVideoVisibilityConsentFromReceipt(scope,videoTitleSha256,action,contract.contractEvidenceSha256);
};
function currentProductApproval(scope:VkVideoScope,videoTitleSha256:string,captionSha256:string,credentialGenerationSha256:string,visible:VkVideoVisibilityBinding):Approval|null {
  const contract=currentCombinedVkContract();if(!contract||visible.wallContractEvidenceSha256!==contract.contractEvidenceSha256||visible.videoTitleSha256!==videoTitleSha256)return null;
  const mediaReceiptSha256=sha(JSON.stringify(['lentaro-private-media-v1',scope.userId,scope.mediaId,scope.mediaSha256,scope.mediaBytes]));
  // Scoped actual local OAuth binding/READY grant was checked in the same
  // locked transaction before this call; the accepted product contract is a
  // distinct source, not a synthetic pilot or environment flag. Remote VK
  // still independently enforces the grant on every provider method.
  const authorizationEvidenceSha256=sha(JSON.stringify(['lentaro-vk-product-authority-v1',scope.publicationId,scope.userId,scope.postId,scope.targetId,scope.accountId,scope.contentFingerprint,
    scope.groupId,scope.bindingRevision,scope.connectionGeneration,credentialGenerationSha256,visible.evidenceSha256,videoTitleSha256,captionSha256,contract.contractEvidenceSha256,contract.providerDataHandlingEditionSha256]));
  const reviewOrigin=createVkProductOriginReviewer({scope,appClientId:contract.appClientId,videoTitleSha256,captionSha256,credentialGenerationSha256,mediaReceiptSha256,
    authorizationEvidenceSha256,videoVisibilityEvidenceSha256:visible.evidenceSha256,wallContractEvidenceSha256:contract.contractEvidenceSha256});
  return reviewOrigin?{authorizationEvidenceSha256,reviewOrigin,appVideoApproved:true,communityControlVerified:true,providerDataHandlingVerified:true,wallContractEvidenceSha256:contract.contractEvidenceSha256}:null;
}
type Graph=Readonly<{snapshot:LockedVkVideoStage;material:NonNullable<ReturnType<typeof readLockedVkVideoRuntimeMaterial>>;credentialGenerationSha256:string;approval:Approval}>;
// A separately reviewed provider contract and exact user visibility choice
// authorize the single wall operation. No synthetic owner pilot is this issuer.
type WallPublicationAuthorization=Readonly<{kind:'OWNER_AUTHORIZED_VIDEO_WALL';scope:VkVideoScope;captionSha256:string;videoVisibilityEvidenceSha256:string;contractEvidenceSha256:string}>;
type ProductPolicy=VkProductVideoTransportOptions['policy']&Readonly<{wallPublicationAuthorization?:WallPublicationAuthorization}>;
type Prepared=ProductStageContext&Readonly<{ref:VkVideoStartReference;material:Graph['material'];policy:ProductPolicy;approval:Approval;bytes:Uint8Array}>;
// Same locked graph transaction, not the separate advisory-lock credential
// loader (which could deadlock against a refresh waiting for this account).
// Native transport later independently rechecks generation under that lock.
async function lockedCredential(tx:AuthTransaction,s:VkVideoScope,now:number) {
  const [row]=await tx.select({owner_id:users.id,email:users.email,role:users.role,access_state:users.accessState,
    auth_initialized:users.authInitialized,access_expires_at:users.accessExpiresAt,provider:socialAccounts.provider,
    enabled:socialAccounts.enabled,connection_status:socialAccounts.connectionStatus,provider_account_id:socialAccounts.providerAccountId,
    binding_revision:socialAccounts.bindingRevision,connection_generation:socialAccounts.connectionGeneration,ciphertext:vkCredentials.ciphertext,
    iv:vkCredentials.iv,tag:vkCredentials.tag,key_version:vkCredentials.keyVersion,expires_at:vkCredentials.expiresAt,refresh_state:vkCredentials.refreshState})
    .from(socialAccounts).innerJoin(users,eq(users.id,socialAccounts.userId)).innerJoin(vkCredentials,eq(vkCredentials.accountId,socialAccounts.id))
    .where(and(eq(socialAccounts.id,s.accountId),eq(socialAccounts.userId,s.userId)));
  return row?inspectScopedVkCredential(row,s,getVkConfig(),now,canManageVkConnections(row)):null;
}
async function lockAuthorized(tx:AuthTransaction,ref:VkVideoStartReference,fresh:boolean,dueBy?:Date):Promise<Graph|null>{
  if(!vkVideoRuntimeAvailable()||publicationBlocked())return null;
  const locked=await (fresh?lockFreshVkVideoStageGraph:lockVkVideoStageGraph)(tx,ref,currentVideoVisibilityConsent);
  if(locked.kind!=='LOCKED')return null;
  const snapshot=locked.snapshot,material=readLockedVkVideoRuntimeMaterial(tx,snapshot);
  if(!material||!isVkProductWallCaption(material.effectiveText)||dueBy&&material.dueAt>dueBy)return null;
  // Ordinary VK MP4 publication is one combined action, not a video-only
  // fallback. The immutable visible scope must already bind its wall contract.
  const visible=material.visibilityBinding,requestedContract=visible?.wallContractEvidenceSha256;
  if(!visible||!requestedContract||!validDigest(requestedContract))return null;
  const c=await lockedCredential(tx,snapshot.scope,snapshot.nowMs);if(!c)return null;
  const approval=currentProductApproval(snapshot.scope,sha(material.videoTitle),sha(material.effectiveText),c.generationSha256,visible);
  if(!approval||!approval.appVideoApproved||!approval.communityControlVerified||!approval.providerDataHandlingVerified||!validDigest(approval.authorizationEvidenceSha256)||approval.wallContractEvidenceSha256!==requestedContract)return null;
  await requireBillingWrite(tx,snapshot.scope.userId,[material.dueAt]);
  if(!vkVideoRuntimeAvailable()||publicationBlocked())return null;
  return {snapshot,material,credentialGenerationSha256:c.generationSha256,approval};
}
async function prepare(ref:VkVideoStartReference,fresh:boolean,dueBy?:Date):Promise<Prepared|null>{
  try{
    const g=await getDb().transaction(tx=>lockAuthorized(tx,ref,fresh,dueBy));if(!g)return null;
    const {scope}=g.snapshot;
    // Existing private object reader only. No public media URL. Read once
    // outside DB locks; use exact bytes for allocation/upload, then compare
    // the source again in each fresh graph transaction.
    const bytes=await readMediaObjectBytes(g.material.storageKey,scope.mediaBytes);
    if(bytes.length!==scope.mediaBytes||bytes.length<12||Buffer.from(bytes.subarray(4,8)).toString('ascii')!=='ftyp'||sha(bytes)!==scope.mediaSha256)return null;
    const videoTitleSha256=sha(g.material.videoTitle),visible=g.material.visibilityBinding,captionSha256=sha(g.material.effectiveText);
    const autoPublish:0|1=visible?1:0;
    const wallContractEvidenceSha256=visible?.wallContractEvidenceSha256&&g.approval.wallContractEvidenceSha256===visible.wallContractEvidenceSha256&&validDigest(visible.wallContractEvidenceSha256)?visible.wallContractEvidenceSha256:null;
    const policy:Prepared['policy']={kind:'OWNER_AUTHORIZED_EXACT_DESTINATION',scope,videoTitleSha256,
      mediaReceiptSha256:sha(JSON.stringify(['lentaro-private-media-v1',scope.userId,scope.mediaId,scope.mediaSha256,scope.mediaBytes])),
      authorizationEvidenceSha256:g.approval.authorizationEvidenceSha256,providerDataHandlingVerified:true,
      ...(visible?{videoVisibilityAuthorization:{kind:visible.kind,scope:visible.scope,videoTitleSha256:visible.videoTitleSha256,evidenceSha256:visible.evidenceSha256}}:{}),
      ...(visible&&wallContractEvidenceSha256?{wallPublicationAuthorization:{kind:'OWNER_AUTHORIZED_VIDEO_WALL',scope,captionSha256,videoVisibilityEvidenceSha256:visible.evidenceSha256,contractEvidenceSha256:wallContractEvidenceSha256}}:{})};
    return {ref,scope,videoTitle:g.material.videoTitle,videoTitleSha256,credentialGenerationSha256:g.credentialGenerationSha256,autoPublish,videoVisibilityEvidenceSha256:visible?.evidenceSha256??null,effectiveText:g.material.effectiveText,captionSha256,wallContractEvidenceSha256,
      material:g.material,policy,approval:g.approval,bytes};
  }catch{return null;}
}
async function recheck(tx:AuthTransaction,p:Prepared,fresh=false,dueBy?:Date):Promise<Graph|null>{
  const g=await lockAuthorized(tx,p.ref,fresh,dueBy);
  return g&&sameScope(g.snapshot.scope,p.scope)&&g.material.videoTitle===p.videoTitle&&sha(g.material.videoTitle)===p.videoTitleSha256&&
    g.material.effectiveText===p.effectiveText&&sha(g.material.effectiveText)===p.captionSha256&&g.material.storageKey===p.material.storageKey&&g.material.dueAt.getTime()===p.material.dueAt.getTime()&&
    g.credentialGenerationSha256===p.credentialGenerationSha256&&(g.material.visibilityBinding?1:0)===p.autoPublish&&
    (g.material.visibilityBinding?.evidenceSha256??null)===p.videoVisibilityEvidenceSha256&&
    (g.material.visibilityBinding?.wallContractEvidenceSha256&&g.approval.wallContractEvidenceSha256===g.material.visibilityBinding.wallContractEvidenceSha256&&validDigest(g.material.visibilityBinding.wallContractEvidenceSha256)?g.material.visibilityBinding.wallContractEvidenceSha256:null)===p.wallContractEvidenceSha256&&g.approval.authorizationEvidenceSha256===p.policy.authorizationEvidenceSha256?g:null;
}
// All positives derive only from lockAuthorized+recheck+actual verified bytes;
// The approved contract reader and native registry remain OFF, so native never manufactures authority.
function authority(g:Graph):VkVideoAuthorization{return {scope:g.snapshot.scope,checkedAtMs:g.snapshot.nowMs,publicationStatus:'PUBLISHING',publicationMode:'live',
  featureEnabled:true,appVideoApproved:g.approval.appVideoApproved,videoGrantVerified:true,communityControlVerified:g.approval.communityControlVerified,
  connectionVerified:true,manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true};}
async function readStored(tx:AuthTransaction,p:Prepared,result:StoreStageResult):Promise<VkVideoStage|null>{
  if(result.kind!=='STAGED')return null;
  const [row]=await tx.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,p.scope.publicationId));
  const stage=row?hydrateVkVideoStage(row):null;
  if(!stage||!sameScope(stage.scope,p.scope)||stage.phase!==result.phase||stage.revision!==result.revision)throw new VkVideoStageStorageUnavailable();
  return stage;
}
function ports(p:Prepared):ProductStagePorts{
  const owned=new WeakSet<CommittedProductEffect>();
  return {
    async begin(kind,proof){
      // Do not call transport in this transaction. A thrown/unknown COMMIT
      // cannot populate owned. Never reconstruct ownership from a database row.
      const committed=await getDb().transaction(async tx=>{
        const g=await recheck(tx,p),current=g?.snapshot.current;if(!g||!current)return null;
        const next=advanceVkVideoStage(current,vkVideoStageFence(current),g.snapshot.nowMs,{kind,leaseId:randomUUID(),authorization:authority(g),uploadProof:proof,
          ...(kind==='BEGIN_ALLOCATION'&&g.material.visibilityBinding?{visibilityAuthorization:g.material.visibilityBinding}:{})});
        if(next.kind!=='APPLY'||!next.effectAfterCommit)return null;
        const result=await persistVkVideoStageProjection(tx,g.snapshot,{previous:current,next:next.next});
        if(result.kind!=='STAGED')return null;
        if(result.phase!==next.next.phase||result.revision!==next.next.revision)throw new VkVideoStageStorageUnavailable();
        const original=originalVkVideoMutationForStage(next.next);
        if((next.effectAfterCommit.kind==='READ_VIDEO'||next.effectAfterCommit.kind==='READ_WALL')!==(original===null))throw new VkVideoStageStorageUnavailable();
        const v=next.next.video,expectedVideo=v?Object.freeze({ownerId:v.ownerId,videoId:v.videoId}):null;
        return Object.freeze({effect:next.effectAfterCommit,original,expectedVideo});
      });
      if(committed)owned.add(committed);return committed;
    },
    async verify(c){if(!owned.has(c))return false;
      return getDb().transaction(async tx=>{const g=await recheck(tx,p);return !!g&&await verifyLockedVkVideoCommittedEffect(tx,g.snapshot,c.effect);});},
    async settleMutation(c,o,proof){if(!owned.delete(c)||!c.original)return null;
      return getDb().transaction(async tx=>{const g=await recheck(tx,p);if(!g)return null;
        const result=await persistVkVideoMutationObservationStorage(tx,g.snapshot,c.original!,o,authority(g),proof);
        return readStored(tx,p,await projectVkVideoRuntimeTerminal(tx,g.snapshot,result));});},
    async preserve(c,o){if(c.original)await getDb().transaction(tx=>recordVkVideoOriginalObservationStorage(tx,c.original!,o));},
    async settleRead(c,evidence){if(!owned.delete(c)||c.original||(c.effect.kind!=='READ_VIDEO'&&c.effect.kind!=='READ_WALL'))return null;
      return getDb().transaction(async tx=>{const g=await recheck(tx,p),current=g?.snapshot.current;if(!g||!current||!await verifyLockedVkVideoCommittedEffect(tx,g.snapshot,c.effect))return null;
        const result=await persistVkVideoReadObservationStorage(tx,g.snapshot,current,{kind:c.effect.kind==='READ_WALL'?'WALL_READ_RESULT':'VIDEO_READ_RESULT',leaseId:c.effect.fence.leaseId,evidence,...(g.material.visibilityBinding?{visibilityAuthorization:g.material.visibilityBinding}:{})},authority(g));
        return readStored(tx,p,await projectVkVideoRuntimeTerminal(tx,g.snapshot,result));});},
  };
}
async function executePrepared(p:Prepared,kind:ProductWorkflowStart){
  return runCommittedVkVideoProductStage(p,kind,ports(p),callbacks=>createVkProductVideoTransport({scope:p.scope,
    bytes:kind==='BEGIN_ALLOCATION'?p.bytes:undefined,videoTitle:p.videoTitle,policy:p.policy,...callbacks,
    reviewOrigin:p.approval.reviewOrigin,isCancelled:()=>publicationBlocked()||!vkVideoRuntimeAvailable()}));
}
async function actualStatus(ref:VkVideoStartReference):Promise<VkVideoStageDispatchResult>{
  const [row]=await getDb().select({status:publications.status}).from(publications).where(and(eq(publications.id,ref.publicationId),eq(publications.userId,ref.userId),eq(publications.postId,ref.postId),eq(publications.postTargetId,ref.targetId),eq(publications.provider,'VK')));
  return {status:row?.status??'FAILED',skipped:true};
}
async function start(ref:VkVideoStartReference,dueBy:Date):Promise<VkVideoStageDispatchResult>{
  if(!vkVideoRuntimeAvailable()||publicationBlocked())return {status:'SCHEDULED',skipped:true};
  const p=await prepare(ref,true,dueBy);if(!p)return actualStatus(ref);
  try{
    const claimed=await getDb().transaction(async tx=>{const g=await recheck(tx,p,true,dueBy);if(!g)return false;
      const fresh=readVkVideoFreshClaimContext(tx,g.snapshot);if(!fresh)return false;
      const result=await persistFreshVkVideoStageClaim(tx,g.snapshot,{...authority(g),publicationStatus:fresh.publicationStatus,priorAttempt:0});
      return result.kind==='STAGED'&&result.phase==='PRECHECK'&&result.revision===0;});
    if(claimed)await executePrepared(p,'BEGIN_ALLOCATION');
  }catch{/* known commit required; no retry or provider effect on unknown */}
  return actualStatus(ref);
}
let cursor:string|null=null;
async function continueDue(limit:number){
  if(!vkVideoRuntimeAvailable()||publicationBlocked())return {scanned:0,processed:0,failed:0};
  const rows=await getDb().select({publicationId:vkVideoPublicationStages.publicationId,userId:vkVideoPublicationStages.userId,
    postId:vkVideoPublicationStages.postId,targetId:vkVideoPublicationStages.targetId,accountId:vkVideoPublicationStages.accountId,attempt:vkVideoPublicationStages.claimedAttempt})
    .from(vkVideoPublicationStages).innerJoin(publications,eq(vkVideoPublicationStages.publicationId,publications.id))
    .where(and(eq(publications.status,'PUBLISHING'),notInArray(vkVideoPublicationStages.phase,['PUBLISHED','CANCELLED','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY']),cursor===null?undefined:gt(vkVideoPublicationStages.publicationId,cursor)))
    .orderBy(asc(vkVideoPublicationStages.publicationId)).limit(Number.isSafeInteger(limit)?Math.max(1,Math.min(limit,5)):1);
  cursor=rows.at(-1)?.publicationId??null;let processed=0,failed=0;
  for(const ref of rows){
    if(publicationBlocked()||!vkVideoRuntimeAvailable())break;
    try{
      const choice=await getDb().transaction(async tx=>{
        const locked=await lockVkVideoStageGraph(tx,ref,currentVideoVisibilityConsent);if(locked.kind!=='LOCKED'||!locked.snapshot.current)return 'AUTHORIZATION_CHANGED' as const;
        const s=locked.snapshot.current,plan=planVkVideoContinuation(s,locked.snapshot.nowMs,true);
        if(plan.kind==='EXPIRE'){
          const next=advanceVkVideoStage(s,vkVideoStageFence(s),locked.snapshot.nowMs,{kind:'EXPIRE'});
          if(next.kind!=='APPLY'||next.effectAfterCommit!==null)return 'HOLD' as const;
          const result=await persistVkVideoStageProjection(tx,locked.snapshot,{previous:s,next:next.next});
          return (await projectVkVideoRuntimeTerminal(tx,locked.snapshot,result)).kind==='STAGED'?'DONE' as const:'HOLD' as const;
        }
        if(plan.kind==='STOP')return plan.reason;
        // Driver checks the exact approved wall contract and both methods
        // before any new wall/readback lease; otherwise no effect.

        return plan.kind;
      });
      if(choice==='WAIT')continue;
      if(choice==='DONE'){processed++;continue;}
      if(choice==='HOLD'){failed++;continue;}
      if(choice==='BEGIN_ALLOCATION'||choice==='BEGIN_VIDEO_READ'||choice==='BEGIN_WALL'||choice==='BEGIN_WALL_READ'){
        const p=await prepare(ref,false);if(p&&await executePrepared(p,choice)){processed++;continue;}
        failed++;continue;
      }
      const stopped=await getDb().transaction(tx=>quarantineOriginalVkVideoStage(tx,ref.publicationId,choice));
      if(stopped.kind==='STAGED')processed++;else failed++;
    }catch{failed++;}
  }
  return {scanned:rows.length,processed,failed};
}
// Not imported by the ordinary worker registry: native gate + actual provider
// product proof + playback + wall remain independent HOLDs. The adapter is
// source-ready for reviewed composition only; never use it to initiate tests.
export const unregisteredVkProductRuntime:VkVideoRegisteredRuntime=Object.freeze({start,continueDue});

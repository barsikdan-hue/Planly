// Single ordinary VK MP4 approval admission. No client digest, credential,
// provider URL or mode flag can grant this. Native runtime remains OFF; the
// reviewed customer/provider contract source must separately exist.
import type { SavePostInput } from '../../contracts/planner.ts';
import { PublicationContentError,type PublicationMediaMetadata } from '../../publication-content.ts';
import { getVkConfig } from '../vk/config.ts';
import { isAcceptVkVideoRolloutDeployment } from './product-accept-boundary.ts';
import { deriveVkVideoTitle } from './wire-format.ts';
import { isVkProductWallCaption } from './product-transport.ts';
import { readApprovedVkVideoWallContract } from './product-contract.ts';
import { registeredVkVideoRuntime,vkVideoRuntimeAvailable } from './runtime-shell.ts';
import { scheduledEpochForVkConsent,vkVideoConsentSha256 } from './action-consent.ts';
const fail=(code:string,message:string):never=>{throw new PublicationContentError({code,message});};
const sha=/^[a-f0-9]{64}$/;
export const combinedVkUnavailable=()=>fail('VK_VIDEO_DISABLED','Публикация видео и записи на стене VK пока недоступна. Пост не отправлен.');
export const combinedVkConsentChanged=()=>fail('VK_VIDEO_CONSENT_CHANGED','Подтверждённое действие VK изменилось. Отмени его и создай новую копию перед отправкой.');
export const combinedVkConsentRequired=()=>fail('VK_VIDEO_CONSENT_REQUIRED','Подтверди публикацию видео и записи на стене выбранного сообщества VK. Пост не отправлен.');
export function currentCombinedVkContract(){
  // Bounded accept only pilot path, no stage/production or implicit mode.
  if(!vkVideoRuntimeAvailable()||!registeredVkVideoRuntime()||process.env.LENTARO_BILLING_MODE!=='TEST')return null;
  try{
    const c=readApprovedVkVideoWallContract();if(!c||!sha.test(c.contractEvidenceSha256)||!sha.test(c.providerDataHandlingEditionSha256)||
       c.approvedMode!=='VISIBLE_VIDEO_AND_WALL'||c.delegation!=='AUTHENTICATED_VIDEO_SAVE_UPLOAD_URL'||c.apiVersion!=='5.199')return null;
    const config=getVkConfig();if(!isAcceptVkVideoRolloutDeployment(process.env,config,c.appClientId))return null;
    return c;
  }catch{return null;}
}
function requestedTarget(input:SavePostInput) {
  const target=input.targets.find(t=>t.provider==='vk');
  if(input.vkVideoAction!=='VIDEO_AND_WALL'||input.status!=='READY'||!target?.scheduledAt||!input.expectedVkDestinationId||
     !/^-[1-9]\d*$/.test(input.expectedVkDestinationId)||input.mediaIds.length!==1)return combinedVkConsentRequired();
  const effectiveText=target.textOverride??input.baseText;
  if(!isVkProductWallCaption(effectiveText))return fail('VK_CONTENT_LIMIT','VK: проверь текст до 4000 символов. Пост не отправлен.');
  const scheduledEpoch=scheduledEpochForVkConsent(new Date(target.scheduledAt));if(!scheduledEpoch)return combinedVkConsentRequired();
  return {target,effectiveText,scheduledEpoch,destination:input.expectedVkDestinationId};
}
// A normal DRAFT date is a calendar appointment, not authority to dispatch.
// This pure predicate only describes the same bounded combined MP4 shape;
// the caller still owns both media/account checks and current rollout gate.
export function isVkCombinedDatedDraft(input:SavePostInput,target:SavePostInput['targets'][number],media:readonly PublicationMediaMetadata[]):boolean {
  return input.status==='DRAFT'&&input.vkVideoAction===undefined&&target.provider==='vk'&&!!target.scheduledAt&&Number.isFinite(Date.parse(target.scheduledAt))&&
    input.mediaIds.length===1&&media.length===1&&media[0].mimeType==='video/mp4'&&Number.isSafeInteger(media[0].byteSize)&&media[0].byteSize>=1&&media[0].byteSize<=20*1024*1024&&
    isVkProductWallCaption(target.textOverride??input.baseText);
}
export function validateExplicitVkCombinedInput(input:SavePostInput,media:readonly PublicationMediaMetadata[]):void {
  if(input.vkVideoAction===undefined)return;
  requestedTarget(input);
  if(media.length!==1||media[0].mimeType!=='video/mp4')fail('VK_MEDIA_FORMAT','VK: выбери один MP4-файл без других вложений. Пост не отправлен.');
  if(!Number.isSafeInteger(media[0].byteSize)||media[0].byteSize<1||media[0].byteSize>20*1024*1024)fail('VK_MEDIA_SIZE','VK: один MP4-файл должен быть не больше 20 МБ. Пост не отправлен.');
  if(!currentCombinedVkContract())combinedVkUnavailable();
}
export type VkCombinedActionApproval=Readonly<{userId:string;accountId:string;destination:string;mediaId:string;videoTitleSha256:string;captionSha256:string;scheduledEpoch:string;contractEvidenceSha256:string}>;
const minted=new WeakMap<VkCombinedActionApproval,object>();
// Called only by the ordinary authenticated create/update transaction after
// validation and billing. The common reconciler may consume it once, in this
// same transaction, before recording the exact action receipt.
export function issueVkCombinedActionApproval(tx:object,userId:string,input:SavePostInput,accounts:ReadonlyMap<string,string>):VkCombinedActionApproval|undefined {
  if(input.vkVideoAction===undefined)return undefined;
  const requested=requestedTarget(input),contract=currentCombinedVkContract();if(!contract)return combinedVkUnavailable();
  const accountId=accounts.get('VK');if(!accountId)return combinedVkConsentRequired();
  const proof=Object.freeze({userId,accountId,destination:requested.destination,mediaId:input.mediaIds[0],
    videoTitleSha256:vkVideoConsentSha256(deriveVkVideoTitle(input.title,requested.effectiveText)),captionSha256:vkVideoConsentSha256(requested.effectiveText),
    scheduledEpoch:requested.scheduledEpoch,contractEvidenceSha256:contract.contractEvidenceSha256});
  minted.set(proof,tx);return proof;
}
export function consumeVkCombinedActionApproval(tx:object,userId:string,proof:VkCombinedActionApproval|undefined):VkCombinedActionApproval|undefined{
  if(!proof)return undefined;
  const original=minted.get(proof);minted.delete(proof);
  if(original!==tx||proof.userId!==userId)return combinedVkConsentRequired();
  const current=currentCombinedVkContract();if(!current||current.contractEvidenceSha256!==proof.contractEvidenceSha256)return combinedVkUnavailable();
  return proof;
}

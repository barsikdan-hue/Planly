// Immutable consent receipt stored in the existing unique publication key only
// for a fresh explicitly approved combined VK video + wall action. It is not a
// provider credential or authorization by itself. Never accept this key from
// a client or mutate it after the initial transaction. Existing ordinary keys
// remain byte-identical; malformed combined markers are protected history.
import { createHash } from 'node:crypto';
export type VkVideoConsentFacts=Readonly<{
  publicationId:string;userId:string;postId:string;targetId:string;accountId:string;
  groupId:number;bindingRevision:number;connectionGeneration:number;attempt:1;
  mediaId:string;mediaSha256:string;mediaBytes:number;videoTitleSha256:string;captionSha256:string;scheduledEpoch:string;
}>;
const keys=['publicationId','userId','postId','targetId','accountId','groupId','bindingRevision','connectionGeneration','attempt','mediaId','mediaSha256','mediaBytes','videoTitleSha256','captionSha256','scheduledEpoch'] as const;
const digest=/^[a-f0-9]{64}$/,id=/^[A-Za-z0-9._:-]{1,128}$/,publicationId=/^[A-Za-z0-9._-]{1,128}$/;
const marker=':vk-video-wall-v1:';
export const vkVideoConsentSha256=(text:string)=>createHash('sha256').update(text).digest('hex');
export function scheduledEpochForVkConsent(value:Date):string|null {
  const ms=value.getTime();if(!Number.isSafeInteger(ms)||ms<0)return null;
  return `${Math.floor(ms/1000)}.${String(ms%1000).padStart(3,'0')}000`;
}
function snapshot(raw:unknown):VkVideoConsentFacts|null {
  try{
    if(raw===null||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==keys.length)return null;
    const data:Record<string,unknown>={};
    for(const k of keys){const d=Object.getOwnPropertyDescriptor(raw,k);if(!d||!Object.hasOwn(d,'value'))return null;data[k]=d.value;}
    if(typeof data.publicationId!=='string'||!publicationId.test(data.publicationId)||['userId','postId','targetId','accountId','mediaId'].some(k=>typeof data[k]!=='string'||!id.test(String(data[k])))||
       !Number.isSafeInteger(data.groupId)||Number(data.groupId)<=0||!Number.isSafeInteger(data.bindingRevision)||Number(data.bindingRevision)<0||
       !Number.isSafeInteger(data.connectionGeneration)||Number(data.connectionGeneration)<0||data.attempt!==1||
       !Number.isSafeInteger(data.mediaBytes)||Number(data.mediaBytes)<1||Number(data.mediaBytes)>20*1024*1024||
       ['mediaSha256','videoTitleSha256','captionSha256'].some(k=>typeof data[k]!=='string'||!digest.test(String(data[k])))||
       typeof data.scheduledEpoch!=='string'||!/^\d{1,13}\.\d{6}$/.test(data.scheduledEpoch))return null;
    return Object.freeze(data) as VkVideoConsentFacts;
  }catch{return null;}
}
export function isVkVideoConsentKey(key:unknown):boolean {
  return typeof key==='string'&&key.startsWith('publication:')&&key.includes(marker);
}
export function createVkVideoConsentKey(facts:unknown,contractEvidenceSha256:string):string|null {
  const data=snapshot(facts);if(!data||typeof contractEvidenceSha256!=='string'||!digest.test(contractEvidenceSha256))return null;
  const evidenceSha256=vkVideoConsentSha256(JSON.stringify(['lentaro-vk-video-wall-consent-v1',...keys.map(k=>data[k]),contractEvidenceSha256]));
  return `publication:${data.publicationId}${marker}${contractEvidenceSha256}:${evidenceSha256}`;
}
export function verifyVkVideoConsentKey(key:unknown,facts:unknown,contractEvidenceSha256:string):Readonly<{evidenceSha256:string;contractEvidenceSha256:string}>|null {
  const expected=createVkVideoConsentKey(facts,contractEvidenceSha256);
  return expected!==null&&key===expected?Object.freeze({evidenceSha256:expected.slice(-64),contractEvidenceSha256}):null;
}

/** Server-only projection from a freshly locked base scope and its persisted
 * unique original-action key. Caller supplies the CURRENT approved contract,
 * never a client-selected one. No key means no visibility or wall permission. */
export function vkVideoVisibilityConsentFromReceipt(scope:import('./stage-machine.ts').VkVideoScope,videoTitleSha256:string,action:Readonly<{idempotencyKey:string;captionSha256:string;scheduledEpoch:string}>,contractEvidenceSha256:string):import('./stage-machine.ts').VkVideoVisibilityConsent|null {
  const proof=verifyVkVideoConsentKey(action.idempotencyKey,{publicationId:scope.publicationId,userId:scope.userId,postId:scope.postId,
    targetId:scope.targetId,accountId:scope.accountId,groupId:scope.groupId,bindingRevision:scope.bindingRevision,connectionGeneration:scope.connectionGeneration,
    attempt:scope.attempt,mediaId:scope.mediaId,mediaSha256:scope.mediaSha256,mediaBytes:scope.mediaBytes,videoTitleSha256,captionSha256:action.captionSha256,scheduledEpoch:action.scheduledEpoch},contractEvidenceSha256);
  return proof?Object.freeze({kind:'OWNER_AUTHORIZED_VIDEO_VISIBLE',scope,videoTitleSha256,evidenceSha256:proof.evidenceSha256,wallContractEvidenceSha256:proof.contractEvidenceSha256}):null;
}

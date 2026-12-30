// Server-only contract boundary. Technical V4 synthetic evidence is NOT
// an operative customer data-processing approval or native dispatch permit.
// This source remains hard closed until the real operator-approved edition,
// app and exact provider contract are independently reviewed and supplied.
import { createHash } from 'node:crypto';
import type { VkVideoScope } from './stage-machine.ts';
import type { VkProductVideoTransportOptions } from './product-transport.ts';
import { VK_VIDEO_MAX_BYTES } from './admission-contract.ts';
export type ApprovedVkVideoWallContract=Readonly<{
  contractEvidenceSha256:string;appClientId:string;providerDataHandlingEditionSha256:string;
  approvedMode:'VISIBLE_VIDEO_AND_WALL';delegation:'AUTHENTICATED_VIDEO_SAVE_UPLOAD_URL';apiVersion:'5.199';
}>;
export function readApprovedVkVideoWallContract():ApprovedVkVideoWallContract|null {return null;}
export type VkProductOriginAuthority=Readonly<{
  scope:VkVideoScope;appClientId:string;videoTitleSha256:string;captionSha256:string;
  credentialGenerationSha256:string;mediaReceiptSha256:string;authorizationEvidenceSha256:string;
  videoVisibilityEvidenceSha256:string;wallContractEvidenceSha256:string;
}>;
type Reviewer=VkProductVideoTransportOptions['reviewOrigin'];
type Binding=Parameters<Reviewer>[0]['decisionBinding'];
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
const hex=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const uuid=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const pos=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>0;
const nat=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const id=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(x);
const app=(x:unknown):x is string=>typeof x==='string'&&/^[1-9][0-9]{0,15}$/.test(x);
// Same canonical field order as the product transport, no client-provided
// operation ID. Reject extra fields/accessors rather than re-reading getters.
const scopeKeys=['publicationId','userId','postId','targetId','accountId','groupId','bindingRevision','connectionGeneration','attempt','mediaId','mediaSha256','mediaBytes','contentFingerprint'] as const;
const authorityKeys=['scope','appClientId','videoTitleSha256','captionSha256','credentialGenerationSha256','mediaReceiptSha256','authorizationEvidenceSha256','videoVisibilityEvidenceSha256','wallContractEvidenceSha256'] as const;
const contractKeys=['contractEvidenceSha256','appClientId','providerDataHandlingEditionSha256','approvedMode','delegation','apiVersion'] as const;
const bindingKeys=['operationId','scopeSha256','allocationLeaseId','uploadLeaseId','ownerId','videoId','hostSha256','mediaSha256','mediaBytes','mediaReceiptSha256','authorizationEvidenceSha256','videoTitleSha256','autoPublish','videoVisibilityEvidenceSha256','credentialGenerationSha256','reviewId'] as const;
function ownData<K extends string>(raw:unknown,keys:readonly K[]):Record<K,unknown>|null {
  try{
    if(!raw||typeof raw!=='object'||Array.isArray(raw)||![Object.prototype,null].includes(Object.getPrototypeOf(raw))||Reflect.ownKeys(raw).length!==keys.length)return null;
    const out={} as Record<K,unknown>;
    for(const k of keys){const d=Object.getOwnPropertyDescriptor(raw,k);if(!d||!d.enumerable||!Object.hasOwn(d,'value'))return null;out[k]=d.value;}
    return out;
  }catch{return null;}
}
function snapshotScope(raw:unknown):VkVideoScope|null {
  const s=ownData(raw,scopeKeys);if(!s||![s.publicationId,s.userId,s.postId,s.targetId,s.accountId,s.mediaId].every(id)||!pos(s.groupId)||!nat(s.bindingRevision)||!nat(s.connectionGeneration)||!pos(s.attempt)||!hex(s.mediaSha256)||!pos(s.mediaBytes)||s.mediaBytes>VK_VIDEO_MAX_BYTES||!hex(s.contentFingerprint))return null;
  return Object.freeze(s) as VkVideoScope;
}
function snapshotAuthority(raw:unknown):VkProductOriginAuthority|null {
  const a=ownData(raw,authorityKeys),scope=snapshotScope(a?.scope);
  if(!a||!scope||!app(a.appClientId)||![a.videoTitleSha256,a.captionSha256,a.credentialGenerationSha256,a.mediaReceiptSha256,a.authorizationEvidenceSha256,a.videoVisibilityEvidenceSha256,a.wallContractEvidenceSha256].every(hex))return null;
  return Object.freeze({...a,scope}) as VkProductOriginAuthority;
}
function snapshotContract(raw:unknown):ApprovedVkVideoWallContract|null {
  const c=ownData(raw,contractKeys);
  if(!c||!hex(c.contractEvidenceSha256)||!app(c.appClientId)||!hex(c.providerDataHandlingEditionSha256)||c.approvedMode!=='VISIBLE_VIDEO_AND_WALL'||c.delegation!=='AUTHENTICATED_VIDEO_SAVE_UPLOAD_URL'||c.apiVersion!=='5.199')return null;
  return Object.freeze(c) as ApprovedVkVideoWallContract;
}
function hostnameShape(x:unknown):x is string {
  // Shape only: transport owns strict destination validation, DNS/public
  // address selection, actual socket TLS/peer and zero redirect enforcement.
  return typeof x==='string'&&x.length<=253&&x.includes('.')&&!/^\d+(?:\.\d+)+$/.test(x)&&!/(?:^|\.)(?:localhost|local|internal|onion|invalid|test)$/.test(x)&&x.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s));
}
/** Pure matching only. It never grants authority or returns a positive review.
 * Transport alone owns the single-use provider response ticket. A string
 * claiming authenticated provenance outside that private path is not a ticket. */
export function inspectVkProductOriginReview(authority:unknown,approved:unknown,review:unknown):Binding|null {
  try{
    const a=snapshotAuthority(authority),c=snapshotContract(approved),r=ownData(review,['hostname','provider','decisionBinding']),b=ownData(r?.decisionBinding,bindingKeys);
    if(!a||!c||a.appClientId!==c.appClientId||a.wallContractEvidenceSha256!==c.contractEvidenceSha256||!r||r.provider!=='AUTHENTICATED_VIDEO_SAVE'||!hostnameShape(r.hostname)||!b)return null;
    const operationId=sha(JSON.stringify(a.scope));
    if(b.operationId!==operationId||b.scopeSha256!==operationId||b.ownerId!==-a.scope.groupId||!pos(b.videoId)||!uuid(b.allocationLeaseId)||!uuid(b.uploadLeaseId)||b.allocationLeaseId===b.uploadLeaseId||!uuid(b.reviewId)||b.reviewId===b.allocationLeaseId||b.reviewId===b.uploadLeaseId||b.hostSha256!==sha(r.hostname)||b.mediaSha256!==a.scope.mediaSha256||b.mediaBytes!==a.scope.mediaBytes||b.mediaReceiptSha256!==a.mediaReceiptSha256||b.authorizationEvidenceSha256!==a.authorizationEvidenceSha256||b.videoTitleSha256!==a.videoTitleSha256||b.autoPublish!==1||b.videoVisibilityEvidenceSha256!==a.videoVisibilityEvidenceSha256||b.credentialGenerationSha256!==a.credentialGenerationSha256)return null;
    return Object.freeze(b) as Binding;
  }catch{return null;}
}
/** Only invoked by trusted native server approval derived from the exact
 * persisted user action and locked authorization graph. No supplied contract
 * parameter/flag can widen the absent current approved release. The product
 * transport still performs the final current authoritative graph/credential
 * check and pinned TLS connection before any media write. */
export function createVkProductOriginReviewer(authority:VkProductOriginAuthority):Reviewer|null {
  const c=snapshotContract(readApprovedVkVideoWallContract());if(!c)return null;
  const a=snapshotAuthority(authority);if(!a||a.appClientId!==c.appClientId||a.wallContractEvidenceSha256!==c.contractEvidenceSha256)return null;
  let consumed=false;
  return review=>{
    if(consumed)return null;consumed=true;
    const current=snapshotContract(readApprovedVkVideoWallContract());
    if(!current||!contractKeys.every(k=>current[k]===c[k]))return null;
    const binding=inspectVkProductOriginReview(a,c,review);if(!binding)return null;
    // Normalized private hostname digest only; no URL/token/key/raw bytes.
    const evidenceSha256=sha(JSON.stringify({kind:'VK_CUSTOMER_MEDIA_DELEGATION_V1',contract:c,authority:a,binding}));
    return Object.freeze({...binding,kind:'APPROVE_AUTHENTICATED_VK_UPLOAD',providerDataHandlingVerified:true,evidenceSha256});
  };
}

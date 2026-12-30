// Build the receipt only in the original authenticated Post transaction, from
// the persisted exact graph before the fresh publication row is inserted.
import { and,eq,sql } from 'drizzle-orm';
import { mediaAssets,postMedia,posts,postTargets,publications,socialAccounts,users } from '../../../db/schema.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { combinedVkConsentChanged,currentCombinedVkContract,type VkCombinedActionApproval } from './action-admission.ts';
import { createVkVideoConsentKey,vkVideoConsentSha256 } from './action-consent.ts';
import { deriveVkVideoTitle } from './wire-format.ts';
import { isVkProductWallCaption } from './product-transport.ts';
import { readCombinedVkAccountGrant } from './action-account.ts';

export async function freshVkCombinedPublicationKey(tx:AuthTransaction,approval:VkCombinedActionApproval,postId:string,targetId:string,publicationId:string,
  binding:Readonly<{socialBindingRevision?:number|null;socialBindingDestinationId?:string|null}>):Promise<string>{
  const contract=currentCombinedVkContract();if(!contract||contract.contractEvidenceSha256!==approval.contractEvidenceSha256)return combinedVkConsentChanged();
  const [post]=await tx.select().from(posts).where(and(eq(posts.id,postId),eq(posts.userId,approval.userId)));
  const [target]=await tx.select({row:postTargets,scheduledEpoch:sql<string|null>`extract(epoch from ${postTargets.scheduledAt})::text`})
    .from(postTargets).where(and(eq(postTargets.id,targetId),eq(postTargets.postId,postId),eq(postTargets.socialAccountId,approval.accountId))).for('update');
  const [account]=await tx.select().from(socialAccounts).where(and(eq(socialAccounts.id,approval.accountId),eq(socialAccounts.userId,approval.userId),eq(socialAccounts.provider,'VK'))).for('update');
  if(!post||post.status!=='READY'||!target?.row.active||target.row.approvalCancelledAt!==null||target.scheduledEpoch!==approval.scheduledEpoch||!account||!account.enabled||account.connectionStatus!=='CONNECTED'||
     account.providerAccountId!==approval.destination||binding.socialBindingDestinationId!==approval.destination||binding.socialBindingRevision!==account.bindingRevision)return combinedVkConsentChanged();
  const [user]=await tx.select().from(users).where(eq(users.id,approval.userId));
  if(!user||!await readCombinedVkAccountGrant(tx,user,account))return combinedVkConsentChanged();
  // No old ordinary/virgin/foreign/CANCELLED publication may be adopted. A
  // fresh original target lifetime has exactly zero history before this insert.
  const [history]=await tx.select({id:publications.id}).from(publications).where(eq(publications.postTargetId,targetId)).limit(1);
  if(history)return combinedVkConsentChanged();
  const attachments=await tx.select().from(postMedia).where(eq(postMedia.postId,postId)).for('update');
  if(attachments.length!==1||attachments[0].position!==0||attachments[0].mediaId!==approval.mediaId)return combinedVkConsentChanged();
  const [media]=await tx.select().from(mediaAssets).where(and(eq(mediaAssets.id,approval.mediaId),eq(mediaAssets.userId,approval.userId))).for('update');
  const caption=target.row.textOverride??post.baseText,title=deriveVkVideoTitle(post.title,caption),groupId=-Number(approval.destination);
  if(!media||media.mimeType!=='video/mp4'||!isVkProductWallCaption(caption)||String(-groupId)!==approval.destination||
     vkVideoConsentSha256(title)!==approval.videoTitleSha256||vkVideoConsentSha256(caption)!==approval.captionSha256)return combinedVkConsentChanged();
  const key=createVkVideoConsentKey({publicationId,userId:approval.userId,postId,targetId,accountId:approval.accountId,groupId,bindingRevision:account.bindingRevision,
    connectionGeneration:account.connectionGeneration,attempt:1,mediaId:media.id,mediaSha256:media.checksum,mediaBytes:media.byteSize,
    videoTitleSha256:approval.videoTitleSha256,captionSha256:approval.captionSha256,scheduledEpoch:approval.scheduledEpoch},approval.contractEvidenceSha256);
  return key??combinedVkConsentChanged();
}

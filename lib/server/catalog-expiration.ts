import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, lte } from 'drizzle-orm';
import { getDb } from '../../db/index.ts';
import { libraryCreationAttempts, libraryItemMedia, libraryItems, mediaAssets, mediaUploadIntents, postMedia, posts, sharedLibraryItems, users } from '../../db/schema.ts';
import { catalogShareActive, catalogSourceMayRetire } from '../contracts/shared-library.ts';
import { auditCatalogExpiration } from './auth/admin-audit.ts';

export type CatalogExpiryResult={expired:number;deleted:number;mediaPending:number};
// One bounded pass. Selecting candidates is not authorization: each candidate
// is re-read under the same owner -> creation-attempt -> source lock order used
// by deletion. A renewal or concurrent worker may invalidate the candidate.
export async function processExpiredCatalog(now=new Date()):Promise<CatalogExpiryResult>{
  const db=getDb(),result:CatalogExpiryResult={expired:0,deleted:0,mediaPending:0};
  const due=await db.select({id:sharedLibraryItems.id,sourceId:sharedLibraryItems.sourceId,userId:libraryItems.userId})
    .from(sharedLibraryItems).innerJoin(libraryItems,eq(libraryItems.id,sharedLibraryItems.sourceId))
    .where(lte(sharedLibraryItems.expiresAt,now)).orderBy(asc(sharedLibraryItems.expiresAt),asc(sharedLibraryItems.id)).limit(20);
  let failed=false;
  for(const candidate of due){
    try{
      const changed=await db.transaction(async tx=>{
        const [owner]=await tx.select({id:users.id,role:users.role}).from(users).where(eq(users.id,candidate.userId)).for('update');
        if(!owner)return null;
        await tx.select({key:libraryCreationAttempts.creationKey}).from(libraryCreationAttempts).where(and(eq(libraryCreationAttempts.userId,owner.id),eq(libraryCreationAttempts.itemId,candidate.sourceId))).for('update');
        const [source]=await tx.select().from(libraryItems).where(and(eq(libraryItems.id,candidate.sourceId),eq(libraryItems.userId,owner.id))).for('update');
        if(!source)return null;
        const [share]=await tx.select().from(sharedLibraryItems).where(and(eq(sharedLibraryItems.id,candidate.id),eq(sharedLibraryItems.sourceId,source.id)));
        if(!share||catalogShareActive(share.expiresAt,now))return null;
        const [reference]=await tx.select({id:posts.id}).from(posts).where(eq(posts.sourceLibraryItemId,source.id)).limit(1);
        const retire=catalogSourceMayRetire({expiresAt:share.expiresAt,ownerRole:owner.role,sourceStatus:source.status,hasPostReference:!!reference},now);
        // An expired membership is independent of private source or user copies.
        if(!retire){
          await tx.delete(sharedLibraryItems).where(eq(sharedLibraryItems.id,share.id));
          await auditCatalogExpiration(tx,source.id);
          return {expired:1,deleted:0,mediaPending:0};
        }
        const links=await tx.select({mediaId:libraryItemMedia.mediaId}).from(libraryItemMedia).where(eq(libraryItemMedia.libraryItemId,source.id));
        const ids=[...new Set(links.map(l=>l.mediaId))].sort();
        // Asset locks serialize concurrent attachment and exact ownership;
        // foreign assets can never be deleted by catalog retirement.
        const assets=ids.length?await tx.select().from(mediaAssets).where(and(eq(mediaAssets.userId,owner.id),inArray(mediaAssets.id,ids))).orderBy(asc(mediaAssets.id)).for('update'):[];
        await tx.update(libraryCreationAttempts).set({state:'DELETED',updatedAt:now}).where(and(eq(libraryCreationAttempts.userId,owner.id),eq(libraryCreationAttempts.itemId,source.id),eq(libraryCreationAttempts.state,'CREATED')));
        await tx.delete(libraryItems).where(and(eq(libraryItems.id,source.id),eq(libraryItems.userId,owner.id)));
        let pending=0;
        for(const asset of assets){
          const [post]=await tx.select({id:postMedia.mediaId}).from(postMedia).where(eq(postMedia.mediaId,asset.id)).limit(1);
          const [library]=await tx.select({id:libraryItemMedia.mediaId}).from(libraryItemMedia).where(eq(libraryItemMedia.mediaId,asset.id)).limit(1);
          if(post||library)continue;
          // This commits alongside metadata deletion. Existing media cleanup
          // safely retries storage deletion after commit, even after a crash.
          await tx.insert(mediaUploadIntents).values({id:randomUUID(),userId:owner.id,storageKey:asset.storageKey,cleanupReady:true});
          await tx.delete(mediaAssets).where(and(eq(mediaAssets.id,asset.id),eq(mediaAssets.userId,owner.id)));
          pending++;
        }
        await auditCatalogExpiration(tx,source.id);
        return {expired:1,deleted:1,mediaPending:pending};
      });
      if(changed){result.expired+=changed.expired;result.deleted+=changed.deleted;result.mediaPending+=changed.mediaPending;}
    }catch{failed=true;}
  }
  if(failed)throw Error('CATALOG_EXPIRATION_PENDING');
  return result;
}

import { and, asc, eq, ne, sql } from 'drizzle-orm';
import type { getDb } from '../../../db/index.ts';
import { posts, publications, users, vkVideoPublicationStages } from '../../../db/schema.ts';
import type { AuthTransaction } from '../auth/admin.ts';

type PublicationDb = ReturnType<typeof getDb> | AuthTransaction;
type Identity = Pick<typeof publications.$inferSelect, 'id' | 'userId' | 'postId' | 'postTargetId' | 'provider'>;

// Presence is a hold regardless of stage phase or its copied scope. Follow the
// restrictive FK to authoritative publication history, never a stage's copied
// user/target fields. No interpretation of success, permission, or retry.
export async function legacyStagePresent(db: PublicationDb, userId: string, postId: string, targetId?: string): Promise<boolean> {
  const [held] = await db.select({ id: publications.id }).from(publications)
    .innerJoin(vkVideoPublicationStages, eq(vkVideoPublicationStages.publicationId, publications.id))
    .where(and(eq(publications.userId, userId), eq(publications.postId, postId),
      targetId === undefined ? undefined : eq(publications.postTargetId, targetId))).limit(1);
  return Boolean(held);
}

// Detached original media only. Caller already holds the authoritative owner
// and exact owned media row locks; stage admission takes that same owner lock
// before its graph. This is a read, not another graph lock or dispatch permit.
// Do not use copied stage.userId as ownership. PUBLISHED and a no-effect
// CANCELLED are excluded only from this additional unresolved-media hold;
// no permission to delete stage evidence or policy for terminal retention.
export async function unresolvedStageRetainsMedia(tx: AuthTransaction, userId: string, mediaId: string): Promise<boolean> {
  const [held] = await tx.select({ id: publications.id }).from(publications)
    .innerJoin(vkVideoPublicationStages, eq(vkVideoPublicationStages.publicationId, publications.id))
    .where(and(eq(publications.userId, userId), eq(vkVideoPublicationStages.mediaId, mediaId),
      ne(vkVideoPublicationStages.phase, 'PUBLISHED'), ne(vkVideoPublicationStages.phase, 'CANCELLED'))).limit(1);
  return Boolean(held);
}

// VK preclaim/observer callers serialize with the A3 graph lock. This does
// NOT grant a dispatch permit: every future stage writer must also exclude
// a winning legacy claim and competing history (A4b, not implemented).
export async function lockLegacyVkStageFree(tx: AuthTransaction, expected: Identity): Promise<boolean> {
  const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, expected.userId)).for('update');
  if (!owner) return false;
  // Match the exact publication's actual Post ID even in a malformed legacy
  // cross-workspace graph; scope diagnosis still happens in the existing code.
  const [post] = await tx.select({ id: posts.id }).from(posts).where(eq(posts.id, expected.postId)).for('update');
  if (!post) return false;
  const history = await tx.select({ id: publications.id, targetId: publications.postTargetId, provider: publications.provider })
    .from(publications).where(and(eq(publications.userId, expected.userId), eq(publications.postId, expected.postId)))
    .orderBy(asc(publications.id)).for('update');
  const current = history.find(row => row.id === expected.id);
  if (!current || current.targetId !== expected.postTargetId || current.provider !== expected.provider) return false;
  // Separate statement AFTER all locks: no stale NOT EXISTS-only write.
  return !await legacyStagePresent(tx, expected.userId, expected.postId, expected.postTargetId);
}

// Advisory selection only: do not mirror/scan known held targets. Any stale
// selection still has to pass the authoritative locked preclaim guard.
export function legacyTargetWithoutVideoStage() {
  return sql<boolean>`not exists (
    select 1 from ${vkVideoPublicationStages}
    inner join ${publications} as "vk_stage_history"
      on "vk_stage_history"."id" = ${vkVideoPublicationStages.publicationId}
    where "vk_stage_history"."user_id" = ${publications.userId}
      and "vk_stage_history"."post_id" = ${publications.postId}
      and "vk_stage_history"."post_target_id" = ${publications.postTargetId}
  )`;
}

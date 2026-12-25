import { createHash } from 'node:crypto';
import type { posts, postTargets, publications, socialAccounts } from '../../db/schema.ts';
import { postEditBlockedReason } from './post-editability.ts';

type Post = typeof posts.$inferSelect;
type Target = typeof postTargets.$inferSelect;
type Account = typeof socialAccounts.$inferSelect;
type Publication = typeof publications.$inferSelect;

// Only a real existing open, unconfirmed publication can be moved by an
// ADMIN. A scheduled target without an open publication is not permission to
// create one. Scope/receipt/terminal checks fail closed even on old bad rows.
export function adminRescheduleSnapshot(post: Post, target: Target, account: Account, history: readonly Publication[]) {
  if (post.status !== 'READY' || !target.active || !target.scheduledAt ||
      target.postId !== post.id || target.socialAccountId !== account.id || account.userId !== post.userId ||
      !account.enabled || account.connectionStatus !== 'CONNECTED' || !account.providerAccountId ||
      postEditBlockedReason(history) || history.some(row => row.status === 'BILLING_HOLD')) return null;
  const related = history.filter(row => row.postTargetId === target.id);
  if (related.some(row => row.postId !== post.id || row.userId !== post.userId || row.provider !== account.provider ||
      row.providerRemoteId !== null || row.providerUrl !== null || row.publishedAt !== null ||
      row.analyticsDestinationId !== null || row.providerErrorCode === 'AMBIGUOUS_DELIVERY')) return null;
  const open = related.filter(row => row.status === 'SCHEDULED' || row.status === 'QUEUED');
  if (open.length !== 1) return null;
  const publication = open[0];
  // QUEUED may represent a retry, not fresh scheduled work. An ADMIN
  // cannot shorten Retry-After or erase evidence of a delivery attempt.
  if (publication.attemptCount !== 0 || publication.lastAttemptAt !== null || publication.nextRetryAt !== null ||
      publication.normalizedErrorType !== null || publication.providerErrorCode !== null || publication.providerErrorMessage !== null) return null;
  if (publication.scheduledAt?.getTime() !== target.scheduledAt.getTime() ||
      publication.socialBindingRevision !== account.bindingRevision ||
      publication.socialBindingDestinationId !== account.providerAccountId ||
      related.some(row => row.createdAt > publication.createdAt ||
        (row.createdAt.getTime() === publication.createdAt.getTime() && row.id > publication.id))) return null;

  // Opaque optimistic revision, not authorization. Do not expose private
  // account/target/publication identifiers, content or provider diagnostics.
  // Compare again under owner/Post/history locks before changing either row.
  const revision = createHash('sha256').update(JSON.stringify([
    'admin-reschedule-v1', post.userId, post.id, post.updatedAt.toISOString(),
    target.id, target.updatedAt.toISOString(), target.scheduledAt.toISOString(),
    account.id, account.bindingRevision, account.connectionGeneration,
    publication.id, publication.updatedAt.toISOString(), publication.status,
    publication.scheduledAt.toISOString(), publication.nextRetryAt?.toISOString() ?? null,
    publication.attemptCount, publication.lastAttemptAt?.toISOString() ?? null,
  ])).digest('hex');
  return { revision, publication };
}

import type { PostDto } from '../contracts/planner.ts';

// ADMIN schedule permission does not grant access to the user's private drafts,
// account IDs, media IDs, overrides or provider diagnostics.
export function managedPostView(post: PostDto) {
  const targets = post.targets.filter(target => target.publication?.status === 'PUBLISHED' ||
    (post.status === 'READY' && target.scheduledAt !== null));
  if (!targets.length) return null;
  // The text is shared across networks. A single published target cannot unlock a pending one.
  const published = post.targets.every(target => target.publication?.status === 'PUBLISHED');
  return {
    id: post.id, status: post.status,
    ...(published ? { title: post.title, baseText: post.baseText } : {}),
    editBlockedReason: post.editBlockedReason,
    targets: targets.map(target => ({
      provider: target.provider, scheduledAt: target.scheduledAt,
      publication: target.publication ? { status: target.publication.status, ...(target.publication.status === 'PUBLISHED' ? { remoteUrl: target.publication.remoteUrl } : {}) } : null,
    })),
  };
}

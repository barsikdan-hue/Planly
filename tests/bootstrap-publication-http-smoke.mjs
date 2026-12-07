import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { publications, users } from '../db/schema.ts';
import { createPost } from '../lib/server/posts.ts';
import { closePublicationQueue, getPublicationQueue } from '../lib/server/scheduler/queue.ts';
import { closeRedisConnection } from '../lib/server/scheduler/redis.ts';
import { startLibraryBatchRuntime } from './helpers/library-batch-http.mjs';

const fixture = await startLibraryBatchRuntime();
try {
  const ownerEmail = process.env.OWNER_EMAIL;
  assert.ok(ownerEmail?.endsWith('@example.test'));
  await fixture.db.update(users).set({ email: ownerEmail }).where(eq(users.id, fixture.ids[0]));
  const post = await createPost(fixture.ids[0], {
    baseText: 'Due publication fixture',
    status: 'READY',
    mediaIds: [],
    targets: [{ provider: 'telegram', textOverride: null, scheduledAt: new Date(Date.now() - 60000).toISOString() }],
  }, { mirrorQueue: async () => {} });
  const read = async () => (await fixture.db.select().from(publications).where(eq(publications.postId, post.id)))[0];
  const before = await read();
  assert.equal(before.status, 'SCHEDULED');
  assert.equal(await getPublicationQueue().getJob(before.id), undefined);
  for (let i = 0; i < 2; i++) {
    const response = await fixture.api('/api/bootstrap', fixture.admin);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.profile.email, ownerEmail);
    assert.ok(body.posts.some(item => item.id === post.id));
  }
  assert.deepEqual(await read(), before);
  assert.equal(await getPublicationQueue().getJob(before.id), undefined);
  console.log('PASS compiled owner bootstrap: due publication unchanged across two HTTP reads; no queue job');
} finally {
  try {
    await fixture.cleanup();
  } finally {
    await closePublicationQueue();
    await closeRedisConnection();
  }
}

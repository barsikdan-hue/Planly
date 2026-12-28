import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { inArray } from 'drizzle-orm';
import { getDb, closeDb } from '../db/index.ts';
import { users, posts, postTargets, publications, socialAccounts } from '../db/schema.ts';
import { createOwnerSession, SESSION_COOKIE_NAME } from '../lib/server/auth/session.ts';
import { GET } from '../app/api/admin/users/[id]/posts/route.ts';

test('native admin GET keeps fully published private-channel content and remote links outside the schedule DTO', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const db = getDb(), adminId = randomUUID(), agentId = randomUUID(), accountId = randomUUID(), postId = randomUUID(), targetId = randomUUID();
  const marker = randomUUID();
  const scheduledAt = new Date('2030-01-02T07:00:00Z');
  try {
    await db.insert(users).values([
      { id: adminId, email: `${adminId}@example.test`, displayName: 'Fixture admin', role: 'ADMIN', accessState: 'ACTIVE', authInitialized: true },
      { id: agentId, email: `${agentId}@example.test`, displayName: 'Fixture agent', role: 'USER', accessState: 'ACTIVE', authInitialized: true },
    ]);
    const token = await createOwnerSession(adminId);
    await db.insert(socialAccounts).values({ id: accountId, userId: agentId, provider: 'TELEGRAM', displayName: 'Fixture channel', providerAccountId: 'private-channel-' + marker });
    await db.insert(posts).values({ id: postId, userId: agentId, title: 'private-title-' + marker, baseText: 'private-content-' + marker, status: 'ARCHIVED' });
    await db.insert(postTargets).values({ id: targetId, postId, socialAccountId: accountId, active: true, scheduledAt, textOverride: 'private-override-' + marker });
    await db.insert(publications).values({ id: randomUUID(), userId: agentId, postId, postTargetId: targetId, provider: 'TELEGRAM', status: 'PUBLISHED', scheduledAt, publishedAt: scheduledAt, providerRemoteId: 'remote-' + marker, providerUrl: `https://t.me/c/123/${marker}`, idempotencyKey: randomUUID() });
    const response = await GET(new Request(`https://fixture.test/api/admin/users/${agentId}/posts`, { headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` } }), { params: Promise.resolve({ id: agentId }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.posts.length, 1);
    assert.equal(body.posts[0].id, postId);
    assert.equal(body.posts[0].status, 'ARCHIVED');
    const [target] = body.posts[0].targets;
    assert.equal(target.provider, 'telegram');
    assert.equal(target.scheduledAt, scheduledAt.toISOString());
    assert.deepEqual(target.publication, { status: 'PUBLISHED' });
    // Fields intentionally not allowed, and a private marker must never be serialized.
    for (const key of ['title','baseText','mediaIds','remoteUrl','remoteId','textOverride','socialAccountId']) assert.equal(Object.hasOwn(body.posts[0], key) || Object.hasOwn(target, key) || Object.hasOwn(target.publication, key), false, key);
    assert.equal(JSON.stringify(body).includes(marker), false);
  } finally {
    try { await db.delete(users).where(inArray(users.id, [adminId, agentId])); }
    finally { await closeDb(); }
  }
});

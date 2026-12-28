import './helpers/require-disposable-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import { getDb, getPool, closeDb } from '../db/index.ts';
import { libraryItems, libraryItemMedia, mediaAssets, postMedia, posts, postTargets, publications, socialAccounts, users } from '../db/schema.ts';
import { listPlannerPosts } from '../lib/server/posts.ts';
import { listLibraryItems } from '../lib/server/library-items.ts';
import { fromDbProvider, type PostDto } from '../lib/contracts/planner.ts';
import type { LibraryItemDto } from '../lib/contracts/library.ts';
import { postEditBlockedReason } from '../lib/server/post-editability.ts';
import { cancellationPreview } from '../lib/server/publication-approval-history.ts';

// Native parity oracle: the per-parent SELECTs and DTO projector copied from
// c613d897 (before B11a), renamed locally. No production export, source-loader
// or runtime git dependency. Safety classifiers are unchanged production code.
const providerOrder = { telegram: 0, max: 1, vk: 2 } as const;

async function legacyReadOwnedPost(userId: string, postId: string, db: ReturnType<typeof getDb> = getDb()): Promise<PostDto> {
  const [post] = await db.select().from(posts)
    .where(and(eq(posts.id, postId), eq(posts.userId, userId)))
    .limit(1);
  if (!post) throw new Error('Post not found');

  const targetRows = await db.select({ target: postTargets, account: socialAccounts })
    .from(postTargets)
    .innerJoin(socialAccounts, eq(postTargets.socialAccountId, socialAccounts.id))
    .where(and(
      eq(postTargets.postId, postId),
      eq(postTargets.active, true),
      eq(socialAccounts.userId, userId),
    ));

  const mediaRows = await db.select({ mediaId: postMedia.mediaId, position: postMedia.position })
    .from(postMedia)
    .innerJoin(mediaAssets, eq(postMedia.mediaId, mediaAssets.id))
    .where(and(eq(postMedia.postId, postId), eq(mediaAssets.userId, userId)))
    .orderBy(asc(postMedia.position));

  const publicationRows = await db.select().from(publications)
    .where(or(eq(publications.postId, postId), inArray(publications.postTargetId, targetRows.map(row=>row.target.id))))
    .orderBy(desc(publications.createdAt), desc(publications.id));
  const latestByTarget = new Map<string, typeof publications.$inferSelect>();
  for (const row of publicationRows) {
    // Keep inconsistent rows in the safety classifier, but never project their private diagnostics.
    if(row.userId===userId && row.postId===postId && targetRows.some(({target,account})=>target.id===row.postTargetId && account.provider===row.provider) && !latestByTarget.has(row.postTargetId))latestByTarget.set(row.postTargetId,row);
  }

  const targets = targetRows.map(({ target, account }) => ({
    id: target.id,
    socialAccountId: account.id,
    publication: (() => {
      const row = latestByTarget.get(target.id);
      return row ? {status: row.status, remoteId: row.providerRemoteId, remoteUrl: row.providerUrl,
        error: row.providerErrorCode === 'VK_BINDING_CHANGED'
          ? 'Отправка в VK остановлена: сообщество изменилось или не было сохранено при планировании. Проверь подключение VK, создай копию в черновиках и выбери только VK для повторной отправки.'
          : row.providerErrorMessage} : null;
    })(),
    provider: fromDbProvider(account.provider),
    textOverride: target.textOverride,
    scheduledAt: target.scheduledAt?.toISOString() ?? null,
    approvalCancelledAt: target.approvalCancelledAt?.toISOString() ?? null,
    cancelApproval: cancellationPreview(post,target,account,publicationRows),
  })).sort((a, b) => providerOrder[a.provider] - providerOrder[b.provider]);

  return {
    id: post.id,
    editBlockedReason: postEditBlockedReason(publicationRows),
    title: post.title,
    baseText: post.baseText,
    status: post.status,
    targets,
    mediaIds: mediaRows.map(row => row.mediaId),
    createdAt: post.createdAt.toISOString(),
    updatedAt: post.updatedAt.toISOString(),
  };
}

async function legacyListPlannerPosts(userId: string): Promise<PostDto[]> {
  const db = getDb();
  const rows = await db.select({ id: posts.id }).from(posts)
    .where(eq(posts.userId, userId))
    .orderBy(asc(posts.createdAt));
  return drainLegacy(rows.map(row => legacyReadOwnedPost(userId, row.id)));
}

async function legacyReadOwnedLibraryItem(userId: string, id: string, db: ReturnType<typeof getDb> = getDb()): Promise<LibraryItemDto> {
  const [item] = await db.select().from(libraryItems)
    .where(and(eq(libraryItems.id, id), eq(libraryItems.userId, userId))).limit(1);
  if (!item) throw new Error('Library item not found');
  const media = await db.select({ mediaId: libraryItemMedia.mediaId }).from(libraryItemMedia)
    .innerJoin(mediaAssets, eq(libraryItemMedia.mediaId, mediaAssets.id))
    .where(and(eq(libraryItemMedia.libraryItemId, id), eq(mediaAssets.userId, userId)))
    .orderBy(asc(libraryItemMedia.position));
  const [sourcePost] = await db.select({ id: posts.id }).from(posts)
    .where(and(eq(posts.sourceLibraryItemId, id), eq(posts.userId, userId))).limit(1);
  return {
    id: item.id,
    title: item.title,
    text: item.bodyText,
    status: item.status,
    mediaIds: media.map(row => row.mediaId),
    sourcePostId: sourcePost?.id ?? null,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}

async function legacyListLibraryItems(userId: string): Promise<LibraryItemDto[]> {
  const rows = await getDb().select({ id: libraryItems.id }).from(libraryItems)
    .where(eq(libraryItems.userId, userId))
    .orderBy(desc(libraryItems.updatedAt), desc(libraryItems.id));
  return drainLegacy(rows.map(row => legacyReadOwnedLibraryItem(userId, row.id)));
}



// Await every outstanding reference read even on rejection, so fixture cleanup
// never races still-running legacy Promise.all reads.
async function drainLegacy<T>(promises: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(promises);
  const failed = results.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return results.map(result => (result as PromiseFulfilledResult<T>).value);
}

type ReadStatement = { text: string; values: unknown[] };

// Instrument precisely the local Pool driver calls used by both list readers.
// The authoritative B10 admission above precedes getPool/getDb; this is only
// called in the explicitly disposable fixture. Never emit parameters/IDs.
async function measureReads<T>(work: () => Promise<T>) {
  const pool = getPool();
  const original = pool.query;
  let count = 0;
  const plans: Record<string, ReadStatement> = {};
  pool.query = ((...args: unknown[]) => {
    const query = args[0] as string | { text?: string; values?: unknown[] };
    const text = typeof query === 'string' ? query : query.text;
    if (!text || !/^\s*select\b/i.test(text)) throw new Error('Batch reader fixture accepts SELECT only');
    count++;
    const values = Array.isArray(args[1]) ? args[1] : typeof query === 'object' ? query.values ?? [] : [];
    if (/left join lateral/i.test(text)) plans.library ??= { text, values };
    if (/from "publications" where/i.test(text)) plans.history ??= { text, values };
    return Reflect.apply(original, pool, args);
  }) as typeof pool.query;
  try {
    const items = await work();
    return { items, count, plans };
  } finally { pool.query = original; }
}

// No ANALYZE, real timing or user content. On a future admitted native run
// report only estimated plan-node types. Fixture plans are NOT representative
// production latency or index proof.
async function explainFixture(statement: ReadStatement): Promise<string[]> {
  const result = await getPool().query<{ 'QUERY PLAN': unknown }>('EXPLAIN (FORMAT JSON) ' + statement.text, statement.values);
  assert.equal(result.rows.length, 1);
  const parsed = result.rows[0]['QUERY PLAN'];
  assert.ok(Array.isArray(parsed) && parsed.length === 1);
  const nodes: string[] = [];
  function walk(value: unknown) {
    assert.ok(value && typeof value === 'object');
    const row = value as { 'Node Type'?: unknown; Plans?: unknown[] };
    assert.equal(typeof row['Node Type'], 'string');
    nodes.push(row['Node Type'] as string);
    for (const child of row.Plans ?? []) walk(child);
  }
  walk(parsed[0].Plan);
  return nodes;
}

test('disposable PostgreSQL: B11a batched DTOs equal native legacy reads across owners, chunk boundaries and malformed history', async t => {
  const db = getDb();
  const prefix = 'b11a-' + randomUUID();
  const ownerA = prefix + '-a', ownerB = prefix + '-b', emptyOwner = prefix + '-empty';
  const ownerIds = [ownerA, ownerB, emptyOwner];
  const p = (owner: string, index: number) => owner + '-p-' + String(index).padStart(3, '0');
  const l = (owner: string, index: number) => owner + '-l-' + String(index).padStart(3, '0');
  const mt = (owner: string, index: number) => owner + '-m-' + index;
  const a = (owner: string, provider: string) => owner + '-account-' + provider;
  const target = (owner: string, index: number, provider = 'TELEGRAM') => p(owner, index) + '-target-' + provider;
  const date = (index = 0) => new Date(Date.UTC(2037, 0, 1, 0, 0, index));
  const sentinel = 'B11A-FOREIGN-DIAGNOSTIC-' + prefix;
  const mediaDigest = createHash('sha256').update('synthetic-only').digest('hex');
  const accountRows: (typeof socialAccounts.$inferInsert)[] = [ownerA, ownerB].flatMap(owner =>
    (['TELEGRAM', 'MAX', 'VK'] as const).map(provider => ({
      id: a(owner, provider), userId: owner, provider, displayName: 'Synthetic ' + provider, bindingRevision: 7,
    })));
  const libraryRows: (typeof libraryItems.$inferInsert)[] = [];
  const postRows: (typeof posts.$inferInsert)[] = [];
  const targetRows: (typeof postTargets.$inferInsert)[] = [];
  const assetRows: (typeof mediaAssets.$inferInsert)[] = [];
  const postLinks: (typeof postMedia.$inferInsert)[] = [];
  const libraryLinks: (typeof libraryItemMedia.$inferInsert)[] = [];
  const history: (typeof publications.$inferInsert)[] = [];

  for (const [owner, size] of [[ownerA, 65], [ownerB, 3]] as const) {
    for (let i = 0; i < 3; i++) assetRows.push({
      id: mt(owner, i), userId: owner, storageKey: prefix + '/' + owner + '/' + i,
      originalName: 'synthetic-' + i + '.png', mimeType: 'image/png', byteSize: 14, checksum: mediaDigest,
      createdAt: date(), updatedAt: date(),
    });
    for (let i = 0; i < size; i++) {
      libraryRows.push({ id: l(owner, i), userId: owner, title: i === 4 ? null : 'Synthetic library ' + i,
        bodyText: 'library ' + owner + ' ' + i, status: i === 0 ? 'USED' : 'READY',
        createdAt: date(i), updatedAt: date(i) });
      postRows.push({ id: p(owner, i), userId: owner, title: i === 4 ? null : 'Synthetic post ' + i,
        baseText: 'post ' + owner + ' ' + i, status: 'READY', createdAt: date(i), updatedAt: date(i),
        // A-l0 intentionally has two valid own posts (historically unordered LIMIT 1).
        // A-l1 has only a foreign link, which must not become a pointer.
        sourceLibraryItemId: owner === ownerA && i === 1 ? l(ownerA, 0)
          : owner === ownerB && i === 0 ? l(ownerA, 1) : l(owner, i),
      });
      targetRows.push({ id: target(owner, i), postId: p(owner, i), socialAccountId: a(owner, 'TELEGRAM'),
        active: !(owner === ownerA && i === 4), textOverride: i === 5 ? 'Synthetic override' : null,
        scheduledAt: i === 0 ? null : date(i + 100), updatedAt: date(i) });
      postLinks.push({ postId: p(owner, i), mediaId: mt(owner, 0), position: 0 });
      libraryLinks.push({ libraryItemId: l(owner, i), mediaId: mt(owner, 0), position: 0 });
    }
  }
  // Foreign asset references occupy position 1 but must not be in A's DTOs.
  postLinks.push({ postId: p(ownerA, 0), mediaId: mt(ownerB, 0), position: 1 },
    { postId: p(ownerA, 0), mediaId: mt(ownerA, 1), position: 2 });
  libraryLinks.push({ libraryItemId: l(ownerA, 0), mediaId: mt(ownerB, 0), position: 1 },
    { libraryItemId: l(ownerA, 0), mediaId: mt(ownerA, 2), position: 2 });
  // A malformed foreign account and native provider ordering.
  targetRows.push({ id: prefix + '-foreign-account-target', postId: p(ownerA, 3), socialAccountId: a(ownerB, 'MAX'), active: true },
    { id: target(ownerA, 5, 'VK'), postId: p(ownerA, 5), socialAccountId: a(ownerA, 'VK'), active: true },
    { id: target(ownerA, 5, 'MAX'), postId: p(ownerA, 5), socialAccountId: a(ownerA, 'MAX'), active: true });

  const pub = (name: string, postId: string, postTargetId: string, fields: Partial<typeof publications.$inferInsert> = {}) => {
    const id = prefix + '-history-' + name;
    history.push({ id, userId: ownerA, postId, postTargetId, provider: 'TELEGRAM',
      status: 'SCHEDULED', idempotencyKey: id, createdAt: date(), updatedAt: date(), ...fields });
  };
  pub('aa', p(ownerA, 0), target(ownerA, 0), { status: 'QUEUED' });
  pub('zz', p(ownerA, 0), target(ownerA, 0), { status: 'SCHEDULED', providerRemoteId: 'synthetic-tie-winner' });
  pub('inactive', p(ownerA, 4), target(ownerA, 4), { status: 'PUBLISHED' });
  pub('safe-auth', p(ownerA, 6), target(ownerA, 6), { status: 'REQUIRES_RECONNECT', normalizedErrorType: 'AUTH',
    providerErrorCode: 'PERSONAL_PROVIDER_SETUP_REQUIRED', socialBindingDestinationId: 'synthetic-owned-destination' });
  pub('unsafe-auth', p(ownerA, 7), target(ownerA, 7), { status: 'REQUIRES_RECONNECT', normalizedErrorType: 'AUTH',
    providerErrorCode: 'PERSONAL_PROVIDER_SETUP_REQUIRED', createdAt: date(2), updatedAt: date(2) });
  pub('unsafe-old', p(ownerA, 7), target(ownerA, 7), { status: 'FAILED', providerErrorCode: 'AMBIGUOUS_DELIVERY' });
  pub('vk', p(ownerA, 5), target(ownerA, 5, 'VK'), { provider: 'VK', status: 'FAILED',
    providerErrorCode: 'VK_BINDING_CHANGED', providerErrorMessage: 'synthetic-internal-error' });
  // Same malformed row must affect BOTH sides of the old OR across the 64/65 boundary.
  pub('cross-chunk', p(ownerA, 0), target(ownerA, 64), { userId: ownerB, status: 'FAILED',
    providerErrorCode: 'AMBIGUOUS_DELIVERY', providerErrorMessage: sentinel, providerRemoteId: sentinel, createdAt: date(3) });
  // Cross-owner direct/target relation: generic safety on each appropriate post only.
  pub('cross-owner', p(ownerB, 0), target(ownerA, 64), { userId: ownerB, status: 'REQUIRES_RECONNECT',
    providerErrorCode: 'PERSONAL_PROVIDER_SETUP_REQUIRED', providerErrorMessage: sentinel, providerRemoteId: sentinel });
  pub('owned-b', p(ownerB, 1), target(ownerB, 1), { userId: ownerB, status: 'QUEUED', providerRemoteId: 'synthetic-b-own' });

  const originalFetch = globalThis.fetch;
  let forbiddenFetchCalls = 0;
  globalThis.fetch = async () => { forbiddenFetchCalls++; throw new Error('B11a native read fixture forbids HTTP and storage IO'); };
  try {
    await db.transaction(async tx => {
      await tx.insert(users).values(ownerIds.map(id => ({ id, email: id + '@example.test', displayName: 'Synthetic fixture' })));
      await tx.insert(socialAccounts).values(accountRows);
      await tx.insert(libraryItems).values(libraryRows);
      await tx.insert(posts).values(postRows);
      await tx.insert(postTargets).values(targetRows);
      await tx.insert(mediaAssets).values(assetRows);
      await tx.insert(postMedia).values(postLinks);
      await tx.insert(libraryItemMedia).values(libraryLinks);
      await tx.insert(publications).values(history);
    });

    for (const [owner, size] of [[ownerA, 65], [ownerB, 3], [emptyOwner, 0]] as const) {
      // Measure actual driver statements, not HTTP, PostgreSQL plan cost, p95,
      // real-world load or wall-clock improvements.
      const legacyPosts = await measureReads(() => legacyListPlannerPosts(owner));
      const batchPosts = await measureReads(() => listPlannerPosts(owner));
      const legacyItems = await measureReads(() => legacyListLibraryItems(owner));
      const batchItems = await measureReads(() => listLibraryItems(owner));
      const batches = Math.ceil(size / 64);
      assert.equal(legacyPosts.count, 1 + 4 * size);
      assert.equal(batchPosts.count, 1 + 4 * batches);
      assert.equal(legacyItems.count, 1 + 3 * size);
      assert.equal(batchItems.count, 1 + 3 * batches);
      assert.equal(batchPosts.items.length, size);
      assert.equal(batchItems.items.length, size);
      assert.deepEqual(batchPosts.items, legacyPosts.items);
      const normalizeMultiple = (rows: LibraryItemDto[]) => rows.map(item => {
        if (item.id !== l(ownerA, 0)) return item;
        // Exact pre-existing contract: LIMIT 1 without order, not a particular
        // physical row chosen by PostgreSQL when more than one owned post exists.
        assert.ok(item.sourcePostId && [p(ownerA, 0), p(ownerA, 1)].includes(item.sourcePostId));
        return { ...item, sourcePostId: 'one-valid-owned-post' };
      });
      assert.deepEqual(normalizeMultiple(batchItems.items), normalizeMultiple(legacyItems.items));
      assert.ok(batchPosts.items.every(post => post.id.startsWith(owner + '-p-')));
      assert.ok(batchItems.items.every(item => item.id.startsWith(owner + '-l-')));
      assert.ok(!JSON.stringify({ posts: batchPosts.items, items: batchItems.items }).includes(sentinel));
      t.diagnostic(`Synthetic owner with ${size} each: native list SELECTs ${legacyPosts.count + legacyItems.count} -> ${batchPosts.count + batchItems.count}; no timing claim`);

      if (owner === ownerA) {
        const post = (i: number) => batchPosts.items.find(row => row.id === p(ownerA, i))!;
        const item = (i: number) => batchItems.items.find(row => row.id === l(ownerA, i))!;
        assert.equal(batchPosts.items[0].id, p(ownerA, 0));
        assert.equal(batchPosts.items[64].id, p(ownerA, 64));
        assert.equal(batchItems.items[0].id, l(ownerA, 64));
        assert.equal(batchItems.items[64].id, l(ownerA, 0));
        assert.deepEqual(post(0).mediaIds, [mt(ownerA, 0), mt(ownerA, 1)]);
        assert.deepEqual(item(0).mediaIds, [mt(ownerA, 0), mt(ownerA, 2)]);
        assert.equal(item(1).sourcePostId, null);
        assert.equal(post(0).targets[0].publication?.remoteId, 'synthetic-tie-winner');
        assert.ok(post(0).editBlockedReason);
        assert.ok(post(64).editBlockedReason);
        assert.equal(post(64).targets[0].publication, null);
        assert.equal(post(64).targets[0].cancelApproval?.expectedPublicationId, null);
        assert.equal(post(3).targets.length, 1);
        assert.equal(post(4).targets.length, 0);
        assert.ok(post(4).editBlockedReason);
        assert.deepEqual(post(5).targets.map(row => row.provider), ['telegram', 'max', 'vk']);
        assert.match(post(5).targets[2].publication?.error ?? '', /Отправка в VK остановлена/);
        assert.equal(post(6).targets[0].cancelApproval?.eligible, true);
        assert.equal(post(7).targets[0].cancelApproval?.eligible, false);
        assert.ok(batchPosts.plans.history && batchItems.plans.library);
        // No dedicated source_library_item_id or publication post/target indexes
        // exist in this baseline schema. Correlated/OR plan shape is evidence
        // only for these tiny fixture rows; never claim production p95 from it.
        t.diagnostic('Native fixture estimated history plan nodes: ' + (await explainFixture(batchPosts.plans.history)).join(', '));
        t.diagnostic('Native fixture estimated source pointer plan nodes: ' + (await explainFixture(batchItems.plans.library)).join(', '));
      }
      if (owner === ownerB) {
        assert.ok(batchPosts.items.find(row => row.id === p(ownerB, 0))?.editBlockedReason);
        assert.equal(batchPosts.items.find(row => row.id === p(ownerB, 1))?.targets[0].publication?.remoteId, 'synthetic-b-own');
      }
    }
    assert.equal(forbiddenFetchCalls, 0, 'No provider or storage HTTP attempts during the native read fixture');
  } finally {
    globalThis.fetch = originalFetch;
    try {
      // Only exact IDs minted in this admitted fixture; never clear a table/queue.
      await db.transaction(async tx => {
        await tx.delete(publications).where(inArray(publications.id, history.map(row => row.id)));
        await tx.delete(postTargets).where(inArray(postTargets.id, targetRows.map(row => row.id)));
        await tx.delete(posts).where(inArray(posts.id, postRows.map(row => row.id)));
        await tx.delete(libraryItems).where(inArray(libraryItems.id, libraryRows.map(row => row.id)));
        await tx.delete(mediaAssets).where(inArray(mediaAssets.id, assetRows.map(row => row.id)));
        await tx.delete(socialAccounts).where(inArray(socialAccounts.id, accountRows.map(row => row.id)));
        await tx.delete(users).where(inArray(users.id, ownerIds));
      });
    } finally { await closeDb(); }
  }
});

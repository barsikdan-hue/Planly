import './helpers/require-disposable-fixture.ts';
import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { closeDb, getDb, getPool } from '../db/index.ts';
import { accountDeletionTasks, libraryItems, libraryItemMedia, mediaAssets, mediaUploadIntents,
  postMedia, posts, users } from '../db/schema.ts';
import { deleteMediaAsset, MediaAttachedError, MediaNotFoundError, processPendingMediaCleanup } from '../lib/server/media.ts';
import { AccountDeletionConflictError, prepareAccountDeletion } from '../lib/server/auth/account-deletion.ts';
import type { ObjectStorage } from '../lib/server/storage.ts';

// Native PostgreSQL proof, admitted by the disposable-fixture import above.
// No credentials, real files, provider, queue or HTTP requests; every object
// below is a unique synthetic identity and all storage methods are fake.
function fixture() {
  const owner = randomUUID(), other = randomUUID(), admin = randomUUID();
  const id = randomUUID(), foreignId = randomUUID(), libraryId = randomUUID(), postId = randomUUID();
  const email = 'b14a-' + owner + '@example.test';
  const key = 'fixture/b14a/' + owner + '/' + id + '.png';
  const foreignKey = 'fixture/b14a/' + other + '/' + foreignId + '.png';
  const unknownKey = 'fixture/b14a/' + other + '/' + randomUUID() + '.png';
  const ownerIds = [owner, other, admin];
  const objects = new Set([key, foreignKey, unknownKey]), calls: string[] = [];
  let failDelete = false, observe: (() => Promise<void>) | undefined;
  const storage: ObjectStorage = {
    async put() { throw new Error('B14a fixture forbids uploads'); },
    async signedGetUrl() { throw new Error('B14a fixture forbids signed URLs'); },
    async delete(requested) {
      // Even if other fixtures left an unexpected ready task behind, never
      // acknowledge a non-owned key. This fake cannot touch real storage.
      assert.equal(requested, key, 'B14a fake storage accepts only the deleted fixture key');
      calls.push(requested);
      if (observe) await observe();
      if (failDelete) throw new Error('synthetic unavailable storage');
      objects.delete(requested);
    },
  };
  const assets = () => getDb().select().from(mediaAssets).where(inArray(mediaAssets.userId, ownerIds));
  const intents = () => getDb().select().from(mediaUploadIntents).where(inArray(mediaUploadIntents.userId, ownerIds));
  const remove = (actor = owner, mediaId = id) => deleteMediaAsset(actor, mediaId, storage);
  const cleanup = async () => {
    // The existing worker intentionally processes ready rows across owners.
    // Narrow this proof by requiring that the guarded fixture has no unrelated
    // ready row before invoking it; never clean up another test's state.
    const allReady = await getDb().select({ userId: mediaUploadIntents.userId, storageKey: mediaUploadIntents.storageKey })
      .from(mediaUploadIntents).where(eq(mediaUploadIntents.cleanupReady, true));
    assert.deepEqual(allReady, [{ userId: owner, storageKey: key }]);
    return processPendingMediaCleanup(storage);
  };
  async function seed() {
    await getDb().transaction(async tx => {
      await tx.insert(users).values([
        { id: owner, email, displayName: 'B14a synthetic USER', authInitialized: true, accessState: 'ACTIVE' },
        { id: other, email: 'b14a-' + other + '@example.test', displayName: 'B14a other', authInitialized: true, accessState: 'ACTIVE' },
        { id: admin, email: 'b14a-' + admin + '@example.test', displayName: 'B14a synthetic ADMIN', role: 'ADMIN', authInitialized: true, accessState: 'ACTIVE' },
      ]);
      await tx.insert(mediaAssets).values([
        { id, userId: owner, storageKey: key, originalName: 'fixture.png', mimeType: 'image/png', byteSize: 24, checksum: 'fixture-owned' },
        { id: foreignId, userId: other, storageKey: foreignKey, originalName: 'foreign.png', mimeType: 'image/png', byteSize: 24, checksum: 'fixture-foreign' },
      ]);
      await tx.insert(libraryItems).values({ id: libraryId, userId: owner, bodyText: 'synthetic library' });
      await tx.insert(posts).values({ id: postId, userId: owner, baseText: 'synthetic draft', status: 'DRAFT' });
    });
  }
  async function teardown() {
    await getDb().transaction(async tx => {
      // Only this fixture's synthetic IDs. accountDeletionTasks has no owner FK.
      await tx.delete(accountDeletionTasks).where(inArray(accountDeletionTasks.userId, ownerIds));
      await tx.delete(users).where(inArray(users.id, ownerIds));
    });
  }
  const accountDeletion = () => getDb().transaction(async tx => {
    // This is the actual account-deletion preparation contract. Mirror the
    // caller's ADMIN -> eligible target USER row lock and confirmed email.
    const [adminRow] = await tx.select().from(users).where(eq(users.id, admin)).for('update');
    assert.equal(adminRow.role, 'ADMIN');
    const [target] = await tx.select().from(users).where(eq(users.id, owner)).for('update');
    assert.equal(target.role, 'USER'); assert.equal(target.email, email);
    return prepareAccountDeletion(tx, owner, email);
  });
  return { owner, other, admin, id, foreignId, key, foreignKey, unknownKey, libraryId, postId, ownerIds,
    objects, calls, assets, intents, remove, cleanup, seed, teardown, accountDeletion,
    setFailDelete(value: boolean) { failDelete = value; },
    observeDelete(value: () => Promise<void>) { observe = value; },
  };
}
type Fixture = ReturnType<typeof fixture>;
async function withFixture(run: (f: Fixture) => Promise<void>) {
  const f = fixture();
  try { await f.seed(); await run(f); } finally { await f.teardown(); }
}
async function assertForeign(f: Fixture) {
  const foreign = (await f.assets()).find(asset => asset.id === f.foreignId);
  assert.equal(foreign?.userId, f.other); assert.equal(foreign.storageKey, f.foreignKey);
  assert.ok(f.objects.has(f.foreignKey)); assert.ok(!f.calls.includes(f.foreignKey));
}
async function pendingOwned(f: Fixture) {
  const rows = await f.intents();
  const pending = rows.filter(row => row.storageKey === f.key);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].userId, f.owner);
  assert.equal(pending[0].cleanupReady, true);
  assert.match(pending[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.ok(!(await f.assets()).some(asset => asset.id === f.id), 'ready intent and removed metadata must be committed together');
  return pending[0];
}
function sanitized(error: unknown) {
  assert.ok(error instanceof Error);
  assert.equal(error.message, 'Media deletion transaction failed');
  assert.equal(error.cause, undefined);
  return true;
}
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
async function bounded<T>(promise: Promise<T>, description: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(description)), 8_000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
async function waitForLock(blockerPid: number, queryFragment: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const report = await getDb().execute(sql`select exists(
      select 1 from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid()
        and wait_event_type='Lock' and ${blockerPid}=any(pg_blocking_pids(pid))
        and position(${queryFragment} in query)>0
    ) as blocked`);
    if (report.rows[0]?.blocked === true) return;
    await delay(50);
  }
  assert.fail('Expected fixture PostgreSQL lock wait: ' + queryFragment);
}
const settle = <T>(p: Promise<T>) => p.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error: error as unknown }));

// Route exactly the next promise-style pool.connect to a known native client;
// all concurrent connections delegate to the original pool. The SQL itself
// stays native. Faults only model a thrown query before execution or a lost
// successful COMMIT response. Always restore and release the owned client.
async function holdDeleteTransaction(t: TestContext, mode: 'rollback' | 'lostAck' | 'pauseCommit') {
  const pool = getPool(), client = await pool.connect();
  let pid: number;
  try { pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0].pid; }
  catch (error) { client.release(); throw error; }
  const originalConnect = pool.connect, originalQuery = client.query;
  let admitted = false, enrolled = false, metadataDelete = false, fired = false;
  const entered = deferred(), releaseGate = deferred();
  const release = t.mock.method(client, 'release', () => {});
  const connect = t.mock.method(pool, 'connect', (...args: unknown[]) => {
    if (admitted || args.length) return Reflect.apply(originalConnect, pool, args);
    admitted = true;
    return Promise.resolve(client);
  });
  const query = t.mock.method(client, 'query', async (...args: unknown[]) => {
    const config = args[0];
    const text = (typeof config === 'string' ? config : config && typeof config === 'object' && 'text' in config ? String(config.text) : '').trim().toLowerCase();
    if (mode === 'rollback' && enrolled && text.startsWith('delete from "media_assets"')) {
      fired = true; throw new Error('synthetic failure after native intent INSERT, before metadata DELETE');
    }
    if (mode === 'pauseCommit' && enrolled && metadataDelete && !fired && text === 'commit') {
      fired = true; entered.resolve(); await releaseGate.promise;
    }
    const result = await Reflect.apply(originalQuery, client, args);
    if (text.startsWith('insert into "media_upload_intents"')) enrolled = true;
    if (text.startsWith('delete from "media_assets"')) metadataDelete = true;
    if (mode === 'lostAck' && enrolled && metadataDelete && !fired && text === 'commit') {
      fired = true; throw new Error('synthetic lost COMMIT acknowledgment after native commit');
    }
    return result;
  });
  return {
    pid, entered: () => bounded(entered.promise, 'native delete did not reach its deterministic COMMIT barrier'),
    release: releaseGate.resolve, proof: () => ({ admitted, enrolled, metadataDelete, fired }),
    restore() { query.mock.restore(); connect.mock.restore(); release.mock.restore(); client.release(); },
  };
}

test('B14a native failed storage DELETE leaves committed exact ready intent; account hold and later cleanup preserve UNKNOWN PUT', { timeout: 45_000 }, async () => withFixture(async f => {
  const unknownId = randomUUID();
  await getDb().insert(mediaUploadIntents).values({ id: unknownId, userId: f.other, storageKey: f.unknownKey, cleanupReady: false });
  f.setFailDelete(true);
  let acknowledgedDb = false;
  f.observeDelete(async () => { await pendingOwned(f); acknowledgedDb = true; });
  await f.remove();
  assert.equal(acknowledgedDb, true, 'the first storage attempt must observe committed metadata removal and ready intent');
  const ready = await pendingOwned(f);
  assert.deepEqual(f.calls, [f.key]); assert.ok(f.objects.has(f.key));
  await assert.rejects(f.accountDeletion(), AccountDeletionConflictError);
  const [present] = await getDb().select({ id: users.id }).from(users).where(eq(users.id, f.owner));
  assert.equal(present.id, f.owner);
  assert.deepEqual(await getDb().select().from(accountDeletionTasks).where(eq(accountDeletionTasks.userId, f.owner)), []);
  f.setFailDelete(false);
  assert.equal(await f.cleanup(), 1);
  assert.deepEqual(f.calls, [f.key, f.key]);
  assert.ok(!f.objects.has(f.key)); assert.ok(f.objects.has(f.unknownKey));
  assert.deepEqual((await f.intents()).map(row => [row.id, row.userId, row.storageKey, row.cleanupReady]),
    [[unknownId, f.other, f.unknownKey, false]]);
  assert.ok(!(await f.intents()).some(row => row.id === ready.id));
  await assertForeign(f);
}));

test('B14a native foreign and attached denial plus exact-key UNKNOWN collision never mutate storage or replace intent', { timeout: 45_000 }, async () => withFixture(async f => {
  await assert.rejects(f.remove(f.other), MediaNotFoundError);
  await getDb().insert(postMedia).values({ postId: f.postId, mediaId: f.id, position: 0 });
  await assert.rejects(f.remove(), MediaAttachedError);
  await getDb().delete(postMedia).where(and(eq(postMedia.postId, f.postId), eq(postMedia.mediaId, f.id)));
  await getDb().insert(libraryItemMedia).values({ libraryItemId: f.libraryId, mediaId: f.id, position: 0 });
  await assert.rejects(f.remove(), MediaAttachedError);
  assert.deepEqual(await f.intents(), []);
  assert.deepEqual(f.calls, []);
  await getDb().delete(libraryItemMedia).where(and(eq(libraryItemMedia.libraryItemId, f.libraryId), eq(libraryItemMedia.mediaId, f.id)));
  const unknownId = randomUUID();
  await getDb().insert(mediaUploadIntents).values({ id: unknownId, userId: f.owner, storageKey: f.key, cleanupReady: false });
  await assert.rejects(f.remove(), sanitized);
  assert.deepEqual((await f.intents()).map(row => [row.id, row.storageKey, row.cleanupReady]), [[unknownId, f.key, false]]);
  assert.ok((await f.assets()).some(asset => asset.id === f.id));
  assert.ok(f.objects.has(f.key)); assert.deepEqual(f.calls, []);
  await assertForeign(f);
}));

test('B14a native transaction rollback after INSERT leaves owned metadata, no ready intent and no storage attempt', { timeout: 45_000 }, async t => withFixture(async f => {
  const fault = await holdDeleteTransaction(t, 'rollback');
  try {
    await assert.rejects(f.remove(), sanitized);
    assert.deepEqual(fault.proof(), { admitted: true, enrolled: true, metadataDelete: false, fired: true });
  } finally { fault.restore(); }
  assert.deepEqual(await f.intents(), []);
  assert.ok((await f.assets()).some(asset => asset.id === f.id));
  assert.deepEqual(f.calls, []); assert.ok(f.objects.has(f.key));
  await assertForeign(f);
}));

test('B14a native lost COMMIT reply retains ready intent with no direct DELETE; worker later recovers', { timeout: 45_000 }, async t => withFixture(async f => {
  const fault = await holdDeleteTransaction(t, 'lostAck');
  try {
    await assert.rejects(f.remove(), sanitized);
    assert.deepEqual(fault.proof(), { admitted: true, enrolled: true, metadataDelete: true, fired: true });
  } finally { fault.restore(); }
  await pendingOwned(f);
  assert.deepEqual(f.calls, []); assert.ok(f.objects.has(f.key));
  assert.equal(await f.cleanup(), 1);
  assert.deepEqual(f.calls, [f.key]); assert.ok(!f.objects.has(f.key));
  assert.deepEqual(await f.intents(), []); await assertForeign(f);
}));

test('B14a native owner and FK wait at uncommitted delete, then account sees ready intent and attachment cannot recreate media', { timeout: 45_000 }, async t => withFixture(async f => {
  const gate = await holdDeleteTransaction(t, 'pauseCommit');
  f.setFailDelete(true);
  const deleting = settle(f.remove());
  let account: ReturnType<typeof settle<Awaited<ReturnType<Fixture['accountDeletion']>>>> | undefined;
  let attaching: Promise<{ ok: boolean; error?: unknown }> | undefined;
  try {
    await gate.entered();
    // Independent connection observes neither uncommitted ready intent nor
    // uncommitted row deletion; storage has not been called.
    assert.deepEqual(await f.intents(), []);
    assert.ok((await f.assets()).some(asset => asset.id === f.id));
    assert.deepEqual(f.calls, []);
    account = settle(f.accountDeletion());
    await waitForLock(gate.pid, 'from "users"');
    // Raw FK mutation models the database-level attachment race. Actual
    // same-owner writers also acquire the owner lifecycle lock first.
    attaching = settle(Promise.resolve(getDb().insert(libraryItemMedia).values({ libraryItemId: f.libraryId, mediaId: f.id, position: 0 })));
    await waitForLock(gate.pid, 'insert into "library_item_media"');
  } finally {
    gate.release();
    try { await Promise.all([deleting, account, attaching]); } finally { gate.restore(); }
  }
  assert.deepEqual(gate.proof(), { admitted: true, enrolled: true, metadataDelete: true, fired: true });
  const deletionResult = await deleting;
  assert.equal(deletionResult.ok, true);
  const accountResult = await account!;
  assert.equal(accountResult.ok, false);
  assert.ok(!accountResult.ok && accountResult.error instanceof AccountDeletionConflictError);
  const attachmentResult = await attaching!;
  assert.equal(attachmentResult.ok, false);
  const attachmentError = attachmentResult.error as { cause?: { code?: string }; code?: string };
  assert.equal(attachmentError.cause?.code ?? attachmentError.code, '23503');
  await pendingOwned(f);
  assert.deepEqual(f.calls, [f.key]);
  assert.deepEqual(await getDb().select().from(libraryItemMedia).where(eq(libraryItemMedia.libraryItemId, f.libraryId)), []);
  assert.ok((await getDb().select().from(users).where(eq(users.id, f.owner))).length);
  f.setFailDelete(false);
  assert.equal(await f.cleanup(), 1);
  await assertForeign(f);
}));

after(closeDb);

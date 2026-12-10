import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb, getPool } from '../db/index.ts';
import { accountEmailVerifications, billingEntitlements, libraryItems, libraryItemMedia, mediaAssets, mediaUploadIntents,
  postMedia, posts, postTargets, publications, sessions, socialAccounts, users } from '../db/schema.ts';
import { createMediaAsset, deleteMediaAsset, listMediaAssetsWithPreview } from '../lib/server/media.ts';
import type { ObjectStorage } from '../lib/server/storage.ts';
import { BillingWriteDenied } from '../lib/server/billing/access.ts';

const ownerA='media-owner-a', ownerB='media-owner-b';
function png() { return new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1]); }

function fakeStorage() {
  const puts:string[]=[]; const deletes:string[]=[];
  const storage: ObjectStorage = {
    async put(key) { puts.push(key); },
    async delete(key) { deletes.push(key); },
    async signedGetUrl(key) { return `https://preview.test/${encodeURIComponent(key)}?sig=test`; },
  };
  return { storage, puts, deletes };
}

test('M2 upload denies unpaid storage writes and compensates when access expires during upload', async () => {
  const db = getDb();
  const env = { LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true', LENTARO_BILLING_MODE: 'TEST' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const fake = fakeStorage();
  const file = new File([png()], 'billing.png', { type: 'image/png' });
  Object.assign(process.env, env);
  try {
    await db.update(users).set({ authInitialized: true, accessState: 'ACTIVE' }).where(eq(users.id, ownerA));
    await db.insert(accountEmailVerifications).values({ userId: ownerA, verifiedAt: new Date() });
    await assert.rejects(createMediaAsset(ownerA, file, fake.storage), BillingWriteDenied);
    assert.deepEqual(fake.puts, []);
    await db.insert(billingEntitlements).values({ userId: ownerA, mode: 'TEST', paidThrough: new Date(Date.now() + 60_000) });
    const saved = await createMediaAsset(ownerA, file, fake.storage);
    const racingStorage: ObjectStorage = {
      ...fake.storage,
      async put(key, bytes, mimeType) {
        await fake.storage.put(key, bytes, mimeType);
        await db.update(billingEntitlements).set({ paidThrough: new Date(0) }).where(eq(billingEntitlements.userId, ownerA));
      },
    };
    await assert.rejects(createMediaAsset(ownerA, file, racingStorage), BillingWriteDenied);
    assert.deepEqual(fake.deletes, [fake.puts[1]]);
    assert.deepEqual((await listMediaAssetsWithPreview(ownerA, fake.storage)).map(asset => asset.id), [saved.id]);
    assert.equal((await db.select().from(mediaUploadIntents).where(eq(mediaUploadIntents.userId, ownerA))).length, 0);
  } finally {
    try { await db.delete(billingEntitlements).where(eq(billingEntitlements.userId, ownerA)); }
    finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
});

beforeEach(async()=>{
  const db=getDb();
  await db.delete(publications);await db.delete(postMedia);await db.delete(postTargets);await db.delete(posts);await db.delete(mediaAssets);await db.delete(sessions);await db.delete(socialAccounts);await db.delete(users);
  await db.insert(users).values([{id:ownerA,email:'media-a@example.test',displayName:'A'},{id:ownerB,email:'media-b@example.test',displayName:'B'}]);
});

test('preview signer receives only the requesting users storage keys', async () => {
  await getDb().insert(mediaAssets).values([
    { id: 'preview-a', userId: ownerA, storageKey: 'users/a/private.png', originalName: 'a.png', mimeType: 'image/png', byteSize: 24, checksum: 'a' },
    { id: 'preview-b', userId: ownerB, storageKey: 'users/b/private.png', originalName: 'b.png', mimeType: 'image/png', byteSize: 24, checksum: 'b' },
  ]);
  const signed: string[] = [];
  const storage: ObjectStorage = { async put() {}, async delete() {}, async signedGetUrl(key) { signed.push(key); return `https://preview.test/${key}`; } };
  const visible = await listMediaAssetsWithPreview(ownerB, storage);
  assert.deepEqual(visible.map(asset => asset.id), ['preview-b']);
  assert.deepEqual(signed, ['users/b/private.png']);
});

test('Library-only media reference prevents asset and object deletion until detached', async () => {
  const fake = fakeStorage();
  const created = await createMediaAsset(ownerA, new File([png()], 'library.png', { type: 'image/png' }), fake.storage);
  await getDb().insert(libraryItems).values({ id: 'library-media-item', userId: ownerA, bodyText: '' });
  await getDb().insert(libraryItemMedia).values({ libraryItemId: 'library-media-item', mediaId: created.id, position: 0 });
  await assert.rejects(() => deleteMediaAsset(ownerA, created.id, fake.storage), /attached/i);
  assert.equal((await listMediaAssetsWithPreview(ownerA, fake.storage)).length, 1);
  assert.equal((await getDb().select().from(libraryItemMedia)).length, 1);
  assert.deepEqual(fake.deletes, []);
  await getDb().delete(libraryItems);
  await deleteMediaAsset(ownerA, created.id, fake.storage);
  assert.deepEqual(await listMediaAssetsWithPreview(ownerA, fake.storage), []);
  assert.deepEqual(fake.deletes, fake.puts);
});

test('media deletion waits for a concurrent Library attachment and preserves the committed attachment', async () => {
  const fake = fakeStorage();
  const created = await createMediaAsset(ownerA, new File([png()], 'race.png', { type: 'image/png' }), fake.storage);
  const db = getDb();
  await db.insert(libraryItems).values({ id: 'racing-library', userId: ownerA, bodyText: 'copy' });
  let release!: () => void;
  let attached!: () => void;
  const ready = new Promise<void>(resolve => { attached = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const attach = db.transaction(async tx => {
    await tx.insert(libraryItemMedia).values({ libraryItemId: 'racing-library', mediaId: created.id, position: 0 });
    attached();
    await hold;
  });
  await ready;
  const deletion = deleteMediaAsset(ownerA, created.id, fake.storage).then(
    () => ({ error: null }), error => ({ error }),
  );
  let blocked = false;
  let result: Awaited<typeof deletion>;
  try {
    // Observe a real PostgreSQL lock wait instead of guessing when DELETE has read its references.
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await db.execute(sql`select 1 from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid()
          and wait_event_type = 'Lock' and query like '%media_assets%' limit 1`);
      if (result.rows.length) { blocked = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally {
    release();
    await attach;
    result = await deletion;
  }
  assert.ok(blocked, 'Media deletion must reach the held PostgreSQL asset lock');
  assert.ok(result.error instanceof Error);
  assert.match(result.error.message, /attached/i);
  assert.equal((await listMediaAssetsWithPreview(ownerA, fake.storage)).length, 1);
  assert.equal((await db.select().from(libraryItemMedia)).length, 1);
  assert.deepEqual(fake.deletes, []);
});
after(closeDb);

test('upload validates before storage, persists owner metadata and returns signed preview', async()=>{
  const fake=fakeStorage();
  const created=await createMediaAsset(ownerA,new File([png()],'../../evil name.png',{type:'image/png'}),fake.storage);
  assert.equal(fake.puts.length,1);
  assert.doesNotMatch(fake.puts[0],/evil|\.\./);
  assert.equal(created.mimeType,'image/png');
  const list=await listMediaAssetsWithPreview(ownerA,fake.storage);
  assert.equal(list.length,1);
  assert.match(list[0].previewUrl,/^https:\/\/preview\.test\//);
});

test('cross-owner delete is rejected and attached media cannot be deleted', async()=>{
  const fake=fakeStorage();
  const created=await createMediaAsset(ownerA,new File([png()],'a.png',{type:'image/png'}),fake.storage);
  await assert.rejects(()=>deleteMediaAsset(ownerB,created.id,fake.storage),/not found/i);
  await getDb().insert(posts).values({id:'p1',userId:ownerA,baseText:'post',status:'DRAFT'});
  await getDb().insert(postMedia).values({postId:'p1',mediaId:created.id,position:0});
  await assert.rejects(()=>deleteMediaAsset(ownerA,created.id,fake.storage),/attached/i);
  assert.equal(fake.deletes.length,0);
});

test('failed database insert compensates by deleting uploaded object', async()=>{
  const fake=fakeStorage();
  // Fail after a valid user's upload: missing owners are now rejected before IO.
  await getDb().execute(sql`CREATE FUNCTION media_insert_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic media insert failure'; END $$`);
  await getDb().execute(sql`CREATE TRIGGER media_insert_fixture_failure BEFORE INSERT ON media_assets FOR EACH ROW EXECUTE FUNCTION media_insert_fixture_failure()`);
  try {
    await assert.rejects(()=>createMediaAsset(ownerA,new File([png()],'a.png',{type:'image/png'}),fake.storage));
    assert.equal(fake.puts.length,1);
    assert.deepEqual(fake.deletes,fake.puts);
  } finally {
    await getDb().execute(sql`DROP TRIGGER media_insert_fixture_failure ON media_assets`);
    await getDb().execute(sql`DROP FUNCTION media_insert_fixture_failure()`);
  }
});

test('missing owner is rejected before any object upload', async()=>{
  const fake=fakeStorage();
  await assert.rejects(()=>createMediaAsset('missing-owner',new File([png()],'a.png',{type:'image/png'}),fake.storage));
  assert.equal(fake.puts.length,0);
});

test('lost metadata COMMIT acknowledgement reads back saved media and never deletes its object', async t => {
  const fake = fakeStorage(), pool = getPool(), client = await pool.connect();
  const originalConnect = pool.connect, originalQuery = client.query;
  let metadata = false, lost = false;
  const release = t.mock.method(client, 'release', () => {});
  const connect = t.mock.method(pool, 'connect', (...args: unknown[]) => args.length
    ? Reflect.apply(originalConnect, pool, args) : Promise.resolve(client));
  const query = t.mock.method(client, 'query', async (...args: unknown[]) => {
    const config = args[0];
    const text = typeof config === 'string' ? config : config && typeof config === 'object' && 'text' in config ? String(config.text) : '';
    const result = await Reflect.apply(originalQuery, client, args);
    if (text.startsWith('insert into "media_assets"')) metadata = true;
    if (text.toLowerCase() === 'commit' && metadata && !lost) { lost = true; throw new Error('Synthetic lost commit acknowledgement'); }
    return result;
  });
  try {
    const asset = await createMediaAsset(ownerA, new File([png()], 'committed.png', { type: 'image/png' }), fake.storage);
    assert.equal(lost, true);
    assert.equal((await listMediaAssetsWithPreview(ownerA, fake.storage))[0].id, asset.id);
    assert.equal(fake.puts.length, 1); assert.deepEqual(fake.deletes, []);
  } finally {
    query.mock.restore(); connect.mock.restore(); release.mock.restore(); client.release();
  }
});

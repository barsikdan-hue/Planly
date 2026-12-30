import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { DrizzleQueryError } from 'drizzle-orm/errors';

// Execute the actual media service, never its real DB, config or transport.
// This read-committed model simulates row/FK blocking, atomic commits and lost
// commit acknowledgments. Native PostgreSQL concurrency remains a CI gate.
const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const source = compile('../lib/server/media.ts');
const deletionSource = compile('../lib/server/auth/account-deletion.ts');
const httpSource = compile('../lib/server/http.ts');
const routeSource = compile('../app/api/media/[id]/route.ts');
const table = (name, keys) => Object.fromEntries([['name', name], ...keys.map(key => [key, { key }])]);
const schema = {
  users: table('users', ['id']),
  billingInvoices: table('billingInvoices', ['userId']),
  publications: table('publications', ['id','userId']),
  vkVideoPublicationStages: table('vkVideoPublicationStages', ['publicationId','userId','mediaId','phase']),
  billingEntitlements: table('billingEntitlements', ['userId']),
  mediaAssets: table('assets', ['id', 'userId', 'storageKey', 'createdAt']),
  mediaUploadIntents: table('intents', ['id', 'userId', 'storageKey', 'cleanupReady']),
  postMedia: table('postMedia', ['mediaId']),
  libraryItemMedia: table('libraryItemMedia', ['mediaId']),
};
const eq = (field, value) => row => row[field.key] === value;
const and = (...conditions) => row => conditions.every(condition => condition(row));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const owner = 'synthetic-owner', outsider = 'synthetic-other-owner', assetId = 'synthetic-asset';
const key = 'synthetic/owned-key', otherKey = 'synthetic/foreign-key', unknownKey = 'synthetic/unknown-put';
const asset = { id: assetId, userId: owner, storageKey: key };
const foreign = { id: 'foreign-asset', userId: outsider, storageKey: otherKey };

function fixture() {
  let state = { users: [{ id: owner }, { id: outsider }], assets: [asset, foreign], intents: [], postMedia: [], libraryItemMedia: [], publications:[], vkVideoPublicationStages:[] };
  const objects = new Set([key, otherKey]), calls = [], logs = [], lockOrder = [];
  const locks = new Map(), waiting = new Map();
  let nextFault, pauseCommit, failIntentRemoval = false;
  function blocked(lockKey) {
    if (!waiting.has(lockKey)) waiting.set(lockKey, deferred());
    return waiting.get(lockKey);
  }
  async function lock(tx, lockKey) {
    if (tx.locks.includes(lockKey)) return;
    if (locks.has(lockKey)) {
      const queued = deferred();
      locks.get(lockKey).push(queued);
      blocked(lockKey).resolve();
      await queued.promise;
    } else locks.set(lockKey, []);
    tx.locks.push(lockKey);
    lockOrder.push(lockKey);
  }
  function unlock(tx) {
    for (const lockKey of tx.locks.reverse()) {
      const queue = locks.get(lockKey);
      if (queue.length) queue.shift().resolve();
      else locks.delete(lockKey);
    }
  }
  function view(tx) {
    const next = structuredClone(state);
    for (const write of tx?.writes ?? []) write(next);
    return next;
  }
  function change(tx, write) {
    if (tx) { write(view(tx)); tx.writes.push(write); }
    else { const next = view(); write(next); state = next; }
  }
  function query(tx, name, kind, fields) {
    let predicate = () => true, limit = Infinity, rowLock = false, values, promise;
    const select = () => view(tx)[name].filter(predicate).slice(0, limit);
    async function run() {
      if (kind === 'select') {
        if (rowLock) {
          assert.ok(tx, 'locking read outside transaction');
          for (const row of select()) await lock(tx, name + ':' + row.id);
        }
        // Re-read after lock wait; a concurrent delete/attachment may commit.
        return select().map(row => fields ? Object.fromEntries(Object.entries(fields).map(([field, column]) => [field, row[column.key]])) : row);
      }
      if (kind === 'insert') {
        const row = { ...values };
        change(tx, next => {
          if (name === 'intents') {
            assert.ok(next.users.some(user => user.id === row.userId), 'intent owner FK');
            if (next.intents.some(intent => intent.id === row.id || intent.storageKey === row.storageKey)) throw new DrizzleQueryError('insert into media_upload_intents values (...)', [row.id, row.userId, row.storageKey, row.cleanupReady], new Error('fixture duplicate key'));
          }
          if (name === 'postMedia' || name === 'libraryItemMedia') {
            if (!next.assets.some(media => media.id === row.mediaId)) throw new Error('attachment FK');
          }
          next[name].push(row);
        });
      } else {
        if (!tx && name === 'intents' && failIntentRemoval) { failIntentRemoval = false; throw new Error('fixture intent removal failed'); }
        change(tx, next => { next[name] = next[name].filter(row => !predicate(row)); });
      }
      return [];
    }
    const builder = {
      where(value) { predicate = value; return builder; },
      limit(value) { limit = value; return builder; },
      for(mode) { assert.equal(mode, 'update'); rowLock = true; return builder; },
      orderBy() { return builder; },
      values(value) { values = value; return builder; },
      then(onFulfilled, onRejected) { promise ??= run(); return promise.then(onFulfilled, onRejected); },
    };
    return builder;
  }
  const dbFor = tx => ({
    select: fields => ({ from: sourceTable => query(tx, sourceTable.name, 'select', fields) }),
    insert: sourceTable => query(tx, sourceTable.name, 'insert'),
    delete: sourceTable => query(tx, sourceTable.name, 'delete'),
  });
  const db = dbFor();
  db.transaction = async work => {
    const tx = { locks: [], writes: [] };
    const fault = nextFault, pause = pauseCommit;
    nextFault = undefined; pauseCommit = undefined;
    try {
      const result = await work(dbFor(tx));
      if (pause) { pause.entered.resolve(); await pause.release.promise; }
      if (fault === 'rollback') throw new Error('fixture rollback before COMMIT: ' + key);
      state = view(tx);
      if (fault === 'lostAck') throw new Error('fixture lost COMMIT acknowledgment, attached or not found: ' + key);
      return result;
    } finally { unlock(tx); }
  };
  const storage = {
    async put() { throw new Error('PUT forbidden in deletion test'); },
    async delete(storageKey) { calls.push(storageKey); objects.delete(storageKey); },
    async signedGetUrl() { throw new Error('GET forbidden in deletion test'); },
  };
  const allowed = {
    'node:crypto': { createHash, randomUUID },
    'drizzle-orm': { eq, and, asc: column => column },
    '../../db/index.ts': { getDb: () => db },
    '../../db/schema.ts': schema,
    '../contracts/media-upload.ts': { EXTENSIONS: {} },
    './media-validation.ts': { validateMediaUpload: () => { throw new Error('upload forbidden'); } },
    './storage.ts': { getObjectStorage: () => { throw new Error('real storage forbidden'); }, readMediaObjectBytes: () => { throw new Error('GET forbidden'); } },
    './auth/manual-access.ts': { requireManualWrite: () => { throw new Error('deletion must not become paid/manual write'); } },
    './billing/access.ts': { requireBillingWrite: () => { throw new Error('deletion must not become billing write'); } },
    // Synthetic joined history seam; native A3 tests execute actual SQL.
    './vk-video/legacy-stage-guard.ts': { unresolvedStageRetainsMedia:async(tx,actor,id)=>{
      const history=await tx.select().from(schema.publications).where(eq(schema.publications.userId,actor));
      const stages=await tx.select().from(schema.vkVideoPublicationStages).where(eq(schema.vkVideoPublicationStages.mediaId,id));
      return stages.some(stage=>history.some(row=>row.id===stage.publicationId)&&stage.phase!=='PUBLISHED'&&stage.phase!=='CANCELLED');
    } },
  };
  const mediaModule = { exports: {} };
  runInNewContext(source, {
    module: mediaModule, exports: mediaModule.exports, Error,
    require: name => { assert.ok(Object.hasOwn(allowed, name), 'unexpected real import ' + name); return allowed[name]; },
    console: { warn: (...args) => logs.push(args.join(' ')), error: (...args) => logs.push(args.join(' ')) },
  }, { filename: 'media.ts' });
  const { deleteMediaAsset, processPendingMediaCleanup } = mediaModule.exports;
  // Actual HTTP error mapper and exact DELETE route; all other domain errors
  // are inert stand-ins, with real provider/DB/auth/network imports forbidden.
  class UnrelatedDomainError extends Error {}
  const classes = (...names) => Object.fromEntries(names.map(name => [name, UnrelatedDomainError]));
  const httpAllowed = {
    './publication-interlock.ts': classes('PublicationDisabledError', 'UncommittedPublicationDisabledError'),
    zod: classes('ZodError'),
    './auth/access.ts': classes('ForbiddenError', 'rejectIdentityPayload'),
    './swipe-feedback.ts': classes('DecisionResultDeletedError'),
    './auth/owner.ts': classes('UnauthorizedError'),
    '../publication-content.ts': classes('PublicationContentError'),
    './post-idempotency.ts': classes('CreationConflictError'),
    './library-creation.ts': classes('LibraryCreationConflictError', 'LibraryCreationDeletedError'),
    './post-editability.ts': classes('PostEditConflictError'),
    './post-relations.ts': classes('VkDestinationChangedError'),
    './library-conversion-error.ts': classes('LibrarySourceConflictError'),
    './planner-slots.ts': classes('LibrarySourceStaleError', 'PlannerAccountUnavailableError', 'PlannerSlotConflictError', 'SwipeApprovalValidationError'),
    './auth/manual-access.ts': classes('ManualAccessExpiredError'),
    './billing/access.ts': classes('BillingWriteDenied'),
  };
  const httpModule = { exports: {} };
  runInNewContext(httpSource, {
    module: httpModule, exports: httpModule.exports, Error, Response,
    require: name => { assert.ok(Object.hasOwn(httpAllowed, name), 'unexpected real import ' + name); return httpAllowed[name]; },
    console: { error: (...args) => logs.push(args.join(' ')) },
  }, { filename: 'http.ts' });
  const routeDelete = async (actor = owner, id = assetId, supplied = storage) => {
    const routeModule = { exports: {} };
    const routeAllowed = {
      '../../../../lib/server/auth/owner.ts': { requireApiOwner: async () => ({ id: actor }) },
      '../../../../lib/server/http.ts': httpModule.exports,
      '../../../../lib/server/media.ts': { ...mediaModule.exports, deleteMediaAsset: (userId, mediaId) => deleteMediaAsset(userId, mediaId, supplied) },
    };
    runInNewContext(routeSource, {
      module: routeModule, exports: routeModule.exports, Error, Response,
      require: name => { assert.ok(Object.hasOwn(routeAllowed, name), 'unexpected real import ' + name); return routeAllowed[name]; },
    }, { filename: 'media/[id]/route.ts' });
    return routeModule.exports.DELETE({}, { params: Promise.resolve({ id }) });
  };
  const deletionModule = { exports: {} };
  const deletionAllowed = {
    './accept-synthetic-enrollment.ts': { readAcceptSyntheticScope: () => null },
    'node:crypto': { randomUUID },
    'drizzle-orm': { eq, and, sql: () => ({ key: 'retained' }) },
    '../../../db/index.ts': { getDb: () => db },
    '../../../db/schema.ts': schema,
    '../storage.ts': allowed['./storage.ts'],
    '../scheduler/queue.ts': { getPublicationQueue: () => { throw new Error('queue forbidden'); } },
  };
  runInNewContext(deletionSource, {
    module: deletionModule, exports: deletionModule.exports,
    require: name => { assert.ok(Object.hasOwn(deletionAllowed, name), 'unexpected real import ' + name); return deletionAllowed[name]; },
  }, { filename: 'account-deletion.ts' });
  // Reproduce changeManagedUserAccess's existing target user-row admission;
  // use the actual account deletion function, which must stop on the intent.
  const accountDeletion = () => db.transaction(async tx => {
    await tx.select().from(schema.users).where(eq(schema.users.id, owner)).for('update');
    return deletionModule.exports.prepareAccountDeletion(tx, owner, 'synthetic@example.test');
  });
  // Simulate the FK lock against the exact asset, not a global transaction
  // mutex. An attachment waiting behind committed deletion must fail the FK.
  const attach = (name, gate) => db.transaction(async tx => {
    const [existing] = await tx.select().from(schema.mediaAssets).where(eq(schema.mediaAssets.id, assetId)).for('update');
    if (!existing) throw new Error('attachment FK');
    if (gate) { gate.entered.resolve(); await gate.release.promise; }
    await tx.insert(schema[name]).values({ mediaId: assetId });
  });
  return {
    get state() { return state; }, objects, calls, logs, lockOrder, storage,
    remove: (actor = owner, id = assetId, supplied = storage) => deleteMediaAsset(actor, id, supplied),
    cleanup: (supplied = storage) => processPendingMediaCleanup(supplied),
    seedIntent(intent) { state.intents.push(intent); objects.add(intent.storageKey); },
    seedAttachment(name) { state[name].push({ mediaId: assetId }); },
    seedStage(phase, publicationOwner=owner, copiedOwner=outsider, mediaId=assetId){
      const publicationId=randomUUID();state.publications.push({id:publicationId,userId:publicationOwner});
      state.vkVideoPublicationStages.push({publicationId,userId:copiedOwner,mediaId,phase});
    },
    fault(value) { nextFault = value; },
    failIntentRemoval() { failIntentRemoval = true; },
    pauseNextCommit() { pauseCommit = { entered: deferred(), release: deferred() }; return pauseCommit; },
    waitBlocked: lockKey => blocked(lockKey).promise,
    attach, accountDeletion, routeDelete,
  };
}
function assertSanitized(error) {
  assert.equal(error.message, 'Media deletion transaction failed');
  assert.equal(error.cause, undefined);
  assert.ok(!String(error).includes(key));
  return true;
}
function pendingOwned(f) {
  const intent = f.state.intents.find(row => row.storageKey === key);
  assert.ok(intent, 'deleted key must have durable cleanup intent');
  assert.equal(intent.userId, owner);
  assert.equal(intent.cleanupReady, true);
  assert.match(intent.id, /^[0-9a-f-]{36}$/);
  return intent;
}
function assertOther(f) {
  assert.deepEqual(f.state.assets.filter(row => row.userId === outsider), [foreign]);
  assert.ok(f.objects.has(otherKey));
  assert.ok(!f.calls.includes(otherKey));
}

test('DB-first delete commits an exact owned recovery intent before any storage attempt; failed DELETE is retried', async () => {
  const f = fixture();
  f.seedIntent({ id: 'unknown-intent', userId: outsider, storageKey: unknownKey, cleanupReady: false });
  await f.remove(owner, assetId, { ...f.storage, async delete(storageKey) {
    f.calls.push(storageKey);
    assert.equal(storageKey, key);
    assert.ok(!f.state.assets.some(row => row.id === assetId));
    pendingOwned(f);
    throw new Error('private storage response ' + key);
  } });
  assert.equal(f.state.assets.some(row => row.id === assetId), false);
  pendingOwned(f);
  assert.ok(f.objects.has(key));
  assert.ok(f.logs.length > 0);
  assert.ok(!f.logs.join(' ').includes(key));
  await assert.rejects(f.remove(), /not found/i);
  assert.equal(await f.cleanup({ ...f.storage, async delete() { throw new Error('still unavailable'); } }), 0);
  pendingOwned(f);
  assert.equal(await f.cleanup(), 1);
  assert.deepEqual(f.calls, [key, key]);
  assert.equal(f.objects.has(key), false);
  assert.deepEqual(f.state.intents.map(row => [row.storageKey, row.cleanupReady]), [[unknownKey, false]]);
  assert.ok(f.objects.has(unknownKey), 'UNKNOWN PUT must not be blindly deleted');
  assertOther(f);
});

test('successful DELETE clears only its committed task after acknowledgment', async () => {
  const f = fixture();
  await f.remove(owner, assetId, { ...f.storage, async delete(storageKey) {
    pendingOwned(f); await f.storage.delete(storageKey);
    pendingOwned(f);
  } });
  assert.deepEqual(f.calls, [key]);
  assert.deepEqual(f.state.intents, []);
  assert.equal(f.objects.has(key), false);
  assert.deepEqual(f.lockOrder.slice(0, 2), ['users:' + owner, 'assets:' + assetId]);
  assertOther(f);
});

test('rollback before COMMIT leaves metadata and object intact, with no intent or storage mutation', async () => {
  const f = fixture();
  f.fault('rollback');
  await assert.rejects(f.remove(), assertSanitized);
  assert.deepEqual(f.state.assets, [asset, foreign]);
  assert.deepEqual(f.state.intents, []);
  assert.deepEqual(f.calls, []);
  assert.ok(f.objects.has(key));
  assertOther(f);
});

test('lost COMMIT acknowledgement performs no direct DELETE; durable task remains recoverable', async () => {
  const f = fixture();
  f.fault('lostAck');
  await assert.rejects(f.remove(), assertSanitized);
  assert.equal(f.state.assets.some(row => row.id === assetId), false);
  pendingOwned(f);
  assert.deepEqual(f.calls, []);
  assert.ok(f.objects.has(key));
  assert.equal(await f.cleanup(), 1);
  assert.deepEqual(f.calls, [key]);
  assert.deepEqual(f.state.intents, []);
  assertOther(f);
});

test('lost intent-removal write after acknowledged storage DELETE retains idempotent retry', async () => {
  const f = fixture();
  f.failIntentRemoval();
  await f.remove();
  pendingOwned(f);
  assert.equal(f.objects.has(key), false);
  assert.equal(await f.cleanup(), 1);
  assert.deepEqual(f.calls, [key, key]);
  assert.deepEqual(f.state.intents, []);
  assertOther(f);
});

test('existing UNKNOWN intent for exact key fails closed rather than replacing it', async () => {
  const f = fixture();
  const unknown = { id: 'unknown-row', userId: owner, storageKey: key, cleanupReady: false };
  f.seedIntent(unknown);
  await assert.rejects(f.remove(), assertSanitized);
  assert.deepEqual(f.state.assets, [asset, foreign]);
  assert.deepEqual(f.state.intents, [unknown]);
  assert.deepEqual(f.calls, []);
  assert.equal(await f.cleanup(), 0);
  assertOther(f);
});

test('foreign and attached media never create a deletion intent or call storage', async () => {
  const f = fixture();
  await assert.rejects(f.remove(outsider), /not found/i);
  f.seedAttachment('postMedia');
  await assert.rejects(f.remove(), /attached/i);
  const g = fixture();
  g.seedAttachment('libraryItemMedia');
  await assert.rejects(g.remove(), /attached/i);
  for (const current of [f, g]) {
    assert.deepEqual(current.state.assets, [asset, foreign]);
    assert.deepEqual(current.state.intents, []);
    assert.deepEqual(current.calls, []);
    assertOther(current);
  }
});

test('concurrent same-owner attachment commits first, so deletion rechecks refs and never enrolls cleanup', { timeout: 5000 }, async () => {
  const f = fixture(), gate = { entered: deferred(), release: deferred() };
  const attaching = f.attach('libraryItemMedia', gate);
  let deleting;
  try {
    await gate.entered.promise;
    deleting = assert.rejects(f.remove(), /attached/i);
    await f.waitBlocked('assets:' + assetId);
    assert.deepEqual(f.state.intents, []);
    assert.deepEqual(f.calls, []);
  } finally { gate.release.resolve(); await attaching; if (deleting) await deleting; }
  assert.deepEqual(f.state.libraryItemMedia, [{ mediaId: assetId }]);
  assert.deepEqual(f.state.assets, [asset, foreign]);
  assert.deepEqual(f.state.intents, []);
  assert.deepEqual(f.calls, []);
});

test('same-owner deletion first holds commit barrier; reattachment waits and cannot revive deleted asset', { timeout: 5000 }, async () => {
  const f = fixture(), gate = f.pauseNextCommit();
  const deleting = f.remove(owner, assetId, { ...f.storage, async delete(storageKey) {
    f.calls.push(storageKey); assert.equal(storageKey, key); throw new Error('fixture pending');
  } });
  let attaching;
  try {
    await gate.entered.promise;
    assert.deepEqual(f.state.assets, [asset, foreign]);
    assert.deepEqual(f.state.intents, []);
    assert.deepEqual(f.calls, []);
    attaching = assert.rejects(f.attach('postMedia'), /attachment FK/);
    await f.waitBlocked('assets:' + assetId);
  } finally { gate.release.resolve(); await deleting; if (attaching) await attaching; }
  assert.deepEqual(f.state.postMedia, []);
  pendingOwned(f);
  assert.deepEqual(f.calls, [key]);
  assert.equal(await f.cleanup(), 1);
  assertOther(f);
});

test('managed account deletion waits on owner lifecycle lock and sees the committed media intent', { timeout: 5000 }, async () => {
  const f = fixture(), gate = f.pauseNextCommit();
  const deleting = f.remove(owner, assetId, { ...f.storage, async delete() { throw new Error('fixture pending'); } });
  let accountDeletion;
  try {
    await gate.entered.promise;
    assert.deepEqual(f.state.intents, []);
    accountDeletion = assert.rejects(f.accountDeletion(), { message: /медиа ещё не завершена/ });
    await f.waitBlocked('users:' + owner);
  } finally { gate.release.resolve(); await deleting; if (accountDeletion) await accountDeletion; }
  pendingOwned(f);
  assert.ok(f.state.users.some(user => user.id === owner));
  assert.equal(await f.cleanup(), 1);
  assertOther(f);
});

test('detached unresolved VK video original returns 409 and retains exact media without any cleanup',async()=>{
  for(const phase of ['PRECHECK','ALLOCATING','ALLOCATED','UPLOAD_IN_FLIGHT','PROCESSING','PROCESSING_READ_IN_FLIGHT','UPLOAD_UNCERTAIN','UPLOAD_UNCERTAIN_READ_IN_FLIGHT','VIDEO_READY','WALL_IN_FLIGHT','WALL_READBACK','WALL_READBACK_IN_FLIGHT','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY']){
    const f=fixture();f.seedStage(phase);
    const before=structuredClone(f.state);
    const response=await f.routeDelete();assert.equal(response.status,409);
    const body=await response.json();assert.equal(body.code,'MEDIA_STAGE_REVIEW_REQUIRED');assert.match(body.error,/VK/);
    assert.ok(!JSON.stringify(body).includes(key)&&!JSON.stringify(body).includes(assetId));
    assert.deepEqual(f.state,before);assert.ok(f.objects.has(key));assert.deepEqual(f.calls,[]);assert.deepEqual(f.logs,[]);
    assert.deepEqual(f.lockOrder,['users:'+owner,'assets:'+assetId]);assertOther(f);
  }
});
test('terminal, other-owner and other-media stage history do not broaden detached media retention',async()=>{
  for(const args of [['CANCELLED'],['PUBLISHED'],['PRECHECK',outsider,owner],['PRECHECK',owner,owner,'unrelated-media']]){
    const f=fixture();f.seedStage(...args);
    const before=structuredClone(f.state.vkVideoPublicationStages);
    assert.equal((await f.routeDelete()).status,204);
    assert.deepEqual(f.state.vkVideoPublicationStages,before);
    assert.deepEqual(f.calls,[key]);assert.deepEqual(f.state.intents,[]);assertOther(f);
  }
  const f=fixture();f.seedStage('PRECHECK');
  assert.equal((await f.routeDelete(outsider,assetId)).status,404);
  assert.deepEqual(f.calls,[]);assert.deepEqual(f.state.intents,[]);assert.ok(f.objects.has(key));
});
test('actual DELETE route sanitizes a Drizzle unique-intent error before HTTP logging', async () => {
  const f = fixture();
  const unknown = { id: 'unknown-row', userId: owner, storageKey: key, cleanupReady: false };
  f.seedIntent(unknown);
  const response = await f.routeDelete();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Internal server error' });
  assert.deepEqual(f.logs, ['API request failed Media deletion transaction failed']);
  assert.deepEqual(f.state.assets, [asset, foreign]);
  assert.deepEqual(f.state.intents, [unknown]);
  assert.deepEqual(f.calls, []);
  assertOther(f);
});

test('actual DELETE route sanitizes lost COMMIT acknowledgment without misclassifying vendor text or deleting storage', async () => {
  const f = fixture();
  f.fault('lostAck');
  const response = await f.routeDelete();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Internal server error' });
  assert.deepEqual(f.logs, ['API request failed Media deletion transaction failed']);
  pendingOwned(f);
  assert.equal(f.state.assets.some(row => row.id === assetId), false);
  assert.deepEqual(f.calls, []);
  assert.ok(f.objects.has(key));
  assert.equal(await f.cleanup(), 1);
  assert.deepEqual(f.calls, [key]);
  assertOther(f);
});

test('actual DELETE route preserves controlled 404, 409 and successful 204', async () => {
  const f = fixture();
  const missing = await f.routeDelete(outsider);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Not found' });
  f.seedAttachment('libraryItemMedia');
  const attached = await f.routeDelete();
  assert.equal(attached.status, 409);
  assert.deepEqual(await attached.json(), { error: 'Media is attached to content' });
  assert.deepEqual(f.logs, []);
  assert.deepEqual(f.state.intents, []);
  assert.deepEqual(f.calls, []);
  assertOther(f);
  const successful = fixture();
  const deleted = await successful.routeDelete();
  assert.equal(deleted.status, 204);
  assert.equal(await deleted.text(), '');
  assert.deepEqual(successful.logs, []);
  assert.deepEqual(successful.calls, [key]);
  assert.deepEqual(successful.state.intents, []);
  assertOther(successful);
});

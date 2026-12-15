import test, { afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createHarness } from './helpers/planner-hook-harness.mjs';
register('./helpers/planner-lifecycle-loader.mjs', import.meta.url);
let PlannerApp;
before(async () => { ({ default: PlannerApp } = await import('../components/planner/app.tsx')); });
const original = { fetch: globalThis.fetch, window: globalThis.window, document: globalThis.document };
let harness;
afterEach(() => {
  harness?.unmount(); harness = null;
  globalThis.fetch = original.fetch;
  globalThis.window = original.window;
  globalThis.document = original.document;
});
function storage() {
  const items = new Map();
  return { getItem(key) { return items.get(key) ?? null; }, setItem(key, value) { items.set(key, value); }, removeItem(key) { items.delete(key); }, items };
}
function fixture({ cache = storage(), snapshot, mutation } = {}) {
  const handlers = new Map();
  globalThis.window = {
    sessionStorage: cache, location: { hash: '#create', assign() {} }, history: { replaceState() {} },
    scrollTo() {}, confirm() { return false; },
    addEventListener(name, handler) { handlers.set(name, handler); }, removeEventListener(name) { handlers.delete(name); },
  };
  globalThis.document = { hidden: false };
  globalThis.fetch = async (url, init) => {
    if (url === '/api/bootstrap') return Response.json(snapshot ? { libraryItems: [], ...snapshot } : {
      profile: { id: 'owner', displayName: 'Owner', email: 'fixture@example.test' }, posts: [], media: [], socialAccounts: [], libraryItems: [],
    });
    if (mutation) return mutation(url, init);
    throw Error(`Unexpected fixture endpoint: ${url}`);
  };
  harness = createHarness(PlannerApp);
  return { cache, handlers };
}
const fields = { text: 'Не потерять этот текст', networks: ['max', 'telegram'], date: '2099-10-04', time: '19:45', overrides: { max: 'MAX версия', telegram: 'Telegram версия' } };
const savedPost = { id: 'saved', title: null, baseText: 'Server version', status: 'DRAFT', targets: [], mediaIds: [], createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };

test('uncertain creation reload retries the original key and frozen publish-now payload', async () => {
  const snapshot = { profile: { id: 'owner', displayName: 'Owner', email: 'fixture@example.test' }, posts: [], media: [],
    socialAccounts: [{ id: 'tg', provider: 'telegram', providerAccountId: '-100123', enabled: true, connectionStatus: 'CONNECTED' }] };
  const requests = [];
  const mutation = async (url, init) => {
    requests.push({ url, key: new Headers(init.headers).get('idempotency-key'), body: JSON.parse(init.body) });
    if (requests.length === 1) throw Error('Response lost after server commit');
    return Response.json({ ...savedPost, id: 'one-created-post', ...{ baseText: requests[0].body.baseText, targets: [] } }, { status: 201 });
  };
  const { cache } = fixture({ snapshot, mutation });
  await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Send once', networks: ['telegram'] }));
  await harness.settle();
  await harness.composer().publishNow(harness.composer().draft);
  await harness.settle();
  harness.unmount();
  fixture({ cache, snapshot, mutation });
  await harness.settle();
  assert.equal(requests.length, 1, 'bootstrap must not resubmit');
  await harness.composer().publishNow(harness.composer().draft);
  await harness.settle();
  assert.match(requests[0].key ?? '', /^[0-9a-f-]{36}$/i);
  assert.equal(requests[1].key, requests[0].key);
  assert.deepEqual(requests[1].body, requests[0].body);
});

test('acknowledged create attaches its ID to edits made while the response was pending', async () => {
  let finish;
  const { cache } = fixture({ mutation: () => new Promise(resolve => { finish = resolve; }) });
  await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Submitted' }));
  await harness.settle();
  const saving = harness.composer().save(harness.composer().draft, 'draft');
  await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Edited during save' }));
  await harness.settle();
  finish(Response.json({ ...savedPost, id: 'acknowledged', baseText: 'Submitted' }, { status: 201 }));
  await saving; await harness.settle();
  assert.equal(harness.composer().draft.id, 'acknowledged');
  assert.equal(harness.composer().draft.text, 'Edited during save');
  assert.ok(cache.items.size > 0);
});

test('changed editor retry resolves original POST before PATCH to the acknowledged ID', async () => {
  const requests = [];
  const mutation = async (url, init) => {
    requests.push({ url, key: new Headers(init.headers).get('idempotency-key'), body: JSON.parse(init.body) });
    if (requests.length === 1) throw Error('Lost acknowledgement');
    return Response.json({ ...savedPost, id: 'ack', baseText: JSON.parse(init.body).baseText });
  };
  const { cache } = fixture({ mutation }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Original creation' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  harness.unmount(); fixture({ cache, mutation }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Changed after reload' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  assert.equal(requests.length, 3);
  assert.equal(requests[1].url, '/api/posts');
  assert.equal(requests[1].key, requests[0].key);
  assert.equal(requests[1].body.baseText, 'Original creation');
  assert.equal(requests[2].url, '/api/posts/ack');
  assert.equal(requests[2].key, null);
  assert.equal(requests[2].body.baseText, 'Changed after reload');
});

test('retry restores original scheduled request even when current date became invalid', async () => {
  const requests = [];
  fixture({ mutation: async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    if (requests.length === 1) throw Error('Lost acknowledgement');
    return Response.json({ ...savedPost, id: 'recovered-schedule' });
  } }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Schedule once', date: '2099-01-01', time: '12:00' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'scheduled'); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, date: '', time: '' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'scheduled'); await harness.settle();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body, requests[0].body);
  assert.equal(harness.composer().draft.id, 'recovered-schedule');
  assert.equal(harness.composer().draft.date, '');
});

test('unsaved editor survives reload of actual PlannerApp after successful owner bootstrap', async () => {
  const { cache } = fixture();
  await harness.settle();
  harness.composer().setDraft(current => ({ ...current, ...fields }));
  await harness.settle();
  harness.unmount();
  fixture({ cache });
  await harness.settle();
  const recovered = harness.composer().draft;
  assert.equal(recovered.text, 'Не потерять этот текст');
  assert.deepEqual(recovered.networks, ['max', 'telegram']);
  assert.deepEqual(recovered.overrides, { max: 'MAX версия', telegram: 'Telegram версия' });
  assert.equal(recovered.time, '19:45');
});

test('failed API save keeps editor recovery after reload', async () => {
  const mutation = async () => Response.json({ error: 'Fixture unavailable' }, { status: 500 });
  const { cache } = fixture({ mutation });
  await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Остаться после ошибки' }));
  await harness.settle();
  await harness.composer().save(harness.composer().draft, 'draft');
  harness.unmount(); fixture({ cache }); await harness.settle();
  assert.equal(harness.composer().draft.text, 'Остаться после ошибки');
});

test('successful pending save cannot erase a new editor revision', async () => {
  let resolve;
  const mutation = () => new Promise(done => { resolve = done; });
  const { cache, handlers } = fixture({ mutation }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Submitted first' })); await harness.settle();
  const saving = harness.composer().save(harness.composer().draft, 'draft');
  harness.composer().setDraft(current => ({ ...current, text: 'New work while pending' })); await harness.settle();
  resolve(Response.json({ id: 'saved', title: null, baseText: 'Submitted first', status: 'DRAFT', targets: [], mediaIds: [], createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }));
  await saving; await harness.settle();
  window.location.hash = '#create'; handlers.get('hashchange')(); await harness.settle();
  assert.equal(harness.composer().draft.text, 'New work while pending');
  harness.unmount(); fixture({ cache }); await harness.settle();
  assert.equal(harness.composer().draft.text, 'New work while pending');
});

test('successful save clears recovery without writing a fresh blank cache record', async () => {
  const { cache, handlers } = fixture({ mutation: async () => Response.json(savedPost) }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Saved work' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  window.location.hash = '#create'; handlers.get('hashchange')(); await harness.settle();
  assert.equal(harness.composer().draft.text, '');
  assert.equal(cache.items.size, 0);
  harness.unmount(); fixture({ cache }); await harness.settle();
  assert.equal(harness.composer().draft.text, '');
});

test('failed durable creation write blocks dispatch and preserves editor instead of losing retry identity', async () => {
  let calls = 0;
  const { cache } = fixture({ mutation: async () => { calls += 1; return Response.json(savedPost); } }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Older cached A' })); await harness.settle();
  const setItem = cache.setItem;
  cache.setItem = () => { throw Error('Quota'); };
  harness.composer().setDraft(current => ({ ...current, text: 'Latest saved B' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  assert.equal(calls, 0);
  assert.equal(harness.composer().draft.text, 'Latest saved B');
  cache.setItem = setItem;
  harness.unmount(); fixture({ cache }); await harness.settle();
  assert.equal(harness.composer().draft.text, 'Older cached A');
  assert.equal(cache.items.size, 1);
});

test('owner bootstrap failure does not hydrate cache into the unauthenticated fallback editor', async () => {
  const cache = storage();
  fixture({ cache }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Private recovery' })); await harness.settle();
  harness.unmount();
  const originalDraft = new Map(cache.items);
  assert.equal(originalDraft.size, 1);
  fixture({ cache });
  globalThis.fetch = async () => Response.json({ error: 'Unauthorized' }, { status: 401 });
  await harness.settle();
  assert.equal(harness.composer(), undefined, 'Unauthenticated users must not receive any editor');
  const afterFailure = new Map(cache.items);
  assert.match(afterFailure.get('lentaro:session-ended'), /^\d{13}$/);
  afterFailure.delete('lentaro:session-ended');
  assert.deepEqual(afterFailure, originalDraft, 'Only the expiry timestamp may change');
});

test('existing-post recovery retains current publication metadata and fresh signed media URLs', async () => {
  const snapshot = { profile: { id: 'owner', displayName: 'Owner' }, posts: [savedPost], media: [{ id: 'image', originalName: 'image.png', mimeType: 'image/png', byteSize: 10, previewUrl: 'https://fixture.invalid/fresh-signature' }], socialAccounts: [] };
  const { cache, handlers } = fixture({ snapshot }); await harness.settle();
  window.location.hash = '#content'; handlers.get('hashchange')(); await harness.settle();
  harness.find('Content').props.editPost({ id: 'saved', text: 'Server version', networks: [], date: '2099-10-04', time: '10:00', status: 'draft', targets: [], mediaIds: [], overrides: {} }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Edited locally', mediaIds: ['image'] })); await harness.settle();
  harness.unmount();
  fixture({ cache, snapshot: { ...snapshot, posts: [{ ...savedPost, status: 'READY', targets: [{ id: 'tg', socialAccountId: 'account', provider: 'telegram', textOverride: null, scheduledAt: '2099-10-04T07:00:00Z', publication: { status: 'PUBLISHED', remoteId: '1', remoteUrl: 'https://t.me/fixture/1', error: null } }] }] } }); await harness.settle();
  assert.equal(harness.composer().draft.id, 'saved');
  assert.equal(harness.composer().draft.text, 'Edited locally');
  assert.equal(harness.composer().draft.targets[0].status, 'published');
  assert.equal(harness.composer().media[0].url, 'https://fixture.invalid/fresh-signature');
});

test('New, Edit, Copy and Media share a cancelable replacement guard; direct editor reopening does not ask', async () => {
  const snapshot = { profile: { id: 'owner', displayName: 'Owner' }, posts: [savedPost], media: [{ id: 'image', originalName: 'image.png', mimeType: 'image/png', byteSize: 10, previewUrl: 'fixture' }], socialAccounts: [] };
  const { handlers } = fixture({ snapshot }); await harness.settle();
  let prompts = 0;
  window.confirm = () => { prompts++; return false; };
  harness.composer().setDraft(current => ({ ...current, text: 'Keep me' })); await harness.settle();
  window.location.hash = '#content'; handlers.get('hashchange')(); await harness.settle();
  const content = harness.find('Content').props;
  content.create(); content.editPost({ ...savedPost, id: 'saved', text: 'Different', networks: [], date: '2099-10-04', time: '10:00', mediaIds: [], overrides: {}, targets: [] });
  content.duplicatePost({ text: 'Duplicate', id: 'saved', networks: [], date: '2099-10-04', time: '10:00', mediaIds: [], overrides: {}, targets: [] });
  window.location.hash = '#media'; handlers.get('hashchange')(); await harness.settle();
  harness.find('MediaLibrary').props.useMedia({ id: 'image' });
  window.location.hash = '#dashboard'; handlers.get('hashchange')(); await harness.settle();
  harness.find('Dashboard').props.createPost();
  assert.equal(prompts, 5);
  harness.find('Dashboard').props.navigate('create'); await harness.settle();
  assert.equal(prompts, 5);
  assert.equal(harness.composer().draft.text, 'Keep me');
  window.confirm = () => { prompts++; return true; };
  window.location.hash = '#content'; handlers.get('hashchange')(); await harness.settle();
  harness.find('Content').props.create(); await harness.settle();
  assert.equal(harness.composer().draft.text, '');
});

test('sessionStorage access failure leaves actual editor usable', async () => {
  fixture();
  Object.defineProperty(window, 'sessionStorage', { get() { throw Error('Blocked'); } });
  await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Still editable' })); await harness.settle();
  assert.equal(harness.composer().draft.text, 'Still editable');
});

test('pending creation blocks editor replacement and preserves edits to the current editor', async () => {
  let resolve;
  const snapshot = { profile: { id: 'owner', displayName: 'Owner' }, posts: [], media: [], socialAccounts: [{ id: 'account', provider: 'telegram', enabled: true, connectionStatus: 'CONNECTED' }] };
  const { cache, handlers } = fixture({ snapshot, mutation: () => new Promise(done => { resolve = done; }) }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Send first' })); await harness.settle();
  const publication = harness.composer().publishNow(harness.composer().draft);
  window.confirm = () => true;
  window.location.hash = '#content'; handlers.get('hashchange')(); await harness.settle();
  harness.find('Content').props.create(); await harness.settle();
  window.location.hash = '#create'; handlers.get('hashchange')(); await harness.settle();
  assert.equal(harness.composer().draft.text, 'Send first', 'replacement must wait for the original acknowledgement');
  harness.composer().setDraft(current => ({ ...current, text: 'Keep second' })); await harness.settle();
  resolve(Response.json(savedPost)); await publication; await harness.settle();
  assert.equal(harness.composer().draft.text, 'Keep second');
  assert.equal(harness.composer().draft.id, 'saved');
  harness.unmount(); fixture({ cache }); await harness.settle();
  assert.equal(harness.composer().draft.text, 'Keep second');
});

test('successful publish-now acknowledgement clears the unchanged editor recovery', async () => {
  const snapshot = { profile: { id: 'owner', displayName: 'Owner' }, posts: [], media: [], socialAccounts: [{ id: 'account', provider: 'telegram', enabled: true, connectionStatus: 'CONNECTED' }] };
  const { cache } = fixture({ snapshot, mutation: async () => Response.json(savedPost) }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text: 'Send unchanged' })); await harness.settle();
  await harness.composer().publishNow(harness.composer().draft); await harness.settle();
  assert.equal(cache.items.size, 0);
  harness.unmount(); fixture({ cache }); await harness.settle();
  assert.equal(harness.composer().draft.text, '');
});

test('actual Library draft reload retries frozen source and key before PATCH without provenance', async () => {
  const requests = [];
  const mutation = async (url, init) => {
    requests.push({ url, key:new Headers(init.headers).get('idempotency-key'), body:JSON.parse(init.body) });
    if (requests.length === 1) throw Error('Lost source creation acknowledgement');
    return Response.json({ ...savedPost, id:'source-post', baseText:JSON.parse(init.body).baseText });
  };
  const { cache } = fixture({ mutation }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text:'Library content', sourceLibraryItemId:'library-source' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  assert.equal(JSON.parse(cache.getItem('planly:pending-create:v1:owner')).input.sourceLibraryItemId, 'library-source');
  harness.unmount(); fixture({ cache, mutation }); await harness.settle();
  assert.equal(harness.composer().draft.sourceLibraryItemId, 'library-source');
  assert.equal(requests.length, 1);
  harness.composer().setDraft(current => ({ ...current, text:'Edited after reload' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(requests[2].url, '/api/posts/source-post');
  assert.equal(requests[2].body.baseText, 'Edited after reload');
  assert.equal('sourceLibraryItemId' in requests[2].body, false);
});

test('actual Library create acknowledgement clears source on retained edits and later PATCH', async () => {
  const requests = []; let finish;
  const mutation = (url, init) => {
    requests.push({ url, body:JSON.parse(init.body) });
    if (requests.length === 1) return new Promise(resolve => { finish = resolve; });
    return Response.json({ ...savedPost, id:'source-post', baseText:JSON.parse(init.body).baseText });
  };
  const { cache } = fixture({ mutation }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text:'Prepared', sourceLibraryItemId:'library-source' })); await harness.settle();
  const saving = harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text:'Edited while saving' })); await harness.settle();
  finish(Response.json({ ...savedPost, id:'source-post', baseText:'Prepared' })); await saving; await harness.settle();
  assert.equal(requests[0].body.sourceLibraryItemId, 'library-source');
  assert.equal(harness.composer().draft.id, 'source-post');
  assert.equal(harness.composer().draft.sourceLibraryItemId, null);
  assert.equal(JSON.parse(cache.getItem('planly:editor:v1:owner')).editor.sourceLibraryItemId, null);
  await harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  assert.equal(requests[1].url, '/api/posts/source-post');
  assert.equal(requests[1].body.baseText, 'Edited while saving');
  assert.equal('sourceLibraryItemId' in requests[1].body, false);
});

test('actual ordinary New, Edit, Copy and unrelated Media replacements clear Library source', async () => {
  const snapshot = { profile:{ id:'owner', displayName:'Owner' }, posts:[savedPost], media:[], socialAccounts:[] };
  const { handlers } = fixture({ snapshot }); await harness.settle();
  window.confirm = () => true;
  const unrelated = { id:'saved', text:'Unrelated content', sourceLibraryItemId:'stale-source', networks:['telegram'],
    date:'2030-01-01', time:'10:00', mediaIds:[], overrides:{}, targets:[], status:'draft' };
  for (const action of ['New', 'Edit', 'Copy', 'Media']) {
    harness.composer().setDraft(current => ({ ...current, id:'', text:'Prepared draft', sourceLibraryItemId:'library-source' })); await harness.settle();
    window.location.hash = action === 'Media' ? '#media' : '#content'; handlers.get('hashchange')(); await harness.settle();
    if (action === 'New') harness.find('Content').props.create();
    if (action === 'Edit') harness.find('Content').props.editPost(unrelated);
    if (action === 'Copy') harness.find('Content').props.duplicatePost(unrelated);
    if (action === 'Media') harness.find('MediaLibrary').props.useMedia({ id:'unrelated-media' });
    await harness.settle();
    assert.equal(harness.composer().draft.sourceLibraryItemId, null, action);
  }
});

test('actual Library publish-now reload preserves original source and frozen timestamp', async () => {
  const snapshot = { profile:{ id:'owner', displayName:'Owner' }, posts:[], media:[], socialAccounts:[{ id:'tg', provider:'telegram', enabled:true, connectionStatus:'CONNECTED' }] };
  const requests = [];
  const mutation = async (url, init) => {
    requests.push({ url, key:new Headers(init.headers).get('idempotency-key'), body:JSON.parse(init.body) });
    if (requests.length === 1) throw Error('Lost response');
    return Response.json({ ...savedPost, id:'source-now' });
  };
  const { cache } = fixture({ snapshot, mutation }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text:'Publish prepared', sourceLibraryItemId:'library-now' })); await harness.settle();
  await harness.composer().publishNow(harness.composer().draft); await harness.settle();
  harness.unmount(); fixture({ cache, snapshot, mutation }); await harness.settle();
  await harness.composer().publishNow(harness.composer().draft); await harness.settle();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.sourceLibraryItemId, 'library-now');
  assert.equal(requests[0].body.status, 'READY');
  assert.deepEqual(requests[1], requests[0]);
});

test('actual definitive Library source rejection preserves recovered editor and permits ordinary New', async () => {
  const mutation = async () => Response.json({ error:'Used library item cannot create another Post', code:'LIBRARY_SOURCE_CONFLICT' }, { status:409 });
  const { cache } = fixture({ mutation }); await harness.settle();
  harness.composer().setDraft(current => ({ ...current, text:'Prepared orphan source content', sourceLibraryItemId:'used-source-with-deleted-post' })); await harness.settle();
  await harness.composer().save(harness.composer().draft, 'draft'); await harness.settle();
  assert.equal(harness.composer().draft.text, 'Prepared orphan source content');
  assert.equal(harness.composer().draft.sourceLibraryItemId, 'used-source-with-deleted-post');
  assert.equal(cache.getItem('planly:pending-create:v1:owner'), null);
  harness.unmount(); const { handlers } = fixture({ cache, mutation }); await harness.settle();
  assert.equal(harness.composer().draft.text, 'Prepared orphan source content');
  assert.equal(harness.composer().draft.sourceLibraryItemId, 'used-source-with-deleted-post');
  window.confirm = () => true;
  window.location.hash = '#content'; handlers.get('hashchange')(); await harness.settle();
  harness.find('Content').props.create(); await harness.settle();
  assert.equal(harness.composer().draft.text, '');
  assert.equal(harness.composer().draft.sourceLibraryItemId, null);
});

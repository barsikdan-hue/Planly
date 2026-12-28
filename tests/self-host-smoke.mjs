// Destructive Redis-loss probe for a fresh, disposable CI Compose stack only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {createHash} from 'node:crypto';
import {collectReleaseCssChecks} from '../scripts/release-css-contract.mjs';

const base = process.env.PLANLY_BASE_URL;
if (process.env.PLANLY_SELF_HOST_TEST !== 'isolated-ci' || base !== 'http://localhost:3000' ||
    !/^planly-qa-[0-9]+-[0-9]+$/.test(process.env.COMPOSE_PROJECT_NAME ?? '') ||
    process.env.PLANLY_TEST_ALLOW_DESTRUCTIVE !== 'disposable-fixture-v1' ||
    !/^[a-f0-9]{64}$/.test(process.env.PLANLY_TEST_FIXTURE_ID ?? '')) {
  throw new Error('DISPOSABLE_FIXTURE_REQUIRED:SELF_HOST_PROFILE');
}
const compose = (...args) => execFileSync('docker', ['compose', '--env-file', '.env.self-host', ...args], {
  encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'],
});
// Check the actual web container's DB and Redis using the same read-only
// admission as direct tests. Stdin avoids adding test code to the runtime image.
const fixtureAdmission = readFileSync(new URL('./helpers/disposable-fixture.mjs', import.meta.url), 'utf8');
function admitComposeFixture() {
  execFileSync('docker', ['compose', '--env-file', '.env.self-host', 'exec', '-T',
    '-e', 'PLANLY_TEST_ALLOW_DESTRUCTIVE', '-e', 'PLANLY_TEST_FIXTURE_ID',
    '-e', 'PLANLY_SELF_HOST_TEST', '-e', 'PLANLY_MULTIUSER_BASE_URL=http://localhost:3000',
    'web', 'node', '--experimental-strip-types', '--input-type=module'], {
    input: fixtureAdmission + "\nawait requireDisposableFixture('self-host');\n",
    timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'],
  });
}
admitComposeFixture();

// Read-only merged image check; inherited base tar layer content is not erased.
const managerPaths = [
  '/usr/local/bin/npm', '/usr/local/bin/npx', '/usr/local/bin/corepack', '/usr/local/bin/yarn', '/usr/local/bin/yarnpkg',
  '/usr/local/bin/pnpm', '/usr/local/bin/pnpx', '/usr/local/lib/node_modules/npm', '/usr/local/lib/node_modules/corepack', '/opt/yarn-v1.22.22',
];
const mergedManagerCheck = compose('exec', '-T', 'web', 'node', '--input-type=module', '-e',
  `import fs from 'node:fs';
   if (process.execPath !== '/usr/local/bin/node' || process.versions.node !== '22.24.0') process.exit(1);
   for (const p of ${JSON.stringify(managerPaths)}) {
     try { fs.lstatSync(p); process.exit(1); } catch (e) { if (e?.code !== 'ENOENT') process.exit(1); }
   }
   process.stdout.write('MERGED_GLOBAL_PACKAGE_MANAGERS_ABSENT');`
).trim();
assert.equal(mergedManagerCheck, 'MERGED_GLOBAL_PACKAGE_MANAGERS_ABSENT');
console.log('PASS merged global package managers absent and Node retained');

// Benign read-only checks on the actual compiled production web fixture.
// No dev server, malformed exploit input, external URL, or provider call.
const imageConfig = compose('exec', '-T', 'web', 'node', '-e',
  "const fs=require('node:fs');const x=JSON.parse(fs.readFileSync('.next/required-server-files.json','utf8'));process.stdout.write(String(fs.existsSync('next.config.ts')&&x.config.images.unoptimized===true));"
).trim();
assert.equal(imageConfig, 'true', 'COMPILED_IMAGE_OPTIMIZER_NOT_DISABLED');
const publicGet = p => fetch(base + p, { redirect: 'error', signal: AbortSignal.timeout(10000) });
const optimizerProbe = await publicGet('/_next/image?url=%2Fsocial-guide%2Fenabled.png&w=64&q=75');
assert.equal(optimizerProbe.status, 404, 'UNUSED_IMAGE_OPTIMIZER_STILL_REACHABLE');
assert.ok(!(optimizerProbe.headers.get('content-type') ?? '').startsWith('image/'));
const favicon = await publicGet('/favicon.svg');
assert.equal(favicon.status, 200);
assert.match(favicon.headers.get('content-type') ?? '', /^image\/svg\+xml/);
assert.deepEqual(Buffer.from(await favicon.arrayBuffer()), readFileSync(new URL('../public/favicon.svg', import.meta.url)));
for (const name of ['input', 'max', 'proof', 'finish', 'enabled']) {
  const image = await publicGet('/social-guide/' + name + '.png');
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type') ?? '', /^image\/png/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), readFileSync(new URL('../public/social-guide/' + name + '.png', import.meta.url)));
}
const publicHome = await publicGet('/');
assert.equal(publicHome.status, 200);
const homeImages = [...(await publicHome.text()).matchAll(/<img\b[^>]*>/gi)].map(x => x[0]);
assert.ok(homeImages.some(x => /\bsrc="\/favicon\.svg"/.test(x)));
assert.ok(homeImages.every(x => !x.includes('/_next/image')));
const guidePage = await publicGet('/help/social-networks');
assert.equal(guidePage.status, 200);
const guideImages = [...(await guidePage.text()).matchAll(/<img\b[^>]*>/gi)].map(x => x[0]);
assert.ok(guideImages.some(x => /\bsrc="\/favicon\.svg"/.test(x)));
assert.ok(guideImages.every(x => !x.includes('/_next/image')));
const compiledGuideSources = [...new Set(guideImages.map(x => /\bsrc="([^"]+)"/.exec(x)?.[1]).filter(x =>
  typeof x === 'string' && /^\/_next\/static\/media\/[A-Za-z0-9_.-]+\.png$/.test(x)))];
assert.equal(compiledGuideSources.length, 5);
for (const src of compiledGuideSources) {
  const image = await publicGet(src);
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type') ?? '', /^image\/png/);
  assert.ok((await image.arrayBuffer()).byteLength > 0);
}
console.log('PASS compiled optimizer disabled and static public image delivery unchanged');

const smoke = phase => execFileSync(process.execPath, ['tests/foundation-smoke.mjs'], {
  env: { ...process.env, PLANLY_SMOKE_PHASE: phase }, encoding: 'utf8', timeout: 60000,
});
console.log(smoke('full').trim());

const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: process.env.PLANLY_OWNER_EMAIL, password: process.env.PLANLY_OWNER_PASSWORD }),
});
assert.equal(login.status, 200);
const cookie = login.headers.get('set-cookie').split(';', 1)[0];
async function api(path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set('cookie', cookie);
  return fetch(`${base}${path}`, { ...init, headers, signal: AbortSignal.timeout(10000) });
}
// Inspect the actual authenticated HTML and HTTP stylesheet assets after packaging.
const page = await api('/');
assert.equal(page.status, 200);
const html = (await page.text()).replace(/<!--[\s\S]*?-->/g, '');
const styles = [...new Set([...html.matchAll(/<link\b[^>]*>/g)].filter(m => /\brel="stylesheet"/.test(m[0])).map(m => /\bhref="([^"]+)"/.exec(m[0])?.[1]))];
assert.ok(styles.length > 0);
const emitted = [];
for (const stylesheet of styles) {
  assert.match(stylesheet ?? '', /^\/_next\/static\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.css$/);
  const response = await api(stylesheet);
  assert.equal(response.status, 200);
  emitted.push({path: stylesheet, css: await response.text()});
}
// The CI runner has no app dependencies. Parse HTTP CSS with the existing web
// container's exact Next PostCSS dependency, feeding public CSS on stdin (no cookies/env).
// Same locked PostCSS8.5.23 as @tailwindcss/postcss; the wrapper is build-only.
const checks = JSON.parse(execFileSync('docker', ['compose', '--env-file', '.env.self-host', 'exec', '-T', 'web', 'node', '--input-type=module', '-e', `
  import {readFileSync} from 'node:fs';
  import {createRequire} from 'node:module';
  const require=createRequire(process.cwd()+'/package.json');
  const nextRequire=createRequire(require.resolve('next/package.json'));
  if(nextRequire('postcss/package.json').version!=='8.5.23') throw new Error('RUNTIME_POSTCSS_VERSION_MISMATCH');
  const postcss=nextRequire('postcss');
  const collect=${collectReleaseCssChecks.toString()};
  console.log(JSON.stringify(collect(JSON.parse(readFileSync(0,'utf8')).map(css=>postcss.parse(css)))));
`], {input: JSON.stringify(emitted.map(asset => asset.css)), encoding: 'utf8', timeout: 10000}));
assert.equal(Object.values(checks).every(Boolean), true, 'SERVED_RELEASE_CSS_MISSING');
console.log(JSON.stringify({code: 'SERVED_RELEASE_CSS_OK', assets: emitted.map(({path, css}) => ({path, bytes: Buffer.byteLength(css), sha256: createHash('sha256').update(css).digest('hex')})), checks}));
const libraryInput = { title: null, text: 'isolated durable Library intent', mediaIds: [] };
const libraryKey = crypto.randomUUID(), deletedLibraryKey = crypto.randomUUID();
const createLibrary = key => api('/api/library-items', { method: 'POST',
  headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(libraryInput) });
const libraryResponse = await createLibrary(libraryKey);
assert.equal(libraryResponse.status, 201);
const libraryItem = await libraryResponse.json();
const libraryReplay = await createLibrary(libraryKey);
assert.equal(libraryReplay.status, 201); assert.equal((await libraryReplay.json()).id, libraryItem.id);
const terminalResponse = await createLibrary(deletedLibraryKey);
assert.equal(terminalResponse.status, 201);
const terminalItem = await terminalResponse.json();
assert.equal((await api(`/api/library-items/${terminalItem.id}`, { method: 'DELETE' })).status, 204);
const terminalReplay = await createLibrary(deletedLibraryKey);
assert.equal(terminalReplay.status, 410); assert.equal((await terminalReplay.json()).code, 'LIBRARY_CREATION_RESULT_DELETED');
console.log('PASS keyed Library replay and terminal history before restart');
async function waitFor(check, message, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(message);
}
async function schedule(delay) {
  const response = await api('/api/posts', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseText: 'isolated scheduler runtime smoke', status: 'READY', mediaIds: [],
      targets: [{ provider: 'telegram', textOverride: null, scheduledAt: new Date(Date.now() + delay).toISOString() }] }),
  });
  assert.equal(response.status, 201);
  return response.json();
}
function publication(postId) {
  const code = `import { eq } from 'drizzle-orm';
    import { getDb, closeDb } from './db/index.ts';
    import { publications } from './db/schema.ts';
    const rows = await getDb().select().from(publications).where(eq(publications.postId, ${JSON.stringify(postId)}));
    console.log(JSON.stringify(rows[0])); await closeDb();`;
  return JSON.parse(compose('exec', '-T', 'worker', 'node', '--experimental-strip-types', '--input-type=module', '-e', code));
}

const future = await schedule(300000);
const before = publication(future.id);
assert.equal(before.status, 'SCHEDULED');
assert.equal(before.attemptCount, 0);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const form = new FormData();
form.set('file', new File([png], 'restart.png', { type: 'image/png' }));
const upload = await api('/api/media', { method: 'POST', body: form });
assert.equal(upload.status, 201);
const media = await upload.json();

function workerMediaBytes(mediaId) {
  const code = `import { eq } from 'drizzle-orm';
    import { getDb, closeDb } from './db/index.ts';
    import { mediaAssets } from './db/schema.ts';
    import { readMediaObjectBytes } from './lib/server/storage.ts';
    const [asset] = await getDb().select().from(mediaAssets).where(eq(mediaAssets.id, ${JSON.stringify(mediaId)}));
    console.log(Buffer.from(await readMediaObjectBytes(asset.storageKey, asset.byteSize)).toString('base64'));
    await closeDb();`;
  return Buffer.from(compose('exec', '-T', 'worker', 'node', '--experimental-strip-types', '--input-type=module', '-e', code).trim(), 'base64');
}
assert.deepEqual(workerMediaBytes(media.id), png, 'worker must read the actual private media bytes before provider handoff');
console.log('PASS actual worker reads private object bytes');

compose('stop', 'worker');
assert.equal(compose('exec', '-T', 'redis', 'redis-cli', 'FLUSHDB').trim(), 'OK');
compose('down'); // Named volumes intentionally preserved.
compose('up', '-d', '--wait', '--wait-timeout', '120');
await waitFor(async () => (await fetch(`${base}/api/health`)).ok, 'web did not recover');
admitComposeFixture();

const snapshot = await (await api('/api/bootstrap')).json();
const restartedLibrary = await createLibrary(libraryKey);
assert.equal(restartedLibrary.status, 201); assert.equal((await restartedLibrary.json()).id, libraryItem.id);
assert.equal(snapshot.libraryItems.filter(item => item.id === libraryItem.id).length, 1);
const restartedTerminal = await createLibrary(deletedLibraryKey);
assert.equal(restartedTerminal.status, 410); assert.equal((await restartedTerminal.json()).code, 'LIBRARY_CREATION_RESULT_DELETED');
assert.equal(snapshot.libraryItems.some(item => item.id === terminalItem.id), false);
console.log('PASS Library intent mapping and terminal history survive full stack recreation');
assert.ok(snapshot.posts.some(post => post.id === future.id), 'schedule must survive full stack recreation');
const restoredMedia = snapshot.media.find(item => item.id === media.id);
assert.ok(restoredMedia, 'media metadata must survive');
assert.deepEqual(workerMediaBytes(media.id), png, 'worker private media access must survive stack recreation');
assert.deepEqual(Buffer.from(await (await api(restoredMedia.previewUrl)).arrayBuffer()), png, 'media bytes must survive');
const recovered = publication(future.id);
assert.equal(recovered.id, before.id);
assert.equal(recovered.attemptCount, 0, 'restart must not publish future jobs early');
assert.equal(compose('exec', '-T', 'redis', 'redis-cli', 'EXISTS', `bull:planly-publications:${recovered.id}`).trim(), '1', 'startup reconciliation must restore missing Redis job');
console.log('PASS stack recreation, PostgreSQL/media persistence and Redis-loss reconciliation');

const due = await schedule(2000);
await waitFor(async () => publication(due.id)?.status === 'FAILED', 'worker did not process the due job');
const processed = publication(due.id);
assert.equal(processed.providerErrorCode, 'PROVIDER_NOT_IMPLEMENTED');
assert.equal(processed.attemptCount, 1);
assert.equal(processed.providerRemoteId, null, 'unimplemented provider cannot claim publication success');
assert.match(compose('logs', '--no-color', 'worker'), /Planly publication worker started/);
console.log('PASS real worker runtime and honest unsupported-provider result');

for (const id of [future.id, due.id]) assert.equal((await api(`/api/posts/${id}`, { method: 'DELETE' })).status, 204);
assert.equal((await api(`/api/library-items/${libraryItem.id}`, { method: 'DELETE' })).status, 204);
assert.equal((await api(`/api/media/${media.id}`, { method: 'DELETE' })).status, 204);

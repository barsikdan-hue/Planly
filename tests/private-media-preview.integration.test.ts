import './helpers/require-disposable-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as mediaRoute from '../app/api/media/[id]/route.ts';
import { closeDb, getDb } from '../db/index.ts';
import { mediaAssets, sessions, users } from '../db/schema.ts';
import { createOwnerSession, SESSION_COOKIE_NAME } from '../lib/server/auth/session.ts';
import { listMediaAssetsWithPreview } from '../lib/server/media.ts';

test('private preview requires a current owner session and bounds each byte request', async () => {
  const database = new URL(process.env.DATABASE_URL!);
  assert.ok(['127.0.0.1', 'localhost'].includes(database.hostname) &&
    ['/planly_test', '/private_preview_test'].includes(database.pathname));
  const owner = randomUUID(), outsider = randomUUID(), admin = randomUUID(), mediaId = randomUUID();
  const data = Buffer.from('0123456789');
  const requests: (string | undefined)[] = [];
  const storage = createServer((request, response) => {
    requests.push(request.headers.range);
    if (request.headers.range === 'bytes=2-4') {
      response.writeHead(206, { 'content-range': 'bytes 2-4/10' });
      response.end(data.subarray(2, 5));
    } else {
      response.end(data);
    }
  });
  await new Promise<void>(resolve => storage.listen(0, '127.0.0.1', resolve));
  const port = (storage.address() as { port: number }).port;
  const previous = {...process.env};
  Object.assign(process.env, {
    S3_ENDPOINT: 'http://127.0.0.1:' + port, S3_PUBLIC_ENDPOINT: 'https://storage.example.test',
    S3_REGION: 'test-region', S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'fixture',
    S3_SECRET_ACCESS_KEY: 'synthetic-only',
    LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'false', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'false',
  });
  const db = getDb();
  try {
    await db.insert(users).values([owner, outsider, admin].map(id => ({
      id, email: id + '@example.test', displayName: 'Media preview', role: id === admin ? 'ADMIN' as const : 'USER' as const,
      authInitialized: true, accessState: 'ACTIVE' as const,
    })));
    await db.insert(mediaAssets).values({ id: mediaId, userId: owner, storageKey: 'fixture/private.mp4',
      originalName: 'preview.mp4', mimeType: 'video/mp4', byteSize: data.length, checksum: 'fixture' });
    const [preview] = await listMediaAssetsWithPreview(owner);
    assert.equal(preview.previewUrl, '/api/media/' + mediaId);
    assert.deepEqual(await listMediaAssetsWithPreview(outsider), []);
    const tokens = await Promise.all([owner, outsider, admin].map(id => createOwnerSession(id)));
    const read = (token?: string, range?: string) => {
      const headers = new Headers();
      if (token) headers.set('cookie', SESSION_COOKIE_NAME + '=' + token);
      if (range) headers.set('range', range);
      return mediaRoute.GET(new Request('https://lentaro.example.test' + preview.previewUrl, { headers }),
        { params: Promise.resolve({ id: mediaId }) });
    };
    assert.equal((await read()).status, 401);
    for (const token of tokens.slice(1)) assert.equal((await read(token, 'bytes=2-4')).status, 404);
    assert.equal((await read(tokens[0], 'bytes=10-')).status, 416);
    assert.deepEqual(requests, []);
    const response = await read(tokens[0]);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
    const partial = await read(tokens[0], 'bytes=2-4');
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 2-4/10');
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), data.subarray(2, 5));
    await db.delete(mediaAssets).where(eq(mediaAssets.id, mediaId));
    assert.equal((await read(tokens[0])).status, 404);
    await db.delete(sessions).where(eq(sessions.userId, owner));
    assert.equal((await read(tokens[0])).status, 401);
    assert.deepEqual(requests, [undefined, 'bytes=2-4']);
  } finally {
    try {
      await db.delete(mediaAssets).where(eq(mediaAssets.id, mediaId));
      for (const id of [owner, outsider, admin]) await db.delete(users).where(eq(users.id, id));
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
      await closeDb();
      await new Promise<void>(resolve => storage.close(() => resolve()));
    }
  }
});

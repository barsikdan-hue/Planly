import './helpers/require-disposable-fixture.ts';
import { testEvidence } from './helpers/legal-fixture.ts';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { accountMailOutbox, users } from '../db/schema.ts';
import { createAccountHandler } from '../lib/server/auth/account-http.ts';
import { openAccountMail } from '../lib/server/auth/mail-envelope.ts';
import { POST as completeReset } from '../app/api/auth/reset-password/route.ts';
import { POST as login } from '../app/api/auth/login/route.ts';

test('M2 endpoints protect origins, hide account existence, and require verified email for login', async () => {
  const dbUrl = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(dbUrl.hostname) && dbUrl.pathname === '/planly_test');
  const legal = testEvidence();
  const db = getDb(), key = randomBytes(32);
  const origin = 'https://lentaro.example.test', email = randomUUID() + '@example.test';
  const password = 'm2-synthetic-password';
  const env = {
    LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'false',
    LENTARO_BILLING_ENFORCEMENT_ENABLED: 'false',
    PLANLY_PUBLIC_ORIGIN: origin,
    ACCOUNT_MAIL_ENCRYPTION_KEY: key.toString('base64'),
    ACCOUNT_MAIL_KEY_VERSION: '1',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const ip = randomUUID();
  const request = (body: object, requestOrigin = origin) => new Request(origin + '/api/auth/probe', {
    method: 'POST', headers: { origin: requestOrigin, 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  });
  const register = createAccountHandler('register'), reset = createAccountHandler('requestReset'), verify = createAccountHandler('verify');
  Object.assign(process.env, env);
  try {
    assert.equal((await register(request({ email, password }))).status, 404);
    process.env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED = 'true';
    assert.equal((await register(request({ email, password }))).status, 503);
    process.env.LENTARO_BILLING_ENFORCEMENT_ENABLED = 'true';
    assert.equal((await register(request({ email, password }, 'https://foreign.example.test'))).status, 403);
    assert.equal((await register(request({ email, password: 'a'.repeat(4200) }))).status, 413);
    assert.equal((await register(request({ email, password, role: 'ADMIN' }))).status, 422);
    const signup = await register(request({ email, password, legal }));
    assert.equal(signup.status, 202);
    assert.equal(signup.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await signup.json(), { accepted: true });
    const duplicate = await register(request({ email, password, legal }));
    assert.equal(duplicate.status, 202);
    assert.deepEqual(await duplicate.json(), { accepted: true });
    const unknownReset = await reset(request({ email: randomUUID() + '@example.test' }));
    const unverifiedReset = await reset(request({ email }));
    assert.equal(unknownReset.status, 202);
    assert.equal(unverifiedReset.status, 202);
    assert.deepEqual(await unknownReset.json(), await unverifiedReset.json());
    const denied = await login(request({ email, password }));
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, 'EMAIL_VERIFICATION_REQUIRED');
    assert.equal(denied.headers.get('set-cookie'), null);
    const [user] = await db.select().from(users).where(eq(users.email, email));
    assert.equal(user.displayName, email.split('@')[0].slice(0, 40));
    const [mail] = await db.select().from(accountMailOutbox).where(eq(accountMailOutbox.userId, user.id));
    assert.ok(mail.envelope);
    const content = openAccountMail(mail.envelope, { userId: user.id, tokenId: mail.tokenId, purpose: mail.purpose,
      recipientHash: mail.recipientHash, expiresAt: mail.expiresAt.toISOString() }, key);
    const link = new URL(content.text.split('\n')[1]);
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    assert.ok(token);
    assert.equal((await verify(request({ token }))).status, 200);
    assert.equal((await verify(request({ token }))).status, 410);
    const signedIn = await login(request({ email, password }));
    assert.equal(signedIn.status, 200);
    assert.match(signedIn.headers.get('set-cookie') ?? '', /HttpOnly/i);

    assert.equal((await reset(request({ email }))).status, 202);
    const [resetMail] = await db.select().from(accountMailOutbox).where(and(
      eq(accountMailOutbox.userId, user.id), eq(accountMailOutbox.purpose, 'RESET_PASSWORD'),
    ));
    assert.ok(resetMail.envelope);
    const resetContent = openAccountMail(resetMail.envelope, {
      userId: user.id, tokenId: resetMail.tokenId, purpose: resetMail.purpose,
      recipientHash: resetMail.recipientHash, expiresAt: resetMail.expiresAt.toISOString(),
    }, key);
    const resetLink = new URL(resetContent.text.split('\n')[1]);
    assert.equal(resetLink.origin, origin);
    assert.equal(resetLink.pathname, '/reset-password');
    assert.equal(resetLink.search, '');
    const resetToken = new URLSearchParams(resetLink.hash.slice(1)).get('token');
    assert.ok(resetToken);
    const newPassword = 'm2-synthetic-replacement';
    assert.equal((await completeReset(request({ token: resetToken, password: newPassword }))).status, 200);
    assert.equal((await completeReset(request({ token: resetToken, password: newPassword }))).status, 410);
    assert.equal((await login(request({ email, password }))).status, 401);
    assert.equal((await login(request({ email, password: newPassword }))).status, 200);
  } finally {
    await db.delete(users).where(eq(users.email, email));
    await closeDb();
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
});

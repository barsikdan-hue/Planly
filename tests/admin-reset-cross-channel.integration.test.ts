import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { getDb, closeDb } from '../db/index.ts';
import { accountActionTokens, accountEmailVerifications, accountMailOutbox, loginRateLimits, passwordResetTokens, sessions, users } from '../db/schema.ts';
import { POST as adminAction } from '../app/api/admin/users/[id]/route.ts';
import { POST as adminReset } from '../app/api/auth/password-reset/route.ts';
import { POST as emailReset } from '../app/api/auth/reset-password/route.ts';
import { POST as requestReset } from '../app/api/auth/request-password-reset/route.ts';
import { queueAccountAction } from '../lib/server/auth/account-actions.ts';
import { openAccountMail } from '../lib/server/auth/mail-envelope.ts';
import { createOwnerSession, getOwnerBySessionToken } from '../lib/server/auth/session.ts';
import { hashOwnerPassword, verifyOwnerPassword } from '../lib/server/auth/password.ts';

const db = getDb();
after(closeDb);
const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const originalPassword = 'synthetic-initial-password';
const adminPassword = 'synthetic-admin-replacement';
const mailPassword = 'synthetic-email-replacement';
const origin = 'https://lentaro.example.test';

for (const order of ['admin-first', 'email-first', 'concurrent'] as const) {
  test('native cross-channel reset: ' + order, async () => {
    const id = 'reset-target-' + randomUUID(), adminId = 'reset-admin-' + randomUUID(), otherId = 'reset-other-' + randomUUID();
    const email = id + '@example.test', adminEmail = adminId + '@example.test', otherEmail = otherId + '@example.test';
    const ip = 'synthetic-reset-' + randomUUID();
    const key = randomBytes(32);
    const config = { origin, key, keyVersion: 'fixture' };
    const env = {
      OWNER_EMAIL: adminEmail,
      LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true',
      PLANLY_PUBLIC_ORIGIN: origin, ACCOUNT_MAIL_ENCRYPTION_KEY: key.toString('base64'), ACCOUNT_MAIL_KEY_VERSION: config.keyVersion,
    };
    const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
    const budgets = [digest('m2-account:ip:' + ip), digest('m2-account:email:' + email), digest('invitations:' + ip)];
    const originalFetch = globalThis.fetch;
    let networkCalls = 0;
    globalThis.fetch = async () => { networkCalls++; throw new Error('Unexpected non-fixture network'); };
    Object.assign(process.env, env);
    const request = (path: string, body: object, cookie?: string) => new Request(origin + path, {
      method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
        'x-forwarded-for': ip, ...(cookie ? { cookie: 'planly_session=' + cookie } : {}) },
      body: JSON.stringify(body),
    });
    try {
      const initialHash = await hashOwnerPassword(originalPassword);
      await db.insert(users).values([
        { id, email, displayName: 'Synthetic target', role: 'USER', authInitialized: true, accessState: 'ACTIVE', sessionVersion: 5, passwordHash: initialHash },
        { id: adminId, email: adminEmail, displayName: 'Synthetic admin', role: 'ADMIN', authInitialized: true, accessState: 'ACTIVE' },
        { id: otherId, email: otherEmail, displayName: 'Synthetic other', role: 'USER', authInitialized: true, accessState: 'ACTIVE' },
      ]);
      await db.insert(accountEmailVerifications).values({ userId: id, verifiedAt: new Date() });
      const token = await createOwnerSession(adminId), oldSession = await createOwnerSession(id);
      // Unrelated pending proofs must survive the password change.
      await db.transaction(async tx => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, id)).for('update');
        await queueAccountAction(tx, { id, email }, 'VERIFY_EMAIL', config);
      });
      await db.transaction(async tx => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, otherId)).for('update');
        await queueAccountAction(tx, { id: otherId, email: otherEmail }, 'RESET_PASSWORD', config);
      });
      const issue = await adminAction(request('/api/admin/users/' + id, { action: 'reset-password' }, token), { params: Promise.resolve({ id }) });
      assert.equal(issue.status, 200);
      const adminBearer: unknown = (await issue.json()).resetToken;
      assert.ok(typeof adminBearer === 'string' && adminBearer.length === 43);
      assert.equal((await requestReset(request('/api/auth/request-password-reset', { email }))).status, 202);
      const [emailRow] = await db.select().from(accountMailOutbox).where(and(eq(accountMailOutbox.userId, id), eq(accountMailOutbox.purpose, 'RESET_PASSWORD')));
      assert.ok(emailRow?.envelope);
      const message = openAccountMail(emailRow.envelope, { userId: id, tokenId: emailRow.tokenId,
        purpose: emailRow.purpose, recipientHash: emailRow.recipientHash, expiresAt: emailRow.expiresAt.toISOString() }, key);
      const emailBearer = new URLSearchParams(new URL(message.text.split('\n')[1]).hash.slice(1)).get('token');
      assert.ok(emailBearer && emailBearer.length === 43);
      for (const bearer of [adminBearer, emailBearer]) {
        budgets.push(digest('invitations-token:' + digest(bearer)), digest('m2-account:token:' + bearer));
      }
      const callAdmin = () => adminReset(request('/api/auth/password-reset', { token: adminBearer, password: adminPassword }));
      const callMail = () => emailReset(request('/api/auth/reset-password', { token: emailBearer, password: mailPassword }));
      let winningPassword: string;
      if (order === 'concurrent') {
        const [a, b] = await Promise.all([callAdmin(), callMail()]);
        assert.deepEqual([a.status, b.status].sort(), [200, 410]);
        winningPassword = a.status === 200 ? adminPassword : mailPassword;
      } else {
        const winner = order === 'admin-first' ? await callAdmin() : await callMail();
        assert.equal(winner.status, 200);
        winningPassword = order === 'admin-first' ? adminPassword : mailPassword;
      }
      const [afterReset] = await db.select().from(users).where(eq(users.id, id));
      assert.equal(afterReset.sessionVersion, 6);
      assert.equal(afterReset.role, 'USER');
      assert.equal(afterReset.accessState, 'ACTIVE');
      assert.ok(await verifyOwnerPassword(winningPassword, afterReset.passwordHash!));
      assert.equal(await verifyOwnerPassword(originalPassword, afterReset.passwordHash!), false);
      assert.equal(await getOwnerBySessionToken(oldSession), null);
      const newSession = await createOwnerSession(id);
      assert.equal((await callMail()).status, 410);
      assert.equal((await callAdmin()).status, 410);
      // The compatibility route must not allow the old email bearer either.
      assert.equal((await adminReset(request('/api/auth/password-reset', { token: emailBearer, password: mailPassword }))).status, 410);
      assert.equal((await getOwnerBySessionToken(newSession))?.id, id);
      const [final] = await db.select().from(users).where(eq(users.id, id));
      assert.equal(final.sessionVersion, 6);
      assert.equal(final.passwordHash, afterReset.passwordHash);
      assert.equal((await db.select().from(passwordResetTokens).where(eq(passwordResetTokens.userId, id))).length, 0);
      assert.equal((await db.select().from(accountActionTokens).where(and(eq(accountActionTokens.userId, id),
        eq(accountActionTokens.purpose, 'RESET_PASSWORD'), isNull(accountActionTokens.consumedAt)))).length, 0);
      const [invalidated] = await db.select().from(accountMailOutbox).where(eq(accountMailOutbox.id, emailRow.id));
      assert.equal(invalidated.status, 'INVALIDATED');
      assert.equal(invalidated.envelope, null);
      for (const [userId, purpose] of [[id, 'VERIFY_EMAIL'], [otherId, 'RESET_PASSWORD']] as const) {
        const [remaining] = await db.select().from(accountActionTokens).where(and(eq(accountActionTokens.userId, userId), eq(accountActionTokens.purpose, purpose)));
        assert.equal(remaining.consumedAt, null);
        const [pending] = await db.select().from(accountMailOutbox).where(eq(accountMailOutbox.tokenId, remaining.id));
        assert.equal(pending.status, 'PENDING');
        assert.ok(pending.envelope);
      }
      assert.equal(networkCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      try {
        await db.delete(loginRateLimits).where(inArray(loginRateLimits.keyHash, budgets));
        await db.delete(users).where(inArray(users.id, [id, adminId, otherId]));
      } finally {
        for (const [name, value] of Object.entries(previous))
          if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
}

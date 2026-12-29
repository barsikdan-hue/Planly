import './helpers/require-disposable-fixture.ts';
import { testEvidence } from './helpers/legal-fixture.ts';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { accountActionTokens, accountEmailVerifications, accountMailOutbox, users } from '../db/schema.ts';
import { consumeAccountAction, registerAccount, requestAccountMail } from '../lib/server/auth/account-actions.ts';
import { getOwnerEmail } from '../lib/server/env.ts';
import { openAccountMail } from '../lib/server/auth/mail-envelope.ts';
import { verifyOwnerPassword } from '../lib/server/auth/password.ts';
import type { AccountPurpose } from '../lib/contracts/account.ts';

test('account actions reserve owner, issue one proof, and reset without unblocking', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const db = getDb();
  const email = 'm2-' + randomUUID() + '@example.test';
  const password = 'first-fixture-password', replacement = 'replacement-fixture-password';
  const config = { origin: 'https://lentaro.example.test', key: randomBytes(32), keyVersion: '1' };
  const ownerEmail = getOwnerEmail();
  const ownerBefore = await db.select({ id: users.id, updatedAt: users.updatedAt }).from(users).where(eq(users.email, ownerEmail));
  const pendingToken = async (id: string, purpose: AccountPurpose) => {
    const [row] = await db.select().from(accountMailOutbox).innerJoin(accountActionTokens,
      eq(accountActionTokens.id, accountMailOutbox.tokenId)).where(and(eq(accountMailOutbox.userId, id),
      eq(accountMailOutbox.purpose, purpose), isNull(accountActionTokens.consumedAt)));
    assert.ok(row.account_mail_outbox.envelope);
    const { userId, tokenId, recipientHash, expiresAt, envelope } = row.account_mail_outbox;
    const content = openAccountMail(envelope, { userId, tokenId, purpose, recipientHash, expiresAt: expiresAt.toISOString() }, config.key);
    const link = new URL(content.text.split('\n')[1]);
    assert.equal(link.origin, config.origin);
    assert.equal(link.search, '');
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    assert.ok(token);
    assert.notEqual(token, row.account_action_tokens.tokenHash);
    return token;
  };
  try {
    assert.deepEqual(await registerAccount(ownerEmail, password, config, testEvidence()), { accepted: true });
    assert.deepEqual(await db.select({ id: users.id, updatedAt: users.updatedAt }).from(users).where(eq(users.email, ownerEmail)), ownerBefore);
    await Promise.all([registerAccount(email, password, config, testEvidence()), registerAccount(email.toUpperCase(), password, config, testEvidence())]);
    const owners = await db.select().from(users).where(eq(users.email, email));
    assert.equal(owners.length, 1);
    const id = owners[0].id;
    assert.equal((await db.select().from(accountMailOutbox).where(eq(accountMailOutbox.userId, id))).length, 1);
    const original = await pendingToken(id, 'VERIFY_EMAIL');
    assert.deepEqual(await requestAccountMail(email, 'VERIFY_EMAIL', config, 'wrong-fixture-password'), { accepted: true });
    assert.equal(await pendingToken(id, 'VERIFY_EMAIL'), original);
    await requestAccountMail(email, 'VERIFY_EMAIL', config, password);
    const proof = await pendingToken(id, 'VERIFY_EMAIL');
    assert.notEqual(proof, original);
    assert.equal(await consumeAccountAction('VERIFY_EMAIL', original), 'INVALID');
    assert.deepEqual((await Promise.all([consumeAccountAction('VERIFY_EMAIL', proof), consumeAccountAction('VERIFY_EMAIL', proof)])).sort(),
      ['CONSUMED', 'INVALID']);
    assert.equal((await db.select().from(accountEmailVerifications).where(eq(accountEmailVerifications.userId, id))).length, 1);
    await db.update(users).set({ accessState: 'BLOCKED' }).where(eq(users.id, id));
    await requestAccountMail(email, 'RESET_PASSWORD', config);
    const reset = await pendingToken(id, 'RESET_PASSWORD');
    assert.deepEqual((await Promise.all([consumeAccountAction('RESET_PASSWORD', reset, replacement),
      consumeAccountAction('RESET_PASSWORD', reset, replacement)])).sort(), ['CONSUMED', 'INVALID']);
    const [updated] = await db.select().from(users).where(eq(users.id, id));
    assert.equal(updated.accessState, 'BLOCKED');
    assert.equal(updated.sessionVersion, owners[0].sessionVersion + 1);
    assert.ok(await verifyOwnerPassword(replacement, updated.passwordHash!));
    const all = await db.select().from(accountMailOutbox).where(inArray(accountMailOutbox.userId, [id]));
    assert.ok(all.every(row => row.envelope === null && row.status === 'INVALIDATED'));
  } finally {
    await db.delete(users).where(eq(users.email, email));
    await closeDb();
  }
});

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { openAccountMail, sealAccountMail } from '../lib/server/auth/mail-envelope.ts';
import type { AccountMail, MailBinding } from '../lib/contracts/account.ts';

const mail: AccountMail = { id: 'm1', to: 'agent@example.test', subject: 'Confirm', text: 'private-test-token' };
const binding: MailBinding = {
  userId: 'u1', tokenId: 't1', purpose: 'VERIFY_EMAIL',
  recipientHash: createHash('sha256').update(mail.to).digest('hex'),
  expiresAt: '2026-12-10T00:00:00.000Z',
};
const key = randomBytes(32);

test('mail payload is private and each envelope uses a fresh nonce', () => {
  const first = sealAccountMail(mail, binding, key);
  const second = sealAccountMail(mail, binding, key);
  assert.notEqual(first.nonce, second.nonce);
  assert.doesNotMatch(JSON.stringify(first), /private-test-token|agent@example/);
  assert.deepEqual(openAccountMail(first, binding, key), mail);
});

test('rejects altered keys, ciphertext, tags, and every changed binding field', () => {
  const envelope = sealAccountMail(mail, binding, key);
  assert.throws(() => openAccountMail(envelope, binding, randomBytes(32)));
  for (const field of ['ciphertext', 'tag', 'nonce'] as const) {
    const data = Buffer.from(envelope[field], 'base64');
    data[0] ^= 1;
    assert.throws(() => openAccountMail({ ...envelope, [field]: data.toString('base64') }, binding, key));
  }
  for (const altered of [
    { userId: 'u2' }, { tokenId: 't2' }, { purpose: 'RESET_PASSWORD' as const },
    { recipientHash: '0'.repeat(64) }, { expiresAt: '2026-12-11T00:00:00.000Z' },
  ]) {
    assert.throws(() => openAccountMail(envelope, { ...binding, ...altered }, key));
  }
});

test('rejects mismatched recipients and oversized UTF-8 mail', () => {
  assert.throws(() => sealAccountMail({ ...mail, to: 'another@example.test' }, binding, key));
  assert.throws(() => sealAccountMail({ ...mail, text: 'я'.repeat(5000) }, binding, key));
});

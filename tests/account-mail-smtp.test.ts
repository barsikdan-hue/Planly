import { startAccountMailWorker } from '../lib/server/auth/mail-worker.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountMail, AccountSmtpConfig } from '../lib/contracts/account.ts';
import { accountSmtpOptions, createSmtpMailTransport } from '../lib/server/auth/mail-smtp.ts';

const config: AccountSmtpConfig = { host: 'smtp.example.test', port: 587, username: 'test', password: 'fixture', from: 'sender@example.test' };
const mail: AccountMail = { id: 'm1', to: 'recipient@example.test', subject: 'Synthetic subject', text: 'Synthetic test body' };

test('SMTP enforces authenticated TLS, restricted content and bounded socket timeouts', () => {
  const startTls = accountSmtpOptions(config);
  assert.equal(startTls.requireTLS, true);
  assert.equal(startTls.secure, false);
  assert.equal(startTls.tls.rejectUnauthorized, true);
  assert.equal(startTls.disableFileAccess, true);
  assert.equal(startTls.disableUrlAccess, true);
  assert.equal(startTls.logger, false);
  assert.equal(startTls.debug, false);
  for (const timeout of [startTls.connectionTimeout, startTls.greetingTimeout, startTls.socketTimeout]) assert.equal(timeout, 10_000);
  const implicit = accountSmtpOptions({ ...config, port: 465 });
  assert.equal(implicit.secure, true);
  assert.equal(implicit.requireTLS, false);
  assert.throws(() => accountSmtpOptions({ ...config, from: 'someone@example.test,b@example.test' }));
});

test('SMTP requires the expected receipt and preserves an ambiguous connection outcome', async () => {
  let calls = 0;
  const accepted = createSmtpMailTransport(config, () => ({ async sendMail(input) {
    calls++;
    assert.deepEqual(input.to, { name: '', address: mail.to });
    return { accepted: [mail.to], rejected: [] };
  } }));
  assert.equal(await accepted.send(mail), 'ACCEPTED');
  assert.equal(await accepted.send({ ...mail, to: 'a@example.test,b@example.test' }), 'REJECTED');
  assert.equal(calls, 1);
  const signal = (error: Error) => createSmtpMailTransport(config, () => ({ async sendMail() { throw error; } }));
  assert.equal(await signal(Object.assign(new Error('SMTP said no'), { responseCode: 550 })).send(mail), 'REJECTED');
  assert.equal(await signal(new Error('Connection lost after DATA')).send(mail), 'UNKNOWN');
  const unconfirmed = createSmtpMailTransport(config, () => ({ async sendMail() { return { accepted: ['other@example.test'], rejected: [] }; } }));
  assert.equal(await unconfirmed.send(mail), 'UNKNOWN');
});

test('mail worker stays off for legacy and rejects incomplete M2 configuration', () => {
  assert.equal(startAccountMailWorker({}), undefined);
  assert.throws(() => startAccountMailWorker({
    LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true',
  }), /ACCOUNT_MAIL_CONFIG_UNAVAILABLE/);
  assert.throws(() => startAccountMailWorker({
    LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true',
    LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true',
    ACCOUNT_MAIL_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
    ACCOUNT_MAIL_KEY_VERSION: '1',
    ACCOUNT_SMTP_PORT: '25',
  }), /ACCOUNT_MAIL_CONFIG_UNAVAILABLE/);
});

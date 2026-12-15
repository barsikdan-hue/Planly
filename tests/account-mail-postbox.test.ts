import { accountTransport } from '../lib/server/auth/mail-worker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPostboxTransport } from '../lib/server/auth/mail-postbox.ts';

const config = { ACCOUNT_POSTBOX_KEY_ID: 'testid', ACCOUNT_POSTBOX_SECRET: 'testsecret', ACCOUNT_POSTBOX_FROM: 'sender@example.test' };
const mail = { id: '1', to: 'user@example.test', subject: 'Почта', text: 'Тест' };

test('Postbox signs a single recipient request and requires a receipt', async () => {
  let calls = 0;
  const client = createPostboxTransport(config, async (url, init) => {
    calls++;
    assert.equal(url, 'https://postbox.cloud.yandex.net/v2/email/outbound-emails');
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.ok(headers.get('Authorization')?.endsWith('Signature=28b065313df1b90da9666531452995d8137daaff0c2dc93923a4a1d3e9008f8d'));
    assert.deepEqual(JSON.parse(String(init?.body)).Destination.ToAddresses, [mail.to]);
    return Response.json({ MessageId: 'receipt' });
  }, () => new Date('2026-12-15T12:00:00Z'));
  assert.equal(await client.send(mail), 'ACCEPTED');
  assert.equal(await client.send({ ...mail, to: 'a@b,c@d' }), 'REJECTED');
  assert.equal(calls, 1);
});

test('Postbox does not retry or disclose ambiguous results', async () => {
  for (const [status, expected] of [[400,'REJECTED'],[403,'REJECTED'],[200,'UNKNOWN'],[503,'UNKNOWN'],[0,'UNKNOWN']] as const) {
    let calls = 0;
    const client = createPostboxTransport(config, async () => {
      calls++;
      if (!status) throw Error('private');
      return Response.json({ error: 'private' }, {status});
    });
    assert.equal(await client.send(mail), expected);
    assert.equal(calls, 1);
  }
  assert.throws(() => createPostboxTransport({...config, ACCOUNT_POSTBOX_SECRET:''}), /CONFIG_UNAVAILABLE/);
});

test('Postbox is opt-in and configuration errors cannot trigger SMTP fallback', () => {
  const smtp = { ACCOUNT_SMTP_HOST: 'smtp.example.test', ACCOUNT_SMTP_PORT: '465',
    ACCOUNT_SMTP_USERNAME: 'example', ACCOUNT_SMTP_PASSWORD: 'fixture', ACCOUNT_SMTP_FROM: 'from@example.test' };
  assert.doesNotThrow(() => accountTransport(smtp));
  assert.doesNotThrow(() => accountTransport({ ...config, ACCOUNT_MAIL_TRANSPORT: 'POSTBOX_HTTPS' }));
  assert.throws(() => accountTransport(config), /CONFIG_UNAVAILABLE/);
  assert.throws(() => accountTransport({ ...smtp, ACCOUNT_MAIL_TRANSPORT: 'POSTBOX_HTTPS' }), /CONFIG_UNAVAILABLE/);
  assert.throws(() => accountTransport({ ...smtp, ACCOUNT_MAIL_TRANSPORT: 'UNKNOWN' }), /CONFIG_UNAVAILABLE/);
});

import { createHash, createHmac } from 'node:crypto';
import type { MailTransport } from '../../contracts/account.ts';

const endpoint = new URL('https://postbox.cloud.yandex.net/v2/email/outbound-emails');
const address = /^[^\s@,;<>]+@[^\s@,;<>]+$/;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const hmac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest();

export function createPostboxTransport(env: Record<string, string | undefined>, request = fetch, now = () => new Date()): MailTransport {
  const { ACCOUNT_POSTBOX_KEY_ID: id, ACCOUNT_POSTBOX_SECRET: secret, ACCOUNT_POSTBOX_FROM: from } = env;
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !secret?.trim() || !from || !address.test(from)) {
    throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  }
  return {
    async send(mail) {
      if (!address.test(mail.to) || /[\r\n]/.test(mail.subject)) return 'REJECTED';
      const body = JSON.stringify({
        FromEmailAddress: from, Destination: { ToAddresses: [mail.to] },
        Content: { Simple: { Subject: { Data: mail.subject }, Body: { Text: { Data: mail.text } } } },
      });
      const time = now().toISOString().replace(/[:-]|\.\d{3}/g, '');
      const day = time.slice(0, 8);
      const scope = day + '/ru-central1/ses/aws4_request';
      const names = 'content-type;host;x-amz-date';
      const canonical = ['POST', endpoint.pathname, '', 'content-type:application/json',
        'host:' + endpoint.host, 'x-amz-date:' + time, '', names, hash(body)].join('\n');
      const key = hmac(hmac(hmac(hmac('AWS4' + secret, day), 'ru-central1'), 'ses'), 'aws4_request');
      const signature = hmac(key, ['AWS4-HMAC-SHA256', time, scope, hash(canonical)].join('\n')).toString('hex');
      try {
        const response = await request(endpoint.href, {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(10000),
          headers: {
            'Content-Type': 'application/json', 'X-Amz-Date': time,
            Authorization: 'AWS4-HMAC-SHA256 Credential=' + id + '/' + scope + ', SignedHeaders=' + names + ', Signature=' + signature,
          },
        });
        if (!response.ok) {
          await response.body?.cancel();
          return [400, 401, 403, 404, 413, 429].includes(response.status) ? 'REJECTED' : 'UNKNOWN';
        }
        const result = await response.json() as { MessageId?: unknown };
        return typeof result.MessageId === 'string' && result.MessageId.trim() ? 'ACCEPTED' : 'UNKNOWN';
      } catch {
        return 'UNKNOWN';
      }
    },
  };
}

import { createPostboxTransport } from './mail-postbox.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { readAccountMailKey, readM2Features } from './account-config.ts';
import { dispatchAccountMailBatch } from './mail-outbox.ts';
import { createSmtpMailTransport } from './mail-smtp.ts';

export function startAccountMailWorker(env: Record<string, string | undefined> = process.env) {
  const { kind } = readM2Features(env);
  if (kind === 'LEGACY') return undefined;
  if (kind !== 'ENFORCED') throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');

  const key = readAccountMailKey(env);
  const keyVersion = env.ACCOUNT_MAIL_KEY_VERSION ?? '';
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyVersion)) throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  const transport = accountTransport(env);

  const controller = new AbortController();
  const { signal } = controller;

  async function poll() {
    while (!signal.aborted) {
      try {
        const summary = await dispatchAccountMailBatch({
          limit: 5, transport, now: () => new Date(), signal,
          resolveKey(version) {
            if (version !== keyVersion) throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
            return key;
          },
        });
        if (summary.sent || summary.failed || summary.unknown) console.info('Account mail batch', summary);
      } catch {
        console.error('Account mail batch failed');
      }
      if (!signal.aborted) await delay(5000, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
  }

  const polling = poll();
  return {
    async close() {
      controller.abort();
      await polling;
    },
  };
}

export function accountTransport(env: Record<string, string | undefined>) {
  const mode = env.ACCOUNT_MAIL_TRANSPORT || 'SMTP';
  if (mode === 'POSTBOX_HTTPS') return createPostboxTransport(env);
  if (mode !== 'SMTP') throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  const port = env.ACCOUNT_SMTP_PORT;
  if (port !== '465' && port !== '587') {
    throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  }
  return createSmtpMailTransport({
    host: env.ACCOUNT_SMTP_HOST ?? '',
    port: port === '465' ? 465 : 587,
    username: env.ACCOUNT_SMTP_USERNAME ?? '',
    password: env.ACCOUNT_SMTP_PASSWORD ?? '',
    from: env.ACCOUNT_SMTP_FROM ?? '',
  });
}

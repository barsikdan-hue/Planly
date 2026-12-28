import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');

const requiredEnv = [
  'DATABASE_URL',
  'OWNER_EMAIL',
  'OWNER_PASSWORD_HASH',
  'SESSION_SECRET',
  'S3_ENDPOINT',
  'S3_PUBLIC_ENDPOINT',
  'S3_REGION',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'REDIS_URL',
  'NODE_ENV', 'TELEGRAM_BOT_TOKEN', 'MAX_BOT_TOKEN',
  'SCHEDULER_TICK_SECRET',
  'LENTARO_ACCOUNT_ENROLLMENT_ENABLED',
  'LENTARO_BILLING_ENFORCEMENT_ENABLED',
  'ACCOUNT_MAIL_ENCRYPTION_KEY',
  'ACCOUNT_MAIL_KEY_VERSION',
  'PLANLY_PUBLIC_ORIGIN',
  'LENTARO_PUBLIC_SUPPORT_EMAIL',
  'ACCOUNT_SMTP_HOST',
  'ACCOUNT_SMTP_PORT',
  'ACCOUNT_SMTP_USERNAME',
  'ACCOUNT_SMTP_PASSWORD',
  'ACCOUNT_SMTP_FROM',
  'ACCOUNT_MAIL_TRANSPORT',
  'ACCOUNT_POSTBOX_KEY_ID',
  'ACCOUNT_POSTBOX_SECRET',
  'ACCOUNT_POSTBOX_FROM',
  'LENTARO_BILLING_MODE',
  'ROBOKASSA_HASH_ALGORITHM',
  'ROBOKASSA_TEST_PASSWORD2',
  'ROBOKASSA_LIVE_PASSWORD2',
  'ROBOKASSA_MERCHANT_LOGIN',
  'ROBOKASSA_TEST_PASSWORD1',
  'ROBOKASSA_LIVE_PASSWORD1',
];

test('.env.example has the expected keys, blank credentials and disabled M2 flags', async () => {
  const source = await read('.env.example');
  const lines = source.split(/\r?\n/).filter(Boolean);
  const disabled = new Set(['LENTARO_ACCOUNT_ENROLLMENT_ENABLED', 'LENTARO_BILLING_ENFORCEMENT_ENABLED']);
  assert.deepEqual(lines, requiredEnv.map(key => key + '=' + (disabled.has(key) ? 'false' : '')));
});

test('Render blueprint contains web + PostgreSQL only, health check and standard Next start', async () => {
  const source = await read('render.yaml');
  assert.match(source, /type:\s*web/);
  assert.match(source, /healthCheckPath:\s*\/api\/health/);
  assert.match(source, /startCommand:\s*pnpm start/);
  assert.match(source, /databases:/);
  assert.match(source, /DATABASE_URL/);
  assert.doesNotMatch(source, /type:\s*(redis|keyvalue|worker)/i);
  for (const key of [
    'OWNER_PASSWORD_HASH',
    'SESSION_SECRET',
    'S3_PUBLIC_ENDPOINT',
    'S3_SECRET_ACCESS_KEY',
    'TELEGRAM_BOT_TOKEN',
    'MAX_BOT_TOKEN',
    'SCHEDULER_TICK_SECRET',
  ]) {
    assert.match(source, new RegExp(`key:\\s*${key}[\\s\\S]*?sync:\\s*false`));
  }
  assert.match(source, /key:\s*NODE_EXTRA_CA_CERTS[\s\S]*?value:\s*certs\/russian_trusted_root_ca_pem\.crt/);
});

test('client code does not read server secret environment variables', async () => {
  const paths = [
    'components/planner/app.tsx',
    'components/planner/composer.tsx',
    'components/planner/settings.tsx',
    'lib/client/planly-api.ts',
  ];
  const source = (await Promise.all(paths.map(read))).join('\n');
  assert.doesNotMatch(source, /process\.env\.(DATABASE_URL|OWNER_PASSWORD_HASH|SESSION_SECRET|S3_ACCESS_KEY_ID|S3_SECRET_ACCESS_KEY|REDIS_URL|SCHEDULER_TICK_SECRET)/);
});

test('free production scheduler uses GitHub Actions ping, not paid Render worker', async () => {
  const workflow = await read('.github/workflows/scheduler-tick.yml');
  const route = await read('app/api/scheduler/tick/route.ts');

  assert.match(workflow, /cron:\s*'2-59\/5 \* \* \* \*'/);
  assert.match(workflow, /https:\/\/planly-m4zq\.onrender\.com\/api\/scheduler\/tick/);
  assert.match(workflow, /secrets\.SCHEDULER_TICK_SECRET/);
  assert.match(workflow, /curl[\s\S]*Authorization: Bearer/);
  assert.match(route, /timingSafeEqual/);
  assert.match(route, /runDuePublications/);
});

test('MAX live E2E proof goes through Planly API, private storage, queue and worker', async () => {
  const workflow = await read('.github/workflows/max-live-media.yml');
  const script = await read('scripts/max-live-planly-e2e.mjs');

  assert.match(workflow, /max-live-planly-e2e\.mjs/);
  assert.match(workflow, /\[max-live-planly-e2e\]/);
  assert.match(script, /app\/api\/media\/route\.ts/);
  assert.match(script, /app\/api\/posts\/route\.ts/);
  assert.match(script, /startPublicationWorker/);
  assert.match(script, /getPublicationQueue\(\)\.obliterate/);
  assert.match(script, /remoteId/);
  assert.doesNotMatch(script, /connector\.publish\(/);
});

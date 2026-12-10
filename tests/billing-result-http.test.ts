import assert from 'node:assert/strict';
import test from 'node:test';
import { POST } from '../app/api/billing/robokassa/result/route.ts';

test('ResultURL remains disabled by default and rejects malformed POSTs before consulting the ledger', async () => {
  const values = {
    LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'false', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'false',
    ROBOKASSA_LIVE_PASSWORD2: '', LENTARO_BILLING_MODE: 'TEST', ROBOKASSA_MERCHANT_LOGIN: 'fixture-store', ROBOKASSA_HASH_ALGORITHM: 'sha256', ROBOKASSA_TEST_PASSWORD2: 'synthetic-result-secret',
  };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  const request = (body: string, type = 'application/x-www-form-urlencoded') => new Request(
    'https://lentaro.example.test/api/billing/robokassa/result', { method: 'POST', headers: { 'content-type': type }, body });
  Object.assign(process.env, values);
  try {
    assert.equal((await POST(request('OutSum=1000'))).status, 404);
    process.env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED = 'true';
    assert.equal((await POST(request('OutSum=1000'))).status, 503);
    process.env.LENTARO_BILLING_ENFORCEMENT_ENABLED = 'true';
    assert.equal((await POST(request('OutSum=1000', 'text/plain'))).status, 415);
    assert.equal((await POST(request('padding=' + 'x'.repeat(8192)))).status, 413);
    assert.equal((await POST(request('OutSum=1000&InvId=1'))).status, 400);
    process.env.LENTARO_BILLING_MODE = 'LIVE';
    assert.equal((await POST(request('OutSum=1000&InvId=1'))).status, 503);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { readM2Features } from '../lib/server/auth/account-config.ts';

test('M2 switches are inert by default and fail closed on mismatches', () => {
  assert.deepEqual(readM2Features({}), { kind: 'LEGACY' });
  const env = (enrollment: string, billing: string) => ({
    LENTARO_ACCOUNT_ENROLLMENT_ENABLED: enrollment, LENTARO_BILLING_ENFORCEMENT_ENABLED: billing,
  });
  assert.deepEqual(readM2Features(env('false', 'false')), { kind: 'LEGACY' });
  assert.deepEqual(readM2Features(env('true', 'true')), { kind: 'ENFORCED' });
  for (const settings of [env('false', 'true'), env('true', 'false'), env('yes', 'yes'), env('', 'false')])
    assert.deepEqual(readM2Features(settings), { kind: 'CONFIG_UNAVAILABLE' });
});

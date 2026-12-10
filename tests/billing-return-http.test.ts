import assert from 'node:assert/strict';
import test from 'node:test';
import { GET, POST } from '../app/api/billing/robokassa/return/route.ts';

test('payment return goes to the private billing page without interpreting provider parameters', () => {
  const originalEnrollment = process.env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED;
  const originalBilling = process.env.LENTARO_BILLING_ENFORCEMENT_ENABLED;
  try {
    process.env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED = 'false';
    process.env.LENTARO_BILLING_ENFORCEMENT_ENABLED = 'false';
    assert.equal(GET().status, 404);
    process.env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED = 'true';
    assert.equal(GET().status, 503);
    process.env.LENTARO_BILLING_ENFORCEMENT_ENABLED = 'true';
    for (const handle of [GET, POST]) {
      const response = handle();
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/billing');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    }
  } finally {
    if (originalEnrollment === undefined) delete process.env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED;
    else process.env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED = originalEnrollment;
    if (originalBilling === undefined) delete process.env.LENTARO_BILLING_ENFORCEMENT_ENABLED;
    else process.env.LENTARO_BILLING_ENFORCEMENT_ENABLED = originalBilling;
  }
});

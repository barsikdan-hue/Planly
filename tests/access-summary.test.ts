import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessSummary } from '../lib/server/billing/access-summary.ts';

const now = new Date('2026-12-16T12:00:00Z');
const paidThrough = '2027-01-15T12:00:00.000Z';
const agent = { role: 'USER', accessExpiresAt: null };
const paid = { mode: 'PAID', paidThrough, emailVerified: true } as const;

test('manual access cannot grant publishing to an unpaid agent in enforced mode', () => {
  assert.deepEqual(accessSummary(agent, now, { ...paid, mode: 'READ_ONLY', paidThrough: null }),
    { canPublish: false, expiresAt: null, subscriptionRequired: true });
  assert.deepEqual(accessSummary(agent, now, { ...paid, mode: 'READ_ONLY', paidThrough: now.toISOString() }),
    { canPublish: false, expiresAt: now.toISOString(), subscriptionRequired: true });
});
test('paid users see the first binding deadline and manual suspension still applies', () => {
  assert.deepEqual(accessSummary(agent, now, paid), { canPublish: true, expiresAt: paidThrough });
  const earlier = new Date('2026-12-18T12:00:00Z');
  assert.deepEqual(accessSummary({ ...agent, accessExpiresAt: earlier }, now, paid),
    { canPublish: true, expiresAt: earlier.toISOString() });
  assert.deepEqual(accessSummary({ ...agent, accessExpiresAt: now }, now, paid),
    { canPublish: false, expiresAt: now.toISOString() });
});
test('legacy and owner retain manual policy', () => {
  assert.deepEqual(accessSummary(agent, now), { canPublish: true, expiresAt: null });
  assert.deepEqual(accessSummary({role:'ADMIN'}, now, {mode:'OWNER_LEGACY', paidThrough:null, emailVerified:false}),
    { canPublish:true, expiresAt:null });
});

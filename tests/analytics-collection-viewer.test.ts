import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyticsCollectionViewer } from '../lib/server/analytics/collection-viewer.ts';
import { ForbiddenError, requireOwnerProviderAccess } from '../lib/server/auth/access.ts';

// All identities are synthetic. No database or provider is involved.
test('viewer hint matches the existing server gate, never role or a different identity', () => {
  process.env.OWNER_EMAIL = 'fixture-owner@example.invalid';
  const owner = {id:'owner-fixture', email:'fixture-owner@example.invalid'};
  const agent = {id:'agent-fixture', email:'agent@example.invalid', role:'ADMIN'};
  assert.equal(analyticsCollectionViewer(owner), owner.id);
  assert.equal(analyticsCollectionViewer(agent), null);
  assert.doesNotThrow(() => requireOwnerProviderAccess(owner));
  assert.throws(() => requireOwnerProviderAccess(agent), ForbiddenError);
  delete process.env.OWNER_EMAIL;
  assert.equal(analyticsCollectionViewer(owner), null);
});

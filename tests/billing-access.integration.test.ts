import './helpers/require-disposable-fixture.ts';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '../db/schema.ts';
import { readBillingAccess } from '../lib/server/billing/access.ts';

test('billing access requires a verified active account with a current period in the selected mode', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const pool = new Pool({ connectionString: url.toString() });
  const db = drizzle(pool, { schema });
  const { users, accountEmailVerifications, billingEntitlements } = schema;
  const id = randomUUID();
  const expires = new Date('2027-03-28T09:00:00Z');
  const before = new Date(expires.getTime() - 1);
  const rollback = new Error('Rollback synthetic fixture');
  try {
    await assert.rejects(db.transaction(async tx => {
      await tx.insert(users).values({ id, email: id + '@example.test', displayName: 'Billing check',
        accessState: 'ACTIVE', authInitialized: true });
      const access = (time = before, mode: 'TEST' | 'LIVE' = 'TEST') => readBillingAccess(tx, id, time, mode);
      assert.equal((await access()).mode, 'READ_ONLY');
      await tx.insert(billingEntitlements).values({ userId: id, mode: 'TEST', paidThrough: expires });
      assert.equal((await access()).mode, 'READ_ONLY');
      await tx.insert(accountEmailVerifications).values({ userId: id, verifiedAt: before });
      assert.deepEqual(await access(), { mode: 'PAID', emailVerified: true, paidThrough: expires.toISOString() });
      assert.equal((await access(expires)).mode, 'READ_ONLY');
      assert.equal((await access(before, 'LIVE')).mode, 'READ_ONLY');
      await tx.update(users).set({ accessState: 'BLOCKED' }).where(eq(users.id, id));
      assert.equal((await access()).mode, 'READ_ONLY');
      await tx.update(users).set({ accessState: 'ACTIVE', role: 'ADMIN' }).where(eq(users.id, id));
      assert.equal((await access()).mode, 'READ_ONLY');
      throw rollback;
    }), error => error === rollback);
  } finally { await pool.end(); }
});

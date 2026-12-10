import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { accountDeletionTasks, accountEmailVerifications, billingInvoices, users } from '../db/schema.ts';
import { ForbiddenError } from '../lib/server/auth/access.ts';
import { BillingOperationConflict, createMonthlyInvoice } from '../lib/server/billing/invoices.ts';
import { createOwnerSession, SESSION_COOKIE_NAME } from '../lib/server/auth/session.ts';
import { listManagedUsers } from '../lib/server/auth/user-management.ts';
import { POST as manageAccount } from '../app/api/admin/users/[id]/route.ts';

test('invoice creation serializes retries and requires a verified active customer', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const db = getDb(), userId = randomUUID(), adminId = randomUUID(), operation = randomUUID();
  try {
    await db.insert(users).values({ id: userId, email: userId + '@example.test', displayName: 'Invoice',
      authInitialized: true, accessState: 'ACTIVE' });
    await assert.rejects(createMonthlyInvoice(userId, operation, 'TEST', 'fixture-store'), ForbiddenError);
    await db.insert(accountEmailVerifications).values({ userId, verifiedAt: new Date() });
    const [first, retry] = await Promise.all([
      createMonthlyInvoice(userId, operation, 'TEST', 'fixture-store'),
      createMonthlyInvoice(userId, operation.toUpperCase(), 'TEST', 'fixture-store'),
    ]);
    assert.equal(first.id, retry.id);
    assert.equal(first.amountKopeks, 100000);
    assert.equal(first.status, 'PENDING');
    assert.equal(first.merchantLogin, 'fixture-store');
    await assert.rejects(createMonthlyInvoice(userId, operation, 'TEST', 'replacement-store'), BillingOperationConflict);
    const live = await createMonthlyInvoice(userId, operation, 'LIVE', 'fixture-store');
    assert.notEqual(live.invId, first.invId);
    await db.update(billingInvoices).set({ requestHash: 'mismatched' }).where(eq(billingInvoices.id, first.id));
    await assert.rejects(createMonthlyInvoice(userId, operation, 'TEST', 'fixture-store'), BillingOperationConflict);
    await db.update(users).set({ accessState: 'BLOCKED' }).where(eq(users.id, userId));
    await assert.rejects(createMonthlyInvoice(userId, randomUUID(), 'TEST', 'fixture-store'), ForbiddenError);
    assert.equal((await db.select().from(billingInvoices).where(eq(billingInvoices.userId, userId))).length, 2);
    await db.insert(users).values({ id: adminId, email: adminId + '@example.test', displayName: 'Billing admin',
      role: 'ADMIN', authInitialized: true, accessState: 'ACTIVE' });
    const cookie = SESSION_COOKIE_NAME + '=' + await createOwnerSession(adminId);
    const settings = { LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true', LENTARO_BILLING_MODE: 'TEST' };
    const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
    Object.assign(process.env, settings);
    try {
      const request = new Request('https://lentaro.example.test/api/admin/users', { headers: { cookie } });
      const result = await listManagedUsers(request);
      const row = result.users.find(user => user.id === userId);
      assert.ok(row && 'billing' in row);
      assert.deepEqual(row.billing, { mode: 'TEST', pending: 1, confirmed: 0, emailVerified: true, paidThrough: null });
      assert.doesNotMatch(JSON.stringify(row.billing), /mismatched|requestHash|operationId/);
      const deleteRequest = new Request('https://lentaro.example.test/api/admin/users/' + userId, {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete', confirmedEmail: userId + '@example.test' }),
      });
      const rejected = await manageAccount(deleteRequest, { params: Promise.resolve({ id: userId }) });
      assert.equal(rejected.status, 409);
      assert.match((await rejected.json()).error, /платёжные записи/);
      assert.equal((await db.select().from(accountDeletionTasks).where(eq(accountDeletionTasks.userId, userId))).length, 0);
      assert.equal((await db.select().from(users).where(eq(users.id, userId))).length, 1);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    try {
      await db.delete(billingInvoices).where(eq(billingInvoices.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
      await db.delete(users).where(eq(users.id, adminId));
    } finally { await closeDb(); }
  }
});

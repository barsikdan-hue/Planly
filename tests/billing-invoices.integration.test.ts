import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { accountEmailVerifications, billingInvoices, users } from '../db/schema.ts';
import { ForbiddenError } from '../lib/server/auth/access.ts';
import { BillingOperationConflict, createMonthlyInvoice } from '../lib/server/billing/invoices.ts';

test('invoice creation serializes retries and requires a verified active customer', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const db = getDb(), userId = randomUUID(), operation = randomUUID();
  try {
    await db.insert(users).values({ id: userId, email: userId + '@example.test', displayName: 'Invoice',
      authInitialized: true, accessState: 'ACTIVE' });
    await assert.rejects(createMonthlyInvoice(userId, operation, 'TEST'), ForbiddenError);
    await db.insert(accountEmailVerifications).values({ userId, verifiedAt: new Date() });
    const [first, retry] = await Promise.all([
      createMonthlyInvoice(userId, operation, 'TEST'),
      createMonthlyInvoice(userId, operation.toUpperCase(), 'TEST'),
    ]);
    assert.equal(first.id, retry.id);
    assert.equal(first.amountKopeks, 100000);
    assert.equal(first.status, 'PENDING');
    const live = await createMonthlyInvoice(userId, operation, 'LIVE');
    assert.notEqual(live.invId, first.invId);
    await db.update(billingInvoices).set({ requestHash: 'mismatched' }).where(eq(billingInvoices.id, first.id));
    await assert.rejects(createMonthlyInvoice(userId, operation, 'TEST'), BillingOperationConflict);
    await db.update(users).set({ accessState: 'BLOCKED' }).where(eq(users.id, userId));
    await assert.rejects(createMonthlyInvoice(userId, randomUUID(), 'TEST'), ForbiddenError);
    assert.equal((await db.select().from(billingInvoices).where(eq(billingInvoices.userId, userId))).length, 2);
  } finally {
    try {
      await db.delete(billingInvoices).where(eq(billingInvoices.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
    } finally { await closeDb(); }
  }
});

import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { POST as resultCallback } from '../app/api/billing/robokassa/result/route.ts';
import { closeDb, getDb } from '../db/index.ts';
import { billingEntitlements, billingInvoices, billingPayments, billingPeriods, users } from '../db/schema.ts';
import { confirmInvoicePayment } from '../lib/server/billing/confirm-payment.ts';
import { monthlyTariff } from '../lib/server/billing/invoices.ts';
import { InvalidPaymentResult, verifyResult } from '../lib/server/billing/robokassa-result.ts';

test('concurrent confirmations and redelivery extend the same account exactly once per invoice', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const db = getDb(), userId = randomUUID();
  const password2 = 'synthetic-result-secret';
  const signedBody = (invoice: bigint, amount = '1000.000000', mode: 'TEST' | 'LIVE' = 'TEST') => {
    const signature = createHash('sha256').update([amount, invoice.toString(), password2, 'Shp_mode=' + mode].join(':')).digest('hex');
    return new URLSearchParams({ OutSum: amount, InvId: invoice.toString(),
      SignatureValue: signature, Shp_mode: mode }).toString();
  };
  const proof = (invoice: bigint, amount?: string, mode: 'TEST' | 'LIVE' = 'TEST') =>
    verifyResult(signedBody(invoice, amount, mode), { mode, merchantLogin: 'fixture-store', hashAlgorithm: 'sha256', password2 });
  try {
    await db.insert(users).values({ id: userId, email: userId + '@example.test', displayName: 'Billing check',
      authInitialized: true, accessState: 'BLOCKED' });
    const [first, second] = await db.insert(billingInvoices).values([randomUUID(), randomUUID()].map(operationId => ({
      userId, operationId, mode: 'TEST' as const, requestHash: 'fixture', merchantLogin: 'fixture-store', ...monthlyTariff,
    }))).returning();
    await assert.rejects(confirmInvoicePayment(proof(first.invId, '999.99')), InvalidPaymentResult);
    await assert.rejects(confirmInvoicePayment(proof(first.invId, '1000', 'LIVE')), InvalidPaymentResult);
    await assert.rejects(confirmInvoicePayment(verifyResult(signedBody(first.invId), {
      mode: 'TEST', merchantLogin: 'replacement-store', hashAlgorithm: 'sha256', password2,
    })), InvalidPaymentResult);
    assert.equal((await db.select().from(billingEntitlements).where(eq(billingEntitlements.userId, userId))).length, 0);

    const receipts = await Promise.all([first, second, first].map(invoice => confirmInvoicePayment(proof(invoice.invId))));
    assert.equal(receipts.filter(receipt => !receipt.replayed).length, 2);
    assert.equal(receipts[0].paymentId, receipts[2].paymentId);
    const [earlier, later] = receipts.filter(receipt => !receipt.replayed).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    assert.equal(earlier.endsAt, later.startsAt);
    for (const receipt of [earlier, later]) {
      assert.equal(Date.parse(receipt.endsAt) - Date.parse(receipt.startsAt), 30 * 86_400_000);
    }
    const replay = await confirmInvoicePayment(proof(first.invId));
    assert.deepEqual(replay, { ...receipts[0], replayed: true });
    const [access] = await db.select().from(billingEntitlements).where(eq(billingEntitlements.userId, userId));
    assert.equal(access.paidThrough.toISOString(), later.endsAt);
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    assert.equal(user.accessState, 'BLOCKED');

    const settings = {
      LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true',
      LENTARO_BILLING_MODE: 'TEST', ROBOKASSA_MERCHANT_LOGIN: 'fixture-store', ROBOKASSA_HASH_ALGORITHM: 'sha256', ROBOKASSA_TEST_PASSWORD2: password2,
    };
    const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
    Object.assign(process.env, settings);
    try {
      const [third] = await db.insert(billingInvoices)
        .values({ userId, operationId: randomUUID(), mode: 'TEST', requestHash: 'fixture', merchantLogin: 'fixture-store', ...monthlyTariff }).returning();
      const request = () => new Request('https://lentaro.example.test/api/billing/robokassa/result', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: signedBody(third.invId),
      });
      // Drop the first acknowledgement and resend the same notification.
      assert.equal((await resultCallback(request())).status, 200);
      const ack = await resultCallback(request());
      assert.equal(ack.status, 200);
      assert.equal(await ack.text(), 'OK' + third.invId.toString());
      const periods = await db.select().from(billingPeriods).where(eq(billingPeriods.userId, userId));
      assert.equal(periods.length, 3);
      assert.equal(periods.filter(period => period.startsAt.toISOString() === later.endsAt).length, 1);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    try {
      await db.delete(billingEntitlements).where(eq(billingEntitlements.userId, userId));
      await db.delete(billingPeriods).where(eq(billingPeriods.userId, userId));
      await db.delete(billingPayments).where(eq(billingPayments.userId, userId));
      await db.delete(billingInvoices).where(eq(billingInvoices.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
    } finally { await closeDb(); }
  }
});

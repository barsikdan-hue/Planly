// Compiled checkout, signed callback and private billing history with synthetic credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { accountEmailVerifications, billingEntitlements, billingInvoices, billingPayments, billingPeriods, users } from '../db/schema.ts';
import { createOwnerSession, SESSION_COOKIE_NAME } from '../lib/server/auth/session.ts';

const database = new URL(process.env.DATABASE_URL || '');
assert.ok(['localhost', '127.0.0.1'].includes(database.hostname) && database.pathname === '/planly_test');
assert.ok(process.env.OWNER_EMAIL?.endsWith('@example.test'));
const origin = 'http://127.0.0.1:4334';
const env = { ...process.env, NODE_ENV: 'production',
  LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true',
  LENTARO_BILLING_MODE: 'TEST', ROBOKASSA_HASH_ALGORITHM: 'sha256', ROBOKASSA_MERCHANT_LOGIN: 'lentaro-fixture',
  ROBOKASSA_TEST_PASSWORD1: 'fixture-checkout-secret', ROBOKASSA_TEST_PASSWORD2: 'fixture-result-secret',
};
const db = getDb(), ids = [randomUUID(), randomUUID()];
const request = (path, options = {}) => fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(7000), ...options });
let server, exited;
try {
  await db.insert(users).values(ids.map(id => ({ id, email: id + '@example.test', displayName: 'Billing user',
    accessState: 'ACTIVE', authInitialized: true })));
  await db.insert(accountEmailVerifications).values(ids.map(userId => ({ userId, verifiedAt: new Date() })));
  const cookies = await Promise.all(ids.map(async id => SESSION_COOKIE_NAME + '=' + await createOwnerSession(id)));
  server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', '4334'],
    { env, stdio: 'ignore', windowsHide: true });
  exited = once(server, 'exit');
  let ready = false;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && server.exitCode === null) {
    try { ready = (await request('/login')).ok; } catch {}
    if (ready) break;
    await delay(200);
  }
  assert.ok(ready, 'Compiled server startup');
  const operationId = randomUUID();
  const invoiceResponse = () => request('/api/billing/invoices', {
    method: 'POST', headers: { cookie: cookies[0], origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({ operationId }),
  });
  const first = await invoiceResponse();
  assert.equal(first.status, 200);
  const invoice = await first.json();
  assert.equal(invoice.checkout.fields.IsTest, '1');
  assert.equal(invoice.checkout.fields.OutSum, '1000.00');
  const { invId } = invoice;
  for (const method of ['GET', 'POST']) {
    const returned = await request('/api/billing/robokassa/return?status=paid&next=https%3A%2F%2Fexample.test', {
      method, ...(method === 'POST' ? { body: new URLSearchParams({ InvId: invId, OutSum: '1000.00' }) } : {}),
    });
    assert.equal(returned.status, 303);
    assert.equal(returned.headers.get('location'), '/billing');
  }
  assert.equal((await db.select().from(billingPeriods).where(inArray(billingPeriods.userId, ids))).length, 0);
  const amount = '1000.00';
  const signature = createHash('sha256').update([amount, invId, env.ROBOKASSA_TEST_PASSWORD2, 'Shp_mode=TEST'].join(':')).digest('hex');
  const callbackBody = new URLSearchParams({ OutSum: amount, InvId: invId, SignatureValue: signature, Shp_mode: 'TEST' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const received = await request('/api/billing/robokassa/result', { method: 'POST', body: callbackBody });
    assert.equal(received.status, 200);
    assert.equal(await received.text(), 'OK' + invId);
  }
  const last = await invoiceResponse();
  assert.equal(last.status, 200);
  const paid = await last.json();
  assert.equal(paid.id, invoice.id);
  assert.equal(paid.status, 'PAID');
  assert.equal(paid.checkout, null);

  const billingPages = await Promise.all(cookies.map(cookie => request('/billing', { headers: { cookie } })));
  assert.ok(billingPages.every(page => page.status === 200));
  const [payer, other] = await Promise.all(billingPages.map(page => page.text()));
  assert.ok(payer.includes('Последние оплаты') && payer.includes('Подписка активна'));
  assert.ok(!other.includes('Последние оплаты') && other.includes('Оплаченный доступ не действует'));
  const periods = await db.select().from(billingPeriods).where(inArray(billingPeriods.userId, ids));
  assert.equal(periods.length, 1);
  assert.equal(periods[0].userId, ids[0]);
  console.log('M2 compiled HTTP checkout, callback replay and private history passed');
} finally {
  if (server?.exitCode === null && server.pid) { server.kill(); await exited; }
  try {
    await db.delete(billingEntitlements).where(inArray(billingEntitlements.userId, ids));
    await db.delete(billingPeriods).where(inArray(billingPeriods.userId, ids));
    await db.delete(billingPayments).where(inArray(billingPayments.userId, ids));
    await db.delete(billingInvoices).where(inArray(billingInvoices.userId, ids));
    await db.delete(users).where(inArray(users.id, ids));
  } finally { await closeDb(); }
}

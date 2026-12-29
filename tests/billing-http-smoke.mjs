// Compiled checkout, signed callback and private billing history with synthetic credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { openAccountMail } from "../lib/server/auth/mail-envelope.ts";
import { accountMailOutbox, accountEmailVerifications, billingEntitlements, billingInvoices, billingPayments, billingPeriods, users } from '../db/schema.ts';
import { createOwnerSession, SESSION_COOKIE_NAME } from '../lib/server/auth/session.ts';

import { requireHttpFixture } from '../tests/helpers/disposable-fixture.mjs';
await requireHttpFixture();

const database = new URL(process.env.DATABASE_URL || '');
assert.ok(['localhost', '127.0.0.1'].includes(database.hostname) && database.pathname === '/planly_test');
assert.ok(process.env.OWNER_EMAIL?.endsWith('@example.test'));
const origin = 'http://127.0.0.1:4334';
const mailKey = randomBytes(32);
const publicOrigin = 'https://billing.example.test';
const env = { ...process.env, PLANLY_PUBLIC_ORIGIN: publicOrigin,
  ACCOUNT_MAIL_ENCRYPTION_KEY: mailKey.toString('base64'), ACCOUNT_MAIL_KEY_VERSION: 'fixture', NODE_ENV: 'production',
  LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true',
  LENTARO_LEGAL_FIXTURE: 'true', LENTARO_BILLING_MODE: 'TEST', ROBOKASSA_HASH_ALGORITHM: 'sha256', ROBOKASSA_MERCHANT_LOGIN: 'lentaro-fixture',
  ROBOKASSA_TEST_PASSWORD1: 'fixture-checkout-secret', ROBOKASSA_TEST_PASSWORD2: 'fixture-result-secret',
};
const db = getDb(), ids = [randomUUID(), randomUUID()];
const request = (path, options = {}) => fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(7000), ...options });
let server, exited;
try {
  await db.insert(users).values(ids.slice(1).map(id => ({ id, email: id + '@example.test', displayName: 'Billing user',
    accessState: 'ACTIVE', authInitialized: true })));
  await db.insert(accountEmailVerifications).values(ids.slice(1).map(userId => ({ userId, verifiedAt: new Date() })));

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
  // Exercise enrollment through the compiled routes. Only the second tenant is pre-seeded.
  const credentials = { email: ids[0] + '@example.test', password: randomBytes(24).toString('hex') };
  const auth = (action, body) => request('/api/auth/' + action, {
    method: 'POST', headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const documents = await request('/api/legal');
  assert.equal(documents.status, 200, 'isolated TEST documents');
  const { terms, policy, pdConsent, marketingConsent } = await documents.json();
  const legal = {
    terms: { version: terms.version, hash: terms.hash, accepted: true },
    policy: { version: policy.version, hash: policy.hash, read: true },
    pdConsent: { version: pdConsent.version, hash: pdConsent.hash, accepted: false },
    marketingConsent: { version: marketingConsent.version, hash: marketingConsent.hash, accepted: false },
  };
  const signup = await auth('register', { ...credentials, legal });
  assert.equal(signup.status, 202, 'registration');
  const [agent] = await db.select({ id: users.id }).from(users).where(eq(users.email, credentials.email));
  assert.ok(agent, 'registration persisted');
  ids[0] = agent.id;
  const denied = await auth('login', credentials);
  assert.equal(denied.status, 403, 'unverified login');
  assert.ok(!denied.headers.has('set-cookie'));
  const [mail] = await db.select().from(accountMailOutbox).where(eq(accountMailOutbox.userId, agent.id));
  assert.ok(mail?.envelope, 'verification mail queued');
  const content = openAccountMail(mail.envelope, { userId: agent.id, tokenId: mail.tokenId,
    purpose: mail.purpose, recipientHash: mail.recipientHash, expiresAt: mail.expiresAt.toISOString() }, mailKey);
  const link = new URL(content.text.split('\n')[1]);
  assert.ok(link.origin === publicOrigin && !link.search);
  const token = new URLSearchParams(link.hash.slice(1)).get('token');
  assert.ok(token);
  assert.equal((await auth('verify-email', { token })).status, 200);
  assert.equal((await auth('verify-email', { token })).status, 410);
  const login = await auth('login', credentials);
  assert.equal(login.status, 200, 'verified login');
  const cookie = login.headers.get('set-cookie');
  assert.ok(cookie?.startsWith(SESSION_COOKIE_NAME + '=') && /HttpOnly/i.test(cookie));
  const cookies = [cookie.split(';')[0], SESSION_COOKIE_NAME + '=' + await createOwnerSession(ids[1])];
  const before = await request('/billing', { headers: { cookie: cookies[0] } });
  assert.equal(before.status, 200);
  const beforePage = await before.text();
  assert.ok(beforePage.includes('Проверочный доступ не действует'));
  assert.ok(beforePage.includes('Приём реальных платежей не подключён'));
  assert.ok(!beforePage.includes('История проверок оплаты'));
  for (const [index, cookie] of cookies.entries()) {
    const bootstrap = await request('/api/bootstrap', { headers: { cookie } });
    assert.equal(bootstrap.status, 200);
    const workspace = await bootstrap.json();
    assert.equal(workspace.profile.id, ids[index]);
    assert.equal(workspace.socialAccounts.length, 3);
    assert.ok(workspace.socialAccounts.every(account => !account.enabled && account.connectionStatus === 'DISCONNECTED'));
  }
  const draft = cookie => request('/api/posts', {
    method: 'POST', headers: { cookie, origin, 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ baseText: 'Private fixture', status: 'DRAFT', mediaIds: [],
      targets: [{ provider: 'telegram', textOverride: null, scheduledAt: null }] }),
  });
  const deniedDraft = async cookie => {
    const response = await draft(cookie);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'SUBSCRIPTION_REQUIRED');
  };
  await deniedDraft(cookies[0]);
  const operationId = randomUUID();
  const otherOperationId = randomUUID();
  const invoiceResponse = (id = operationId, intent = { purpose: 'SUBSCRIBE', expectedPaidThrough: null }) => request('/api/billing/invoices', {
    method: 'POST', headers: { cookie: cookies[0], origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: id, ...intent }),
  });
  const [first, concurrent] = await Promise.all([invoiceResponse(), invoiceResponse(otherOperationId)]);
  assert.equal(first.status, 200);
  const invoice = await first.json();
  assert.equal(concurrent.status, 200);
  assert.equal((await concurrent.json()).id, invoice.id, 'independent tabs share one invoice');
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
  const retries = await Promise.all([invoiceResponse(), invoiceResponse(otherOperationId)]);
  const result = await Promise.all(retries.map(async response => ({ status: response.status, data: await response.json() })));
  const paid = result.find(entry => entry.status === 200)?.data;
  assert.ok(paid, 'canonical-key replay still returns the confirmed invoice');
  assert.equal(result.find(entry => entry.status === 409)?.data.code, 'BILLING_STATE_CHANGED');
  assert.equal(paid.id, invoice.id);
  assert.equal(paid.status, 'PAID');
  assert.equal(paid.checkout, null);

  assert.equal((await draft(cookies[0])).status, 201, 'paid agent can save a draft');
  await deniedDraft(cookies[1]);
  const billingPages = await Promise.all(cookies.map(cookie => request('/billing', { headers: { cookie } })));
  assert.ok(billingPages.every(page => page.status === 200));
  const [payer, other] = await Promise.all(billingPages.map(page => page.text()));
  assert.ok(payer.includes('История проверок оплаты') && payer.includes('Проверочный период действует'));
  assert.ok(!other.includes('История проверок оплаты') && other.includes('Проверочный доступ не действует'));
  assert.ok(payer.includes('Проверка подтверждена') && !other.includes('Проверка подтверждена'));
  const periods = await db.select().from(billingPeriods).where(inArray(billingPeriods.userId, ids));
  assert.equal(periods.length, 1);
  assert.equal(periods[0].userId, ids[0]);
  assert.equal((await db.select().from(billingInvoices).where(inArray(billingInvoices.userId, ids))).length, 1);
  const through = periods[0].endsAt.toISOString();
  const implicitRenewal = await invoiceResponse(randomUUID(), { purpose: 'SUBSCRIBE', expectedPaidThrough: through });
  assert.equal(implicitRenewal.status, 409);
  const renewal = await invoiceResponse(randomUUID(), { purpose: 'RENEW', expectedPaidThrough: through });
  assert.equal(renewal.status, 200);
  const renewalInvoice = await renewal.json();
  assert.equal(renewalInvoice.status, 'PENDING');
  assert.notEqual(renewalInvoice.id, invoice.id);
  assert.equal((await db.select().from(billingPeriods).where(inArray(billingPeriods.userId, ids))).length, 1);
  console.log('M2 enrollment, verified login, draft gating, compiled HTTP checkout, callback replay and private history passed');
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

import './helpers/require-disposable-fixture.ts';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';

test('billing ledger binds scope and permits only one payment and period per invoice', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const pool = new Pool({ connectionString: url.toString() });
  const client = await pool.connect();
  const a = randomUUID(), b = randomUUID(), operation = randomUUID();
  const reject = async (action: () => Promise<unknown>, code: string) => {
    await client.query('SAVEPOINT billing_check');
    try { await assert.rejects(action, { code }); }
    finally { await client.query('ROLLBACK TO SAVEPOINT billing_check'); }
  };
  const invoice = (mode: string, amount: number) => client.query(
    "INSERT INTO billing_invoices(user_id,mode,operation_id,request_hash,amount_kopeks,currency,tariff_version) VALUES ($1,$2,$3,'fixture',$4,'RUB',1) RETURNING id, inv_id",
    [a, mode, operation, amount]);
  const pay = (invoiceId: string, user: string, mode: string) => client.query(
    'INSERT INTO billing_payments(invoice_id,user_id,mode,confirmed_at) VALUES ($1,$2,$3,now()) RETURNING id',
    [invoiceId, user, mode]);
  const period = (paymentId: string, user: string, mode: string, end: string) => client.query(
    "INSERT INTO billing_periods(payment_id,user_id,mode,starts_at,ends_at) VALUES ($1,$2,$3,'2027-01-31 12:00+03',$4)",
    [paymentId, user, mode, end]);
  try {
    await client.query('BEGIN');
    await client.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'A'),($3,$4,'B')",
      [a, a + '@example.test', b, b + '@example.test']);
    await reject(() => invoice('TEST', 99999), '23514');
    const { rows: [first] } = await invoice('TEST', 100000);
    const { rows: [otherMode] } = await invoice('LIVE', 100000);
    assert.notEqual(first.inv_id, otherMode.inv_id);
    await reject(() => invoice('TEST', 100000), '23505');
    await reject(() => pay(first.id, b, 'TEST'), '23503');
    await reject(() => pay(first.id, a, 'LIVE'), '23503');
    const { rows: [payment] } = await pay(first.id, a, 'TEST');
    await reject(() => pay(first.id, a, 'TEST'), '23505');
    await reject(() => period(payment.id, a, 'LIVE', '2027-02-28 12:00+03'), '23503');
    await reject(() => period(payment.id, a, 'TEST', '2027-01-31 12:00+03'), '23514');
    await period(payment.id, a, 'TEST', '2027-02-28 12:00+03');
    await reject(() => period(payment.id, a, 'TEST', '2027-03-28 12:00+03'), '23505');
  } finally {
    try { await client.query('ROLLBACK'); }
    finally { client.release(); await pool.end(); }
  }
});

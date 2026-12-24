import './helpers/require-disposable-fixture.ts';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';

test('M2 schema binds mail to its token and cascades only the deleted account', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test',
    'Disposable local planly_test database required');
  const pool = new Pool({ connectionString: url.toString() });
  const client = await pool.connect();
  const a = randomUUID(), b = randomUUID(), token = randomUUID();
  const digest = randomUUID().replace(/-/g, '').repeat(2);
  const rejected = async (action: () => Promise<unknown>, code: string) => {
    await client.query('SAVEPOINT expected_rejection');
    try { await assert.rejects(action, { code }); }
    finally { await client.query('ROLLBACK TO SAVEPOINT expected_rejection'); }
  };
  const verify = (id: string) => client.query(
    'insert into account_email_verifications(user_id, verified_at) values ($1,now())', [id]);
  const insertToken = (id: string, value: string) => client.query(
    "insert into account_action_tokens(id,user_id,purpose,token_hash,expires_at) values ($1,$2,'VERIFY_EMAIL',$3,now()+interval '1 hour')",
    [id, a, value]);
  const insertMail = (id: string, envelope: object | null) => client.query(
    "insert into account_mail_outbox(id,user_id,token_id,purpose,recipient_hash,key_version,envelope,expires_at) values ($1,$2,$3,'VERIFY_EMAIL',$4,'1',$5,now()+interval '1 hour')",
    [randomUUID(), id, token, 'b'.repeat(64), envelope]);
  try {
    await client.query('BEGIN');
    await client.query('insert into users(id,email,display_name) values ($1,$2,\'A\'),($3,$4,\'B\')',
      [a, a + '@example.test', b, b + '@example.test']);
    await verify(a);
    await verify(b);
    await rejected(() => verify(a), '23505');
    await insertToken(token, digest);
    await rejected(() => insertToken(randomUUID(), digest), '23505');
    await rejected(() => insertToken(randomUUID(), 'plaintext'), '23514');
    await rejected(() => insertMail(b, {}), '23503');
    await rejected(() => insertMail(a, null), '23514');
    await insertMail(a, { version: 1, nonce: 'synthetic', ciphertext: 'synthetic', tag: 'synthetic' });
    await client.query('delete from users where id=$1', [a]);
    const { rows } = await client.query(
      'select (select count(*)::int from account_action_tokens where id=$1) as tokens, ' +
      '(select count(*)::int from account_mail_outbox where token_id=$1) as mail, ' +
      '(select count(*)::int from account_email_verifications where user_id=$2) as other_verifications', [token, b]);
    assert.deepEqual(rows[0], { tokens: 0, mail: 0, other_verifications: 1 });
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});

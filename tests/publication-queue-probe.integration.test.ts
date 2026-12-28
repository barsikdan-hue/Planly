import './helpers/require-disposable-fixture.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { closeDb, getPool } from '../db/index.ts';

const probeSql = await readFile(new URL('../scripts/publication-queue-probe.sql', import.meta.url), 'utf8');
after(closeDb);

async function probe(fixture?: string) {
  // CI uses its disposable loopback PostgreSQL. Never run this with deployment settings.
  assert.equal(process.env.NODE_ENV, 'test');
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/planly_test');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // Match migrated column types without reading any rows from the application table.
    await client.query(`
      CREATE TEMP TABLE publications ON COMMIT DROP AS
      SELECT status, scheduled_at, next_retry_at, last_attempt_at, updated_at, provider_error_code
      FROM public.publications WITH NO DATA
    `);
    if (fixture) await client.query(fixture);
    const result = await client.query({ text: probeSql, rowMode: 'array' });
    return result.rows;
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}

test('queue probe shows OK without due work', async () => {
  assert.deepEqual(await probe(), [['OK', '0', '0', '0', '0', '0']]);
});

test('queue probe separates overdue work from retry waits, holds and recent claims', async () => {
  const rows = await probe(`
    INSERT INTO publications VALUES
      ('SCHEDULED',now()-interval '900 seconds',NULL,NULL,now(),NULL),
      ('QUEUED',now()-interval '1100 seconds',now()-interval '100 seconds',NULL,now(),NULL),
      ('QUEUED',now()-interval '3000 seconds',now()+interval '60 seconds',NULL,now(),NULL),
      ('SCHEDULED',now()+interval '2 hours',NULL,NULL,now(),NULL),
      ('SCHEDULED',NULL,NULL,NULL,now(),NULL),
      ('PUBLISHING',now()-interval '1 hour',NULL,now()-interval '899 seconds',now()-interval '2 hours',NULL),
      ('PUBLISHING',now()-interval '1 hour',NULL,NULL,now()-interval '920 seconds',NULL),
      ('FAILED',now()-interval '1 hour',NULL,NULL,now(),'AMBIGUOUS_DELIVERY'),
      ('BILLING_HOLD',now()-interval '4 hours',NULL,NULL,now(),NULL),
      ('CANCELLED',now()-interval '4 hours',NULL,NULL,now(),NULL)
  `);
  assert.deepEqual(rows, [['ATTENTION', '1', '900', '1', '920', '1']]);
});

test('queue probe reports unknown delivery without claiming backlog', async () => {
  const rows = await probe(`
    INSERT INTO publications VALUES ('FAILED',NULL,NULL,NULL,now(),'AMBIGUOUS_DELIVERY')
  `);
  assert.deepEqual(rows, [['OK', '0', '0', '0', '0', '1']]);
});

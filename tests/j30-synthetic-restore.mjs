// CI-only synthetic PostgreSQL 17 logical backup/restore. Not accept or VPS disaster recovery.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { requireDisposableFixture } from './helpers/disposable-fixture.mjs';

const began = Date.now();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const ident = s => '"' + s.replaceAll('"', '""') + '"';
const container = process.env.POSTGRES_FIXTURE_CONTAINER ?? '';
const marker = process.env.PLANLY_TEST_FIXTURE_ID ?? '';
const role = 'planly_test_runner';
const primary = 'planly_test';
const owned = [];
let stage = 'admission';
let result;
let failure;
let base;

function run(command, args, env, input, timeout = 30000) {
  const child = spawnSync(command, args, { env, input, timeout, maxBuffer: 8 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  assert.ok(!child.error && child.status === 0, 'bounded subprocess failed');
  return child.stdout; // Never relay subprocess stderr or connection strings.
}

function dockerPg(command, database, args = [], input) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME,
    PGPASSWORD: decodeURIComponent(base.password) };
  return run('docker', ['exec', '-i', '-e', 'PGPASSWORD', container, command,
    '-h', '127.0.0.1', '-p', '5432', '-U', role, '-d', database,
    '--no-password', ...args], env, input);
}

function dbUrl(name) {
  const url = new URL(base);
  url.pathname = '/' + name;
  return url.toString();
}

async function withDb(name, task) {
  const client = new Client({ connectionString: dbUrl(name), connectionTimeoutMillis: 2500,
    statement_timeout: 10000, query_timeout: 12000 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    return await task(client);
  } finally { await client.end(); }
}

async function createDb(name) {
  // A UUID name cannot collide with the application's database. Own only a
  // database whose CREATE completed successfully; never adopt/preempt a name.
  await withDb(primary, async db => {
    await db.query('CREATE DATABASE ' + ident(name) + ' TEMPLATE template0');
    owned.push(name);
  });
}

async function fixtureIdentity(name, db) {
  const { rows } = await db.query("SELECT current_database() AS name, current_user::text AS role, session_user::text AS session_role, d.oid::text AS oid, d.datdba=r.oid AS owner, current_setting('server_version_num') AS version FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()");
  assert.equal(rows.length, 1);
  const x = rows[0];
  assert.equal(x.name, name);
  assert.equal(x.role, role);
  assert.equal(x.session_role, role);
  assert.equal(x.owner, true);
  assert.match(x.version, /^17\d{4}$/);
  return x.oid;
}

function expectedJournal() {
  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
  assert.ok([31,33].includes(journal.entries.length), 'Exact J31 or combined J33 only');
  const rows = journal.entries.map((e, i) => {
    assert.equal(e.idx, i);
    assert.match(e.tag, /^\d{4}_[a-z0-9_]+$/);
    return { id: i + 1, hash: sha(readFileSync('drizzle/' + e.tag + '.sql')),
      created_at: String(e.when) };
  });
  assert.deepEqual(rows.slice(28,30).map(x => [x.hash, x.created_at]), [
    ['2a248f44d4d5f98a6d18c1d590f3689723146dad25bffedfcc0ef3564aac96f6', '1798486780787'],
    ['7614624de191c0e2a6e4c730858bfbbc542664b9a2b28bc9046efd5c16c46255', '1798486857686'],
  ], 'Exact J30 expiration migration pins');
  const subscription = ['acbf5e5ef35371beaa6ec25169f5e5cfb68e6b2519aacb5d5829c61c43b7c749','1798520324599'];
  const vk = [
    ['0e2e9c4c706e1f221a9df88879965b7f752ecc011669dd059db656e0857d6778','1798520324597'],
    ['4a96651844f4fd16783eac18726968ee00b08ec3360ab872bcead00ef91cb117','1798520324598'],
  ];
  assert.deepEqual(rows.slice(30).map(x=>[x.hash,x.created_at]),rows.length===31?[subscription]:[...vk,subscription], 'Exact TEST subscription and optional VK migration pins');
  const tags=journal.entries.slice(30).map(e=>e.tag);
  assert.deepEqual(tags,rows.length===31?['0032_admin_subscription_controls']:['0030_vk_video_publication_stages','0031_vk_video_mutation_intents','0032_admin_subscription_controls']);
  return rows;
}

async function snapshot(db, expected) {
  await db.query("SET TIME ZONE 'UTC'; SET DateStyle TO 'ISO, YMD'");
  const journal = (await db.query('SELECT id, hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  assert.deepEqual(journal, expected, 'Migration journal differs from exact source');
  const tables = (await db.query("SELECT table_schema AS schema, table_name AS name FROM information_schema.tables WHERE table_schema IN ('public','drizzle') AND table_type='BASE TABLE' ORDER BY table_schema,table_name")).rows;
  assert.equal(tables.length, expected.length===31?42:44, 'J31/J33 public + migration journal tables');
  const records = [];
  for (const { schema, name } of tables) {
    const { rows } = await db.query('SELECT row_to_json(t)::text AS row FROM ' + ident(schema) + '.' + ident(name) + ' t');
    records.push({ table: schema + '.' + name, count: rows.length, digest: sha(JSON.stringify(rows.map(r => r.row).sort())) });
  }
  const seqs = (await db.query("SELECT n.nspname AS schema,c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='S' AND n.nspname IN ('public','drizzle') ORDER BY n.nspname,c.relname")).rows;
  const sequences = [];
  for (const { schema, name } of seqs) {
    const { rows } = await db.query('SELECT last_value::text, is_called FROM ' + ident(schema) + '.' + ident(name));
    sequences.push({ sequence: schema + '.' + name, ...rows[0] });
  }
  assert.equal(sequences.length, 2, 'Exact J30 sequence count');
  assert.ok(sequences.some(s => s.is_called) && sequences.some(s => !s.is_called), 'Both sequence states covered');
  assert.deepEqual(sequences.find(s => s.sequence === 'public.billing_invoices_inv_id_seq'),
    { sequence: 'public.billing_invoices_inv_id_seq', last_value: '7', is_called: false }, 'Synthetic invoice sequence state');
  const expectedCounts = { 'public.users': 2, 'public.library_items': 1, 'public.posts': 1,
    'public.shared_library_items': 1, 'public.admin_audit_events': 2,
    'public.test_subscription_settings':1, 'public.test_promo_codes':1, 'public.test_trial_grants':1 };
  for (const row of records) {
    assert.equal(row.count, row.table === 'drizzle.__drizzle_migrations' ? expected.length : (expectedCounts[row.table] ?? 0),
      'Unexpected fixture data in ' + row.table);
  }
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.users WHERE email LIKE '%@example.invalid' AND password_hash IS NULL")).rows[0].n, 2, 'Synthetic passwordless identities');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.shared_library_items WHERE expires_at='2030-01-01T00:00:00Z'")).rows[0].n, 1, 'Synthetic shared expiry');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.admin_audit_events WHERE action='LIBRARY_EXPIRE' AND reason='CATALOG_EXPIRY'")).rows[0].n, 1, 'Synthetic admin audit');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.test_subscription_settings WHERE id=1 AND trial_days=7 AND discount_percent=10 AND uses_per_user=1 AND valid_days=30")).rows[0].n,1,'Synthetic TEST settings');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.test_promo_codes WHERE code='DR-TEST' AND discount_percent=10 AND uses_per_user=1 AND valid_days=30 AND active AND expires_at='2030-01-31T00:00:00Z'")).rows[0].n,1,'Synthetic TEST promo');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.test_trial_grants WHERE user_id='dr-agent' AND granted_days=7 AND ends_at='2030-01-08T00:00:00Z'")).rows[0].n,1,'Synthetic TEST trial');
  return { journal, records, sequences };
}

function normalizedSchema(name) {
  // Recent PG versions randomize only the psql script restriction key in a
  // plain dump; remove only those two generated lines, not object definitions.
  return dockerPg('pg_dump', name, ['--schema-only', '--no-owner', '--no-acl'])
    .toString('utf8').replace(/\r\n/g, '\n').split('\n')
    .filter(line => !/^\\(?:un)?restrict [A-Za-z0-9]+$/.test(line)).join('\n');
}

try {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Existing hosted CI only');
  assert.equal(process.env.PLANLY_SYNTHETIC_RESTORE, 'isolated-ci');
  assert.match(container, /^[a-f0-9]{64}$/);
  await requireDisposableFixture();
  base = new URL(process.env.DATABASE_URL);
  assert.equal(base.port, '5432');
  // Independently bind the exact Docker service to the admitted DB marker
  // before using any container executable or creating disposable databases.
  const inside = dockerPg('psql', primary, ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c',
    "SELECT pg_catalog.shobj_description(oid,'pg_database') || '|' || current_setting('server_version_num') FROM pg_catalog.pg_database WHERE datname=current_database()"]).toString().trim();
  assert.match(inside, /^\w{64}\|17\d{4}$/);
  assert.equal(inside.split('|')[0], marker);
  const expected = expectedJournal();
  const suffix = randomUUID().replaceAll('-', '');
  const source = 'planly_dr_src_' + suffix;
  const target = 'planly_dr_dst_' + suffix;

  stage = 'create separate source and target';
  await createDb(source);
  await createDb(target);
  const sourceOid = await withDb(source, db => fixtureIdentity(source, db));
  const targetOid = await withDb(target, async db => {
    const oid = await fixtureIdentity(target, db);
    const count = (await db.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema IN ('public','drizzle')")).rows[0].n;
    assert.equal(count, 0, 'Restore target must be truly empty');
    return oid;
  });
  assert.notEqual(sourceOid, targetOid);

  stage = 'apply actual project migrations to source only';
  run('pnpm', ['db:migrate'], { PATH: process.env.PATH, HOME: process.env.HOME,
    CI: 'true', NODE_ENV: 'test', DATABASE_URL: dbUrl(source) }, undefined, 60000);

  stage = 'seed passwordless synthetic J31/J33 records';
  const before = await withDb(source, async db => {
    // Nothing from the ordinary fixture is copied. No credentials, real
    // media, social accounts, sessions, invoices, or external provider calls.
    await db.query("INSERT INTO public.users(id,email,display_name,role) VALUES ('dr-admin','admin@example.invalid','Synthetic admin','ADMIN'),('dr-agent','agent@example.invalid','Synthetic agent','USER');"
      + "INSERT INTO public.library_items(id,user_id,title,body_text) VALUES ('dr-library','dr-admin','Synthetic catalogue','Synthetic text');"
      + "INSERT INTO public.shared_library_items(id,source_id,expires_at) VALUES ('00000000-0000-4000-8000-000000000001','dr-library','2030-01-01T00:00:00Z');"
      + "INSERT INTO public.posts(id,user_id,title,base_text) VALUES ('dr-draft','dr-agent','Synthetic draft','Synthetic draft body');"
      + "INSERT INTO public.admin_audit_events(operation_id,actor_ref,subject_ref,action,reason,outcome) VALUES ('00000000-0000-4000-8000-000000000002',repeat('a',64),repeat('b',64),'LIBRARY_EXPIRE','CATALOG_EXPIRY','DB_COMMITTED');"
      + "INSERT INTO public.test_subscription_settings(id) VALUES (1);"
      + "INSERT INTO public.test_promo_codes(id,code,discount_percent,uses_per_user,valid_days,created_at,expires_at) VALUES ('00000000-0000-4000-8000-000000000003','DR-TEST',10,1,30,'2030-01-01T00:00:00Z','2030-01-31T00:00:00Z');"
      + "INSERT INTO public.test_trial_grants(user_id,starts_at,ends_at,granted_days) VALUES ('dr-agent','2030-01-01T00:00:00Z','2030-01-08T00:00:00Z',7);"
      + "INSERT INTO public.admin_audit_events(operation_id,actor_ref,subject_ref,action,reason,outcome) VALUES ('00000000-0000-4000-8000-000000000004',repeat('a',64),repeat('c',64),'PROMO_CREATE','OWNER_REQUEST','DB_COMMITTED');"
      + "SELECT setval('public.billing_invoices_inv_id_seq',7,false);");
    return snapshot(db, expected);
  });

  stage = 'native PG17 custom dump and restore';
  const schema = normalizedSchema(source);
  const dump = dockerPg('pg_dump', source, ['--format=custom', '--no-owner', '--no-acl']);
  assert.equal(dump.subarray(0, 5).toString(), 'PGDMP');
  assert.ok(dump.length > 10000 && dump.length < 5 * 1024 * 1024, 'Unexpected synthetic archive size');
  dockerPg('pg_restore', target, ['--single-transaction', '--exit-on-error', '--no-owner', '--no-acl'], dump);

  stage = 'compare restored schema, all records, journal and sequences';
  assert.equal(sha(normalizedSchema(target)), sha(schema), 'Schema-only definition mismatch');
  const after = await withDb(target, db => snapshot(db, expected));
  assert.deepEqual(after, before, 'Restored logical data differs from source');
  assert.deepEqual(await withDb(source, db => snapshot(db, expected)), before, 'Source changed during backup/restore');
  result = { status: 'SYNTHETIC_TEST_SUBSCRIPTION_LOGICAL_RESTORE_PASS', migrations: expected.length,
    tables: before.records.length, sequences: before.sequences.length, schema_sha256: sha(schema),
    dump_sha256: sha(dump), archive_bytes: dump.length, same_disposable_server: true,
    actual_accept_data_restored: false, whole_vps_recovery_proven: false };
} catch (error) {
  const code = /^[A-Z0-9_]+$/.test(error?.code ?? '') ? error.code : 'FAILED';
  // Report only an allow-listed label, never arbitrary assertion text/diffs.
  const assertion = code === 'ERR_ASSERTION' && [
    'Migration journal differs from exact source', 'J31/J33 public + migration journal tables',
    'Exact J30 sequence count', 'Both sequence states covered', 'Synthetic invoice sequence state',
    'Unexpected fixture data in ', 'Synthetic passwordless identities',
    'Synthetic shared expiry', 'Synthetic admin audit','Synthetic TEST settings','Synthetic TEST promo','Synthetic TEST trial', 'Schema-only definition mismatch',
    'Restored logical data differs from source', 'Source changed during backup/restore',
  ].find(label => typeof error?.message === 'string' && error.message.startsWith(label));
  failure = { stage, code, ...(assertion ? { assertion } : {}) };
} finally {
  for (const name of owned.reverse()) {
    try {
      // Only our successfully created UUID databases, no FORCE/termination.
      await withDb(primary, db => db.query('DROP DATABASE ' + ident(name)));
    } catch { failure = { stage: 'owned fixture cleanup', code: 'FAILED' }; }
  }
}

if (failure) {
  console.error('SYNTHETIC_TEST_SUBSCRIPTION_LOGICAL_RESTORE_FAIL ' + JSON.stringify(failure));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ...result, cleanup: true, elapsed_ms: Date.now() - began }));
}

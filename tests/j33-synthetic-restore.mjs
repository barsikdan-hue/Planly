// CI-only synthetic PostgreSQL 17 logical backup/restore. Not accept or VPS disaster recovery.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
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
const prefixFolders = [];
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
  assert.equal(journal.entries.length,33,'Exact J33 journal only');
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
  assert.deepEqual(rows.slice(30,31).map(x=>[x.hash,x.created_at]),[subscription], 'Exact TEST subscription migration pin');
  assert.deepEqual(journal.entries.slice(30).map(e=>e.tag),['0032_admin_subscription_controls','0033_vk_video_publication_stages','0034_vk_video_mutation_intents']);
  assert.deepEqual(rows.slice(31).map(x=>[x.hash,x.created_at]),[
    ['0e2e9c4c706e1f221a9df88879965b7f752ecc011669dd059db656e0857d6778','1798520324600'],
    ['4a96651844f4fd16783eac18726968ee00b08ec3360ab872bcead00ef91cb117','1798520324601'],
  ],'Exact appended VK migration pins');
  const canonical=journal.entries.map((entry,i)=>({idx:entry.idx,tag:entry.tag,when:entry.when,version:entry.version,breakpoints:entry.breakpoints,hash:rows[i].hash}));
  assert.equal(sha(JSON.stringify(canonical.slice(0,30))),'bb999c5d6d4afdb10c8851e607503cb0f6e2824278467f7293c19e5129afc5f5','Exact J30 prefix digest');
  assert.equal(sha(JSON.stringify(canonical.slice(0,31))),'2b2d4e891e38d23331cbd9df37dfe972055a184f4fd3340be89ab53ee0eb9361','Exact J31 journal digest');
  assert.equal(sha(JSON.stringify(canonical)),'e38b3d547d3ed0fbcdbf14b88333a54898ff0e3b4e3477eb9294bcf5eed03109','Exact J33 journal digest');
  assert.ok(canonical.every((e,i)=>i===0||e.when>canonical[i-1].when),'Strict migration chronology');
  return rows;
}

// Use the real Drizzle migrator on an exact immutable prefix of checked-in SQL.
// No manual journal seeding. Apply the exact J30 then J31 prefix using Drizzle;
// the ordinary project CLI then upgrades populated J31 to exact J33.
async function applyPrefix(name,expected,count) {
  assert.ok(count===30||count===31,'Only exact J30/J31 prefix');
  const journal=JSON.parse(readFileSync('drizzle/meta/_journal.json','utf8'));
  const parent=realpathSync(tmpdir()), folder=mkdtempSync(join(parent,'planly-admin-prefix-'));
  prefixFolders.push({folder,parent});
  mkdirSync(join(folder,'meta'));
  const entries=journal.entries.slice(0,count);
  writeFileSync(join(folder,'meta','_journal.json'),JSON.stringify({...journal,entries}));
  for(const entry of entries) {
    const bytes=readFileSync('drizzle/'+entry.tag+'.sql');
    assert.equal(sha(bytes),expected[entry.idx].hash,'Exact staged prefix SQL');
    writeFileSync(join(folder,entry.tag+'.sql'),bytes);
  }
  await withDb(name, db=>migrate(drizzle(db),{migrationsFolder:folder}));
}

async function snapshot(db, expected) {
  await db.query("SET TIME ZONE 'UTC'; SET DateStyle TO 'ISO, YMD'");
  const journal = (await db.query('SELECT id, hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  assert.deepEqual(journal, expected, 'Migration journal differs from exact source');
  const tables = (await db.query("SELECT table_schema AS schema, table_name AS name FROM information_schema.tables WHERE table_schema IN ('public','drizzle') AND table_type='BASE TABLE' ORDER BY table_schema,table_name")).rows;
  assert.ok([30,31,33].includes(expected.length));
  assert.equal(tables.length,{30:39,31:42,33:44}[expected.length],'Exact J30/J31/J33 public + migration journal tables');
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
  assert.equal(sequences.length, 2, 'Exact J30/J31/J33 sequence count');
  assert.deepEqual(sequences.find(s => s.sequence === 'public.billing_invoices_inv_id_seq'),
    { sequence: 'public.billing_invoices_inv_id_seq', last_value: '7', is_called: false }, 'Synthetic invoice sequence state');
  const migrationSequence=sequences.find(s=>s.sequence==='drizzle.__drizzle_migrations_id_seq');
  assert.deepEqual(migrationSequence,{sequence:'drizzle.__drizzle_migrations_id_seq',last_value:String(expected.length),is_called:true},'Exact migration sequence state');
  return { journal, records, sequences };
}

// A journal and its own sequence must grow; every old public row and its
// contents (including immutable audit) must remain byte-equivalent by digest.
function assertForwardPreserved(before,after,newTables=[],appendCount=1) {
  const prior=before.records.filter(r=>r.table!=='drizzle.__drizzle_migrations');
  const current=after.records.filter(r=>r.table!=='drizzle.__drizzle_migrations');
  assert.deepEqual(current.filter(x=>prior.some(y=>y.table===x.table)),prior,'Existing public rows changed by migration');
  const added=current.filter(x=>!prior.some(y=>y.table===x.table));
  assert.deepEqual(added.map(x=>x.table).sort(),[...newTables].sort(),'Unexpected tables during migration');
  assert.ok(added.every(x=>x.count===0),'New tables not empty at migration');
  assert.deepEqual(after.journal.slice(0,before.journal.length),before.journal,'Old journal prefix changed');
  // The invoice sequence state must survive; only the migration journal and
  // its own serial sequence advance by exactly the pinned append count.
  const businessSequence=s=>s.sequences.filter(x=>x.sequence!=='drizzle.__drizzle_migrations_id_seq');
  assert.deepEqual(businessSequence(after),businessSequence(before),'Existing business sequence changed');
  assert.equal(after.journal.length,before.journal.length+appendCount,'Exact migration append count');
}

// All IDs are deterministic synthetic values; audit refs are fictional hashes.
function auditId(n){return '00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');}
async function audit(db,n,action,reason,outcome,subject,target=null,related=null) {
  return db.query('INSERT INTO public.admin_audit_events(operation_id,related_operation_id,actor_ref,subject_ref,target_user_ref,action,reason,outcome) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [auditId(n),related===null?null:auditId(related),'a'.repeat(64),subject.repeat(64),target===null?null:target.repeat(64),action,reason,outcome]);
}
async function seedOldJ30(db) {
  // No data from primary fixture; no real user, payment, provider or secret.
  await db.query("INSERT INTO public.users(id,email,display_name,role) VALUES ('dr-admin','admin@example.invalid','Synthetic admin','ADMIN'),('dr-agent','agent@example.invalid','Synthetic agent','USER');"
    + "INSERT INTO public.library_items(id,user_id,title,body_text) VALUES ('dr-library','dr-admin','Synthetic catalogue','Synthetic text');"
    + "INSERT INTO public.shared_library_items(id,source_id,expires_at) VALUES ('00000000-0000-4000-8000-000000000001','dr-library','2030-01-01T00:00:00Z');"
    + "INSERT INTO public.posts(id,user_id,title,base_text) VALUES ('dr-draft','dr-agent','Synthetic draft','Synthetic draft body');"
    + "SELECT setval('public.billing_invoices_inv_id_seq',7,false);");
  await audit(db,1,'LIBRARY_EXPIRE','CATALOG_EXPIRY','DB_COMMITTED','b');
  await audit(db,2,'USER_DELETE','OWNER_REQUEST','CLEANUP_PENDING','d','d');
  await audit(db,3,'POST_RESCHEDULE','SCHEDULE_CHANGE','QUEUE_RECONCILE_PENDING','e','d');
  await audit(db,4,'POST_RESCHEDULE','SCHEDULE_CHANGE','NO_CHANGE','e','d');
  await audit(db,5,'POST_RESCHEDULE','SCHEDULE_CHANGE','REJECTED','e','d',3);
}
async function seedJ31(db) {
  await db.query("INSERT INTO public.test_subscription_settings(id) VALUES (1);"
    + "INSERT INTO public.test_promo_codes(id,code,discount_percent,uses_per_user,valid_days,created_at,expires_at) VALUES ('00000000-0000-4000-8000-000000000003','DR-TEST',10,1,30,'2030-01-01T00:00:00Z','2030-01-31T00:00:00Z');"
    + "INSERT INTO public.test_trial_grants(user_id,starts_at,ends_at,granted_days) VALUES ('dr-agent','2030-01-01T00:00:00Z','2030-01-08T00:00:00Z',7);");
  await audit(db,6,'SUBSCRIPTION_SETTINGS_UPDATE','OWNER_REQUEST','DB_COMMITTED','c');
  await audit(db,7,'PROMO_CREATE','OWNER_REQUEST','DB_COMMITTED','c');
  await audit(db,8,'PROMO_UPDATE','OWNER_REQUEST','NO_CHANGE','c');
  await audit(db,9,'USER_GRANT_TRIAL','OWNER_REQUEST','DB_COMMITTED','d','d');
}
async function finalSnapshot(db,expected) {
  const result=await snapshot(db,expected);
  const expectedCounts={ 'public.users':2, 'public.library_items':1, 'public.posts':1, 'public.shared_library_items':1,
    'public.admin_audit_events':9, 'public.test_subscription_settings':1, 'public.test_promo_codes':1, 'public.test_trial_grants':1 };
  for(const row of result.records)assert.equal(row.count,row.table==='drizzle.__drizzle_migrations'?expected.length:(expectedCounts[row.table]??0),'Unexpected fixture data in '+row.table);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.users WHERE email LIKE '%@example.invalid' AND password_hash IS NULL")).rows[0].n,2,'Synthetic passwordless identities');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.shared_library_items WHERE expires_at='2030-01-01T00:00:00Z'")).rows[0].n,1,'Synthetic shared expiry');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.admin_audit_events WHERE action='LIBRARY_EXPIRE' AND reason='CATALOG_EXPIRY'")).rows[0].n,1,'Synthetic admin audit');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.test_subscription_settings WHERE id=1 AND trial_days=7 AND discount_percent=10 AND uses_per_user=1 AND valid_days=30")).rows[0].n,1,'Synthetic TEST settings');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.test_promo_codes WHERE code='DR-TEST' AND discount_percent=10 AND uses_per_user=1 AND valid_days=30 AND active AND expires_at='2030-01-31T00:00:00Z'")).rows[0].n,1,'Synthetic TEST promo');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM public.test_trial_grants WHERE user_id='dr-agent' AND granted_days=7 AND ends_at='2030-01-08T00:00:00Z'")).rows[0].n,1,'Synthetic TEST trial');
  return result;
}

function normalizedSchema(name) {
  // Recent PG versions randomize only the psql script restriction key in a
  // plain dump; remove only those two generated lines, not object definitions.
  return dockerPg('pg_dump', name, ['--schema-only', '--no-owner', '--no-acl'])
    .toString('utf8').replace(/\r\n/g, '\n').split('\n')
    .filter(line => !/^\\(?:un)?restrict [A-Za-z0-9]+$/.test(line)).join('\n');
}

// Compare every dump byte except the existing random psql restriction keys.
// PostgreSQL 17 may flatten associative CHECK expression groups when a dump
// is parsed again (native proof in PR154 for different, VK-only constraints).
// Preserve the six exact J31 CHECK-name admissions and add only the two exact
// VK clock CHECKs proven in standalone PR154. No other CHECK or SQL-line
// equivalence is allowed; native same-PG17 flags and source reparse remain mandatory.
const admittedChecks = new Map([
  ['test_subscription_settings', new Set(['test_subscription_settings_singleton', 'test_subscription_settings_bounds'])],
  ['test_promo_codes', new Set(['test_promo_code_format', 'test_promo_bounds', 'test_promo_expiry'])],
  ['test_trial_grants', new Set(['test_trial_grant_duration'])],
  ['vk_video_mutation_intents',new Set(['vkvi_clock'])],
  ['vk_video_publication_stages',new Set(['vkvs_clock'])],
]);
let schemaMismatch = null;

async function verifyRestoredSchema(sourceName, targetName, sourceOid, targetOid, original, restored) {
  if (original === restored) return [];
  const left = original.split('\n'), right = restored.split('\n');
  const approved = [], samples = [];
  let table = null, object = null, differences = 0, rejected = 0;
  // The dump contains only our synthetic fixture. Report no raw DDL, error
  // messages, rows, DSNs or credentials; only bounded public names/hashes.
  const hashLine = line => line === undefined ? null : sha(line);
  const parse = line => /^    CONSTRAINT ([a-z_]+) (CHECK .+?)(,?)$/.exec(line ?? '');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i]?.startsWith('-- Name: ')) {
      const header = /^-- Name: ([a-z0-9_]{1,63}); Type: TABLE; Schema: public; Owner: -$/.exec(left[i]);
      table = header ? header[1] : null;
      const publicObject = /^-- Name: ([a-z0-9_ ]{1,100}); Type: ([A-Z ]{1,40}); Schema: public; Owner: -$/.exec(left[i]);
      object = publicObject ? publicObject[1] : null;
    }
    if (left[i] === right[i]) continue;
    differences++;
    const a = parse(left[i]), z = parse(right[i]);
    const known = Boolean(table && a && z && a[1] === z[1] && a[3] === z[3] && admittedChecks.get(table)?.has(a[1]));
    if (samples.length < 8) samples.push({
      line: i + 1, public_object: object, public_table: table,
      check: a?.[1]?.slice(0, 63) ?? z?.[1]?.slice(0, 63) ?? null,
      allowed_exact_check_name: known, source_line_sha256: hashLine(left[i]), restored_line_sha256: hashLine(right[i]),
    });
    if (known) approved.push({ table, name: a[1], original: a[2], restored: z[2] });
    else rejected++;
  }
  schemaMismatch = { phase: 'strict dump comparison', source_lines: left.length,
    restored_lines: right.length, differences, rejected, samples,
    source_schema_sha256: sha(original), restored_schema_sha256: sha(restored) };
  assert.equal(left.length, right.length, 'Schema-only definition mismatch');
  assert.equal(rejected, 0, 'Schema-only definition mismatch');
  assert.ok(approved.length > 0 && approved.length <= 8, 'Schema-only definition mismatch');
  assert.equal(new Set(approved.map(x => x.table + '.' + x.name)).size, approved.length, 'Schema-only definition mismatch');
  assert.ok(owned.includes(sourceName) && owned.includes(targetName) && sourceName !== targetName, 'Schema-only definition mismatch');
  assert.match(sourceName, /^planly_dr_src_[a-f0-9]{32}$/);
  assert.match(targetName, /^planly_dr_dst_[a-f0-9]{32}$/);
  assert.notEqual(sourceOid, targetOid);

  async function check(db, tableName, name) {
    const rows = (await db.query("SELECT pg_get_constraintdef(c.oid, false) AS definition, c.contype, c.convalidated, c.connoinherit, c.conislocal, c.coninhcount, c.condeferrable, c.condeferred, c.conparentid::text AS conparentid, c.conkey::text AS conkey FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public' AND t.relname=$1 AND c.conname=$2", [tableName, name])).rows;
    assert.equal(rows.length, 1, 'Schema-only definition mismatch');
    return rows[0];
  }
  const flags = ({ definition, ...rest }) => rest;
  const targetChecks = await withDb(targetName, async db => {
    schemaMismatch.phase = 'target catalog identity';
    assert.equal(await fixtureIdentity(targetName, db), targetOid, 'Schema-only definition mismatch');
    const list = [];
    for (const x of approved) {
      schemaMismatch.check = x.table + '.' + x.name;
      list.push(await check(db, x.table, x.name));
    }
    return list;
  });
  await withDb(sourceName, async db => {
    schemaMismatch.phase = 'source catalog identity';
    assert.equal(await fixtureIdentity(sourceName, db), sourceOid, 'Schema-only definition mismatch');
    await db.query('BEGIN');
    try {
      for (let i = 0; i < approved.length; i++) {
        const x = approved[i];
        schemaMismatch.check = x.table + '.' + x.name;
        schemaMismatch.phase = 'source and restored catalog CHECKs';
        const before = await check(db, x.table, x.name), after = targetChecks[i];
        assert.equal(before.contype, 'c', 'Schema-only definition mismatch');
        assert.equal(before.convalidated, true, 'Schema-only definition mismatch');
        assert.equal(before.connoinherit, false, 'Schema-only definition mismatch');
        assert.equal(before.conislocal, true, 'Schema-only definition mismatch');
        assert.equal(before.coninhcount, 0, 'Schema-only definition mismatch');
        assert.equal(before.condeferrable, false, 'Schema-only definition mismatch');
        assert.equal(before.condeferred, false, 'Schema-only definition mismatch');
        assert.equal(before.conparentid, '0', 'Schema-only definition mismatch');
        assert.equal(before.definition, x.original, 'Schema-only definition mismatch');
        assert.equal(after.definition, x.restored, 'Schema-only definition mismatch');
        assert.deepEqual(flags(before), flags(after), 'Schema-only definition mismatch');

        schemaMismatch.phase = 'same-PG17 source CHECK reparse';
        const temporary = 'dr_reparse_' + randomUUID().replaceAll('-', '');
        // Duplicate only the source catalog definition on its own table. NOT
        // VALID avoids scanning rows for our temporary duplicate; exact original
        // CHECK remains validated and active, rollback is unconditional.
        await db.query('ALTER TABLE public.' + ident(x.table) + ' ADD CONSTRAINT ' + ident(temporary) + ' ' + before.definition + ' NOT VALID');
        const replay = await check(db, x.table, temporary);
        assert.deepEqual(flags(replay), { ...flags(after), convalidated: false }, 'Schema-only definition mismatch');
        assert.ok(replay.definition.endsWith(' NOT VALID'), 'Schema-only definition mismatch');
        assert.equal(replay.definition.slice(0, -' NOT VALID'.length), after.definition, 'Schema-only definition mismatch');
      }
    } finally { await db.query('ROLLBACK'); }
  });
  schemaMismatch.phase = 'verify exact source schema after rollback';
  return approved.map(x => x.table + '.' + x.name);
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

  stage = 'apply exact J30 prefix to source only';
  await applyPrefix(source,expected,30);
  const j30=await withDb(source,async db=>{await seedOldJ30(db);return snapshot(db,expected.slice(0,30));});

  stage = 'upgrade populated J30 to exact J31 using actual Drizzle prefix';
  await applyPrefix(source,expected,31);
  const j31Empty=await withDb(source,db=>snapshot(db,expected.slice(0,31)));
  assertForwardPreserved(j30,j31Empty,['public.test_subscription_settings','public.test_promo_codes','public.test_trial_grants']);
  stage = 'seed valid subscription settings, promo, trial and all four J31 audit actions';
  const j31Populated=await withDb(source,async db=>{await seedJ31(db);return finalSnapshot(db,expected.slice(0,31));});

  stage = 'append two VK migrations to populated J31 via actual project runner';
  run('pnpm', ['db:migrate'], { PATH: process.env.PATH, HOME: process.env.HOME,
    CI: 'true', NODE_ENV: 'test', DATABASE_URL: dbUrl(source) }, undefined, 60000);
  const before=await withDb(source,db=>finalSnapshot(db,expected));
  assertForwardPreserved(j31Populated,before,['public.vk_video_publication_stages','public.vk_video_mutation_intents'],2);
  // Re-run the exact project migration command: neither old data nor the new
  // empty VK tables / journal / sequences may change or double-apply.
  stage = 'repeat exact J33 migration no-op';
  run('pnpm', ['db:migrate'], { PATH: process.env.PATH, HOME: process.env.HOME,
    CI: 'true', NODE_ENV: 'test', DATABASE_URL: dbUrl(source) }, undefined, 60000);
  assert.deepEqual(await withDb(source,db=>finalSnapshot(db,expected)),before,'Exact J33 rerun changed state');

  stage = 'native PG17 custom dump and restore';
  const schema = normalizedSchema(source);
  const dump = dockerPg('pg_dump', source, ['--format=custom', '--no-owner', '--no-acl']);
  assert.equal(dump.subarray(0, 5).toString(), 'PGDMP');
  assert.ok(dump.length > 10000 && dump.length < 5 * 1024 * 1024, 'Unexpected synthetic archive size');
  dockerPg('pg_restore', target, ['--single-transaction', '--exit-on-error', '--no-owner', '--no-acl'], dump);

  stage = 'compare restored schema, all records, journal and sequences';
  const restoredSchema = normalizedSchema(target);
  const reparsedChecks = await verifyRestoredSchema(source, target, sourceOid, targetOid, schema, restoredSchema);
  assert.equal(sha(normalizedSchema(source)), sha(schema), 'Schema-only definition mismatch after source rollback');
  schemaMismatch = null;
  const after = await withDb(target, db => finalSnapshot(db, expected));
  assert.deepEqual(after, before, 'Restored logical data differs from source');
  assert.deepEqual(await withDb(source, db => finalSnapshot(db, expected)), before, 'Source changed during backup/restore');
  result = { status: 'SYNTHETIC_J33_FORWARD_LOGICAL_RESTORE_PASS', migrations: expected.length, forward_populated_j30_j31:true, forward_populated_j31_j33:true, legacy_rows_preserved:true, vk_stage_tables_empty:true, migration_rerun_no_change:true,
    tables: before.records.length, sequences: before.sequences.length, schema_sha256: sha(schema),
    restored_schema_sha256: sha(restoredSchema), reparsed_check_constraints: reparsedChecks,
    dump_sha256: sha(dump), archive_bytes: dump.length, same_disposable_server: true,
    actual_accept_data_restored: false, whole_vps_recovery_proven: false };
} catch (error) {
  const code = /^[A-Z0-9_]+$/.test(error?.code ?? '') ? error.code : 'FAILED';
  // Report only an allow-listed label, never arbitrary assertion text/diffs.
  const assertion = code === 'ERR_ASSERTION' && [
    'Migration journal differs from exact source', 'Exact J30/J31/J33 public + migration journal tables',
    'Exact J30/J31/J33 sequence count', 'Exact migration sequence state', 'Synthetic invoice sequence state',
    'Existing public rows changed by migration', 'Unexpected tables during migration', 'New tables not empty at migration', 'Old journal prefix changed', 'Exact staged prefix SQL','Existing business sequence changed','Exact migration append count','Exact J30 prefix digest','Exact J31 journal digest','Exact J33 journal digest','Exact appended VK migration pins','Strict migration chronology','Exact J33 rerun changed state',
    'Unexpected fixture data in ', 'Synthetic passwordless identities',
    'Synthetic shared expiry', 'Synthetic admin audit','Synthetic TEST settings','Synthetic TEST promo','Synthetic TEST trial', 'Schema-only definition mismatch',
    'Restored logical data differs from source', 'Source changed during backup/restore',
  ].find(label => typeof error?.message === 'string' && error.message.startsWith(label));
  failure = { stage, code, ...(assertion ? { assertion } : {}), ...(schemaMismatch ? { schema_mismatch: schemaMismatch } : {}) };
} finally {
  for (const {folder,parent} of prefixFolders.reverse()) {
    try {
      const checked=realpathSync(folder);
      assert.equal(dirname(checked),parent);assert.ok(basename(checked).startsWith('planly-admin-prefix-'));
      rmSync(checked,{recursive:true,force:true});
    } catch { failure={stage:'owned prefix cleanup',code:'FAILED'}; }
  }
  for (const name of owned.reverse()) {
    try {
      // Only our successfully created UUID databases, no FORCE/termination.
      await withDb(primary, db => db.query('DROP DATABASE ' + ident(name)));
    } catch { failure = { stage: 'owned fixture cleanup', code: 'FAILED' }; }
  }
}

if (failure) {
  console.error('SYNTHETIC_J33_FORWARD_LOGICAL_RESTORE_FAIL ' + JSON.stringify(failure));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ...result, cleanup: true, elapsed_ms: Date.now() - began }));
}

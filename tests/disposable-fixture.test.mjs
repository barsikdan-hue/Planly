import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

test('destructive Node test entrypoints admit a disposable fixture before registering setup or cleanup', async () => {
  const ordinary = (await readdir(new URL('./', import.meta.url))).filter(name => name.endsWith('.integration.test.ts'));
  ordinary.push('api-contract.test.ts', 'library-batch-http.test.ts', 'publication-delivery-current-build.test.ts',
    'social-connection-migration.test.mjs', 'swipe-feedback-api.test.ts');
  for (const name of ordinary) {
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    assert.ok(source.startsWith("import './helpers/require-disposable-fixture.ts';"), name + ': direct entrypoint must fail closed');
  }
});


const marker = 'a'.repeat(64), privateExample = 'not-a-real-password';
const env = { NODE_ENV: 'test', PLANLY_TEST_ALLOW_DESTRUCTIVE: 'disposable-fixture-v1', PLANLY_TEST_FIXTURE_ID: marker,
  DATABASE_URL: `postgresql://planly_test_runner:${privateExample}@127.0.0.1:5432/planly_test`,
  REDIS_URL: 'redis://127.0.0.1:6379/15' };
const correctDb = { database: 'planly_test', role: 'planly_test_runner', sessionRole: 'planly_test_runner',
  marker, owner: true, superuser: false, createDb: true, createRole: false, replication: false, bypassRls: false, noMembership: true };
const correctRedis = { db: 15, marker };
const { requireDisposableFixture } = await import('./helpers/disposable-fixture.mjs');

function fixture({ environment = env, db = [correctDb], redis = correctRedis, profile = 'local' } = {}) {
  const calls = [];
  const execute = async () => {
    await requireDisposableFixture(profile, environment, {
      async database(target) { calls.push('db-read'); assert.equal(target.databaseUrl, environment.DATABASE_URL);
        if (db instanceof Error) throw db; return db; },
      async redis(target) { calls.push('redis-read'); assert.equal(target.redisUrl, environment.REDIS_URL);
        if (redis instanceof Error) throw redis; return redis; },
    });
    // Stand-in for first destructive use of either service.
    calls.push('delete', 'queue-obliterate');
  };
  return { calls, execute };
}

for (const [label, patch] of Object.entries({
  'missing opt-in': { PLANLY_TEST_ALLOW_DESTRUCTIVE: undefined },
  'missing nonce': { PLANLY_TEST_FIXTURE_ID: undefined },
  'malformed nonce': { PLANLY_TEST_FIXTURE_ID: 'looks-test' },
  'production caller': { NODE_ENV: 'production' },
  'external db': { DATABASE_URL: env.DATABASE_URL.replace('127.0.0.1', 'db.example.invalid') },
  'wrong database': { DATABASE_URL: env.DATABASE_URL.replace('/planly_test', '/planly') },
  'wrong URL role': { DATABASE_URL: env.DATABASE_URL.replace('planly_test_runner', 'postgres') },
  'wrong database options': { DATABASE_URL: env.DATABASE_URL + '?host=other.example.invalid' },
  'missing database URL': { DATABASE_URL: undefined },
  'malformed Redis': { REDIS_URL: 'not-a-url-' + privateExample },
  'external Redis': { REDIS_URL: env.REDIS_URL.replace('127.0.0.1', 'redis.example.invalid') },
  'default Redis namespace': { REDIS_URL: 'redis://127.0.0.1:6379' },
  'wrong Redis namespace': { REDIS_URL: 'redis://127.0.0.1:6379/0' },
  'wrong Redis options': { REDIS_URL: env.REDIS_URL + '?db=0' },
})) test('configuration refuses ' + label + ' before any service probe', async () => {
  const f = fixture({ environment: { ...env, ...patch } });
  await assert.rejects(f.execute, error => /DISPOSABLE_FIXTURE_REQUIRED:/.test(error.message) && !error.message.includes(privateExample));
  assert.deepEqual(f.calls, []);
});

for (const [label, db] of Object.entries({
  'wrong database': [{ ...correctDb, database: 'planly' }],
  'wrong current role': [{ ...correctDb, role: 'postgres' }],
  'wrong session role': [{ ...correctDb, sessionRole: 'postgres' }],
  'missing marker': [{ ...correctDb, marker: null }],
  'wrong marker': [{ ...correctDb, marker: 'b'.repeat(64) }],
  'not owned': [{ ...correctDb, owner: false }],
  'superuser': [{ ...correctDb, superuser: true }],
  'elevated role': [{ ...correctDb, createRole: true }],
  'unexpected membership': [{ ...correctDb, noMembership: false }],
  'multiple identities': [correctDb, correctDb],
  'no identity': [],
  'query failure': new Error(privateExample),
})) test('actual database identity refuses ' + label + ' before any mutation or Redis probe', async () => {
  const f = fixture({ db });
  await assert.rejects(f.execute, error => /DISPOSABLE_FIXTURE_REQUIRED:DATABASE_/.test(error.message) && !error.message.includes(privateExample));
  assert.deepEqual(f.calls, ['db-read']);
});

for (const [label, redis] of Object.entries({
  'server selected DB 0': { db: 0, marker },
  'wrong marker': { db: 15, marker: 'b'.repeat(64) },
  'missing marker': { db: 15, marker: null },
  'read failure': new Error(privateExample),
})) test('actual Redis identity refuses ' + label + ' before DB or queue mutation', async () => {
  const f = fixture({ redis });
  await assert.rejects(f.execute, error => /DISPOSABLE_FIXTURE_REQUIRED:REDIS_/.test(error.message) && !error.message.includes(privateExample));
  assert.deepEqual(f.calls, ['db-read', 'redis-read']);
});

test('both independently matched disposable identities allow the fixture continuation', async () => {
  const f = fixture(); await f.execute();
  assert.deepEqual(f.calls, ['db-read', 'redis-read', 'delete', 'queue-obliterate']);
});

test('self-host production-mode fixture is distinct and requires its explicit profile and markers', async () => {
  const compose = { ...env, NODE_ENV: 'production', PLANLY_SELF_HOST_TEST: 'isolated-ci',
    PLANLY_MULTIUSER_BASE_URL: 'http://localhost:3000', DATABASE_URL: 'postgresql://planly:fixture@postgres:5432/planly',
    REDIS_URL: 'redis://redis:6379' };
  const db = [{ ...correctDb, role: 'planly', sessionRole: 'planly', database: 'planly', superuser: true }];
  const valid = fixture({ profile: 'self-host', environment: compose, db, redis: { db: 0, marker } });
  await valid.execute(); assert.deepEqual(valid.calls, ['db-read','redis-read','delete','queue-obliterate']);
  const wrongProfile = fixture({ environment: compose, db, redis: { db: 0, marker } });
  await assert.rejects(wrongProfile.execute, /DISPOSABLE_FIXTURE_REQUIRED:PROFILE/); assert.deepEqual(wrongProfile.calls, []);
  const noMarker = fixture({ profile: 'self-host', environment: compose, db, redis: { db: 0, marker: null } });
  await assert.rejects(noMarker.execute, /DISPOSABLE_FIXTURE_REQUIRED:REDIS_IDENTITY/);
  assert.deepEqual(noMarker.calls, ['db-read','redis-read']);
});

test('direct worker/library/cancellation test invocation rejects before setup and cleanup without connecting', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  // No inherited connection, session or provider secrets and no reachable target.
  // Missing opt-in rejects before constructing either client.
  const sandboxEnv = Object.fromEntries(['PATH','Path','SystemRoot','TEMP','TMP','HOME'].filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]));
  Object.assign(sandboxEnv, env, { PLANLY_TEST_ALLOW_DESTRUCTIVE: '', DATABASE_URL: env.DATABASE_URL.replace(':5432/', ':1/'),
    REDIS_URL: 'redis://127.0.0.1:1/15' });
  for (const name of ['scheduler-worker.integration.test.ts','library-batch.integration.test.ts','publication-approval-cancellation.integration.test.ts']) {
    const child = spawnSync(process.execPath, ['--experimental-strip-types','--test',fileURLToPath(new URL(name,import.meta.url))],
      { env:sandboxEnv, timeout:20000, encoding:'utf8' });
    assert.equal(child.status,1,name);
    assert.match(child.stdout + child.stderr,/DISPOSABLE_FIXTURE_REQUIRED:OPT_IN/,name);
    assert.doesNotMatch(child.stdout + child.stderr,/ECONNREFUSED|ETIMEDOUT|not-a-real-password/);
  }
});


test('compiled HTTP and Compose destructive entries share the admission, not a bypass', async () => {
  for (const name of ['multiuser-http-smoke.mjs','invitations-http-smoke.mjs','user-management-http-smoke.mjs','billing-http-smoke.mjs']) {
    const source = await readFile(new URL(name,import.meta.url),'utf8');
    assert.ok(source.indexOf('await requireHttpFixture();') > 0 && source.indexOf('await requireHttpFixture();') < source.indexOf('const database ='),name);
  }
  const library = await readFile(new URL('shared-library-http-smoke.mjs',import.meta.url),'utf8');
  assert.match(library,/startSharedLibraryRuntime\(options = \{\}\) \{\s+await requireHttpFixture\(\);/);
  const self = await readFile(new URL('self-host-smoke.mjs',import.meta.url),'utf8');
  const composeAdmission = self.indexOf('admitComposeFixture();');
  assert.ok(composeAdmission > 0 && composeAdmission < self.indexOf("smoke('full')"));
  const ci = await readFile(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
  assert.match(ci,/postgresql:\/\/planly_test_runner:/);
  assert.match(ci,/REDIS_URL: redis:\/\/127\.0\.0\.1:6379\/15/);
  const provision = ci.indexOf('COMMENT ON DATABASE planly_test'), admission = ci.indexOf('Admit exact test DB and Redis before migration');
  assert.ok(provision > 0 && provision < admission && admission < ci.indexOf('run: pnpm db:migrate'));
});

test('same admission module can be supplied on stdin of the disposable web process without a TS parser or service connection', async () => {
  const { spawnSync } = await import('node:child_process');
  const source = await readFile(new URL('./helpers/disposable-fixture.mjs',import.meta.url),'utf8');
  // No connection settings and no opt-in. ESM stdin must parse and reach the
  // same admission denial before either service client can be constructed.
  const sandboxEnv = Object.fromEntries(['PATH','Path','SystemRoot','TEMP','TMP','HOME'].filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]));
  const child = spawnSync(process.execPath,['--experimental-strip-types','--input-type=module'],
    { input: source + "\nawait requireDisposableFixture('self-host');\n", env:sandboxEnv, timeout:15000, encoding:'utf8' });
  assert.equal(child.status,1);
  assert.match(child.stdout + child.stderr,/DISPOSABLE_FIXTURE_REQUIRED:OPT_IN/);
});


// Minimal in-memory wire peers for the real pg/ioredis clients. These are not
// databases; they only implement the startup/read protocol and reject writes.
test('actual client probes accept only read-only wire identities and keep selected Redis DB 15', async () => {
  const net = await import('node:net');
  const sockets = new Set(), databaseCommands = [], redisCommands = [];
  const int = n => { const b=Buffer.alloc(4); b.writeInt32BE(n); return b; };
  const short = n => { const b=Buffer.alloc(2); b.writeInt16BE(n); return b; };
  const cstring = str => Buffer.from(str+'\0');
  const packet = (kind,...parts) => {const body=Buffer.concat(parts); return Buffer.concat([Buffer.from(kind),int(body.length+4),body]);};
  const row = {...correctDb};
  const pg = net.createServer(socket => {
    sockets.add(socket); socket.on('close',()=>sockets.delete(socket)); socket.on('error',()=>{});
    let pending=Buffer.alloc(0), startup=true;
    socket.on('data', chunk => {
      pending=Buffer.concat([pending,chunk]);
      while (pending.length >= (startup?4:5)) {
        const length=pending.readInt32BE(startup?0:1), total=length+(startup?0:1);
        if(pending.length<total) return;
        const frame=pending.subarray(0,total); pending=pending.subarray(total);
        if(startup){
          if(frame.readInt32BE(4)===80877103){socket.write('N');continue;}
          startup=false;
          socket.write(Buffer.concat([packet('R',int(0)),packet('S',cstring('server_version'),cstring('17.0')),
            packet('K',int(1),int(2)),packet('Z',Buffer.from('I'))]));
        }else if(frame[0]===81){ // simple SELECT
          const sql=frame.subarray(5,-1).toString();databaseCommands.push(sql);
          if(!/^SELECT pg_catalog\.current_database\(\)/.test(sql) || /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP)\b/i.test(sql)){socket.destroy();return;}
          const columns=Object.entries(row);
          const desc=columns.flatMap(([key,value])=>[cstring(key),int(0),short(0),int(typeof value==='boolean'?16:25),short(typeof value==='boolean'?1:-1),int(-1),short(0)]);
          const values=columns.flatMap(([,value])=>{if(value===null)return[int(-1)];const b=Buffer.from(typeof value==='boolean'?(value?'t':'f'):value);return[int(b.length),b];});
          socket.write(Buffer.concat([packet('T',short(columns.length),...desc),packet('D',short(columns.length),...values),
            packet('C',cstring('SELECT 1')),packet('Z',Buffer.from('I'))]));
        }else if(frame[0]===88){socket.end();}else{socket.destroy();return;}
      }
    });
  });
  const redis=net.createServer(socket => {
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});
    let pending=Buffer.alloc(0), selected=0;
    const bulk=value=>`$${Buffer.byteLength(value)}\r\n${value}\r\n`;
    socket.on('data',chunk=>{
      pending=Buffer.concat([pending,chunk]);
      while(pending.length){
        const end=pending.indexOf('\r\n');if(end<0)return;
        if(pending[0]!==42){socket.destroy();return;}
        const n=Number(pending.subarray(1,end).toString());let i=end+2;const args=[];
        for(let j=0;j<n;j++){
          const next=pending.indexOf('\r\n',i);if(next<0)return;
          if(pending[i]!==36){socket.destroy();return;}
          const len=Number(pending.subarray(i+1,next).toString());i=next+2;
          if(pending.length<i+len+2)return;
          args.push(pending.subarray(i,i+len).toString());i+=len+2;
        }
        pending=pending.subarray(i);const command=args[0].toLowerCase();redisCommands.push(args.map(x=>x.toLowerCase()));
        if(command==='select'){selected=Number(args[1]);socket.write('+OK\r\n');}
        else if(command==='client'&&args[1].toLowerCase()==='setinfo')socket.write('+OK\r\n');
        else if(command==='client'&&args[1].toLowerCase()==='info')socket.write(bulk(`id=1 db=${selected} flags=N`));
        else if(command==='get'&&args[1]==='planly:qa:disposable-fixture')socket.write(selected===15?bulk(marker):'$-1\r\n');
        else {socket.write('-ERR unexpected mutation\r\n');}
      }
    });
  });
  const listen = server => new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
  try {
    const [dbPort,redisPort]=await Promise.all([listen(pg),listen(redis)]);
    await requireDisposableFixture('local',{...env,DATABASE_URL:env.DATABASE_URL.replace(':5432/',`:${dbPort}/`),
      REDIS_URL:`redis://127.0.0.1:${redisPort}/15`});
    assert.equal(databaseCommands.length,1);
    assert.ok(redisCommands.some(args=>args[0]==='select'&&args[1]==='15'));
    assert.ok(redisCommands.some(args=>args[0]==='client'&&args[1]==='info'));
    assert.ok(redisCommands.some(args=>args[0]==='get'&&args[1]==='planly:qa:disposable-fixture'));
    assert.ok(redisCommands.every(args=>args[0]==='select'||args[0]==='client'||args[0]==='get'));
  } finally {for(const socket of sockets)socket.destroy();await Promise.all([pg,redis].map(server=>new Promise(resolve=>server.close(resolve))));}
});

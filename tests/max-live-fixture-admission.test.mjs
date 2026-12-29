import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('legacy MAX Planly E2E admits the separate disposable identity after owner opt-in before provider IO or destructive cleanup', async () => {
  const script=await readFile(new URL('../scripts/max-live-planly-e2e.mjs',import.meta.url),'utf8');
  const ownerGate=script.indexOf("throw new Error('Explicit live-test opt-in");
  const admission=script.indexOf("await requireDisposableFixture('max-live');");
  assert.ok(ownerGate>0 && admission>ownerGate,'missing independent LIVE fixture admission after explicit owner opt-in');
  for(const action of ["const bot = await readMax(", "const storage = startPrivateObjectStore()", "await getPublicationQueue().obliterate", "await ensureOwner()"])
    assert.ok(script.indexOf(action)>admission,action);
  const workflow=await readFile(new URL('../.github/workflows/max-live-media.yml',import.meta.url),'utf8');
  assert.match(workflow,/github.run_attempt == 1/);
  const provision=workflow.indexOf('COMMENT ON DATABASE planly_live'), preflight=workflow.indexOf("await requireDisposableFixture('max-live')"), migrate=workflow.indexOf('run: pnpm db:migrate');
  assert.ok(provision>0&&provision<preflight&&preflight<migrate);
});


const marker='a'.repeat(64), secret='synthetic-not-owner-password', token='synthetic-never-send-token';
const liveEnv = {
  NODE_ENV:'test', PLANLY_TEST_ALLOW_DESTRUCTIVE:'disposable-fixture-v1', PLANLY_TEST_FIXTURE_ID:marker,
  PLANLY_TEST_FIXTURE_PROFILE:'max-live', PLANLY_MAX_LIVE_TEST:'confirmed-owner-channel',
  PLANLY_MAX_LIVE_E2E:'confirmed-owner-planly-chain', MAX_BOT_TOKEN:token,
  DATABASE_URL:`postgresql://planly_live_runner:${secret}@127.0.0.1:1/planly_live`,
  REDIS_URL:'redis://127.0.0.1:1/15',
};
const db={database:'planly_live',role:'planly_live_runner',sessionRole:'planly_live_runner',
  marker,owner:true,superuser:false,createDb:false,createRole:false,replication:false,bypassRls:false,noMembership:true};
const redis={db:15,marker};
const {requireDisposableFixture,requireHttpFixture}=await import('./helpers/disposable-fixture.mjs');

function synthetic(environment=liveEnv, dbRows=[db], redisResult=redis, profile='max-live') {
  const calls=[];
  const run=async()=>{
    await requireDisposableFixture(profile,environment,{
      database:async target=>{calls.push('db-read');assert.equal(target.databaseUrl,environment.DATABASE_URL);return dbRows;},
      redis:async target=>{calls.push('redis-read');assert.equal(target.redisUrl,environment.REDIS_URL);return redisResult;},
    });
    calls.push('provider-read','queue-obliterate','owner-write'); // spies only
  };
  return {calls,run};
}

test('MAX LIVE fixture needs explicit profile and both existing one-shot owner flags, with no probe on rejection',async()=>{
  for(const patch of [
    {PLANLY_TEST_FIXTURE_PROFILE:'local'}, {PLANLY_TEST_ALLOW_DESTRUCTIVE:undefined},
    {PLANLY_MAX_LIVE_TEST:undefined}, {PLANLY_MAX_LIVE_E2E:undefined}, {NODE_ENV:'production'},
    {DATABASE_URL:liveEnv.DATABASE_URL.replace('/planly_live','/planly_test')},
    {DATABASE_URL:liveEnv.DATABASE_URL.replace('planly_live_runner','postgres')},
    {REDIS_URL:'redis://127.0.0.1:1/0'},
    {REDIS_URL:'redis://redis.example.invalid:6379/15'},
  ]){
    const f=synthetic({...liveEnv,...patch});
    await assert.rejects(f.run,error=>/DISPOSABLE_FIXTURE_REQUIRED:/.test(error.message)&&!error.message.includes(secret));
    assert.deepEqual(f.calls,[]);
  }
});

test('MAX LIVE fixture wrong actual DB role, marker or privilege rejects before Redis/provider/queue use',async()=>{
  for(const row of [
    {...db,database:'planly_test'},{...db,role:'postgres'},{...db,sessionRole:'postgres'},
    {...db,marker:null},{...db,marker:'b'.repeat(64)},{...db,owner:false},
    {...db,createDb:true},{...db,createRole:true},{...db,superuser:true},{...db,noMembership:false},
  ]){
    const f=synthetic(liveEnv,[row]);await assert.rejects(f.run,/DISPOSABLE_FIXTURE_REQUIRED:DATABASE_/);
    assert.deepEqual(f.calls,['db-read']);
  }
});

test('MAX LIVE fixture wrong actual Redis namespace or marker rejects before provider/queue use',async()=>{
  for(const checked of [{db:0,marker},{db:15,marker:null},{db:15,marker:'b'.repeat(64)}]){
    const f=synthetic(liveEnv,[db],checked);await assert.rejects(f.run,/DISPOSABLE_FIXTURE_REQUIRED:REDIS_IDENTITY/);
    assert.deepEqual(f.calls,['db-read','redis-read']);
  }
});

test('MAX LIVE only correct independent fixture identities admit synthetic continuation; ordinary launcher denies it',async()=>{
  const valid=synthetic();await valid.run();assert.deepEqual(valid.calls,['db-read','redis-read','provider-read','queue-obliterate','owner-write']);
  const mismatched=synthetic(liveEnv,[db],redis,'local');
  await assert.rejects(mismatched.run,/DISPOSABLE_FIXTURE_REQUIRED:DATABASE_URL/);assert.deepEqual(mismatched.calls,[]);
  const before=process.env.PLANLY_TEST_FIXTURE_PROFILE;
  try {process.env.PLANLY_TEST_FIXTURE_PROFILE='max-live';await assert.rejects(requireHttpFixture(),/DISPOSABLE_FIXTURE_REQUIRED:PROFILE/);}
  finally{if(before===undefined)delete process.env.PLANLY_TEST_FIXTURE_PROFILE;else process.env.PLANLY_TEST_FIXTURE_PROFILE=before;}
});

test('MAX LIVE direct invocation cannot bypass owner or disposable-target gate, even with synthetic credentials',async()=>{
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  // Preload traps all outbound transport and listening. A missing/wrong
  // gate must fail before either transport can be called, even if a future
  // change moves the provider API or destructive work ahead of admission.
  const preflight=`import net from 'node:net'; const blocked=()=>{console.error('FORBIDDEN_TRANSPORT');throw new Error('test network prohibited');};
    globalThis.fetch=blocked; net.Socket.prototype.connect=blocked;net.Server.prototype.listen=blocked;`;
  const preload='data:text/javascript,'+encodeURIComponent(preflight);
  const local=Object.fromEntries(['PATH','Path','SystemRoot','TEMP','TMP','HOME'].filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));
  const script=fileURLToPath(new URL('../scripts/max-live-planly-e2e.mjs',import.meta.url));
  for(const [patch,expected] of [
    [{PLANLY_MAX_LIVE_E2E:''},/Explicit live-test opt-in/],
    [{MAX_BOT_TOKEN:''},/Explicit live-test opt-in/],
    [{PLANLY_TEST_ALLOW_DESTRUCTIVE:''},/DISPOSABLE_FIXTURE_REQUIRED:OPT_IN/],
    [{REDIS_URL:'redis://127.0.0.1:1/0'},/DISPOSABLE_FIXTURE_REQUIRED:REDIS_URL/],
    [{DATABASE_URL:liveEnv.DATABASE_URL.replace('/planly_live','/planly_test')},/DISPOSABLE_FIXTURE_REQUIRED:DATABASE_URL/],
  ]){
    const result=spawnSync(process.execPath,['--experimental-strip-types','--import',preload,script],{
      env:{...local,...liveEnv,...patch},encoding:'utf8',timeout:15000});
    assert.equal(result.status,1);
    const output=result.stdout+result.stderr;
    assert.match(output,expected);
    assert.doesNotMatch(output,/FORBIDDEN_TRANSPORT|synthetic-not-owner-password|synthetic-never-send-token/);
  }
});

import './helpers/require-disposable-fixture.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { getDb, getPool, closeDb } from '../db/index.ts';
import { loginRateLimits } from '../db/schema.ts';
import { checkLoginRateLimit, clearLoginFailures, reserveLoginAttempt } from '../lib/server/auth/rate-limit.ts';
import { consumePublicAuthBudget } from '../lib/server/auth/invitations.ts';

// Native PostgreSQL ONLY in the independently admitted B10 fixture. Direct
// limiter calls, no password verification, login HTTP, session, Redis queue,
// provider or storage. Every mutation is scoped to fresh synthetic keys.
const time=new Date('2030-01-01T10:00:00Z'),rollover=new Date(time.getTime()+900_000);
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
async function withBucket(work:(fingerprint:string,keyHash:string)=>Promise<void>){
  const fingerprint='b15-native-'+randomUUID(),keyHash=hash(fingerprint);
  try{await work(fingerprint,keyHash);}finally{await getDb().delete(loginRateLimits).where(eq(loginRateLimits.keyHash,keyHash));}
}
async function row(keyHash:string){const [value]=await getDb().select().from(loginRateLimits).where(eq(loginRateLimits.keyHash,keyHash));return value??null;}
async function reserve(fingerprint:string,at=time){const result=await reserveLoginAttempt(fingerprint,at);assert.ok(result.allowed);return result.reservation;}
after(closeDb);

test('native PG: eight contending reservations with one slot left grant exactly one; legacy NULL row remains compatible',{timeout:30_000},async()=>withBucket(async(fingerprint,keyHash)=>{
  const db=getDb();
  await db.insert(loginRateLimits).values({keyHash,failedCount:4,windowStartedAt:time,updatedAt:time});
  assert.equal((await row(keyHash))?.reservationId,null);
  const locker=await getPool().connect();const pending:ReturnType<typeof reserveLoginAttempt>[]=[];let released=false;
  try{
    await locker.query('BEGIN');await locker.query('SELECT key_hash FROM login_rate_limits WHERE key_hash=$1 FOR UPDATE',[keyHash]);
    const pid=(await locker.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    for(let i=0;i<8;i++){const work=reserveLoginAttempt(fingerprint,time);pending.push(work);void work.catch(()=>{});}
    // Observe actual wait chain, not time-based guesses about concurrent SQL.
    const deadline=performance.now()+8000;let waiters=0;
    while(performance.now()<deadline){const result=await getPool().query<{count:number}>(`WITH RECURSIVE blocked(pid) AS (SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) UNION SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid=ANY(pg_blocking_pids(a.pid))) SELECT count(*)::int AS count FROM blocked`,[pid]);waiters=result.rows[0].count;if(waiters>=8)break;await delay(10);}
    assert.equal(waiters,8,'all eight admission statements must contend before the row release');
    await locker.query('COMMIT');released=true;
    const results=await Promise.all(pending);const allowed=results.filter(result=>result.allowed),denied=results.filter(result=>!result.allowed);
    assert.equal(allowed.length,1);assert.equal(denied.length,7);assert.ok(allowed[0].allowed);assert.equal(allowed[0].reservation.failedCount,5);
    assert.ok(denied.every(result=>result.retryAfterSeconds===900));
    const full=await row(keyHash);assert.equal(full?.failedCount,5);assert.equal(full?.reservationId,allowed[0].reservation.reservationId);
    assert.deepEqual(await reserveLoginAttempt(fingerprint,time),{allowed:false,retryAfterSeconds:900});assert.deepEqual(await row(keyHash),full,'deny cannot rotate or increment exhausted bucket');
    await clearLoginFailures(allowed[0].reservation);assert.equal(await row(keyHash),null);
  }finally{
    try{if(!released)await locker.query('ROLLBACK');}finally{locker.release();await Promise.allSettled(pending);}
  }
}));

test('native PG: same-millisecond delete/recreate has identical old fields but UUID CAS prevents ABA',async()=>withBucket(async(fingerprint,keyHash)=>{
  const old=await reserve(fingerprint),olderRow=await row(keyHash);assert.ok(olderRow);
  const latest=await reserve(fingerprint);await clearLoginFailures(latest);assert.equal(await row(keyHash),null);
  const fresh=await reserve(fingerprint),freshRow=await row(keyHash);assert.ok(freshRow);
  assert.notEqual(fresh.reservationId,old.reservationId);
  const {reservationId:oldToken,...oldFields}=olderRow,{reservationId:freshToken,...freshFields}=freshRow;
  assert.notEqual(oldToken,freshToken);assert.deepEqual(oldFields,freshFields);
  await clearLoginFailures(old);assert.deepEqual(await row(keyHash),freshRow);
  await clearLoginFailures(fresh);assert.equal(await row(keyHash),null);
}));

test('native PG: earlier credential success cannot erase later admitted failure; latest success can clear',async()=>withBucket(async(fingerprint,keyHash)=>{
  const old=await reserve(fingerprint),latest=await reserve(fingerprint),newer=await row(keyHash);assert.equal(newer?.failedCount,2);
  await clearLoginFailures(old);assert.deepEqual(await row(keyHash),newer);
  await clearLoginFailures(latest);assert.equal(await row(keyHash),null);
}));

test('native PG: expired preflight does not mutate, atomic rollover rejects stale reset',async()=>withBucket(async(fingerprint,keyHash)=>{
  let old=await reserve(fingerprint);for(let i=1;i<5;i++)old=await reserve(fingerprint);
  const expired=await row(keyHash);assert.equal(expired?.failedCount,5);
  assert.deepEqual(await checkLoginRateLimit(fingerprint,rollover),{allowed:true,retryAfterSeconds:0});assert.deepEqual(await row(keyHash),expired);
  const current=await reserve(fingerprint,rollover),fresh=await row(keyHash);assert.equal(fresh?.failedCount,1);assert.notEqual(current.reservationId,old.reservationId);assert.equal(fresh?.windowStartedAt.getTime(),rollover.getTime());
  await clearLoginFailures(old);assert.deepEqual(await row(keyHash),fresh);await clearLoginFailures(current);assert.equal(await row(keyHash),null);
}));

test('native PG: unrelated namespaced public-auth budget still counts without reservation token',async()=>{
  const keyHash=hash('invitations-native:'+randomUUID());
  try{
    assert.ok((await consumePublicAuthBudget(keyHash)).allowed);assert.ok((await consumePublicAuthBudget(keyHash)).allowed);
    const current=await row(keyHash);assert.equal(current?.failedCount,2);assert.equal(current?.reservationId,null);
  }finally{await getDb().delete(loginRateLimits).where(eq(loginRateLimits.keyHash,keyHash));}
});

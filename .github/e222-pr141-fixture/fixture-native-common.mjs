// Test-only read-only mount. No runtime entry in shipped application.
// B10 must observe independently provisioned DB/Redis markers before any seed/migration.
import { requireHttpFixture } from './disposable-fixture.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

export const journal26='9b9effbe796109ff3c38bd17980e33d60484694d7935ef5ef9c152bf728cb747';
export const journal28='1ae7f237ab92d23777c2ff46fe7d2ff3421af591ca685551a72f4031d62d6d2a';
export const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
export const sha=b=>createHash('sha256').update(b).digest('hex');
const hex64=/^[a-f0-9]{64}$/;
export function seedIds(){
  const m=process.env.PLANLY_TEST_FIXTURE_ID;
  assert.match(m??'',hex64);
  const x='e222-'+m.slice(0,16);
  return {owner:x+'-owner',user:x+'-agent',post:x+'-draft',media:x+'-media',invite:x+'-invite',key:x+'/seed.png',limiter:sha('limiter:'+m)};
}
export async function admitFixture(){
  const e=process.env;
  assert.match(e.PLANLY_E222_FIXTURE_NONCE??'',/^[a-f0-9]{32}$/);
  assert.match(e.PLANLY_TEST_FIXTURE_ID??'',hex64);
  assert.equal(e.OWNER_EMAIL,'owner@example.test');
  assert.equal(e.LENTARO_PUBLICATION_MODE,'blocked');
  assert.equal(e.LENTARO_BILLING_MODE,'TEST');
  assert.equal(e.LENTARO_ACCOUNT_ENROLLMENT_ENABLED,'true');
  assert.equal(e.LENTARO_BILLING_ENFORCEMENT_ENABLED,'true');
  assert.equal(e.LENTARO_VK_AGENT_CONNECTIONS_ENABLED,'false');
  assert.equal(e.PLANLY_MULTIUSER_BASE_URL,'http://localhost:3000');
  assert.equal(e.S3_ENDPOINT,'http://storage:9000');
  assert.equal(e.S3_PUBLIC_ENDPOINT,'http://storage:9000');
  assert.equal(e.S3_BUCKET,'planly-media');
  assert.equal(e.LENTARO_LEGAL_FIXTURE,undefined);
  assert.match(e.S3_ACCESS_KEY_ID??'',/^[a-f0-9]{32}$/);
  assert.match(e.S3_SECRET_ACCESS_KEY??'',hex64);
  assert.match(e.SCHEDULER_TICK_SECRET??'',hex64);
  const parsed=new URL(e.DATABASE_URL??'');
  assert.match(parsed.password,hex64);
  assert.equal(e.REDIS_URL,'redis://redis:6379');
  assert.ok(!Object.entries(e).some(([k,v])=>v && /^(?:TELEGRAM_BOT_TOKEN|MAX_BOT_TOKEN|VK_.*TOKEN|ACCOUNT_SMTP.*|ACCOUNT_POSTBOX.*|ROBOKASSA_.*|(?:HTTP|HTTPS|ALL)_PROXY|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH)$/i.test(k)));
  await requireHttpFixture();
  // Only test process fetches (not the independent compiled web server) are
  // fenced here. Actual native network isolation is a separate required gate.
  const real=globalThis.fetch;
  globalThis.fetch=(input,init={})=>{
    const u=new URL(input instanceof Request?input.url:input);
    assert.ok(['http://storage:9000','http://localhost:3000'].includes(u.origin));
    assert.ok(!u.username&&!u.password);
    return real(input,{...init,redirect:'error',signal:init.signal?AbortSignal.any([init.signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)});
  };
  const {default:pg}=await import('pg');
  const pool=new pg.Pool({connectionString:e.DATABASE_URL,max:1,connectionTimeoutMillis:2500,statement_timeout:5000,query_timeout:6000});
  return {pool,restore:()=>{globalThis.fetch=real;}};
}
export async function verifyJournal(pool,n,want){
  const q=await pool.query('SELECT id,hash,created_at::text AS created_at FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 29');
  assert.equal(q.rows.length,n);
  const canonical=q.rows.map((r,i)=>{
    assert.equal(r.id,i+1);assert.match(r.hash,hex64);assert.match(r.created_at,/^[0-9]+$/);
    return 'journal|'+r.id+'|'+r.hash+'|'+r.created_at+'\n';
  }).join('');
  assert.equal(sha(canonical),want);
}
export async function oldProjection(pool,ids){
  // Explicit old schema columns only. Values are synthetic and never logged.
  const qs=[
    ['SELECT id,email,display_name,role::text,access_state::text,auth_initialized,password_hash,session_version,legal_receipt FROM users WHERE id=ANY($1) ORDER BY id',[[ids.owner,ids.user]],2],
    ['SELECT user_id,verified_at FROM account_email_verifications WHERE user_id=$1',[ids.user],1],
    ['SELECT id,user_id,base_text,status::text FROM posts WHERE id=$1',[ids.post],1],
    ['SELECT key_hash,failed_count,window_started_at,updated_at FROM login_rate_limits WHERE key_hash=$1',[ids.limiter],1],
    ['SELECT id,user_id,storage_key,original_name,mime_type,byte_size,checksum,width,height FROM media_assets WHERE id=$1',[ids.media],1],
    ['SELECT user_id,mode::text,paid_through FROM billing_entitlements WHERE user_id=$1',[ids.user],1],
    ['SELECT id,email,token_hash,created_by,status,expires_at FROM user_invitations WHERE id=$1',[ids.invite],1],
  ];
  const out=[];
  for(const [sql,params,n] of qs){const result=await pool.query(sql,params);assert.equal(result.rows.length,n);out.push(result.rows);}
  return sha(JSON.stringify(out));
}
export async function readSmallJson(){
  const parts=[];let size=0;
  for await(const part of process.stdin){size+=part.length;assert.ok(size<=1024);parts.push(part);}
  const x=JSON.parse(Buffer.concat(parts).toString('utf8'));
  assert.ok(x&&typeof x==='object'&&!Array.isArray(x));
  assert.deepEqual(Object.keys(x).sort(),['old_projection_sha256','password']);
  assert.match(x.old_projection_sha256,hex64);
  assert.match(x.password,/^e222-[a-f0-9]{64}$/);
  return x;
}

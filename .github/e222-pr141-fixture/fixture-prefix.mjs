// Native synthetic scratch predecessor. Not executable without B10 external marker.
import assert from 'node:assert/strict';
import { readFile, lstat } from 'node:fs/promises';
import { admitFixture,seedIds,png,sha,journal26,verifyJournal,oldProjection } from './fixture-native-common.mjs';
let stage='ADMISSION',ctx;
try {
  assert.deepEqual(process.argv.slice(2),[]);
  ctx=await admitFixture();
  const {pool}=ctx,ids=seedIds();
  stage='EMPTY_DATABASE';
  const empty=await pool.query("SELECT count(*)::int AS n FROM pg_catalog.pg_tables WHERE schemaname IN ('public','drizzle')");
  assert.equal(empty.rows[0].n,0);
  stage='EXACT_PREFIX';
  const read=async p=>{const s=await lstat(p);assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0&&s.size<=1048576);const b=await readFile(p);assert.equal(b.length,s.size);return b;};
  const j=JSON.parse(await read('/fixture-drizzle26/meta/_journal.json'));
  assert.equal(j.entries.length,26);
  const rows=[];
  for(let i=0;i<26;i++){
    const e=j.entries[i];assert.equal(e.idx,i);assert.match(e.tag,/^[0-9]{4}_[A-Za-z0-9_]+$/);
    assert.ok(Number.isSafeInteger(e.when)&&e.when>=0);
    rows.push('journal|'+(i+1)+'|'+sha(await read('/fixture-drizzle26/'+e.tag+'.sql'))+'|'+e.when+'\n');
  }
  assert.equal(sha(rows.join('')),journal26);
  stage='MIGRATE_26';
  const {drizzle}=await import('drizzle-orm/node-postgres');
  const {migrate}=await import('drizzle-orm/node-postgres/migrator');
  await migrate(drizzle(pool), { migrationsFolder: '/fixture-drizzle26' });
  await verifyJournal(pool,26,journal26);
  const schema=await pool.query("SELECT to_regclass('public.admin_audit_events') IS NULL AS audit_absent, NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='login_rate_limits' AND column_name='reservation_id') AS reservation_absent, EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='legal_receipt') AS legal_present");
  assert.deepEqual(schema.rows,[{audit_absent:true,reservation_absent:true,legal_present:true}]);
  stage='SYNTHETIC_MEDIA';
  const {getObjectStorage,readMediaObjectBytes}=await import('./lib/server/storage.ts');
  await getObjectStorage().put(ids.key,png,'image/png',AbortSignal.timeout(10000));
  assert.equal(sha(await readMediaObjectBytes(ids.key,png.length,AbortSignal.timeout(10000))),sha(png));
  stage='SYNTHETIC_SEED';
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const hash=process.env.OWNER_PASSWORD_HASH;
    await client.query("INSERT INTO users(id,email,display_name,role,access_state,auth_initialized,password_hash) VALUES($1,'owner@example.test','Synthetic owner','ADMIN','ACTIVE',true,$3),($2,'agent@example.test','Synthetic agent','USER','ACTIVE',true,$3)",[ids.owner,ids.user,hash]);
    await client.query('INSERT INTO account_email_verifications(user_id,verified_at) VALUES($1,now())',[ids.user]);
    await client.query("INSERT INTO billing_entitlements(user_id,mode,paid_through) VALUES($1,'TEST',now()+interval '30 days')",[ids.user]);
    await client.query("INSERT INTO posts(id,user_id,base_text,status) VALUES($1,$2,'Synthetic old draft','DRAFT')",[ids.post,ids.owner]);
    await client.query('INSERT INTO login_rate_limits(key_hash,failed_count,window_started_at) VALUES($1,2,now())',[ids.limiter]);
    await client.query("INSERT INTO media_assets(id,user_id,storage_key,original_name,mime_type,byte_size,checksum,width,height) VALUES($1,$2,$3,'seed.png','image/png',$4,$5,1,1)",[ids.media,ids.owner,ids.key,png.length,sha(png)]);
    await client.query("INSERT INTO user_invitations(id,email,token_hash,created_by,status,expires_at) VALUES($1,'invite@example.test',$2,$3,'PENDING',now()+interval '1 day')",[ids.invite,sha(ids.invite),ids.owner]);
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  const old_projection_sha256=await oldProjection(pool,ids);
  console.log(JSON.stringify({status:'SYNTHETIC_PREFIX26_SEEDED',journal26,old_projection_sha256,object_sha256:sha(png)}));
}catch{console.error('E222_PREFIX_HOLD:'+stage);process.exitCode=2;}
finally{if(ctx){ctx.restore();await ctx.pool.end().catch(()=>{process.exitCode=2;});}}

// Actual compiled blocked M2 HTTP against owned scratch upgraded DB only.
// Test-only RO bind; native network isolation proof is required before execution.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { admitFixture,seedIds,png,sha,journal28,verifyJournal,oldProjection,readSmallJson } from './fixture-native-common.mjs';
let stage='ADMISSION',ctx;
try{
  assert.deepEqual(process.argv.slice(2),[]);
  const input=await readSmallJson();
  ctx=await admitFixture();const {pool}=ctx,ids=seedIds();
  stage='UPGRADE28';
  await verifyJournal(pool,28,journal28);
  assert.equal(await oldProjection(pool,ids),input.old_projection_sha256);
  const schema=await pool.query("SELECT (SELECT reservation_id IS NULL FROM login_rate_limits WHERE key_hash=$1) AS reservation_old_null, to_regclass('public.admin_audit_events') IS NOT NULL AS audit_present, EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.admin_audit_events'::regclass AND tgname='admin_audit_append_only' AND NOT tgisinternal AND tgenabled='O') AS append_only",[ids.limiter]);
  assert.deepEqual(schema.rows,[{reservation_old_null:true,audit_present:true,append_only:true}]);
  const {readMediaObjectBytes}=await import('./lib/server/storage.ts');
  assert.equal(sha(await readMediaObjectBytes(ids.key,png.length,AbortSignal.timeout(10000))),sha(png));
  const base='http://localhost:3000';
  async function req(path,method='GET',cookie='',body,headers={}){
    assert.ok(path.startsWith('/')&&!path.startsWith('//'));
    const h=new Headers({'sec-fetch-site':'same-origin',...headers});
    if(cookie)h.set('cookie',cookie);
    if(body!==undefined&&!(body instanceof FormData)){h.set('content-type','application/json');body=JSON.stringify(body);}
    return fetch(base+path,{method,headers:h,body,redirect:'error',signal:AbortSignal.timeout(10000)});
  }
  async function readBytes(r,cap){
    assert.ok(r.body&&Number.isSafeInteger(cap)&&cap>0&&cap<=65536);
    const reader=r.body.getReader(),parts=[];let total=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.length;assert.ok(total<=cap);parts.push(value);}return Buffer.concat(parts,total);}
    finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  }
  async function json(r,status){assert.equal(r.status,status);return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readBytes(r,65536)));}
  async function login(email){
    const r=await req('/api/auth/login','POST','',{email,password:input.password},{'x-forwarded-for':email==='owner@example.test'?'127.0.0.2':'127.0.0.3'});
    assert.equal(r.status,200);const h=r.headers.get('set-cookie')??'';
    assert.match(h,/HttpOnly/i);assert.match(h,/Secure/i);assert.match(h,/SameSite=Lax/i);
    assert.ok(h.startsWith('planly_session='));return h.split(';',1)[0];
  }
  stage='HEALTH_AUTH';
  assert.equal((await req('/api/health')).status,200);
  assert.equal((await req('/api/admin/dashboard')).status,401);
  assert.equal((await req('/api/admin/audit')).status,401);
  const owner=await login('owner@example.test'),user=await login('agent@example.test');
  assert.equal((await req('/api/admin/dashboard','GET',user)).status,403);
  assert.equal((await req('/api/admin/audit','GET',user)).status,403);
  stage='DASHBOARD';
  const d=await json(await req('/api/admin/dashboard','GET',owner),200);
  assert.equal(d.billing.mode,'TEST');assert.equal(d.billing.providerReconciled,false);
  assert.equal(d.publications.dispatchBlocked,true);assert.equal(d.publications.externallyVerified,false);
  assert.equal(d.publications.dueNowPendingTargets,null);
  assert.equal((await req('/api/legal')).status,404);
  assert.equal((await req('/api/admin/invitations','POST',owner,{email:'new-invite@example.test'})).status,503);
  stage='DRAFT_GUARD';
  const old=await json(await req('/api/bootstrap','GET',owner),200);
  assert.ok(old.posts.some(x=>x.id===ids.post));
  const body={baseText:'Synthetic hardened draft',status:'DRAFT',targets:[{provider:'telegram',textOverride:null,scheduledAt:null}],mediaIds:[]};
  const draft=await json(await req('/api/posts','POST',owner,body,{'idempotency-key':randomUUID()}),201);
  assert.ok(typeof draft.id==='string'&&draft.id.length>0);
  const edited={...body,baseText:'Synthetic hardened draft edited'};
  await json(await req('/api/posts/'+encodeURIComponent(draft.id),'PATCH',owner,edited),200);
  const publish=at=>({...edited,status:'READY',targets:[{provider:'telegram',textOverride:null,scheduledAt:at}]});
  for(const at of [new Date().toISOString(),new Date(Date.now()+3600000).toISOString()]){
    const rejected=await json(await req('/api/posts/'+encodeURIComponent(draft.id),'PATCH',owner,publish(at)),503);
    assert.equal(rejected.code,'PUBLICATION_DISABLED');
    const fresh=await json(await req('/api/posts','POST',owner,publish(at),{'idempotency-key':randomUUID()}),503);
    assert.equal(fresh.code,'PUBLICATION_DISABLED');assert.equal(fresh.commitApplied,false);
  }
  const persisted=await json(await req('/api/bootstrap','GET',owner),200);
  assert.equal(persisted.posts.find(x=>x.id===draft.id)?.status,'DRAFT');
  assert.equal(persisted.posts.find(x=>x.id===draft.id)?.baseText,edited.baseText);
  assert.equal(persisted.posts.length,old.posts.length+1);
  assert.equal((await req('/api/scheduler/tick','POST')).status,401);
  const tick=await json(await req('/api/scheduler/tick','POST','',undefined,{authorization:'Bearer '+process.env.SCHEDULER_TICK_SECRET}),200);
  assert.deepEqual(tick,{scanned:0,processed:0,published:0,skipped:0,failed:0,blocked:true});
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM publications')).rows[0].n,0);
  const {default:Redis}=await import('ioredis');
  const redis=new Redis(process.env.REDIS_URL,{lazyConnect:true,connectTimeout:2500,commandTimeout:2500,enableOfflineQueue:false,maxRetriesPerRequest:0,retryStrategy:()=>null});
  redis.on('error',()=>{});
  try{
    await redis.connect();
    const res=await redis.multi().dbsize().exists('bull:planly-publications:meta').exists('bull:planly-publications:stalled-check').exec();
    assert.ok(Array.isArray(res)&&res.length===3&&res.every(x=>x[0]===null));
    const [total,meta,stalled]=res.map(x=>x[1]);
    assert.ok(meta===0||meta===1);assert.equal(stalled,0);assert.equal(total,meta);
  }finally{redis.disconnect();}
  stage='MEDIA';
  assert.equal((await req('/api/media/'+encodeURIComponent(ids.media),'GET',user)).status,404);
  const form=new FormData();form.set('file',new File([png],'fixture.png',{type:'image/png'}));
  const asset=await json(await req('/api/media','POST',owner,form),201);
  assert.ok(typeof asset.id==='string'&&asset.id.length>0);
  const preview=await req('/api/media/'+encodeURIComponent(asset.id),'GET',owner);assert.equal(preview.status,200);
  assert.equal(sha(await readBytes(preview,png.length)),sha(png));
  assert.equal((await req('/api/media/'+encodeURIComponent(asset.id),'GET',user)).status,404);
  assert.equal((await req('/api/media/'+encodeURIComponent(asset.id),'GET')).status,401);
  stage='ADMIN_AUDIT';
  const target='/api/admin/users/'+encodeURIComponent(ids.user);
  assert.equal((await req(target,'POST',user,{action:'block'})).status,403);
  await json(await req(target,'POST',owner,{action:'block'}),200);
  assert.equal((await req('/api/bootstrap','GET',user)).status,401);
  await json(await req(target,'POST',owner,{action:'restore'}),200);
  const reset=await json(await req(target,'POST',owner,{action:'reset-password'}),200);
  assert.match(reset.resetToken??'',/^[A-Za-z0-9_-]{43}$/);
  assert.equal((await pool.query('SELECT password_hash FROM users WHERE id=$1',[ids.user])).rows[0].password_hash,process.env.OWNER_PASSWORD_HASH);
  const revoked=await json(await req('/api/admin/invitations/'+encodeURIComponent(ids.invite),'DELETE',owner),200);
  assert.deepEqual(revoked,{ok:true});
  const audit=await json(await req('/api/admin/audit?limit=100','GET',owner),200);
  assert.deepEqual(audit.events.map(x=>x.action+':'+x.outcome).sort(),['INVITATION_REVOKE:DB_COMMITTED','USER_BLOCK:DB_COMMITTED','USER_RESET_PASSWORD:DB_COMMITTED','USER_RESTORE:DB_COMMITTED']);
  const serialized=JSON.stringify(audit);
  for(const forbidden of [ids.user,ids.owner,'agent@example.test','owner@example.test',input.password,owner,user,reset.resetToken])assert.ok(!serialized.includes(forbidden));
  const rows=(await pool.query('SELECT operation_id FROM admin_audit_events ORDER BY operation_id')).rows;
  assert.equal(rows.length,4);
  // Actual write rejection, even if a future regression permits the statement:
  // transaction always ROLLBACK in this independently owned synthetic database.
  for(const sql of ['UPDATE admin_audit_events SET occurred_at=occurred_at WHERE operation_id=$1','DELETE FROM admin_audit_events WHERE operation_id=$1']){
    const client=await pool.connect();let rejected=false;
    try{await client.query('BEGIN');try{await client.query(sql,[rows[0].operation_id]);}catch(e){rejected=e?.code==='23000';}}
    finally{await client.query('ROLLBACK');client.release();}
    assert.equal(rejected,true);
  }
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM admin_audit_events')).rows[0].n,4);
  stage='PUBLIC_ASSETS';
  assert.equal((await req('/_next/image?url=%2Ffavicon.svg&w=64&q=75')).status,404);
  assert.equal((await req('/favicon.svg')).status,200);
  console.log(JSON.stringify({status:'SYNTHETIC_UPGRADE28_BLOCKED_HTTP_PASS',journal28,old_rows_unchanged:true,old_object_unchanged:true,owner_and_user_auth:true,dashboard_test_blocked:true,legal_unavailable:true,drafts_and_guard:true,tick_blocked:true,queue_metadata_only:true,media_bytes_and_isolation:true,append_only_admin_audit:true,optimizer404:true,external_provider_not_requested:true}));
}catch{console.error('E222_HTTP_HOLD:'+stage);process.exitCode=2;}
finally{if(ctx){ctx.restore();await ctx.pool.end().catch(()=>{process.exitCode=2;});}}

// Explicit native integration runner; starts no server itself and does not
// belong to the normal *.test.* glob. Only the fresh local fixture bootstrap
// may supply these credentials and marker. No application DB is accepted.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

const marker = process.env.DASHBOARD_FIXTURE_MARKER;
assert.match(marker ?? '', /^[a-f0-9]{64}$/);
assert.equal(process.env.NODE_ENV, 'test');
function fixtureUrl(raw, role) {
  const url = new URL(raw ?? '');
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/planly_dashboard_fixture');
  assert.equal(url.username, role);
  assert.match(url.password, /^[a-f0-9]{64}$/);
  assert.ok(url.port && !url.search && !url.hash);
  return url;
}
const admin = fixtureUrl(process.env.DASHBOARD_FIXTURE_ADMIN_URL, 'dashboard_seed');
const reader = fixtureUrl(process.env.DATABASE_URL, 'dashboard_reader');
assert.equal(reader.port, admin.port);
assert.equal(process.env.OWNER_EMAIL, 'owner@example.test');
assert.match(process.env.SESSION_SECRET ?? '', /^[a-f0-9]{64}$/);
const pool = new Pool({ connectionString: admin.toString(), max: 1, connectionTimeoutMillis: 2500 });
const q = (query, args) => pool.query(query, args);
let passed = 0;
const record = (name) => { ++passed; console.log('PASS ' + name); };
function token(name) { return createHmac('sha256', process.env.SESSION_SECRET).update(name).digest('hex'); }
function moscow(date) { return new Intl.DateTimeFormat('sv-SE', {dateStyle:'short', timeZone:'Europe/Moscow'}).format(date); }

try {
  const identity = (await q(`select current_database() as db, current_user as role, inet_server_addr()::text as addr,
    pg_catalog.shobj_description(d.oid,'pg_database') as marker,
    (select count(*)::int from pg_catalog.pg_tables where schemaname='public') as objects,
    current_setting('data_directory') as dir
    from pg_catalog.pg_database d where d.datname=current_database()`)).rows[0];
  assert.equal(identity.db, 'planly_dashboard_fixture');
  assert.equal(identity.role, 'dashboard_seed');
  assert.equal(identity.addr, '127.0.0.1/32');
  assert.equal(identity.marker, marker);
  assert.ok(identity.dir.toLowerCase().replaceAll('\\', '/').includes('/lentaro-e207-dashboard-'));
  assert.equal(identity.objects, 0);
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  assert.equal((await q('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n, 27);
  // Seed role is allowed to create the fixture, but route gets SELECT-only
  // reader credentials and cannot bootstrap legacy owner or modify any rows.
  await q(`create role dashboard_reader login password '${reader.password}'`);
  await q('grant usage on schema public to dashboard_reader');
  await q('grant select on all tables in schema public to dashboard_reader');
  await q('alter role dashboard_reader set default_transaction_read_only = on');

  const { now, month } = (await q(`select now() as now,
     date_trunc('month', now() at time zone 'Europe/Moscow') at time zone 'Europe/Moscow' as month`)).rows[0];
  const beforeMonth = new Date(month.getTime()-1);
  const old = new Date(Math.min(month.getTime(), now.getTime()) - 86400000);
  const future = new Date(now.getTime()+86400000);
  const far = new Date(now.getTime()+86400000*20);
  const pastDue = new Date(now.getTime()-60000);
  const overdue = new Date(now.getTime()-20*60000);
  const before = new Date(now.getTime()-3600000);
  const receiptTime = new Date(Math.max(month.getTime(), now.getTime()-60000));
  const failedTime = new Date(now.getTime()-1000);
  const recordDate = moscow(receiptTime), failDate = moscow(failedTime);

  for (const [id,email,role,active,initialized,created] of [
    ['owner','owner@example.test','ADMIN','ACTIVE',true,month],
    ['other-admin','admin-alt@example.test','ADMIN','ACTIVE',true,month],
    ['case-variant-admin','Owner@example.test','ADMIN','ACTIVE',true,month],
    ['a','user-a@example.test','USER','ACTIVE',true,month],
    ['b','user-b@example.test','USER','BLOCKED',true,month],
    ['c','user-c@example.test','USER','ACTIVE',true,beforeMonth],
    ['uninitialized','unfinished@example.test','USER','ACTIVE',false,month],
    ['legacy-owner','OWNER@EXAMPLE.TEST','USER','ACTIVE',true,month],
  ]) {
    await q('insert into users(id,email,display_name,role,access_state,auth_initialized,created_at) values($1,$2,$3,$4,$5,$6,$7)',
      [id,email,'SYNTHETIC PRIVATE NAME',role,active,initialized,created]);
  }
  for (const [id,user,version,expires] of [
    ['owner-token','owner',0,future],['other-token','other-admin',0,future],
    ['case-variant-token','case-variant-admin',0,future],
    ['user-token','a',0,future],['blocked-token','b',0,future],['stale-token','owner',1,future],['expired-token','owner',0,before],
    ['legacy-token','legacy-owner',0,future],
  ]) await q('insert into sessions(id,user_id,token_hash,session_version,expires_at) values($1,$2,$3,$4,$5)',
    [randomUUID(),user,token(id),version,expires]);

  async function invoice(user, mode, options) {
    const id = randomUUID(), payment = randomUUID();
    await q(`insert into billing_invoices(id,user_id,mode,operation_id,request_hash,amount_kopeks,currency,tariff_version,status)
      values($1,$2,$3,$4,$5,100000,'RUB',1,$6)`, [id,user,mode,randomUUID(),'0'.repeat(64),options.pending?'PENDING':'CONFIRMED']);
    if (options.pending) return;
    await q('insert into billing_payments(id,invoice_id,user_id,mode,confirmed_at) values($1,$2,$3,$4,$5)',
      [payment,id,user,mode,options.confirmed]);
    await q('insert into billing_periods(payment_id,user_id,mode,starts_at,ends_at) values($1,$2,$3,$4,$5)',
      [payment,user,mode,options.start,options.end]);
  }
  const inPeriod = {confirmed: receiptTime, start: before, end: future};
  await invoice('a','TEST',inPeriod);
  await invoice('a','TEST',{confirmed:receiptTime,start:future,end:far});
  await invoice('b','TEST',{confirmed:beforeMonth,start:before,end:future}); // paid but blocked
  await invoice('c','TEST',{confirmed:old,start:old,end:before});
  await invoice('c','TEST',{pending:true});
  await invoice('c','TEST',{confirmed:future,start:future,end:far}); // future receipt not counted
  await invoice('b','LIVE',inPeriod);
  await invoice('owner','LIVE',inPeriod); // owner is never a paid client metric
  await invoice('a','LIVE',{pending:true});
  for (const [user,mode,through] of [
    ['a','TEST',far],['b','TEST',future],['c','TEST',before],
    ['b','LIVE',future],['owner','LIVE',future],
  ]) await q('insert into billing_entitlements(user_id,mode,paid_through) values($1,$2,$3)',[user,mode,through]);

  async function target(user, post, provider, options={}) {
    const account=user+'-'+provider, id=post+'-'+provider;
    await q(`insert into social_accounts(id,user_id,provider,display_name) values($1,$2,$3,'SYNTHETIC') on conflict do nothing`,[account,user,provider]);
    await q(`insert into posts(id,user_id,base_text,status) values($1,$2,'SYNTHETIC PRIVATE POST',$3) on conflict do nothing`,[post,user,options.postStatus??'READY']);
    await q('insert into post_targets(id,post_id,social_account_id,scheduled_at,active) values($1,$2,$3,$4,$5)',[id,post,account,options.scheduled??pastDue,options.active??true]);
    return {user,post,provider,id};
  }
  async function publication(t,status,opt={}) {
    const id=randomUUID();
    await q(`insert into publications(id,user_id,post_id,post_target_id,provider,status,scheduled_at,published_at,provider_remote_id,
      last_attempt_at,provider_error_code,provider_error_message,idempotency_key,next_retry_at)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'SYNTHETIC PRIVATE ERROR',$12,$13)`,
      [id,t.user,t.post,t.id,t.provider,status,opt.scheduled??pastDue,opt.published??null,opt.remote??null,opt.last??null,opt.error??null,'fixture:'+id,opt.retry??null]);
  }
  const p1 = await target('a','multi','TELEGRAM',{active:false});
  await publication(p1,'PUBLISHED',{published:receiptTime,remote:'synthetic-remote-1'});
  // Duplicate historical row for same destination must not inflate counts.
  await publication(p1,'PUBLISHED',{published:receiptTime,remote:'synthetic-remote-1'});
  // Mixed unresolved history must not be hidden by a valid receipt, nor
  // should a valid recorded receipt disappear from the historical chart.
  await publication(p1,'PUBLISHING',{last:failedTime});
  await publication(await target('a','multi','VK'),'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  const replacement=await target('a','replacement','MAX',{scheduled:future});
  await publication(replacement,'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  await publication(replacement,'SCHEDULED',{scheduled:future});
  const ambiguous=await target('b','ambiguous','TELEGRAM',{active:false});
  await publication(ambiguous,'FAILED',{last:failedTime,error:'AMBIGUOUS_DELIVERY'});
  await publication(ambiguous,'PUBLISHED',{published:receiptTime,remote:'synthetic-remote-2'});
  await publication(ambiguous,'PUBLISHING',{last:failedTime});
  await publication(await target('c','due','TELEGRAM'),'SCHEDULED');
  await publication(await target('c','due','VK',{scheduled:overdue}),'QUEUED',{scheduled:overdue});
  await publication(await target('c','future-retry','MAX',{scheduled:overdue}),'QUEUED',{scheduled:overdue,retry:future});
  await publication(await target('b','discarded','MAX',{active:false}),'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  await publication(await target('c','archived','TELEGRAM',{postStatus:'ARCHIVED'}),'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  await publication(await target('c','rescheduled','VK',{scheduled:future}),'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  await publication(await target('a','hold','MAX'),'REQUIRES_RECONNECT');
  await publication(await target('a','hold','VK'),'BILLING_HOLD');
  await publication(await target('b','sending','VK'),'PUBLISHING');
  await publication(await target('c','undated','MAX'),'FAILED',{error:'SYNTHETIC_REJECTED'});
  await publication(await target('a','incomplete','TELEGRAM'),'PUBLISHED',{published:receiptTime});
  await publication(await target('owner','owner-post','TELEGRAM'),'PUBLISHED',{published:receiptTime,remote:'synthetic-owner'});
  await publication(await target('owner','owner-post','VK'),'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  await publication(await target('a','cancelled','TELEGRAM'),'CANCELLED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  // Deliberately inconsistent fixture relationships: these are anomalies,
  // not proof of failed or successful delivery, and must not disappear as
  // healthy. IDs are real synthetic FK targets, not nonexistent records.
  const wrongProvider=await target('a','wrong-provider','TELEGRAM');
  await publication({...wrongProvider,provider:'VK'},'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  const wrongPost=await target('a','wrong-post','MAX');
  await publication({...wrongPost,post:wrongProvider.post},'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});
  const wrongOwner=await target('a','wrong-owner','VK');
  await publication({...wrongOwner,user:'c'},'FAILED',{last:failedTime,error:'SYNTHETIC_REJECTED'});

  process.env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED='true';
  process.env.LENTARO_BILLING_ENFORCEMENT_ENABLED='true';
  process.env.LENTARO_BILLING_MODE='TEST';
  process.env.LENTARO_PUBLICATION_MODE='blocked';
  const { GET } = await import('../app/api/admin/dashboard/route.ts');
  const { closeDb } = await import('../db/index.ts');
  const req = (session, path='', headers={}) => new Request('https://dashboard.example.test/api/admin/dashboard'+path, {
    headers: {...(session ? {cookie:'planly_session='+session} : {}), ...headers},
  });
  async function request(session, expected, path='', headers={}) {
    const response=await GET(req(session,path,headers));
    assert.equal(response.status,expected);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    assert.equal(response.headers.get('referrer-policy'),'no-referrer');
    const receipt = response.headers.get('x-lentaro-dashboard-receipt');
    const body=await response.json();
    const id = headers['x-lentaro-dashboard-receipt'];
    if (expected === 200 && id) {
      assert.ok(receipt?.startsWith(`${id};`));
      assert.ok(Date.parse(receipt.slice(id.length + 1)) >= Date.parse(body.asOf));
    } else assert.equal(receipt, null);
    const raw=JSON.stringify(body);
    for(const forbidden of ['@example.test','SYNTHETIC PRIVATE','synthetic-remote','owner-token','dashboard_seed','dashboard_reader','provider_error_code']) assert.ok(!raw.includes(forbidden));
    return body;
  }
  try {
    const correlated = { 'x-lentaro-dashboard-receipt': '89012345-1234-4123-a123-123456789012' };
    await request(undefined,401,'',correlated); await request('wrong-token',401);
    await request('stale-token',401); await request('expired-token',401);
    await request('blocked-token',401); await request('user-token',403); await request('other-token',403);
    await request('case-variant-token',403);
    await request('legacy-token',403);
    await request('owner-token',403,'?userId=a');
    await request('owner-token',403,'?mode=LIVE');
    await request('owner-token',403,'',{'x-user-id':'a'});
    record('route authorization, exact owner, stale/expired/blocked sessions and forced scope rejected');
    const test=await request('owner-token',200,'',correlated);
    assert.equal(test.users.scope,'CURRENT_DATABASE_UNCLASSIFIED'); assert.equal(test.users.registered,3);
    assert.equal(test.users.createdThisMonth,2); assert.equal(test.monthStartMoscow,moscow(month));
    assert.equal(test.billing.mode,'TEST'); assert.equal(test.billing.recordedActivePaidUsers,2);
    assert.equal(test.billing.confirmedReceiptCount,2); assert.equal(test.billing.grossConfirmedKopeks,'200000');
    assert.equal(test.billing.paidSharePercent,null); assert.equal(test.billing.refunds,null); assert.equal(test.billing.providerReconciled,false);
    record('current registered USER/non-owner and MSK boundary, TEST duplicate renewal dedup, paid blocked counted, pending and future excluded');
    assert.equal(test.publications.currentFailedTargets,2); assert.equal(test.publications.ambiguousTargets,2);
    assert.equal(test.publications.scopeAnomalyTargets,3);
    assert.equal(test.publications.undatedCurrentFailedTargets,1); assert.equal(test.publications.reconnectTargets,1);
    assert.equal(test.publications.billingHoldTargets,1); assert.equal(test.publications.publishingTargets,1);
    assert.equal(test.publications.unresolvedPublishingTargets,3);
    assert.equal(test.publications.recordedReceiptTargets,2);
    assert.equal(test.publications.diagnosticsNonAdditive,true);
    assert.equal(test.publications.dueNowPendingTargets,null); assert.equal(test.publications.overduePendingTargets,null); assert.equal(test.publications.duePendingWhileBlocked,2);
    assert.equal(test.publications.history.length,7);
    assert.equal(test.publications.history.find(d=>d.dayMoscow===recordDate)?.recordedSuccessfulTargets,2);
    assert.equal(test.publications.history.find(d=>d.dayMoscow===failDate)?.currentFailedTargetsByLastAttempt,1);
    assert.equal(test.publications.history.reduce((sum,d)=>sum+d.currentFailedTargetsByLastAttempt,0),1);
    assert.equal(test.publications.history.reduce((sum,d)=>sum+d.recordedSuccessfulTargets,0),2);
    assert.ok(test.publications.history.every(d=>d.historicalFailedTargets===null));
    record('actual SQL target dedup, mixed receipt/ambiguity/publishing-independent diagnostics and history, inactive/archived/rescheduled failures excluded, scope anomalies separate, future retry not overdue');
    process.env.LENTARO_BILLING_MODE='LIVE';
    process.env.LENTARO_PUBLICATION_MODE='live';
    const live=await request('owner-token',200);
    assert.equal(live.billing.mode,'LIVE'); assert.equal(live.billing.recordedActivePaidUsers,1);
    assert.equal(live.billing.confirmedReceiptCount,1); assert.equal(live.billing.grossConfirmedKopeks,'100000');
    assert.equal(live.billing.paidSharePercent,null);
    assert.equal(live.publications.dueNowPendingTargets,1); assert.equal(live.publications.overduePendingTargets,1); assert.equal(live.publications.duePendingWhileBlocked,null);
    assert.equal(live.publications.overdueThresholdMinutes,15);
    assert.equal(live.analytics.conversion,null); assert.equal(live.analytics.retention,null);
    record('TEST and LIVE ledger isolation; unclassified user/publication scope unchanged');
    process.env.LENTARO_BILLING_MODE='invalid';
    const unavailable=await request('owner-token',200);
    assert.equal(unavailable.billing.status,'CONFIG_UNAVAILABLE');
    assert.equal(unavailable.billing.recordedActivePaidUsers,null);
    assert.equal(unavailable.billing.grossConfirmedKopeks,null);
    record('bad mode does not masquerade as zero');
    // Prove the existing GET bootstrap would fail: the route has read-only
    // credentials. A deliberate read-only test connection confirms grants.
    const readerPool = new Pool({connectionString:reader.toString(), max:1});
    try {
      assert.equal((await readerPool.query('show default_transaction_read_only')).rows[0].default_transaction_read_only, 'on');
      assert.equal((await readerPool.query("select has_table_privilege(current_user,'public.users','UPDATE') as can_write")).rows[0].can_write,false);
      await assert.rejects(readerPool.query("update public.users set auth_initialized=true where false"), error=>error.code==='25006');
    } finally {await readerPool.end();}
    record('route verified under read-only role, denied write probe');
    // Remove a read grant deliberately in the synthetic cluster to prove
    // aggregate data unavailable results in generic 503, not false zeros.
    await q('revoke select on public.publications from dashboard_reader');
    const failure=await request('owner-token',503);
    assert.deepEqual(failure,{error:'Сводка временно недоступна.'});
    record('database read failure gives generic 503, no data leakage or false zero');
  } finally { await closeDb(); }
  console.log('NATIVE_DASHBOARD_PASS '+passed);
} finally { await pool.end(); }

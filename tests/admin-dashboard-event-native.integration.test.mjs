// Compare consecutive real GET snapshots against independently maintained
// expected counters on a fresh PostgreSQL 17 J30/J31 database in the existing
// disposable CI fixture. No HTTP server, worker, provider, live users, or
// application DB writes. The exact owner route executes in-process.
// The existing dashboard-readonly-native.mjs covers adversarial snapshots;
// this regression specifically proves events change the visible metrics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { requireDisposableFixture } from './helpers/disposable-fixture.mjs';

import { readPinnedDashboardJournal } from './helpers/admin-dashboard-journal-pin.mjs';
const namePattern = /^dashboard_event_[a-f0-9]{32}$/;
const moscowDay = date => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(date);
const clockSql = "select now() as now, date_trunc('month',now() at time zone 'Europe/Moscow') at time zone 'Europe/Moscow' as month";

test('native exact J30/J31 dashboard: real event transitions, correlated health receipt, and unknowns', { timeout: 120000 }, async () => {
  // Read-only independent fixture proof BEFORE creating our own empty DB.
  await requireDisposableFixture();
  const base = new URL(process.env.DATABASE_URL);
  const marker = randomBytes(32).toString('hex');
  const dbname = 'dashboard_event_' + randomUUID().replaceAll('-', '');
  assert.match(dbname, namePattern);
  const url = new URL(base); url.pathname = '/' + dbname;
  assert.equal(base.hostname, '127.0.0.1'); assert.equal(base.pathname, '/planly_test');
  assert.equal(base.username, 'planly_test_runner'); assert.equal(url.host, base.host);
  const control = new Client({ connectionString: base.toString(), connectionTimeoutMillis: 2500, statement_timeout: 15000 });
  let pool, oid, created = false, closeDb;
  let providerCalls = 0;
  const previousFetch = globalThis.fetch;
  const env = {
    DATABASE_URL: url.toString(), OWNER_EMAIL: 'owner@example.test',
    SESSION_SECRET: randomBytes(32).toString('hex'), LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true',
    LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true', LENTARO_BILLING_MODE: 'TEST',
    LENTARO_PUBLICATION_MODE: 'blocked',
  };
  const saved = new Map(Object.keys(env).map(key => [key,process.env[key]]));
  const ownerId = 'synthetic-owner', sessionToken = randomBytes(32).toString('hex');
  const q = (query, values) => pool.query(query,values);
  let step = 'admission';
  const passed = [];
  try {
    await control.connect();
    const controlIdentity = (await control.query("select current_setting('server_version_num') as version, current_database() as db, current_user::text as role, inet_server_addr()::text as addr, inet_server_port() as port, pg_catalog.shobj_description(d.oid,'pg_database') as marker from pg_database d where d.datname=current_database()")).rows[0];
    assert.match(controlIdentity.version,/^17\d{4}$/,'CI proof must use PostgreSQL 17');
    assert.equal(controlIdentity.db,'planly_test');assert.equal(controlIdentity.role,'planly_test_runner');
    assert.equal(controlIdentity.marker,process.env.PLANLY_TEST_FIXTURE_ID);
    // The local client DSN is loopback-only, but Docker port mapping can
    // report the server's bridge address. Compare the admitted control and
    // child DB server endpoints, not a fictional literal server-side IP.
    assert.ok(controlIdentity.addr && Number.isInteger(controlIdentity.port));
    await control.query('CREATE DATABASE "'+dbname+'" TEMPLATE template0'); created = true;
    const createdIdentity=(await control.query("select oid::text as oid, datdba=(select oid from pg_roles where rolname=current_user) as owned from pg_database where datname=$1",[dbname])).rows;
    assert.equal(createdIdentity.length,1); assert.equal(createdIdentity[0].owned,true); oid=createdIdentity[0].oid;
    await control.query('COMMENT ON DATABASE "'+dbname+'" IS \''+marker+'\'');
    pool=new Pool({connectionString:url.toString(),max:1,connectionTimeoutMillis:2500,statement_timeout:15000});
    const identity=(await q("select current_database() as db, current_user::text as role, inet_server_addr()::text as addr, inet_server_port() as port, d.oid::text as oid, pg_catalog.shobj_description(d.oid,'pg_database') as marker, (select count(*)::int from pg_tables where schemaname='public') as objects from pg_database d where d.datname=current_database()")).rows[0];
    assert.deepEqual(identity,{db:dbname,role:'planly_test_runner',addr:controlIdentity.addr,port:controlIdentity.port,oid,marker,objects:0});
    step='exact pinned J30/J31/J33 migrations';
    const pinned=readPinnedDashboardJournal();
    await migrate(drizzle(pool), { migrationsFolder:'./drizzle' });
    const applied=(await q('select id,hash,created_at::text from drizzle.__drizzle_migrations order by id')).rows;
    assert.deepEqual(applied,pinned.expectedRows);
    const tables=(await q("select count(*)::int as n from pg_tables where schemaname='public'")).rows[0].n;
    assert.equal(tables,{30:38,31:41,33:43}[pinned.version],'exact public-table count');
    const {now,month}=(await q(clockSql)).rows[0];
    const day = moscowDay(now), monthDay = moscowDay(month);
    const date=ms=>new Date(now.getTime()+ms);
    const yesterday = new Date(month.getTime()-1), thisMonth = new Date(month.getTime());
    const successTime = new Date(now.getTime()-1000), failureTime = new Date(now.getTime()-1000);
    const thisMonthReceipt = new Date(Math.max(month.getTime(),now.getTime()-1000));
    const due=date(-2*60000), overdue=date(-20*60000), future=date(86400000), further=date(86400000*40);
    // Exact env changes are this test process only; no server or providers.
    for(const [key,value] of Object.entries(env))process.env[key]=value;
    globalThis.fetch=()=>{providerCalls++;throw new Error('DASHBOARD_FIXTURE_NO_NETWORK_FETCH');};
    const db=await import('../db/index.ts'); closeDb=db.closeDb;
    const { GET } = await import('../app/api/admin/dashboard/route.ts');
    const { DASHBOARD_RECEIPT_HEADER, dashboardStatusOnReceipt } = await import('../lib/contracts/admin-dashboard-status.ts');
    const tokenHash=createHmac('sha256',env.SESSION_SECRET).update(sessionToken).digest('hex');
    await q("insert into users(id,email,display_name,role,access_state,auth_initialized,created_at) values($1,'owner@example.test','Synthetic owner','ADMIN','ACTIVE',true,$2)",[ownerId,thisMonth]);
    await q("insert into sessions(id,user_id,token_hash,session_version,expires_at) values($1,$2,$3,0,$4)",[randomUUID(),ownerId,tokenHash,future]);

    const expected = {registered:0,newAccounts:0,paid:0,receipts:0,gross:'0',mode:'TEST',
      failed:0,ambiguous:0,reconnect:0,billingHold:0,publishing:0,unresolved:0,recorded:0,anomalies:0,undated:0,due:0,overdue:0,blocked:true,
      historySuccess:0,historyFailed:0};
    async function read(status=200, token=sessionToken) {
      const id=randomUUID(), started=performance.now();
      const response=await GET(new Request('https://dashboard.example.test/api/admin/dashboard',{
        method:'GET',headers:{[DASHBOARD_RECEIPT_HEADER]:id,cookie:'planly_session='+token},
      }));
      assert.equal(response.status,status,step);
      assert.equal(response.headers.get('cache-control'),'private, no-store');
      assert.equal(response.headers.get('referrer-policy'),'no-referrer');
      const body=await response.json(),receipt=response.headers.get(DASHBOARD_RECEIPT_HEADER);
      const raw=JSON.stringify(body);
      for(const forbidden of ['@example.test',sessionToken,'synthetic-owner','Synthetic PRIVATE','fixture-remoteref','provider_error_message'])assert.ok(!raw.includes(forbidden));
      if(status!==200){assert.equal(receipt,null);return {body,receipt,id};}
      assert.equal(moscowDay(new Date(body.asOf)),day,'Fixture crossed Moscow midnight; rerun once on stable disposable test clock');
      assert.equal(body.monthStartMoscow,monthDay);
      assert.ok(receipt?.startsWith(id+';'));
      const health=dashboardStatusOnReceipt(body,id,receipt,performance.now()-started);
      assert.equal(health.sample,'FRESH');assert.equal(health.web,'RESPONDED_AT_SAMPLE');assert.equal(health.database,'READ_AT_SAMPLE');
      for(const field of ['redis','worker'])assert.equal(health[field],'UNKNOWN_NO_VERIFIED_BRIDGE');
      assert.equal(health.lastWorkerReconciledAt,null);assert.equal(health.lastVerifiedExternalSuccessAt,null);assert.equal(health.exactGuardModeKnown,false);
      return {body,receipt,id,health};
    }
    function expectedAttention() {
      const map={SCOPE_ANOMALY:expected.anomalies,AMBIGUOUS_OR_INCOMPLETE_RECEIPT:expected.ambiguous,
        CURRENT_FAILED:expected.failed,RECONNECT_REQUIRED:expected.reconnect,BILLING_HOLD:expected.billingHold};
      if(expected.blocked){map.DUE_PENDING_WHILE_BLOCKED=expected.due+expected.overdue;map.UNRESOLVED_PUBLISHING_WHILE_BLOCKED=expected.unresolved;}
      else {map.OVERDUE_PENDING=expected.overdue;if(expected.mode==='TEST')map.TEST_DISPATCH_ALLOWED_REVIEW=null;}
      return Object.entries(map).filter(([,n])=>n===null||n>0).map(([code,count])=>({code,count}));
    }
    async function snapshot(label,delta={}) {
      step=label; Object.assign(expected,delta);
      const {body,health,id,receipt}=await read();
      const u=body.users,b=body.billing,p=body.publications;
      assert.deepEqual([u.registered,u.createdThisMonth],[expected.registered,expected.newAccounts]);
      assert.equal(u.scope,'CURRENT_DATABASE_UNCLASSIFIED');assert.equal(u.liveRegistered,null);
      assert.deepEqual([b.mode,b.status,b.recordedActivePaidUsers,b.confirmedReceiptCount,b.grossConfirmedKopeks,b.currency],
        [expected.mode,expected.mode===null?'CONFIG_UNAVAILABLE':'LOCAL_LEDGER_ONLY',expected.mode===null?null:expected.paid,expected.mode===null?null:expected.receipts,expected.mode===null?null:expected.gross,'RUB']);
      for(const f of ['paidSharePercent','refunds','netReceipts','mrr'])assert.equal(b[f],null);
      assert.equal(b.providerReconciled,false);
      assert.equal(p.scope,'CURRENT_DATABASE_UNCLASSIFIED');assert.equal(p.dispatchBlocked,expected.blocked);
      const actual={failed:p.currentFailedTargets,ambiguous:p.ambiguousTargets,reconnect:p.reconnectTargets,billingHold:p.billingHoldTargets,
        publishing:p.publishingTargets,unresolved:p.unresolvedPublishingTargets,recorded:p.recordedReceiptTargets,anomalies:p.scopeAnomalyTargets,undated:p.undatedCurrentFailedTargets,
        due:p.dueNowPendingTargets,overdue:p.overduePendingTargets,blockedPending:p.duePendingWhileBlocked};
      for(const k of ['failed','ambiguous','reconnect','billingHold','publishing','unresolved','recorded','anomalies','undated'])assert.equal(actual[k],expected[k],label+': '+k);
      assert.deepEqual([actual.due,actual.overdue,actual.blockedPending],expected.blocked?[null,null,expected.due+expected.overdue]:[expected.due,expected.overdue,null]);
      assert.equal(p.overdueThresholdMinutes,15);assert.equal(p.diagnosticsNonAdditive,true);assert.equal(p.externallyVerified,false);
      const historyDays=Array.from({length:7},(_,i)=>new Date(Date.parse(day+'T00:00:00Z')-(6-i)*86400000).toISOString().slice(0,10));
      assert.deepEqual(p.history,historyDays.map(dayMoscow=>({
        dayMoscow,recordedSuccessfulTargets:dayMoscow===moscowDay(successTime)?expected.historySuccess:0,
        currentFailedTargetsByLastAttempt:dayMoscow===moscowDay(failureTime)?expected.historyFailed:0,historicalFailedTargets:null,
      })));
      assert.deepEqual(body.analytics,{conversion:null,retention:null});
      assert.equal(health.billingMode,expected.mode);
      assert.equal(health.dispatch,expected.blocked?(expected.mode==='TEST'?'TEST_GUARD_BLOCKED':'GUARD_BLOCKED'):'GUARD_NOT_BLOCKED');
      const attention=expectedAttention();assert.deepEqual(health.attention,attention);
      assert.equal(health.attentionState,attention.length?'FOUND':'NONE_IN_OBSERVED_SNAPSHOT');
      assert.equal(health.unresolvedPublishingTargets,expected.unresolved);assert.equal(health.recordedReceiptTargets,expected.recorded);
      assert.equal(dashboardStatusOnReceipt(body,randomUUID(),receipt,1).sample,'UNKNOWN');
      assert.equal(dashboardStatusOnReceipt(body,id,receipt,46000).sample,'STALE');
      passed.push(label);
    }
    async function user(id,created=thisMonth,initialized=true,role='USER',access='ACTIVE',email=id+'@example.test') {
      await q("insert into users(id,email,display_name,role,access_state,auth_initialized,created_at) values($1,$2,'Synthetic PRIVATE user',$3,$4,$5,$6)",[id,email,role,access,initialized,created]);
    }
    async function invoice(id,user,mode,amount=100000) {
      await q("insert into billing_invoices(id,user_id,mode,operation_id,request_hash,amount_kopeks,currency,tariff_version,status) values($1,$2,$3,$4,$5,$6,'RUB',1,'PENDING')",[id,user,mode,randomUUID(),'0'.repeat(64),amount]);
    }
    async function confirm(id,user,mode,confirmed=thisMonthReceipt,start=date(-60000),end=future,through=end) {
      const payment=randomUUID();
      await q('begin');
      try{
        await q("update billing_invoices set status='CONFIRMED' where id=$1",[id]);
        await q("insert into billing_payments(id,invoice_id,user_id,mode,confirmed_at) values($1,$2,$3,$4,$5)",[payment,id,user,mode,confirmed]);
        await q("insert into billing_periods(payment_id,user_id,mode,starts_at,ends_at) values($1,$2,$3,$4,$5)",[payment,user,mode,start,end]);
        await q("insert into billing_entitlements(user_id,mode,paid_through) values($1,$2,$3) on conflict(user_id,mode) do update set paid_through=excluded.paid_through",[user,mode,through]);
        await q('commit');
      }catch(error){await q('rollback');throw error;}
    }
    async function target(post,provider,scheduled,userId='a',status='READY') {
      const a=userId+'-'+provider,t=post+'-'+provider;
      await q("insert into social_accounts(id,user_id,provider,display_name) values($1,$2,$3,'Synthetic PRIVATE account') on conflict do nothing",[a,userId,provider]);
      await q("insert into posts(id,user_id,base_text,status) values($1,$2,'Synthetic PRIVATE post',$3) on conflict do nothing",[post,userId,status]);
      await q("insert into post_targets(id,post_id,social_account_id,scheduled_at,active) values($1,$2,$3,$4,true)",[t,post,a,scheduled]);
      return {t,post,provider,scheduled,userId};
    }
    async function publication(t,status,opt={}) {
      const id=randomUUID();
      await q("insert into publications(id,user_id,post_id,post_target_id,provider,status,scheduled_at,published_at,provider_remote_id,last_attempt_at,provider_error_code,idempotency_key,next_retry_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
        [id,t.userId,t.post,t.t,opt.wrongProvider??t.provider,status,t.scheduled,opt.published??null,opt.remote??null,opt.last??null,opt.error??null,'fixture:'+id,opt.retry??null]);
      return id;
    }
    async function transition(id,status,opt={}) {
      assert.equal((await q("update publications set status=$2,published_at=$3,provider_remote_id=$4,last_attempt_at=$5,provider_error_code=$6,next_retry_at=$7 where id=$1",
        [id,status,opt.published??null,opt.remote??null,opt.last??null,opt.error??null,opt.retry??null])).rowCount,1);
    }

    await snapshot('owner only: true zero except unknown metrics');
    await user('a',thisMonth,false);await snapshot('unfinished registration not registered');
    await q("update users set auth_initialized=true where id='a'");await snapshot('initialized account increases total and month',{registered:1,newAccounts:1});
    await user('b',yesterday,true,'USER','BLOCKED');await user('otherAdmin',thisMonth,true,'ADMIN');
    await user('legacyOwner',thisMonth,true,'USER','ACTIVE','OWNER@EXAMPLE.TEST');
    await snapshot('prior-month and blocked user counted; ADMIN/owner alias excluded',{registered:2});
    await q("update users set access_expires_at=$1 where id='a'",[future]);await snapshot('manual access grant is not paid subscription');
    const pay1=randomUUID();await invoice(pay1,'a','TEST');await snapshot('pending invoice does not inflate paid or receipts');
    await confirm(pay1,'a','TEST');await snapshot('payment confirmation increases local paid count and cash receipt',{paid:1,receipts:1,gross:'100000'});
    const pay2=randomUUID();await invoice(pay2,'a','TEST');await confirm(pay2,'a','TEST',thisMonthReceipt,future,further,further);
    await snapshot('renewal counts cash receipt, not a second paid user',{receipts:2,gross:'200000'});
    const pay3=randomUUID();await invoice(pay3,'b','TEST');await confirm(pay3,'b','TEST',yesterday,date(-60000),future);
    await snapshot('blocked user paid with earlier-month receipt: paid rises, current-month cash unchanged',{paid:2});
    await q("update billing_entitlements set paid_through=$1 where user_id='b' and mode='TEST'",[date(-60000)]);
    await snapshot('expiry removes paid count but leaves receipt history',{paid:1});
    const live=randomUUID();await invoice(live,'b','LIVE');await confirm(live,'b','LIVE');
    await snapshot('LIVE payment excluded in TEST ledger');
    process.env.LENTARO_BILLING_MODE='LIVE';
    await snapshot('LIVE projection only local LIVE ledger',{mode:'LIVE',paid:1,receipts:1,gross:'100000'});
    process.env.LENTARO_BILLING_MODE='invalid';
    await snapshot('missing/invalid billing mode is unknown, not zero',{mode:null});
    process.env.LENTARO_BILLING_MODE='TEST';
    await snapshot('return to TEST ledger',{mode:'TEST',receipts:2,gross:'200000'});

    const t1=await target('future','MAX',future);await publication(t1,'SCHEDULED');
    await snapshot('future schedule not due; no full inventory metric');
    const tg=await target('multi','TELEGRAM',due);const tgPub=await publication(tg,'SCHEDULED');
    await snapshot('due target counted under protective guard',{due:1});
    const vk=await target('multi','VK',overdue);const vkPub=await publication(vk,'QUEUED',{retry:future});
    await snapshot('overdue schedule with future retry is not overdue');
    await transition(vkPub,'QUEUED',{retry:overdue});
    await snapshot('eligible overdue retry increments blocked pending',{overdue:1});
    process.env.LENTARO_PUBLICATION_MODE='live';await snapshot('dispatch flag changes presentation not delivery',{blocked:false});
    process.env.LENTARO_PUBLICATION_MODE='blocked';await snapshot('dispatch guard restored',{blocked:true});
    await transition(tgPub,'PUBLISHING',{last:failureTime});
    await snapshot('claim moves pending into unresolved publishing, not a proved outage',{due:0,publishing:1,unresolved:1});
    await transition(tgPub,'FAILED',{last:failureTime,error:'FIXTURE_REJECTED'});
    await snapshot('definite failure changes visible errors and today history',{publishing:0,unresolved:0,failed:1,historyFailed:1});
    await transition(tgPub,'QUEUED',{retry:future,last:failureTime});
    await snapshot('future retry clears current error, does not claim historical-failure counter',{failed:0,historyFailed:0});
    await transition(tgPub,'PUBLISHING',{last:failureTime});
    await snapshot('retry claim visible again',{publishing:1,unresolved:1});
    await transition(tgPub,'PUBLISHED',{published:successTime,remote:'fixture-remoteref-tg'});
    await snapshot('successful receipt increases chart and receipt count',{publishing:0,unresolved:0,recorded:1,historySuccess:1});
    await publication(tg,'PUBLISHED',{published:successTime,remote:'fixture-remoteref-tg'});
    await snapshot('duplicate historical row does not double count target');
    await transition(vkPub,'PUBLISHED',{published:successTime});
    await snapshot('missing remote identifier stays ambiguous, not success',{overdue:0,ambiguous:1});
    await publication(vk,'PUBLISHED',{published:successTime,remote:'fixture-remoteref-vk'});
    await snapshot('valid VK receipt is independent of incomplete receipt review',{recorded:2,historySuccess:2});
    const max=await target('multi','MAX',due);
    await publication(max,'FAILED',{last:failureTime,error:'AMBIGUOUS_DELIVERY'});
    await snapshot('unknown delivery increases ambiguity, not definitive error',{ambiguous:2});
    const re=await target('hold','TELEGRAM',due);const rePub=await publication(re,'REQUIRES_RECONNECT');
    await snapshot('reconnect-required is separate status',{reconnect:1});
    const bh=await target('hold','VK',due);const bhPub=await publication(bh,'BILLING_HOLD');
    await snapshot('billing-hold has own counter',{billingHold:1});
    await transition(rePub,'SCHEDULED',{retry:future});await transition(bhPub,'SCHEDULED',{retry:future});
    await snapshot('retry preparation clears both holds without calling provider',{reconnect:0,billingHold:0});
    const un=await target('undated','MAX',due);const unPub=await publication(un,'FAILED',{error:'FIXTURE_REJECTED'});
    await snapshot('failure without date is counted but not plotted',{failed:1,undated:1});
    await transition(unPub,'CANCELLED');
    await snapshot('cancelled failure leaves current failure count',{failed:0,undated:0});
    const wrong=await target('wrong','TELEGRAM',due);await publication(wrong,'FAILED',{wrongProvider:'VK',last:failureTime,error:'FIXTURE_REJECTED'});
    await snapshot('inconsistent provider binding is anomaly, not failed delivery',{anomalies:1});
    const other=await target('owner-post','TELEGRAM',due,ownerId);await publication(other,'PUBLISHED',{published:successTime,remote:'fixture-remoteref-admin'});
    await snapshot('owner internal outcome is not customer metric');
    await read(401,'wrong-fixture-token');passed.push('unauthorized dashboard refuses aggregate');

    // Actual query error in this owned disposable database only, restored
    // immediately. No fake response/SQL mock and no deployed code changes.
    step='database read failure';
    await q('alter table publications rename to dashboard_fixture_hidden_publications');
    try{const failure=await read(503);assert.deepEqual(failure.body,{error:'Сводка временно недоступна.'});}
    finally{await q('alter table dashboard_fixture_hidden_publications rename to publications');}
    passed.push('read failure responds 503 without zeros or data leakage');
    await snapshot('recovered database produces original metrics again');
    assert.equal(providerCalls,0);
    console.log('NATIVE_DASHBOARD_EVENT_TRANSITIONS_PASS '+passed.length+' '+JSON.stringify(passed));
  } catch (error) {
    // Preserve assertion identity and SQLSTATE only. Never echo connection
    // strings, tokens, stored rows, assertion payloads, or query arguments.
    throw new Error('DASHBOARD_EVENT_TEST_FAILED at '+step+' ('+String(error.code??error.name??'UNKNOWN')+')');
  } finally {
    globalThis.fetch=previousFetch;
    try{if(closeDb)await closeDb();}finally{if(pool)await pool.end();}
    for(const [key,value] of saved){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    try{
      if(created){
        const found=(await control.query("select oid::text as oid, pg_catalog.shobj_description(oid,'pg_database') as marker, datdba=(select oid from pg_roles where rolname=current_user) as owned from pg_database where datname=$1",[dbname])).rows;
        assert.equal(found.length,1);assert.equal(found[0].oid,oid);assert.equal(found[0].owned,true);assert.equal(found[0].marker,marker);
        assert.equal((await control.query('select count(*)::int as n from pg_stat_activity where datname=$1',[dbname])).rows[0].n,0);
        await control.query('DROP DATABASE "'+dbname+'"'); // own exact marker+OID, not a force drop
        assert.equal((await control.query('select count(*)::int as n from pg_database where datname=$1',[dbname])).rows[0].n,0);
      }
    }finally{await control.end();}
  }
});

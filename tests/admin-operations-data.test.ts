import assert from 'node:assert/strict';
import test from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  parseOperationsPage, publicationPageSql, billingPageSql, billingSummarySql,
  shapePublicationPage, shapeBillingPage, shapeBillingSummary, shapeConnections,
} from '../lib/server/admin-operations-data.ts';

const clock = new Date('2026-12-29T05:10:00.000Z');
const emptyAnalytics={invoice_users:'0',invoice_confirmed_users:'0',renewal_matured_users:'0',renewal_contiguous_users:'0',renewal_immature_users:'0',renewal_unassessable_users:'0'};
const updated = new Date('2026-12-29T05:00:00.123Z');
const pub = {
  id:'publication-1',user_id:'agent-1',provider:'VK',status:'FAILED',
  scheduled_at:new Date('2026-12-28T05:00:00Z'),next_retry_at:null,last_attempt_at:updated,
  updated_at:updated,cursor_at:'2026-12-29T05:00:00.123456Z',attempt_count:2,
  error_type:'TEMPORARY',issue:'FAILED',target_current:true,scope_consistent:true,
  has_recorded_receipt:false,provider_error_message:'DO NOT LEAK TOKEN',
};
const invoice = {
  id:'a58a96dc-6df2-4d82-904c-e3a7e2421a03',user_id:'agent-1',mode:'LIVE',
  amount_kopeks:100000,currency:'RUB',status:'CONFIRMED',created_at:updated,
  cursor_at:'2026-12-29T05:00:00.123456Z',confirmed_at:updated,
  starts_at:new Date('2026-12-29T00:00:00Z'),ends_at:new Date('2027-01-29T00:00:00Z'),
  paid_through:new Date('2027-01-29T00:00:00Z'),receipt_status:'LOCAL_CONFIRMED',
  subscription_status:'ACTIVE_LOCAL_PERIOD',merchant_login:'SECRET',
};

test('strict bounded query grammar and cursor binds exact filter, mode and timestamp microseconds', () => {
  const page=parseOperationsPage('https://accept.test/api/admin/operations/publications?limit=1&filter=attention','publications',null);
  const two={...pub,id:'publication-0',cursor_at:'2026-12-29T05:00:00.123455Z'};
  const result=shapePublicationPage([pub,two],clock,false,page);
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].issue,'FAILED');
  assert.equal(result.items[0].retryEligible,false);
  assert.equal(result.items[0].provider,'vk');
  assert.equal(JSON.stringify(result).includes('DO NOT LEAK'),false);
  assert.ok(result.nextCursor);
  const parsed=parseOperationsPage('https://accept.test/api/admin/operations/publications?filter=attention&cursor='+result.nextCursor,'publications',null);
  assert.deepEqual(parsed.cursor,{at:pub.cursor_at,id:pub.id});
  for(const s of ['limit=0','limit=101','limit=2&limit=3','userId=agent-1','filter=failed','cursor=bad','filter=queue&cursor='+result.nextCursor]) {
    assert.throws(()=>parseOperationsPage('https://accept.test/api/admin/operations/publications?'+s,'publications',null));
  }
  assert.throws(()=>parseOperationsPage('https://accept.test/api/admin/operations/billing?mode=LIVE&cursor='+result.nextCursor,'billing',null));
  assert.equal(parseOperationsPage('https://accept.test/api/admin/operations/billing','billing',null).mode,null);
  assert.equal(parseOperationsPage('https://accept.test/api/admin/operations/billing?mode=LIVE','billing','TEST').mode,'LIVE');
});

test('rows preserve independent facts, avoid blind retry and never leak raw provider errors',()=>{
  const page=parseOperationsPage('https://accept.test/api/admin/operations/publications','publications',null);
  const [ambiguous,mismatch,blocked] = shapePublicationPage([
    {...pub,issue:'AMBIGUOUS',has_recorded_receipt:false},
    {...pub,id:'bad',issue:'SCOPE_MISMATCH',scope_consistent:false,target_current:false},
    {...pub,id:'pending',status:'QUEUED',issue:'DUE_WHILE_BLOCKED',error_type:null},
  ],clock,true,page).items;
  assert.equal(ambiguous.retryReason,'DISPATCH_BLOCKED');
  assert.equal(mismatch.scopeConsistent,false);
  assert.equal(blocked.issue,'DUE_WHILE_BLOCKED');
  assert.throws(()=>shapePublicationPage([{...pub,attempt_count:-1}],clock,false,page));
  assert.throws(()=>shapePublicationPage([{...pub,status:'UNKNOWN'}],clock,false,page));
});

test('billing rows identify actual mode, enumerated local receipt/period state and config unavailable',()=>{
  const live=parseOperationsPage('https://accept.test/api/admin/operations/billing?mode=LIVE','billing','TEST');
  const summary=shapeBillingSummary({...emptyAnalytics,month:'2026-12-01',paid_count:'1',receipt_count:'1',gross_kopeks:'100000'},clock);
  const result=shapeBillingPage([invoice],clock,'TEST',live,summary);
  assert.equal(result.mode,'LIVE');assert.equal(result.configuredMode,'TEST');
  assert.equal(result.status,'LOCAL_LEDGER_ONLY');
  assert.equal(result.providerReconciled,false);
  assert.equal(result.summary?.grossConfirmedKopeks,'100000');
  assert.equal(result.items[0].receiptStatus,'LOCAL_CONFIRMED');
  assert.equal(result.items[0].subscriptionStatus,'ACTIVE_LOCAL_PERIOD');
  assert.equal(shapeBillingPage([{...invoice,starts_at:new Date('2027-01-01T00:00:00Z'),subscription_status:'FUTURE_LOCAL_PERIOD'}],clock,'TEST',live,summary).items[0].subscriptionStatus,'FUTURE_LOCAL_PERIOD');
  assert.equal(JSON.stringify(result).includes('SECRET'),false);
  assert.throws(()=>shapeBillingPage([{...invoice,mode:'TEST'}],clock,'TEST',live,summary));
  assert.throws(()=>shapeBillingSummary({month:'2026-12-01',paid_count:'0',receipt_count:'0',gross_kopeks:'100000'},clock));
  const unknown=parseOperationsPage('https://accept.test/api/admin/operations/billing','billing',null);
  assert.deepEqual(shapeBillingPage([],clock,null,unknown,null),{
    asOf:clock.toISOString(),mode:null,configuredMode:null,status:'CONFIG_UNAVAILABLE',
    items:[],nextCursor:null,providerReconciled:false,summary:null,
  });
});

test('billing summary zero is a measured selected ledger, not unavailable or provider verified',()=>{
  const result=shapeBillingSummary({...emptyAnalytics,month:'2026-12-01',paid_count:'0',receipt_count:'0',gross_kopeks:'0'},clock);
  assert.deepEqual(result,{monthStartMoscow:'2026-12-01',recordedActivePaidUsers:0,confirmedReceiptCount:0,grossConfirmedKopeks:'0',analytics:{scope:'LOCAL_LEDGER_SELECTED_MODE_CURRENT_AGENTS',invoiceConversion:{invoiceUsers:0,confirmedUsers:0,percent:null},firstPaidPeriodRenewal:{maturedUsers:0,renewedWithoutGapUsers:0,notMaturedUsers:0,unassessableUsers:0,percent:null}}});
  assert.throws(()=>shapeBillingSummary({month:'2026-11-01',paid_count:'0',receipt_count:'0',gross_kopeks:'0'},clock));
  assert.deepEqual(shapeConnections([{provider:'VK',connection_status:'CONNECTED',enabled:true,count:'3'},{provider:'VK',connection_status:'CONNECTED',enabled:false,count:'2'}]).find(x=>x.provider==='vk'),{provider:'vk',connected:5,connectedEnabled:3,connectedDisabled:2,disconnected:0,error:0});
  assert.equal(shapeConnections([]).find(x=>x.provider==='telegram')?.connected,0);
  assert.throws(()=>shapeConnections([{provider:'BAD',connection_status:'CONNECTED',enabled:true,count:'1'}]));
});

test('SQL uses bound filters, registered scope, exact cursor, bounded rows and local ledger only',()=>{
  const page=parseOperationsPage('https://accept.test/api/admin/operations/publications?filter=attention','publications',null);
  const dialect=new PgDialect();
  const sql=dialect.sqlToQuery(publicationPageSql('owner@example.test',true,page));
  assert.match(sql.sql,/LIMIT \$\d+/i);
  assert.match(sql.sql,/provider_error_code='AMBIGUOUS_DELIVERY'/);
  assert.match(sql.sql,/GREATEST\(p.scheduled_at,p.next_retry_at\)/);
  assert.ok(sql.params.includes('owner@example.test'));
  assert.ok(sql.params.includes('attention'));
  assert.ok(sql.params.includes(51));
  const b=parseOperationsPage('https://accept.test/api/admin/operations/billing?mode=TEST','billing',null);
  const q=dialect.sqlToQuery(billingPageSql('owner@example.test',b));
  assert.match(q.sql,/p.invoice_id=i.id AND p.user_id=i.user_id AND p.mode=i.mode/);
  assert.match(q.sql,/b.payment_id=p.id AND b.user_id=p.user_id AND b.mode=p.mode/);
  assert.ok(q.params.includes('TEST'));
  assert.match(q.sql,/WHEN b.starts_at>clock.ts THEN 'FUTURE_LOCAL_PERIOD'/);
  const s=dialect.sqlToQuery(billingSummarySql('owner@example.test','LIVE'));
  assert.match(s.sql,/confirmed_at <= clock.ts/);
  assert.match(s.sql,/b.starts_at <= clock.ts AND clock.ts < b.ends_at AND clock.ts < e.paid_through/);
  assert.ok(s.params.includes('LIVE'));
});

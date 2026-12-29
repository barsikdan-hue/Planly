import assert from 'node:assert/strict';
import test from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { billingSummarySql,shapeBillingSummary } from '../lib/server/admin-operations-data.ts';
const at=new Date('2026-12-31T21:00:00.000Z'); // 1 Jan in Moscow
const base={month:'2027-01-01',paid_count:'2',receipt_count:'4',gross_kopeks:'400000'};
const measures={invoice_users:'5',invoice_confirmed_users:'2',renewal_matured_users:'3',renewal_contiguous_users:'2',renewal_immature_users:'4',renewal_unassessable_users:'1'};

test('local selected ledger analytics return distinct denominators and measured rates independently of paid period count',()=>{
  const result=shapeBillingSummary({...base,...measures},at);
  assert.deepEqual(result.analytics,{
    scope:'LOCAL_LEDGER_SELECTED_MODE_CURRENT_AGENTS',
    invoiceConversion:{invoiceUsers:5,confirmedUsers:2,percent:40},
    firstPaidPeriodRenewal:{maturedUsers:3,renewedWithoutGapUsers:2,notMaturedUsers:4,unassessableUsers:1,percent:66.7},
  });
});
test('empty mature cohort or invoice cohort is null percentage, never fake 0%; measured denominator >0 with numerator0 is 0%',()=>{
  const analytics=shapeBillingSummary({...base,invoice_users:'0',invoice_confirmed_users:'0',renewal_matured_users:'0',
    renewal_contiguous_users:'0',renewal_immature_users:'1',renewal_unassessable_users:'1'},at).analytics;
  assert.equal(analytics.invoiceConversion.percent,null);assert.equal(analytics.firstPaidPeriodRenewal.percent,null);
  const nonempty=shapeBillingSummary({...base,...measures,invoice_confirmed_users:'0',renewal_contiguous_users:'0'},at).analytics;
  assert.equal(nonempty.invoiceConversion.percent,0);
  assert.equal(nonempty.firstPaidPeriodRenewal.percent,0);
});
test('invalid denominator/numerator, missing counts and impossible source month fail closed',()=>{
  for(const patch of [{invoice_users:'1',invoice_confirmed_users:'2'},{renewal_matured_users:'1',renewal_contiguous_users:'2'},
    {invoice_users:'-1'},{renewal_immature_users:'1.5'},{renewal_unassessable_users:'9007199254740992'},
    {invoice_confirmed_users:undefined},{month:'2026-12-01'}]) assert.throws(()=>shapeBillingSummary({...base,...measures,...patch},at));
});
test('actual SQL parameterizes mode, scopes invoice-created cohort, covers exact payment and contiguous matured renewal; no provider trace/source secrets',()=>{
  const dialect=new PgDialect();
  for(const mode of ['TEST','LIVE'] as const) {
    const query=dialect.sqlToQuery(billingSummarySql('owner@example.test',mode));
    assert.ok(query.params.includes(mode));
    assert.ok(query.params.includes('owner@example.test'));
    assert.match(query.sql,/i.created_at>=clock.month_start AND i.created_at<=clock.ts/);
    assert.match(query.sql,/p.invoice_id=i.id AND p.user_id=i.user_id AND p.mode=i.mode/);
    assert.match(query.sql,/confirmed_at>=created_at/);
    assert.match(query.sql,/ends_at<=clock.ts/);
    assert.match(query.sql,/n.starts_at=m.ends_at AND n.confirmed_at<=m.ends_at/);
    assert.match(query.sql,/n.payment_id<>m.payment_id/);
    assert.doesNotMatch(query.sql,/merchant_login|request_hash|provider_error_message|token/);
  }
});

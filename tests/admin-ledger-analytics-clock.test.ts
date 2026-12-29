import assert from 'node:assert/strict';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { Client } from 'pg';
import { ledgerFixtureClockSql, parseLedgerFixtureClock } from './helpers/admin-ledger-analytics-clock.ts';

type DriverConfig={text:string;types:{getTypeParser:(oid:number,format:'text')=>(value:string)=>unknown}};
function fixtureDriver(oid:number,ts:string,monthStart:string) {
  // Actual locked Drizzle query configuration; only the backend wire reply is
  // injected. No DB connection or provider used by this test.
  return drizzle({query:async(config:DriverConfig)=>({
    rows:[{ts:config.types.getTypeParser(oid,'text')(ts),month_start:config.types.getTypeParser(oid,'text')(monthStart)}],
  })} as unknown as Client);
}
test('locked Drizzle raw TIMESTAMPTZ execution returns text, not Date (PR156 failure witness)',async()=>{
  const db=fixtureDriver(1184,'2026-12-29 05:43:25.552725+00','2026-11-30 21:00:00+00');
  const r=await db.execute(sql.raw('select ts, month_start'));
  assert.equal(typeof r.rows[0].ts,'string');
  assert.equal(typeof r.rows[0].month_start,'string');
  assert.equal(r.rows[0].ts instanceof Date,false);
  assert.throws(()=>parseLedgerFixtureClock(r.rows));
});
test('explicit UTC text query and strict normalization produce genuine Date and Moscow month boundary',async()=>{
  const q=new PgDialect().sqlToQuery(ledgerFixtureClockSql);
  assert.equal((q.sql.match(/clock_timestamp\(\)/g)??[]).length,1);
  assert.match(q.sql,/to_char\(ts AT TIME ZONE 'UTC'/);
  assert.match(q.sql,/date_trunc\('month',ts AT TIME ZONE 'Europe\/Moscow'\)/);
  assert.match(q.sql,/AS month_start FROM moment/);
  const ts='2026-12-31T21:00:00.001Z',monthStart='2026-12-31T21:00:00.000Z';
  const db=fixtureDriver(25,ts,monthStart);
  const result=parseLedgerFixtureClock((await db.execute(ledgerFixtureClockSql)).rows);
  assert.ok(result.now instanceof Date&&result.month instanceof Date);
  assert.equal(result.now.toISOString(),ts);
  assert.equal(result.month.toISOString(),monthStart);
  assert.ok(+result.month<=+result.now);
});
test('malformed, shifted, non-midnight, duplicate or wrong-month clock evidence fails closed',()=>{
  const good={ts:'2026-12-29T05:43:25.552Z',month_start:'2026-11-30T21:00:00.000Z'};
  for(const rows of [[],[good,good],[{...good,ts:new Date(good.ts)}],[{...good,ts:'2026-12-29 05:43:25+00'}],
    [{...good,ts:'2026-02-30T00:00:00.000Z'}],[{...good,month_start:'2026-12-01T00:00:00.000Z'}],
    [{...good,month_start:'2026-11-30T21:00:00.001Z'}],[{...good,month_start:'2026-10-31T21:00:00.000Z'}],
    [{...good,month_start:'2026-12-31T21:00:00.000Z'}]]) assert.throws(()=>parseLedgerFixtureClock(rows));
  assert.equal(parseLedgerFixtureClock([good]).month.toISOString(),good.month_start);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { GET as publications } from '../app/api/admin/operations/publications/route.ts';
import { GET as billing } from '../app/api/admin/operations/billing/route.ts';
import { GET as status } from '../app/api/admin/operations/status/route.ts';
import { resetServerEnvForTests } from '../lib/server/env.ts';

const clock=new Date('2026-12-29T05:10:00.000Z');
type Actor={role:string;exactOwner:boolean;clock:Date};
const globals=globalThis as unknown as {__planlyDb?:unknown};
const owner:Actor={role:'ADMIN',exactOwner:true,clock};

function req(name:string,query='',header:Record<string,string>={}) {
  return new Request('https://accept.test/api/admin/operations/'+name+query,{headers:{cookie:'planly_session=synthetic-owner-session',...header}});
}
async function fixture(actor:Actor|null,run:(calls:{sql:string[];transactions:unknown[]})=>Promise<void>,fail=false) {
  const calls:{sql:string[];transactions:unknown[]}={sql:[],transactions:[]}, old=globals.__planlyDb;
  const keys=['OWNER_EMAIL','SESSION_SECRET','LENTARO_BILLING_MODE','LENTARO_ACCOUNT_ENROLLMENT_ENABLED',
    'LENTARO_BILLING_ENFORCEMENT_ENABLED','LENTARO_PUBLICATION_MODE','REDIS_URL'] as const;
  const env=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  Object.assign(process.env,{OWNER_EMAIL:'owner@example.test',SESSION_SECRET:'a'.repeat(64),
    LENTARO_BILLING_MODE:'TEST',LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true',LENTARO_BILLING_ENFORCEMENT_ENABLED:'true',
    LENTARO_PUBLICATION_MODE:'blocked',REDIS_URL:'not-a-url'});
  resetServerEnvForTests();
  const dialect=new PgDialect();
  const chain={
    from(){return this;},innerJoin(){return this;},
    where(condition:Parameters<PgDialect['sqlToQuery']>[0]){calls.sql.push(dialect.sqlToQuery(condition).sql);return this;},
    limit(){return Promise.resolve(actor?[actor]:[]);},
  };
  globals.__planlyDb = {
    async transaction(work:(tx:unknown)=>Promise<unknown>,config:unknown) {
      calls.transactions.push(config);
      return work({
        select(){return chain;},
        async execute(query:Parameters<PgDialect['sqlToQuery']>[0]) {
          const statement=dialect.sqlToQuery(query).sql;calls.sql.push(statement);
          if(fail&&!statement.startsWith('set local'))throw new Error('SECRET raw SQL and credentials');
          if(statement.includes('AS paid_count')) return {rows:[{month:'2026-12-01',paid_count:'0',receipt_count:'0',gross_kopeks:'0',invoice_users:'0',invoice_confirmed_users:'0',renewal_matured_users:'0',renewal_contiguous_users:'0',renewal_immature_users:'0',renewal_unassessable_users:'0'}]};
          return {rows:[]};
        },
      });
    },
  };
  try{await run(calls);} finally {
    globals.__planlyDb=old;
    for(const key of keys)if(env[key]===undefined)delete process.env[key];else process.env[key]=env[key];
    resetServerEnvForTests();
  }
}

test('actual GET routes reject missing/foreign/revoked/alternate-admin authority and identity selectors before operational queries',async()=>{
  for(const [actor,responseStatus] of [[null,401],[{role:'USER',exactOwner:false,clock},403],[{role:'ADMIN',exactOwner:false,clock},403]] as const) {
    await fixture(actor,async calls=>{
      for(const get of [publications,billing,status]) {
        const response=await get(req('publications'));
        assert.equal(response.status,responseStatus);
        assert.equal(response.headers.get('cache-control'),'private, no-store');
      }
      assert.equal(calls.sql.filter(x=>x.startsWith('set local')).length,3);
      assert.equal(calls.sql.length,6);
      for(const authSql of calls.sql.filter(x=>!x.startsWith('set local'))) {
        assert.match(authSql,/token_hash/);assert.match(authSql,/expires_at/);assert.match(authSql,/session_version/);
        assert.match(authSql,/auth_initialized/);assert.match(authSql,/access_state/);
      }
    });
  }
  await fixture(owner,async calls=>{
    assert.equal((await publications(new Request('https://accept.test/api/admin/operations/publications'))).status,401);
    assert.equal((await publications(req('publications','?userId=foreign'))).status,403);
    assert.equal((await billing(req('billing','',{'x-owner-id':'forged'}))).status,403);
    assert.equal(calls.transactions.length,0);
  });
});

test('actual owner GET only opens repeatable read-only transactions; measured empty LIVE ledger and local Redis unknown stay distinct',async()=>{
  await fixture(owner,async calls=>{
    const p=await publications(req('publications','?filter=attention&limit=2'));
    assert.equal(p.status,200);assert.deepEqual((await p.json()).items,[]);
    const b=await billing(req('billing','?mode=LIVE'));
    assert.equal(b.status,200);const led=await b.json();
    assert.equal(led.mode,'LIVE');assert.equal(led.configuredMode,'TEST');assert.equal(led.summary.grossConfirmedKopeks,'0');
    assert.equal(led.providerReconciled,false);
    const s=await status(req('status'));
    assert.equal(s.status,200);const system=await s.json();
    assert.equal(system.database,'REACHABLE');assert.equal(system.dispatch,'BLOCKED');
    assert.equal(system.workerAdmission,'BLOCKED_CONFIG');assert.equal(system.worker,'UNKNOWN');
    assert.equal(system.redis,'UNKNOWN');assert.equal(system.queue,'UNKNOWN');assert.equal(system.host,null);
    assert.equal(system.provider,'NOT_CHECKED');assert.deepEqual(system.lastRecordedPublicationAt,{telegram:null,max:null,vk:null});
    assert.ok(system.webProcess.rssBytes>0);assert.ok(system.responseMs>=0);
    assert.equal(calls.transactions.length,3);
    for(const config of calls.transactions)assert.deepEqual(config,{isolationLevel:'repeatable read',accessMode:'read only'});
    assert.ok(calls.sql.every(s=>! /\b(update|insert into|delete from)\b/i.test(s)));
  });
});

test('invalid input or DB error is not an empty success and never leaks details',async()=>{
  await fixture(owner,async calls=>{
    assert.equal((await publications(req('publications','?limit=999'))).status,422);
    assert.equal((await status(req('status','?limit=1'))).status,422);
    assert.ok(calls.sql.every(x=>x.startsWith('set local')||x.includes('token_hash')));
  });
  await fixture(owner,async()=>{
    for(const get of [publications,billing,status]) {
      const r=await get(req('status'));assert.equal(r.status,503);
      assert.equal(JSON.stringify(await r.json()).includes('SECRET'),false);
      assert.equal(r.headers.get('cache-control'),'private, no-store');
    }
  },true);
});

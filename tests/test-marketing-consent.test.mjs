import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { legalDocuments, enrollmentReceipt } from '../lib/server/auth/legal.ts';
import { testMarketingStatus, withdrawTestMarketingReceipt } from '../lib/server/auth/test-marketing-choice.ts';

// Pure receipt handling, no DB/Redis/sender. Old and corrupt receipts are never opt-in.
const names=['LENTARO_LEGAL_FIXTURE','LENTARO_BILLING_MODE','DATABASE_URL'];
const original=Object.fromEntries(names.map(name=>[name,process.env[name]]));
afterEach(()=>{for(const name of names){if(original[name]===undefined)delete process.env[name];else process.env[name]=original[name];}});
function receipt(choice){
  Object.assign(process.env,{LENTARO_LEGAL_FIXTURE:'true',LENTARO_BILLING_MODE:'TEST',DATABASE_URL:'postgresql://fixture@127.0.0.1/planly_test'});
  const docs=legalDocuments();assert.ok(docs);
  return enrollmentReceipt({terms:{version:docs.terms.version,hash:docs.terms.hash,accepted:true},policy:{version:docs.policy.version,hash:docs.policy.hash,read:true},
    pdConsent:{version:docs.pdConsent.version,hash:docs.pdConsent.hash,accepted:false},marketingConsent:{version:docs.marketingConsent.version,hash:docs.marketingConsent.hash,accepted:choice}},'registration');
}
const later=r=>new Date(Date.parse(r.at)+1000);
test('historic V1, null and malformed/foreign scope are not grants; explicit refusal is separate and no-op',()=>{
  const r=receipt(false),{terms,policy,source,basis,at}=r;
  for(const old of [null,{terms,policy,source,basis,at},{...r,marketingConsent:{...r.marketingConsent,scope:'LIVE',accepted:true}},{...r,marketingConsent:{...r.marketingConsent,accepted:'true'}}]){
    assert.equal(testMarketingStatus(old),'UNRECORDED');assert.deepEqual(withdrawTestMarketingReceipt(old,later(r)),{status:'UNRECORDED',receipt:null});
  }
  assert.equal(testMarketingStatus(r),'DECLINED');assert.deepEqual(withdrawTestMarketingReceipt(r,later(r)),{status:'DECLINED',receipt:null});
});
test('withdrawal adds a separate historical timestamp, preserves original proof and is idempotent',()=>{
  const r=receipt(true),before=structuredClone(r),time=later(r);
  assert.equal(testMarketingStatus(r),'TEST_RECORDED');
  const result=withdrawTestMarketingReceipt(r,time);assert.equal(result.status,'WITHDRAWN');
  assert.deepEqual(result.receipt,{...before,marketingWithdrawal:{at:time.toISOString(),source:'self-service',scope:'TEST_NON_OPERATIVE'}});
  assert.deepEqual(r,before);assert.equal(testMarketingStatus(result.receipt),'WITHDRAWN');
  assert.deepEqual(withdrawTestMarketingReceipt(result.receipt,new Date(time.getTime()+1000)),{status:'WITHDRAWN',receipt:null});
  assert.throws(()=>withdrawTestMarketingReceipt(r,new Date(Date.parse(r.at)-1)));
});
test('old TEST document version can be withdrawn without inferring any current LIVE consent',()=>{
  const r=receipt(true);
  const oldText='TEST. Добровольная учебная отметка выбора информационных и рекламных сообщений на указанный TEST-email. Только фиксация выбора: реальные рассылки не выполняются. Отказ не влияет на доступ к учебному аккаунту. Отметка не является разрешением на реальные рассылки.';
  const historic={...r,marketingConsent:{...r.marketingConsent,version:'test-marketing-consent-1',hash:createHash('sha256').update(oldText,'utf8').digest('hex')}};
  assert.equal(testMarketingStatus(historic),'TEST_RECORDED');
  assert.equal(withdrawTestMarketingReceipt(historic,later(r)).receipt.marketingConsent.version,'test-marketing-consent-1');
});

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { legalDocuments, evidence, enrollmentReceipt } from '../lib/server/auth/legal.ts';

// Pure legal fixture contract. No database or Redis/provider connection.
const names=['LENTARO_LEGAL_FIXTURE','LENTARO_BILLING_MODE','DATABASE_URL','PLANLY_MULTIUSER_HTTP_TEST','OWNER_EMAIL'];
const original=Object.fromEntries(names.map(name=>[name,process.env[name]]));
afterEach(()=>{for(const name of names){if(original[name]===undefined)delete process.env[name];else process.env[name]=original[name];}});
function fixture(){
  Object.assign(process.env,{LENTARO_LEGAL_FIXTURE:'true',LENTARO_BILLING_MODE:'TEST',DATABASE_URL:'postgresql://fixture@127.0.0.1/planly_test',OWNER_EMAIL:'owner@example.test'});
  delete process.env.PLANLY_MULTIUSER_HTTP_TEST;
  const docs=legalDocuments();assert.ok(docs);return docs;
}
function proof(docs,pd=false,marketing=false){return {
  terms:{version:docs.terms.version,hash:docs.terms.hash,accepted:true},policy:{version:docs.policy.version,hash:docs.policy.hash,read:true},
  pdConsent:{version:docs.pdConsent.version,hash:docs.pdConsent.hash,accepted:pd},marketingConsent:{version:docs.marketingConsent.version,hash:docs.marketingConsent.hash,accepted:marketing},
};}
test('four independently versioned TEST documents; optional choices explicit false or true, with server time and non-operative scope',()=>{
  const docs=fixture();
  assert.deepEqual(Object.keys(docs).sort(),['marketingConsent','pdConsent','policy','terms']);
  for(const document of Object.values(docs)){assert.equal(createHash('sha256').update(document.text,'utf8').digest('hex'),document.hash);assert.match(document.version,/^test-/);}
  assert.notEqual(docs.pdConsent.hash,docs.marketingConsent.hash);
  assert.equal(docs.terms.version,'test-terms-1');assert.equal(docs.policy.version,'test-policy-1');
  for(const source of ['registration','invitation'])for(const pd of [false,true])for(const marketing of [false,true]){
    const input=proof(docs,pd,marketing),before=Date.now();assert.equal(evidence.safeParse(input).success,true);
    const receipt=enrollmentReceipt(input,source);
    assert.equal(receipt.source,source);assert.equal(receipt.basis,'TEST_CONTRACT');assert.equal(receipt.consentVersion,'TEST_SEPARATE_CHOICES_V1');
    assert.ok(Date.parse(receipt.at)>=before&&Date.parse(receipt.at)<=Date.now());
    for(const key of ['pdConsent','marketingConsent']){
      assert.deepEqual(receipt[key],{...input[key],at:receipt.at,scope:'TEST_NON_OPERATIVE'});
    }
    assert.deepEqual(receipt.terms,input.terms);assert.deepEqual(receipt.policy,input.policy);
  }
});
test('missing choice, stale/tampered hash or version, bundled or forged timestamp fail closed',()=>{
  const docs=fixture(), valid=proof(docs);
  const {pdConsent,marketingConsent,...old}=valid;
  for(const invalid of [old,{...old,pdConsent},{...old,marketingConsent},
    {...valid,pdConsent:{...pdConsent,version:'old'}},{...valid,marketingConsent:{...marketingConsent,hash:pdConsent.hash}},
    {...valid,pdConsent:{...pdConsent,accepted:'false'}},{...valid,marketingConsent:{...marketingConsent,accepted:null}},
    {...valid,pdConsent:{...pdConsent,at:'2030-01-01T00:00:00Z'}},{...valid,marketingConsent:{...marketingConsent,scope:'LIVE'}},
    {...valid,consent:true},{...valid,at:'2030-01-01T00:00:00Z'},{...valid,terms:{...valid.terms,accepted:false}},{...valid,policy:{...valid.policy,read:false}}]){
    assert.equal(evidence.safeParse(invalid).success,false);
    assert.throws(()=>enrollmentReceipt(invalid,'registration'));
  }
});
test('existing legal fixture gate remains fail-closed outside exact TEST target',()=>{
  const docs=fixture(), input=proof(docs);
  for(const update of [{LENTARO_BILLING_MODE:'LIVE'},{LENTARO_LEGAL_FIXTURE:'false'},{DATABASE_URL:'postgresql://fixture@remote.example.test/planly_test'},{DATABASE_URL:'postgresql://fixture@127.0.0.1/planly'}]){
    fixture();Object.assign(process.env,update);assert.equal(legalDocuments(),null);assert.throws(()=>enrollmentReceipt(input,'invitation'));
  }
});

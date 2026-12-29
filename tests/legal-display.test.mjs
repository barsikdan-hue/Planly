import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as legacy from '../lib/server/auth/legal.ts';
import { GET as enrollmentDocuments } from '../app/api/legal/route.ts';

// Synthetic document-shaped strings only; these tests are not owner/legal approval.
const names=['LENTARO_LEGAL_FIXTURE','LENTARO_BILLING_MODE','DATABASE_URL','PLANLY_MULTIUSER_HTTP_TEST','OWNER_EMAIL','PLANLY_PUBLIC_ORIGIN'];
const original=Object.fromEntries(names.map(name=>[name,process.env[name]]));
afterEach(()=>{for(const name of names){if(original[name]===undefined)delete process.env[name];else process.env[name]=original[name];}});
function fixture(enabled=true){
  Object.assign(process.env,{LENTARO_LEGAL_FIXTURE:enabled?'true':'false',LENTARO_BILLING_MODE:'TEST',DATABASE_URL:'postgresql://fixture@127.0.0.1/planly_test',OWNER_EMAIL:'owner@example.test',PLANLY_PUBLIC_ORIGIN:'https://synthetic.example.test'});
  delete process.env.PLANLY_MULTIUSER_HTTP_TEST;
}
const hash=text=>createHash('sha256').update(text,'utf8').digest('hex');
const keys=['terms','policy','pdConsent','marketingConsent'];
const origin='https://synthetic.example.test';
const effectiveAt='2026-01-01T00:00:00.000Z'; const now='2026-01-01T00:00:00.000Z';
function candidate(){
  return { schema:'OPERATIVE_BUNDLE_V1',bundleVersion:'synthetic-format-1',effectiveAt,decisionRef:'SYNTHETIC-NOT-APPROVAL',enrollmentOrigin:origin,pdChoice:'OPTIONAL',documents:Object.fromEntries(keys.map(key=>{const text=`SYNTHETIC ${key}\nNOT LEGAL TEXT OR APPROVAL`;return [key,{version:`synthetic-${key}-1`,text,hash:hash(text)}];})) };
}
// Independently pin the externally supplied metadata and exact UTF-8 bytes.
function pin(bundle){return hash(JSON.stringify([bundle.schema,bundle.bundleVersion,bundle.effectiveAt,bundle.decisionRef,bundle.enrollmentOrigin,bundle.pdChoice,...keys.map(k=>[k,bundle.documents[k].version,bundle.documents[k].hash])]));}
const config=bundle=>({mode:'READ_ONLY',bundle,approvedPin:pin(bundle)});
const context=(extra={})=>({now,configuredOrigin:origin,testDocuments:null,...extra});
async function selector(){const imported=await import('../lib/server/auth/legal-display.ts');return imported.selectLegalDisplay;}
function proof(docs){return {terms:{version:docs.terms.version,hash:docs.terms.hash,accepted:true},policy:{version:docs.policy.version,hash:docs.policy.hash,read:true},pdConsent:{version:docs.pdConsent.version,hash:docs.pdConsent.hash,accepted:false},marketingConsent:{version:docs.marketingConsent.version,hash:docs.marketingConsent.hash,accepted:false}};}

test('current default stays HOLD outside the isolated TEST fixture; identical existing test document bytes inside fixture',async()=>{
  const {legalPageDocuments}=await import('../lib/server/auth/legal-display.ts');
  fixture(false); assert.deepEqual(legalPageDocuments(),{mode:'HOLD'}); assert.equal((enrollmentDocuments()).status,404);
  fixture(); const old=legacy.legalDocuments(); assert.ok(old);
  assert.deepEqual(legacy.testLegalDocuments(),old); assert.deepEqual(legalPageDocuments(),{mode:'TEST',documents:old});
  const response=enrollmentDocuments(); assert.equal(response.status,200);assert.deepEqual(await response.json(),old);
});
test('exact synthetic bundle, independent pin, active date and bound origin yields read-only display, never enrollment proof',async()=>{
  const select=await selector(); const bundle=candidate(); const cfg=config(bundle);
  const displayed=select(cfg,context()); assert.deepEqual(displayed,{mode:'APPROVED_READ_ONLY',documents:bundle.documents});
  // Result is detached from the supplied mutable candidate and contains documents only.
  const old=displayed.documents.terms.text; bundle.documents.terms.text='changed'; assert.equal(displayed.documents.terms.text,old);
  fixture(false); assert.equal(legacy.legalDocuments(),null); assert.equal((enrollmentDocuments()).status,404);
  const reviewProof=proof(displayed.documents); assert.throws(()=>legacy.enrollmentReceipt(reviewProof,'registration'),legacy.LegalUnavailable); assert.throws(()=>legacy.enrollmentReceipt(reviewProof,'invitation'),legacy.LegalUnavailable);
  fixture(); assert.equal(legacy.evidence.safeParse(reviewProof).success,false); assert.throws(()=>legacy.enrollmentReceipt(reviewProof,'registration'));
  const testProof=proof(legacy.testLegalDocuments()); assert.equal(legacy.enrollmentReceipt(testProof,'invitation').basis,'TEST_CONTRACT');
});
test('OFF only selects an existing exact TEST document set; invalid explicit review modes do not fall back',async()=>{
  const select=await selector(); fixture(); const docs=legacy.legalDocuments();
  assert.deepEqual(select({mode:'OFF'},context({testDocuments:docs})),{mode:'TEST',documents:docs});
  assert.deepEqual(select({mode:'OFF'},context({testDocuments:candidate().documents})),{mode:'HOLD'});
  for(const cfg of [undefined,null,{}, {mode:'OPERATIVE'}, {mode:'OFF',bundle:candidate()}, {mode:'READ_ONLY'}, {...config(candidate()),approvedPin:'0'.repeat(64)}])
    assert.deepEqual(select(cfg,context({testDocuments:docs})),{mode:'HOLD'});
});
test('READ_ONLY display cannot be mixed into an active TEST fixture even with exact synthetic pin',async()=>{
  const select=await selector(); fixture(); const docs=legacy.legalDocuments();
  assert.deepEqual(select(config(candidate()),context({testDocuments:docs})),{mode:'HOLD'});
});
test('review is fail-closed for absent, wrong, noncanonical or future configured origin/date/pin',async()=>{
  const select=await selector(); const cfg=config(candidate());
  for(const extra of [{configuredOrigin:undefined},{configuredOrigin:'https://other.example.test'},{configuredOrigin:origin+'/'},{configuredOrigin:'http://synthetic.example.test'}, {now:'2025-12-31T23:59:59.999Z'},{now:'2026-01-01T00:00:00Z'},{now:'2026-02-31T00:00:00.000Z'},{now:undefined}])
    assert.deepEqual(select(cfg,context(extra)),{mode:'HOLD'});
  for(const p of [undefined,'',cfg.approvedPin.toUpperCase(),'0'.repeat(64)])assert.deepEqual(select({...cfg,approvedPin:p},context()),{mode:'HOLD'});
});
test('bundle integrity rejects changed text/version/decision/date/origin/PD choice under original independent pin',async()=>{
  const select=await selector(); const baseline=candidate(); const approvedPin=pin(baseline);
  for(const mutate of [b=>{b.documents.terms.text+=' ';b.documents.terms.hash=hash(b.documents.terms.text);},b=>b.documents.terms.version='synthetic-revised',b=>b.bundleVersion='synthetic-format-2',b=>b.decisionRef='SYNTHETIC-OTHER',b=>b.effectiveAt='2025-12-31T23:59:59.000Z',b=>b.enrollmentOrigin='https://other.example.test',b=>b.pdChoice='REQUIRED']){
    const b=structuredClone(baseline); mutate(b);assert.deepEqual(select({mode:'READ_ONLY',bundle:b,approvedPin},context({configuredOrigin:b.enrollmentOrigin})),{mode:'HOLD'});
  }
  const reordered=Object.fromEntries(Object.entries(baseline).reverse()); reordered.documents=Object.fromEntries(Object.entries(baseline.documents).reverse());
  assert.deepEqual(select({mode:'READ_ONLY',bundle:reordered,approvedPin},context()),{mode:'APPROVED_READ_ONLY',documents:baseline.documents});
});
test('strict schema rejects missing, TEST-mixed, malformed, oversized, duplicate or unbound document even with recomputed test pin',async()=>{
  const select=await selector();
  const mutations=[b=>{delete b.documents.policy;},b=>b.documents.extra=b.documents.policy,b=>b.documents.policy.version='test-policy-1',b=>b.bundleVersion='test-bundle',b=>b.documents.policy.hash='0'.repeat(64),b=>b.documents.policy={...b.documents.terms},b=>{b.documents.policy.extra='unbound';},b=>{b.extra='unbound';},b=>{b.documents.policy.text='   ';b.documents.policy.hash=hash(b.documents.policy.text);},b=>{b.documents.policy.text='\ud800';b.documents.policy.hash=hash(b.documents.policy.text);},b=>{b.documents.policy.text='я'.repeat(65537);b.documents.policy.hash=hash(b.documents.policy.text);},b=>b.enrollmentOrigin=origin+'/path',b=>b.effectiveAt='2026-01-01T00:00:00Z',b=>b.pdChoice='INFERRED'];
  for(const mutate of mutations){const b=candidate();mutate(b);let p;try{p=pin(b);}catch{p='0'.repeat(64);}assert.deepEqual(select({mode:'READ_ONLY',bundle:b,approvedPin:p},context()),{mode:'HOLD'});}
});
test('TEST withdrawal admission cannot accept a generic read-only or future operative documents result',()=>{
  // Evaluate actual private function, modeling the precise future mixed-mode risk:
  // generic display getter returns docs but isolated TEST getter returns null.
  const src=readFileSync(new URL('../lib/server/auth/test-marketing-consent.ts',import.meta.url),'utf8').replace(/\r\n/g,'\n');
  const begin=src.indexOf('function requireFixture()'); const end=src.indexOf('\n}',begin); assert.ok(begin>=0&&end>begin);
  const code=stripTypeScriptTypes(src.slice(begin,end+2),{mode:'strip'});
  const context={legalDocuments:()=>candidate().documents,testLegalDocuments:()=>null,LegalUnavailable:legacy.LegalUnavailable,readM2Features:()=>({kind:'LEGACY'})};
  const actual=runInNewContext(code+'\nrequireFixture',context);
  assert.throws(()=>actual(),legacy.LegalUnavailable);
});
function renderPage(state){
  // Transpile and execute the *actual* page with inert JSX factory; inspect semantic render tree.
  const source=readFileSync(new URL('../app/legal/page.tsx',import.meta.url),'utf8');
  const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText;
  const element=(type,props)=>({type,props}); const vmModule={exports:{}};
  runInNewContext(js,{exports:vmModule.exports,module:vmModule,require(name){if(name==='react/jsx-runtime')return {jsx:element,jsxs:element,Fragment:'Fragment'};if(name.includes('/auth/legal-display'))return {legalPageDocuments:()=>state};if(name.includes('/auth/legal'))return {legalDocuments:()=>state.mode==='TEST'?state.documents:null};throw Error('Unexpected dependency '+name);}});
  function collect(node,out=[]){if(Array.isArray(node)){for(const child of node)collect(child,out);}else if(node&&typeof node==='object'){out.push(node);collect(node.props?.children,out);}else if(typeof node==='string'){out.push(node);}return out;}
  return collect(vmModule.exports.default());
}
test('actual /legal page renders exact read-only synthetic docs, preserved paragraphs and closed registration without TEST links or consent inputs',async()=>{
  const select=await selector();const bundle=candidate();const state=select(config(bundle),context());const nodes=renderPage(state);
  const allText=nodes.filter(x=>typeof x==='string').join(' ');
  for(const key of keys)assert.ok(allText.includes(bundle.documents[key].text));
  assert.ok(allText.includes('Регистрация и оплата недоступны'));
  assert.ok(!allText.includes('Учебное согласие'));assert.ok(!allText.includes(bundle.decisionRef));
  assert.ok(!nodes.some(x=>x?.type==='input'||x?.type==='form'||x?.props?.href==='/account-consent'||x?.props?.dangerouslySetInnerHTML));
  for(const key of keys)assert.ok(nodes.some(x=>x?.type==='p'&&x?.props?.children===bundle.documents[key].text&&String(x.props.className).includes('whitespace-pre-wrap')));
});
test('actual /legal page unchanged HOLD and TEST presentation, including existing TEST self-service link',()=>{
  const hold=renderPage({mode:'HOLD'});assert.ok(hold.filter(x=>typeof x==='string').join(' ').includes('Документы ещё не утверждены. Регистрация и оплата недоступны.'));
  fixture();const docs=legacy.legalDocuments();const nodes=renderPage({mode:'TEST',documents:docs});
  assert.ok(nodes.some(x=>x?.props?.href==='/account-consent'));assert.ok(nodes.filter(x=>typeof x==='string').join(' ').includes(docs.pdConsent.text));
});

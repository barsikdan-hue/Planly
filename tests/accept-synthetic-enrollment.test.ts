import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as gate from '../lib/server/auth/accept-synthetic-enrollment.ts';

const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const now=new Date('2026-12-29T12:00:00.000Z');
const owner='configured-owner@example.org';
const email='lentaro-qa-0123456789abcdef0123456789abcdef@example.test';
const ticket='A'.repeat(43);
const config={version:1,email,ownerSha256:digest(owner),method:'REGISTER',ticketSha256:digest(ticket),issuedAt:'2026-12-29T11:59:00.000Z',expiresAt:'2026-12-29T12:14:00.000Z'};
const env={PLANLY_PUBLIC_ORIGIN:'https://accept.lentaro.ru',LENTARO_BILLING_MODE:'TEST',LENTARO_PUBLICATION_MODE:'blocked',DATABASE_URL:'postgres://fixture:fixture@postgres/planly',OWNER_EMAIL:owner,LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true',LENTARO_BILLING_ENFORCEMENT_ENABLED:'true',LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT:JSON.stringify(config)};

test('accept synthetic enrollment requires exact protected scope and reserved one-time identity',()=>{
 assert.ok(gate.readAcceptSyntheticScope(env,now));
 for(const patch of [
  {LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT:undefined},{PLANLY_PUBLIC_ORIGIN:'https://lentaro.ru'},{PLANLY_PUBLIC_ORIGIN:'https://stage.lentaro.ru'},
  {LENTARO_BILLING_MODE:'LIVE'},{LENTARO_PUBLICATION_MODE:'live'},{DATABASE_URL:'postgres://fixture:fixture@postgres/planly_test'},
  {OWNER_EMAIL:'other@example.org'},{LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'false'},{LENTARO_LEGAL_FIXTURE:'true'},
  {PLANLY_MULTIUSER_HTTP_TEST:'isolated-ci'},
 ])assert.equal(gate.readAcceptSyntheticScope({...env,...patch},now),null);
 for(const patch of [{email:'actual@example.org'},{email:'generic@example.test'},{expiresAt:'2026-12-29T12:31:00.000Z'},{expiresAt:'2026-12-29T11:59:59.000Z'},{issuedAt:'2026-12-29T12:00:01.000Z'},{version:2},{extra:true},{ticketSha256:'0'.repeat(63)}])
  assert.equal(gate.readAcceptSyntheticScope({...env,LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT:JSON.stringify({...config,...patch})},now),null);
});

test('registration ticket and invite mode never substitute each other',()=>{
 const s=gate.readAcceptSyntheticScope(env,now)!;
 assert.equal(gate.acceptSyntheticRegistrationAllowed(s,email,ticket),true);
 assert.equal(gate.acceptSyntheticRegistrationAllowed(s,email,'B'.repeat(43)),false);
 assert.equal(gate.acceptSyntheticRegistrationAllowed(s,'other@example.test',ticket),false);
 assert.equal(gate.acceptSyntheticInviteAllowed(s,email,owner),false);
 const i=gate.readAcceptSyntheticScope({...env,LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT:JSON.stringify({...config,method:'INVITE',ticketSha256:null})},now)!;
 assert.equal(gate.acceptSyntheticRegistrationAllowed(i,email,ticket),false);
 assert.equal(gate.acceptSyntheticInviteAllowed(i,email,owner),true);
 assert.equal(gate.acceptSyntheticInviteAllowed(i,email,'other@example.org'),false);
 assert.equal(gate.isReservedSyntheticEmail(email),true);
 assert.equal(gate.isReservedSyntheticEmail('ordinary@example.test'),false);
});

test('local verification token only matches the exact sealed synthetic recipient and canonical accept link',()=>{
 const token='Z'.repeat(43), id='fixture-mail', subject='Synthetic verification';
 const mail={id,to:email,subject,text:subject+'\nhttps://accept.lentaro.ru/verify-email#token='+token};
 assert.equal(gate.extractSyntheticVerifyToken(mail,{mailId:id,email,tokenHash:digest(token)}),token);
 for(const bad of [{to:'other@example.test'},{id:'different'},{text:subject+'\nhttps://lentaro.ru/verify-email#token='+token},{text:subject+'\nhttps://accept.lentaro.ru/reset-password#token='+token},{text:subject+'\nhttps://accept.lentaro.ru/verify-email?x=1#token='+token},{text:subject+'\nhttps://accept.lentaro.ru/verify-email#token='+token+'&extra=x'},{text:subject+'\nhttps://accept.lentaro.ru/verify-email#token='+token+'\nextra'}])
  assert.equal(gate.extractSyntheticVerifyToken({...mail,...bad},{mailId:id,email,tokenHash:digest(token)}),null);
 assert.equal(gate.extractSyntheticVerifyToken(mail,{mailId:id,email,tokenHash:digest('other')}),null);
});

test('accept editions stay non-operative, separately scoped; original isolated fixture alias remains closed',async()=>{
 const legal=await import('../lib/server/auth/legal.ts');
 const {GET}=await import('../app/api/legal/route.ts');
 const previous={...process.env};
 const t=Date.now();
 const active={...env,LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT:JSON.stringify({...config,issuedAt:new Date(t-1000).toISOString(),expiresAt:new Date(t+60_000).toISOString()})};
 try{
  Object.assign(process.env,active);delete process.env.LENTARO_LEGAL_FIXTURE;delete process.env.PLANLY_MULTIUSER_HTTP_TEST;
  assert.equal(legal.legalDocuments(),null);
  const docs=legal.acceptSyntheticLegalDocuments()!;assert.ok(docs);
  for(const d of Object.values(docs)){assert.match(d.version,/^test-accept-synthetic-/);assert.match(d.text,/^TEST/);assert.equal(d.hash,digest(d.text));}
  assert.deepEqual(await GET().json(),docs);
  const proof={terms:{version:docs.terms.version,hash:docs.terms.hash,accepted:true},policy:{version:docs.policy.version,hash:docs.policy.hash,read:true},
   pdConsent:{version:docs.pdConsent.version,hash:docs.pdConsent.hash,accepted:false},marketingConsent:{version:docs.marketingConsent.version,hash:docs.marketingConsent.hash,accepted:false}};
  assert.equal(legal.evidence.safeParse(proof).success,false);
  assert.throws(()=>legal.enrollmentReceipt(proof,'registration'),legal.LegalUnavailable);
  const receipt=legal.acceptSyntheticEnrollmentReceipt(proof,{source:'registration',email,ticket});assert.equal(receipt.pdConsent.scope,'TEST_NON_OPERATIVE');assert.equal(receipt.marketingConsent.accepted,false);
  assert.throws(()=>legal.acceptSyntheticEnrollmentReceipt({...proof,marketingConsent:{...proof.marketingConsent,accepted:true}},{source:'registration',email,ticket}));
  assert.throws(()=>legal.acceptSyntheticEnrollmentReceipt(proof,{source:'registration',email,ticket:'B'.repeat(43)}),legal.LegalUnavailable);
  assert.throws(()=>legal.acceptSyntheticEnrollmentReceipt(proof,{source:'invitation',email,ownerEmail:owner}),legal.LegalUnavailable);
  delete process.env.LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT;assert.equal(GET().status,404);
 }finally{
  for(const k of Object.keys(process.env))if(!(k in previous))delete process.env[k];
  Object.assign(process.env,previous);
 }
});

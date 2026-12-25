import './helpers/require-disposable-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { getDb, closeDb } from '../db/index.ts';
import { users, accountEmailVerifications } from '../db/schema.ts';
import { enrollmentReceipt } from '../lib/server/auth/legal.ts';
import { createSessionInTransaction } from '../lib/server/auth/session.ts';
import { GET, POST } from '../app/api/auth/marketing-consent/route.ts';
import { testEvidence } from './helpers/legal-fixture.ts';

// Exact disposable fixture only. Synthetic sessions/receipts, no mail or sender.
test('own authenticated TEST marketing withdrawal is private, atomic and idempotent, independent of paid/manual access', async t => {
  const origin='https://consent.example.test';
  const keys=['LENTARO_LEGAL_FIXTURE','LENTARO_BILLING_MODE','LENTARO_ACCOUNT_ENROLLMENT_ENABLED','LENTARO_BILLING_ENFORCEMENT_ENABLED','PLANLY_PUBLIC_ORIGIN'];
  const before=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  const db=getDb();
  const ids=Object.fromEntries(['a','b','legacy','declined','admin','unverified','blocked'].map(key=>[key,randomUUID()]));
  t.after(async()=>{for(const key of keys){if(before[key]===undefined)delete process.env[key];else process.env[key]=before[key];}await db.delete(users).where(inArray(users.id,Object.values(ids)));await closeDb();});
  Object.assign(process.env,{LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true',LENTARO_BILLING_ENFORCEMENT_ENABLED:'true',PLANLY_PUBLIC_ORIGIN:origin});
  const proof=testEvidence();
  const declined=enrollmentReceipt(proof,'registration');
  const accepted=enrollmentReceipt({...proof,marketingConsent:{...proof.marketingConsent,accepted:true}},'registration');
  const legacy={terms:declined.terms,policy:declined.policy,basis:declined.basis,source:declined.source,at:declined.at};
  await db.insert(users).values(Object.entries(ids).map(([key,id])=>({id,email:`${id}@example.test`,displayName:'Synthetic fixture',role:key==='admin'?'ADMIN' as const:'USER' as const,
    authInitialized:true,accessState:'ACTIVE' as const,accessExpiresAt:key==='a'?new Date('2000-01-01T00:00:00Z'):null,legalReceipt:key==='legacy'?legacy:key==='declined'?declined:accepted})));
  await db.insert(accountEmailVerifications).values(Object.entries(ids).filter(([key])=>key!=='unverified').map(([,userId])=>({userId,verifiedAt:new Date()})));
  const tokens:Record<string,string>={};
  for(const [key,id] of Object.entries(ids))tokens[key]=await db.transaction(tx=>createSessionInTransaction(tx,id));
  // Synthetic stale session: blocked accounts must not access the endpoint.
  await db.update(users).set({accessState:'BLOCKED'}).where(eq(users.id,ids.blocked));
  const read=async(id:string)=>(await db.select({receipt:users.legalReceipt,updatedAt:users.updatedAt}).from(users).where(eq(users.id,id)))[0];
  const request=(key:string,method='GET',body:unknown={},suffix='',headers:Record<string,string>={})=>new Request(origin+'/api/auth/marketing-consent'+suffix,{method,
    headers:{...(tokens[key]?{cookie:`planly_session=${tokens[key]}`} : {}),...(method==='POST'?{'origin':origin,'sec-fetch-site':'same-origin','content-type':'application/json'}:{}),...headers},...(method==='POST'?{body:JSON.stringify(body)}:{})});
  const proxyRequest=(externalOrigin:string,site?:string)=>new Request('http://127.0.0.1:4320/api/auth/marketing-consent',{method:'POST',headers:{cookie:`planly_session=${tokens.a}`,origin:externalOrigin,'content-type':'application/json',...(site===undefined?{}:{'sec-fetch-site':site})},body:'{}'});
  async function expectStatus(response:Response, status:number, state?:string){assert.equal(response.status,status);if(state)assert.deepEqual(await response.json(),{mode:'TEST',status:state});}
  const original=await read(ids.a), other=await read(ids.b), old=await read(ids.legacy), noConsent=await read(ids.declined);
  await expectStatus(await GET(request('a')),200,'TEST_RECORDED');
  await expectStatus(await GET(request('legacy')),200,'UNRECORDED');
  await expectStatus(await GET(request('declined')),200,'DECLINED');
  await expectStatus(await GET(request('guest')),401);
  await expectStatus(await GET(request('admin')),403);
  await expectStatus(await POST(request('unverified','POST')),401);
  await expectStatus(await POST(request('blocked','POST')),401);
  await expectStatus(await POST(request('a','POST',{userId:ids.b})),403);
  await expectStatus(await POST(request('a','POST',{},'?userId='+ids.b)),403);
  await expectStatus(await POST(request('a','POST',{},'',{'x-user-id':ids.b})),403);
  await expectStatus(await POST(request('a','POST',{marketingConsent:true})),422);
  await expectStatus(await POST(request('a','POST',{},'',{origin:'https://foreign.example.test','sec-fetch-site':'cross-site'})),403);
  await expectStatus(await POST(request('a','POST',{},'',{origin:''})),403);
  // A non-browser request lacking metadata may use only the exact internal or
  // configured origin. localhost is not the internal 127.0.0.1 origin.
  await expectStatus(await POST(proxyRequest('https://foreign.example.test')),403);
  await expectStatus(await POST(proxyRequest('http://localhost:4320')),403);
  await expectStatus(await POST(proxyRequest('http://127.0.0.1:4320','same-site')),403);
  await expectStatus(await POST(proxyRequest('http://127.0.0.1:4320','')),403);
  await expectStatus(await POST(proxyRequest('null','same-origin')),403);
  assert.deepEqual(await read(ids.a),original);assert.deepEqual(await read(ids.b),other);
  await expectStatus(await POST(request('legacy','POST')),200,'UNRECORDED');
  await expectStatus(await POST(request('declined','POST')),200,'DECLINED');
  assert.deepEqual(await read(ids.legacy),old);assert.deepEqual(await read(ids.declined),noConsent);
  // User A is manually expired and has no billing entitlement; withdrawal is
  // not a paid feature, so both concurrent self-owned requests converge.
  // One request represents the real browser origin with same-origin metadata
  // behind an internal Next listen URL; it differs from both known origins.
  for(const response of await Promise.all([POST(proxyRequest('http://localhost:4320','same-origin')),POST(request('a','POST'))]))await expectStatus(response,200,'WITHDRAWN');
  const after=await read(ids.a);
  const current=after.receipt;
  if(!current||!('marketingWithdrawal' in current)||!current.marketingWithdrawal)throw new Error('Withdrawal not recorded');
  const {marketingWithdrawal,...originalProof}=current;
  assert.deepEqual(originalProof,original.receipt);
  assert.equal(marketingWithdrawal.scope,'TEST_NON_OPERATIVE');assert.equal(marketingWithdrawal.source,'self-service');
  await expectStatus(await GET(request('a')),200,'WITHDRAWN');
  await expectStatus(await POST(request('a','POST')),200,'WITHDRAWN');
  // Exact internal/configured Origin remains usable without metadata and must
  // still be idempotent on an already-withdrawn receipt.
  await expectStatus(await POST(proxyRequest('http://127.0.0.1:4320')),200,'WITHDRAWN');
  await expectStatus(await POST(proxyRequest(origin)),200,'WITHDRAWN');
  assert.deepEqual(await read(ids.a),after);assert.deepEqual(await read(ids.b),other);
  await db.update(users).set({sessionVersion:1}).where(eq(users.id,ids.b));
  await expectStatus(await POST(request('b','POST')),401);assert.deepEqual(await read(ids.b),other);
  process.env.LENTARO_BILLING_MODE='LIVE';
  await expectStatus(await GET(request('a')),404);await expectStatus(await POST(request('a','POST')),404);
  assert.deepEqual(await read(ids.a),after);
});

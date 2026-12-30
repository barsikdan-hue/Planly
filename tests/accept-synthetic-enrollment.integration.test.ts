import './helpers/require-disposable-fixture.ts';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { accountEmailVerifications, accountMailOutbox, users } from '../db/schema.ts';
import { createAccountHandler } from '../lib/server/auth/account-http.ts';
import { acceptSyntheticLegalDocuments, legalDocuments } from '../lib/server/auth/legal.ts';
import { captureSyntheticVerification } from '../lib/server/auth/accept-synthetic-verify.ts';
import { POST as login } from '../app/api/auth/login/route.ts';

test('synthetic gate exercises actual signup, local sealed mail capture, normal verified USER login; no provider',async()=>{
  // Pin the actual disposable pool BEFORE simulating canonical accept config.
  // Never connect to the simulated database address; exact native DB identity
  // is checked before any write, even after the environment change.
  const real=new URL(process.env.DATABASE_URL??'');
  assert.ok(['127.0.0.1','localhost'].includes(real.hostname)&&real.pathname==='/planly_test');
  const db=getDb(), hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const disposable=async()=>assert.equal((await db.execute(sql`SELECT current_database() AS name`)).rows[0].name,'planly_test');
  await disposable();
  const email='lentaro-qa-'+randomBytes(16).toString('hex')+'@example.test', ticket=randomBytes(32).toString('base64url');
  const other='qa-rejected-'+randomBytes(8).toString('hex')+'@example.test';
  const owner='synthetic-owner@example.invalid', password='synthetic-exclusive-password';
  const prefix=Date.now(), scope={version:1,email,ownerSha256:hash(owner),method:'REGISTER',ticketSha256:hash(ticket),
    issuedAt:new Date(prefix-1000).toISOString(),expiresAt:new Date(prefix+5*60_000).toISOString()};
  const previous={...process.env};
  try{
    Object.assign(process.env,{DATABASE_URL:'postgres://not-a-real-connection:invalid@postgres/planly',
      PLANLY_PUBLIC_ORIGIN:'https://accept.lentaro.ru',LENTARO_BILLING_MODE:'TEST',LENTARO_PUBLICATION_MODE:'blocked',
      OWNER_EMAIL:owner,LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true',LENTARO_BILLING_ENFORCEMENT_ENABLED:'true',
      ACCOUNT_MAIL_ENCRYPTION_KEY:randomBytes(32).toString('base64'),ACCOUNT_MAIL_KEY_VERSION:'fixture-1',
      LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT:JSON.stringify(scope)});
    delete process.env.LENTARO_LEGAL_FIXTURE;delete process.env.PLANLY_MULTIUSER_HTTP_TEST;
    await disposable();
    assert.equal(legalDocuments(),null);
    const docs=acceptSyntheticLegalDocuments()!;
    const legal={terms:{version:docs.terms.version,hash:docs.terms.hash,accepted:true},policy:{version:docs.policy.version,hash:docs.policy.hash,read:true},
      pdConsent:{version:docs.pdConsent.version,hash:docs.pdConsent.hash,accepted:false},marketingConsent:{version:docs.marketingConsent.version,hash:docs.marketingConsent.hash,accepted:false}};
    const origin='https://accept.lentaro.ru', ip='test-'+randomBytes(8).toString('hex');
    const req=(path:string,body:object)=>new Request(origin+path,{method:'POST',headers:{origin,'content-type':'application/json','sec-fetch-site':'same-origin','x-forwarded-for':ip},body:JSON.stringify(body)});
    const register=createAccountHandler('register');
    assert.equal((await register(req('/api/auth/register',{email:other,password,legal,syntheticTicket:ticket}))).status,503);
    assert.equal((await register(req('/api/auth/register',{email,password,legal,syntheticTicket:'A'.repeat(43)}))).status,503);
    assert.equal((await register(req('/api/auth/register',{email,password,legal,syntheticTicket:ticket}))).status,202);
    assert.equal((await register(req('/api/auth/register',{email,password,legal,syntheticTicket:ticket}))).status,202);
    const [u]=await db.select().from(users).where(eq(users.email,email));
    assert.equal(u.role,'USER');assert.equal(u.authInitialized,true);
    assert.equal((await db.select({id:users.id}).from(users).where(eq(users.email,other))).length,0);
    const before=await db.select().from(accountMailOutbox).where(eq(accountMailOutbox.userId,u.id));
    assert.equal(before.length,1);assert.equal(before[0].status,'PENDING');assert.equal(before[0].attempts,0);
    assert.equal((await login(req('/api/auth/login',{email,password}))).status,403);
    const captured=await captureSyntheticVerification();
    assert.deepEqual(captured,{status:'SYNTHETIC_VERIFY_COMPLETE',localCapture:true,standardVerificationHandler:true,
      tokenConsumed:true,oneVerifiedUser:true,outboxInvalidated:true,attempts:0,externalMailSent:false,providerCalled:false});
    await assert.rejects(captureSyntheticVerification(),/ACCEPT_SYNTHETIC_VERIFY_HOLD/);
    const after=await db.select().from(accountMailOutbox).where(eq(accountMailOutbox.userId,u.id));
    assert.equal(after.length,1);assert.equal(after[0].status,'INVALIDATED');assert.equal(after[0].attempts,0);assert.equal(after[0].envelope,null);
    assert.equal((await db.select().from(accountEmailVerifications).where(eq(accountEmailVerifications.userId,u.id))).length,1);
    const good=await login(req('/api/auth/login',{email,password}));
    assert.equal(good.status,200);assert.ok(good.headers.get('set-cookie'));
    delete process.env.LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT;
    assert.equal((await register(req('/api/auth/register',{email,password,legal,syntheticTicket:ticket}))).status,503);
  } finally{
    for(const k of Object.keys(process.env))if(!(k in previous))delete process.env[k];
    Object.assign(process.env,previous);
    await disposable();
    await db.delete(users).where(eq(users.email,email));await closeDb();
  }
});

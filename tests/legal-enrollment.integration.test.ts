import './helpers/require-disposable-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { POST as invoice } from '../app/api/billing/invoices/route.ts';
import { GET as profile } from '../app/api/profile/route.ts';
import { createOwnerSession, getOwnerBySessionToken } from '../lib/server/auth/session.ts';
import { getPool, closeDb } from '../db/index.ts';
import { POST as register } from '../app/api/auth/register/route.ts';
import { POST as activate } from '../app/api/auth/invitations/accept/route.ts';

test('registration and invite require current TEST evidence before writing', async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.pathname,'/planly_test');
  const origin='https://legal.example.test';
  Object.assign(process.env, { PLANLY_PUBLIC_ORIGIN:origin, LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true',
    LENTARO_BILLING_ENFORCEMENT_ENABLED:'true', LENTARO_BILLING_MODE:'TEST', LENTARO_LEGAL_FIXTURE:'true',
    ACCOUNT_MAIL_KEY_VERSION:'fixture', ACCOUNT_MAIL_ENCRYPTION_KEY:randomBytes(32).toString('base64') });
  const email=randomUUID()+'@example.test', password='synthetic-test-password', token=randomBytes(32).toString('base64url');
  const db=getPool();
  t.after(async()=>{ await db.query('delete from users where email=$1 or email=$2',[email,'i'+email]);await closeDb(); });
  const post=(body:object)=>new Request(origin,{method:'POST',headers:{origin,'content-type':'application/json','x-real-ip':randomUUID()},body:JSON.stringify(body)});
  assert.equal((await register(post({email,password}))).status,422);
  assert.equal((await activate(post({token,password}))).status,422);
  const {GET}=await import('../app/api/legal/route.ts');
  const docs=await (await GET()).json();
  for(const d of [docs.terms,docs.policy,docs.pdConsent,docs.marketingConsent])assert.equal(createHash('sha256').update(d.text).digest('hex'),d.hash);
  const legal={terms:{version:docs.terms.version,hash:docs.terms.hash,accepted:true},
    policy:{version:docs.policy.version,hash:docs.policy.hash,read:true},
    pdConsent:{version:docs.pdConsent.version,hash:docs.pdConsent.hash,accepted:false},
    marketingConsent:{version:docs.marketingConsent.version,hash:docs.marketingConsent.hash,accepted:false}};
  const {pdConsent,marketingConsent,...legacy}=legal;
  const invalidCases=[{...legal,terms:{...legal.terms,version:'old'}},{...legal,policy:{...legal.policy,hash:docs.terms.hash}},
    {...legal,terms:{...legal.terms,accepted:false}},{...legal,subject:randomUUID()},
    legacy,{...legacy,pdConsent},{...legacy,marketingConsent},{...legal,pdConsent:{...pdConsent,version:'old'}},
    {...legal,marketingConsent:{...marketingConsent,hash:pdConsent.hash}},{...legal,marketingConsent:{...marketingConsent,accepted:'true'}},
    {...legal,pdConsent:{...pdConsent,at:'2030-01-01T00:00:00Z'}}];
  for(const invalid of invalidCases){
    assert.equal((await register(post({email,password,legal:invalid}))).status,422);
  }
  // A well-shaped request with a nonexistent bearer invitation is Gone.
  assert.equal((await activate(post({token,password,legal}))).status,410);
  assert.equal((await db.query('select id from users where email=$1',[email])).rowCount,0);
  for(const extra of [{phone:'synthetic-not-a-phone'},{displayName:'  '},{displayName:'x'.repeat(41)},{displayName:42},{displayName:null},{displayName:{name:'Synthetic invalid'}}]){
    assert.equal((await register(post({email,password,legal,...extra}))).status,422);
    assert.equal((await activate(post({token,password,legal,...extra}))).status,422);
  }
  assert.equal((await db.query('select id from users where email=$1',[email])).rowCount,0);
  // Force a failure after the user insertion. The receipt and token must roll back too.
  // Only this randomly named synthetic user may hit the injected failure.
  await db.query(`create function legal_fail() returns trigger language plpgsql as $$
    begin
      if exists(select 1 from users where id=new.user_id and email='${email}') then
        raise exception 'test';
      end if;
      return new;
    end $$`);
  try {
    await db.query("create trigger legal_failure before insert on account_mail_outbox for each row execute function legal_fail()");
    assert.equal((await register(post({email,password,legal}))).status,503);
    assert.equal((await db.query('select id from users where email=$1',[email])).rowCount,0);
  } finally {
    await db.query('drop trigger if exists legal_failure on account_mail_outbox');
    await db.query('drop function legal_fail()');
  }
  const responses=await Promise.all([1,2].map(()=>register(post({email,password,legal,displayName:'  Synthetic optional name  '}))));
  assert.deepEqual(responses.map(r=>r.status),[202,202]);
  const read=async(address:string)=>(await db.query('select u.id,u.display_name,u.legal_receipt from users u join account_mail_outbox m on u.id=m.user_id where u.email=$1',[address])).rows;
  const rows=await read(email);
  assert.equal(rows.length,1);
  assert.equal(rows[0].legal_receipt.terms.hash,legal.terms.hash);
  assert.equal(rows[0].legal_receipt.policy.hash,legal.policy.hash);
  assert.equal(rows[0].display_name,'Synthetic optional name');
  const recorded=rows[0].legal_receipt;
  assert.deepEqual(recorded.pdConsent,{...pdConsent,at:recorded.at,scope:'TEST_NON_OPERATIVE'});
  assert.deepEqual(recorded.marketingConsent,{...marketingConsent,at:recorded.at,scope:'TEST_NON_OPERATIVE'});
  // Duplicate registration cannot change an existing user's choice or name.
  const positive={...legal,pdConsent:{...pdConsent,accepted:true},marketingConsent:{...marketingConsent,accepted:true}};
  assert.equal((await register(post({email,password,legal:positive,displayName:'Different name'}))).status,202);
  assert.deepEqual(await read(email),rows);
  await db.query("insert into user_invitations(id,email,token_hash,created_by,expires_at) values ($1,$2,$3,$4,now()+interval '1 hour')",
    [randomUUID(),'i'+email,createHash('sha256').update(token).digest('hex'),rows[0].id]);
  assert.equal((await activate(post({token,password}))).status,422);
  // Verify content/edition checks with a real unconsumed synthetic invitation.
  for(const invalid of invalidCases){
    assert.equal((await activate(post({token,password,legal:invalid}))).status,422);
  }
  assert.equal((await db.query('select id from users where email=$1',['i'+email])).rowCount,0);
  assert.equal((await db.query('select status from user_invitations where token_hash=$1',[createHash('sha256').update(token).digest('hex')])).rows[0].status,'PENDING');
  assert.equal((await activate(post({token,password,legal:positive,displayName:'Synthetic invite name'}))).status,202);
  const invited=await read('i'+email);
  assert.equal(invited.length,1);
  assert.equal(invited[0].display_name,'Synthetic invite name');
  assert.equal(invited[0].legal_receipt.source,'invitation');
  assert.deepEqual(invited[0].legal_receipt.pdConsent,{...positive.pdConsent,at:invited[0].legal_receipt.at,scope:'TEST_NON_OPERATIVE'});
  assert.deepEqual(invited[0].legal_receipt.marketingConsent,{...positive.marketingConsent,at:invited[0].legal_receipt.at,scope:'TEST_NON_OPERATIVE'});
  assert.equal((await activate(post({token,password,legal}))).status,410);
  assert.deepEqual(await read('i'+email),invited);
  const oldId=randomUUID();
  await db.query("insert into users(id,email,display_name,role,access_state,auth_initialized) values ($1,$2,'test','USER','ACTIVE',true)",[oldId,'old'+email]);
  try {
    const session=await createOwnerSession(oldId);
    const headers={cookie:'planly_session='+session};
    assert.equal((await profile(new Request(origin+'/api/profile',{headers}))).status,401);
    await db.query('insert into account_email_verifications(user_id,verified_at) values ($1,now())',[oldId]);
    const me=await profile(new Request(origin+'/api/profile',{headers}));
    assert.equal(me.status,200);
    const view=await me.json();
    assert.equal(view.id,oldId);
    assert.equal('legalReceipt' in view,false);
    assert.equal((await profile(new Request(origin+'/api/profile?userId='+rows[0].id,{headers}))).status,403);
    Object.assign(process.env,{LENTARO_BILLING_MODE:'LIVE',ROBOKASSA_MERCHANT_LOGIN:'testshop',
      ROBOKASSA_HASH_ALGORITHM:'sha256',ROBOKASSA_LIVE_PASSWORD1:randomUUID(),ROBOKASSA_LIVE_PASSWORD2:randomUUID()});
    const {readCheckoutConfig}=await import('../lib/server/billing/checkout.ts');
    assert.equal(readCheckoutConfig()?.mode,'LIVE');
    assert.equal((await getOwnerBySessionToken(session))?.id,oldId);
    const request=post({});
    request.headers.set('cookie',headers.cookie);
    assert.equal((await invoice(request)).status,503);
  } finally {
    await db.query('delete from users where id=$1',[oldId]);
  }
  assert.equal((await GET()).status,404);
  assert.equal((await register(post({email,password,legal}))).status,503);
});

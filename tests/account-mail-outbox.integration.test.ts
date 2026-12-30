import './helpers/require-disposable-fixture.ts';
import { testEvidence } from './helpers/legal-fixture.ts';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { accountActionTokens, accountMailOutbox, users } from '../db/schema.ts';
import { registerAccount } from '../lib/server/auth/account-actions.ts';
import { dispatchAccountMailBatch } from '../lib/server/auth/mail-outbox.ts';
import { sealAccountMail } from '../lib/server/auth/mail-envelope.ts';

test('outbox claims once, clears terminal payloads and does not replay uncertain sends', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const db = getDb(), key = randomBytes(32);
  const emails = Array.from({ length: 5 }, () => 'outbox-' + randomUUID() + '@example.test');
  const config = { origin: 'https://lentaro.example.test', key, keyVersion: '1' };
  const present = async (email: string) => {
    const [row] = await db.select({ id: accountMailOutbox.id, status: accountMailOutbox.status,
      envelope: accountMailOutbox.envelope, attempts: accountMailOutbox.attempts })
      .from(accountMailOutbox).innerJoin(users, eq(users.id, accountMailOutbox.userId)).where(eq(users.email, email));
    return row;
  };
  const register = (email: string) => registerAccount(email, 'synthetic-mail-password', config, testEvidence());
  const opts = { now: () => new Date(), resolveKey: () => key };
  try {
    await register(emails[0]);
    let deliveries = 0;
    const sender = { async send() { deliveries++; return 'ACCEPTED' as const; } };
    const reports = await Promise.all([dispatchAccountMailBatch({ ...opts, limit: 1, transport: sender }),
      dispatchAccountMailBatch({ ...opts, limit: 1, transport: sender })]);
    assert.equal(deliveries, 1);
    assert.equal(reports.reduce((sum, item) => sum + item.sent, 0), 1);
    assert.deepEqual(await present(emails[0]), { id: (await present(emails[0])).id, status: 'SENT', envelope: null, attempts: 1 });

    await register(emails[1]);
    let unknownSends = 0;
    const unknown = { async send() { unknownSends++; throw new Error('test transport outcome unknown'); } };
    assert.equal((await dispatchAccountMailBatch({ ...opts, limit: 3, transport: unknown })).unknown, 1);
    assert.equal((await dispatchAccountMailBatch({ ...opts, limit: 3, transport: unknown })).unknown, 0);
    assert.equal(unknownSends, 1);
    assert.equal((await present(emails[1])).envelope, null);

    await register(emails[2]);
    const crash = await present(emails[2]);
    await db.update(accountMailOutbox).set({ status: 'SENDING', leaseUntil: new Date(Date.now() - 1000), attempts: 1 })
      .where(eq(accountMailOutbox.id, crash.id));
    assert.equal((await dispatchAccountMailBatch({ ...opts, limit: 3, transport: sender })).unknown, 1);
    assert.equal((await present(emails[2])).status, 'UNKNOWN');
    assert.equal(deliveries, 1);

    await register(emails[3]);
    await register(emails[4]);
    const controller = new AbortController();
    const aborted = await dispatchAccountMailBatch({ ...opts, limit: 10, signal: controller.signal, transport: {
      async send() { controller.abort(); return 'ACCEPTED'; },
    } });
    assert.equal(aborted.sent, 1);
    assert.equal((await present(emails[4])).status, 'PENDING');
    const remaining = await present(emails[4]);
    assert.ok(remaining.envelope);
    await db.update(accountMailOutbox).set({ envelope: { ...remaining.envelope, tag: Buffer.alloc(16, 1).toString('base64') } })
      .where(eq(accountMailOutbox.id, remaining.id));
    assert.equal((await dispatchAccountMailBatch({ ...opts, limit: 3, transport: sender })).failed, 1);
    assert.equal((await present(emails[4])).envelope, null);
    assert.equal(deliveries, 1);
  } finally {
    await db.delete(users).where(inArray(users.email, emails));
    await closeDb();
  }
});

test('a reserved accept synthetic recipient never reaches worker transport even if its envelope is otherwise valid and pilot OFF', async () => {
  const url=new URL(process.env.DATABASE_URL??'');
  assert.ok(['127.0.0.1','localhost'].includes(url.hostname)&&url.pathname==='/planly_test');
  const db=getDb(), key=randomBytes(32), id=randomUUID(), tokenId=randomUUID(), mailId=randomUUID();
  const email='lentaro-qa-'+randomBytes(16).toString('hex')+'@example.test', token=randomBytes(32).toString('base64url');
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const expiresAt=new Date(Date.now()+60_000), createdAt=new Date('2000-01-01T00:00:00Z');
  try {
    await db.insert(users).values({id,email,displayName:'Synthetic fixture',role:'USER',accessState:'ACTIVE',authInitialized:true});
    await db.insert(accountActionTokens).values({id:tokenId,userId:id,purpose:'VERIFY_EMAIL',tokenHash:hash(token),expiresAt,createdAt});
    const envelope=sealAccountMail({id:mailId,to:email,subject:'Synthetic',text:'Synthetic\nhttps://accept.lentaro.ru/verify-email#token='+token},
      {userId:id,tokenId,purpose:'VERIFY_EMAIL',recipientHash:hash(email),expiresAt:expiresAt.toISOString()},key);
    await db.insert(accountMailOutbox).values({id:mailId,userId:id,tokenId,purpose:'VERIFY_EMAIL',recipientHash:hash(email),
      expiresAt,envelope,keyVersion:'1',createdAt,updatedAt:createdAt});
    let externalCalls=0, keysOpened=0;
    const r=await dispatchAccountMailBatch({limit:1,now:()=>new Date(),resolveKey:()=>{keysOpened++;return key;},transport:{
      async send(){externalCalls++;return 'ACCEPTED';},
    }});
    assert.equal(externalCalls,0);assert.equal(keysOpened,0);assert.deepEqual(r,{sent:0,failed:0,unknown:0});
    const [row]=await db.select({status:accountMailOutbox.status,envelope:accountMailOutbox.envelope,attempts:accountMailOutbox.attempts})
      .from(accountMailOutbox).where(eq(accountMailOutbox.id,mailId));
    assert.deepEqual(row,{status:'INVALIDATED',envelope:null,attempts:1});
  } finally { await db.delete(users).where(eq(users.id,id));await closeDb(); }
});

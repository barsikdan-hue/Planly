import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq,inArray,sql } from 'drizzle-orm';
import { getDb,closeDb } from '../db/index.ts';
import { users,sessions,socialAccounts,posts,postTargets,publications,billingInvoices,billingPayments,billingPeriods,billingEntitlements } from '../db/schema.ts';
import { ensureOwner } from '../lib/server/auth/owner.ts';
import { createOwnerSession,sessionTokenHash,SESSION_COOKIE_NAME } from '../lib/server/auth/session.ts';
import { GET as getPublications } from '../app/api/admin/operations/publications/route.ts';
import { GET as getBilling } from '../app/api/admin/operations/billing/route.ts';
import { GET as getStatus } from '../app/api/admin/operations/status/route.ts';

test('native isolated DB: real publication metadata, exact cursor, attention, selected TEST/LIVE and Redis probe',async()=>{
  const db=getDb(),marker=randomUUID(),agent=randomUUID(),foreign=randomUUID(),account=randomUUID(),otherAccount=randomUUID();
  const postA=randomUUID(),postB=randomUUID(),postC=randomUUID(),targetA=randomUUID(),targetB=randomUUID(),targetC=randomUUID();
  const failed=randomUUID(),published=randomUUID(),mismatch=randomUUID(),pending=randomUUID();
  const tokens:string[]=[];
  const now=new Date(),earlier=new Date(now.getTime()-3600000),later=new Date(now.getTime()+86400000);
  const oldMode=process.env.LENTARO_PUBLICATION_MODE;
  process.env.LENTARO_PUBLICATION_MODE='blocked';
  try {
    const owner=await ensureOwner(),token=await createOwnerSession(owner.id);tokens.push(token);
    const req=(path:string,t=token)=>new Request('https://accept.test/api/admin/operations/'+path,{headers:{cookie:SESSION_COOKIE_NAME+'='+t}});
    await db.insert(users).values([
      {id:agent,email:agent+'@example.test',displayName:'PRIVATE '+marker,role:'USER',authInitialized:true,accessState:'ACTIVE'},
      {id:foreign,email:foreign+'@example.test',displayName:'OTHER '+marker,role:'USER',authInitialized:true,accessState:'ACTIVE'},
    ]);
    const foreignToken=await createOwnerSession(foreign);tokens.push(foreignToken);
    assert.equal((await getPublications(req('publications',foreignToken))).status,403);
    await db.insert(socialAccounts).values([
      {id:account,userId:agent,provider:'TELEGRAM',displayName:'PRIVATE '+marker,providerAccountId:'PRIVATE '+marker,enabled:true,connectionStatus:'CONNECTED'},
      {id:otherAccount,userId:foreign,provider:'MAX',displayName:'PRIVATE '+marker,providerAccountId:'PRIVATE '+marker,enabled:false,connectionStatus:'CONNECTED'},
    ]);
    await db.insert(posts).values([
      {id:postA,userId:agent,baseText:'PRIVATE '+marker,status:'READY'},
      {id:postB,userId:agent,baseText:'PRIVATE '+marker,status:'READY'},
      {id:postC,userId:foreign,baseText:'PRIVATE '+marker,status:'READY'},
    ]);
    await db.insert(postTargets).values([
      {id:targetA,postId:postA,socialAccountId:account,scheduledAt:earlier},
      {id:targetB,postId:postB,socialAccountId:account,scheduledAt:earlier},
      {id:targetC,postId:postC,socialAccountId:otherAccount,scheduledAt:earlier},
    ]);
    await db.insert(publications).values([
      {id:failed,userId:agent,postId:postA,postTargetId:targetA,provider:'TELEGRAM',status:'FAILED',scheduledAt:earlier,
       lastAttemptAt:now,attemptCount:1,normalizedErrorType:'TEMPORARY',providerErrorCode:'TELEGRAM_429',providerErrorMessage:'PRIVATE '+marker,idempotencyKey:randomUUID()},
      {id:published,userId:agent,postId:postB,postTargetId:targetB,provider:'TELEGRAM',status:'PUBLISHED',scheduledAt:earlier,
       publishedAt:earlier,providerRemoteId:'PRIVATE '+marker,providerUrl:'https://example.test/'+marker,idempotencyKey:randomUUID()},
      {id:mismatch,userId:agent,postId:postC,postTargetId:targetC,provider:'TELEGRAM',status:'FAILED',scheduledAt:earlier,
       normalizedErrorType:'PERMANENT',idempotencyKey:randomUUID()},
      {id:pending,userId:foreign,postId:postC,postTargetId:targetC,provider:'MAX',status:'SCHEDULED',scheduledAt:earlier,idempotencyKey:randomUUID()},
    ]);
    // Exact microseconds are deliberately beyond JS Date precision; fixture-only.
    await db.update(publications).set({updatedAt:sql`'2090-01-01T00:00:00.123456Z'::timestamptz`}).where(eq(publications.id,failed));
    await db.update(publications).set({updatedAt:sql`'2090-01-01T00:00:00.123455Z'::timestamptz`}).where(eq(publications.id,mismatch));
    let r=await getPublications(req('publications?filter=attention&limit=1'));assert.equal(r.status,200);
    let list=await r.json();assert.equal(list.items[0].id,failed);assert.equal(list.items[0].issue,'FAILED');
    assert.equal(list.items[0].retryEligible,false);assert.equal(list.items[0].retryReason,'DISPATCH_BLOCKED');assert.ok(list.nextCursor);
    assert.ok(!JSON.stringify(list).includes(marker));
    r=await getPublications(req('publications?filter=attention&limit=1&cursor='+list.nextCursor));assert.equal(r.status,200);
    list=await r.json();assert.equal(list.items[0].id,mismatch);assert.equal(list.items[0].issue,'SCOPE_MISMATCH');
    assert.equal(list.items[0].scopeConsistent,false);
    r=await getPublications(req('publications?filter=queue&limit=100'));assert.equal(r.status,200);
    list=await r.json();assert.equal(list.items.find((x:{id:string})=>x.id===pending)?.issue,'DUE_WHILE_BLOCKED');

    const beforeResponse=await getBilling(req('billing?mode=LIVE'));assert.equal(beforeResponse.status,200);
    const before=await beforeResponse.json();
    const [invoice]=await db.insert(billingInvoices).values({userId:agent,operationId:randomUUID(),requestHash:'fixture',
      mode:'LIVE',amountKopeks:100000,currency:'RUB',tariffVersion:1,status:'CONFIRMED',merchantLogin:'PRIVATE '+marker}).returning();
    const [testInvoice]=await db.insert(billingInvoices).values({userId:agent,operationId:randomUUID(),requestHash:'fixture',
      mode:'TEST',amountKopeks:100000,currency:'RUB',tariffVersion:1,status:'PENDING'}).returning();
    const [payment]=await db.insert(billingPayments).values({invoiceId:invoice.id,userId:agent,mode:'LIVE',confirmedAt:now}).returning();
    await db.insert(billingPeriods).values({paymentId:payment.id,userId:agent,mode:'LIVE',startsAt:earlier,endsAt:later});
    await db.insert(billingEntitlements).values({userId:agent,mode:'LIVE',paidThrough:later});
    r=await getBilling(req('billing?mode=LIVE&limit=100'));assert.equal(r.status,200);
    const live=await r.json(),record=live.items.find((x:{id:string})=>x.id===invoice.id);
    assert.equal(record.receiptStatus,'LOCAL_CONFIRMED');assert.equal(record.subscriptionStatus,'ACTIVE_LOCAL_PERIOD');
    assert.equal(record.mode,'LIVE');assert.equal(record.amountKopeks,100000);assert.equal(live.providerReconciled,false);
    assert.equal(live.summary.recordedActivePaidUsers,before.summary.recordedActivePaidUsers+1);
    if(live.summary.monthStartMoscow===before.summary.monthStartMoscow){
      assert.equal(live.summary.confirmedReceiptCount,before.summary.confirmedReceiptCount+1);
      assert.equal(BigInt(live.summary.grossConfirmedKopeks),BigInt(before.summary.grossConfirmedKopeks)+BigInt(100000));
    }
    assert.ok(!JSON.stringify(live).includes(marker));assert.ok(!live.items.some((x:{id:string})=>x.id===testInvoice.id));
    const [futureInvoice]=await db.insert(billingInvoices).values({userId:agent,operationId:randomUUID(),requestHash:'fixture',mode:'LIVE',amountKopeks:100000,currency:'RUB',tariffVersion:1,status:'CONFIRMED'}).returning();
    const [futurePayment]=await db.insert(billingPayments).values({invoiceId:futureInvoice.id,userId:agent,mode:'LIVE',confirmedAt:now}).returning();
    const futureEnd=new Date(later.getTime()+86400000);
    await db.insert(billingPeriods).values({paymentId:futurePayment.id,userId:agent,mode:'LIVE',startsAt:later,endsAt:futureEnd});
    await db.update(billingEntitlements).set({paidThrough:futureEnd}).where(eq(billingEntitlements.userId,agent));
    r=await getBilling(req('billing?mode=LIVE&limit=100'));assert.equal(r.status,200);
    assert.equal((await r.json()).items.find((x:{id:string})=>x.id===futureInvoice.id)?.subscriptionStatus,'FUTURE_LOCAL_PERIOD');
    r=await getBilling(req('billing?mode=TEST&limit=100'));assert.equal(r.status,200);
    const testLedger=await r.json(),testRecord=testLedger.items.find((x:{id:string})=>x.id===testInvoice.id);
    assert.equal(testRecord.receiptStatus,'PENDING');assert.equal(testRecord.confirmedAt,null);
    assert.ok(!testLedger.items.some((x:{id:string})=>x.id===invoice.id));

    r=await getStatus(req('status'));assert.equal(r.status,200);
    const system=await r.json();
    assert.equal(system.database,'REACHABLE');assert.equal(system.dispatch,'BLOCKED');assert.equal(system.worker,'UNKNOWN');
    assert.equal(system.workerAdmission,'BLOCKED_CONFIG');assert.equal(system.redis,'REACHABLE');
    assert.ok(system.redisLatencyMs>=0);assert.equal(system.provider,'NOT_CHECKED');assert.equal(system.host,null);
    assert.ok(system.connections.some((x:{provider:string;connectedEnabled:number})=>x.provider==='telegram'&&x.connectedEnabled>=1));
    assert.ok(system.connections.some((x:{provider:string;connectedDisabled:number})=>x.provider==='max'&&x.connectedDisabled>=1));
    assert.ok(new Date(system.lastRecordedPublicationAt.telegram)>=earlier);
    assert.ok(!JSON.stringify(system).includes(marker));
  } finally {
    try {
      if(tokens.length)await db.delete(sessions).where(inArray(sessions.tokenHash,tokens.map(sessionTokenHash)));
      await db.delete(billingPeriods).where(eq(billingPeriods.userId,agent));
      await db.delete(billingPayments).where(eq(billingPayments.userId,agent));
      await db.delete(billingEntitlements).where(eq(billingEntitlements.userId,agent));
      await db.delete(billingInvoices).where(eq(billingInvoices.userId,agent));
      await db.delete(publications).where(inArray(publications.id,[failed,published,mismatch,pending]));
      await db.delete(posts).where(inArray(posts.id,[postA,postB,postC]));
      await db.delete(socialAccounts).where(inArray(socialAccounts.id,[account,otherAccount]));
      await db.delete(users).where(inArray(users.id,[agent,foreign]));
    } finally {if(oldMode===undefined)delete process.env.LENTARO_PUBLICATION_MODE;else process.env.LENTARO_PUBLICATION_MODE=oldMode;await closeDb();}
  }
});

import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { inArray,eq,sql } from 'drizzle-orm';
import { getDb,closeDb } from '../db/index.ts';
import { users,sessions,billingInvoices,billingPayments,billingPeriods } from '../db/schema.ts';
import { ensureOwner } from '../lib/server/auth/owner.ts';
import { createOwnerSession,sessionTokenHash,SESSION_COOKIE_NAME } from '../lib/server/auth/session.ts';
import { GET } from '../app/api/admin/operations/billing/route.ts';
import type { AdminOperationsBillingAnalytics } from '../lib/contracts/admin-operations.ts';

test('native planned fixture: local invoice conversion and first-period renewal actual rows, mode separation and incomplete records',async()=>{
  const db=getDb(),labels=['converted','pending','invalid','prior','renewed','lapsed','missing','overlap','tied','nextOverlap','uninitialized','testOnly','future'] as const;
  const ids=Object.fromEntries(labels.map(label=>[label,randomUUID()])) as Record<typeof labels[number],string>;
  const all=Object.values(ids),day=86_400_000;
  let token:string|undefined;
  const at=(d:Date,ms:number)=>new Date(d.getTime()+ms);
  type Mode='TEST'|'LIVE';
  try {
    const owner=await ensureOwner();token=await createOwnerSession(owner.id);
    async function read(mode:Mode) {
      const r=await GET(new Request('https://accept.test/api/admin/operations/billing?mode='+mode+'&limit=1',
        {headers:{cookie:SESSION_COOKIE_NAME+'='+token}}));
      assert.equal(r.status,200);const body=await r.json();assert.equal(body.mode,mode);assert.equal(body.providerReconciled,false);
      return {month:body.summary.monthStartMoscow as string,analytics:body.summary.analytics as AdminOperationsBillingAnalytics};
    }
    const beforeLive=await read('LIVE'),beforeTest=await read('TEST');
    const {rows}=await db.execute(sql`WITH moment AS (SELECT clock_timestamp() AS ts) SELECT ts,
      (date_trunc('month',ts AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow') AS month_start FROM moment`);
    const now=rows[0].ts as Date,month=rows[0].month_start as Date;
    assert.ok(now instanceof Date&&month instanceof Date&&+month<=+now);
    await db.insert(users).values(labels.map(label=>({id:ids[label],email:ids[label]+'@example.test',displayName:'Synthetic '+label,
      role:'USER' as const,authInitialized:label!=='uninitialized',accessState:'ACTIVE' as const})));
    const prior=at(month,-day),firstStart=at(month,-90*day),firstEnd=at(firstStart,30*day),secondEnd=at(firstEnd,30*day);
    async function invoice(label:typeof labels[number],mode:Mode,createdAt:Date,paymentAt?:Date,period?:{startsAt:Date;endsAt:Date}) {
      const userId=ids[label];
      const [i]=await db.insert(billingInvoices).values({userId,mode,operationId:randomUUID(),requestHash:'fixture',
        amountKopeks:100000,currency:'RUB',tariffVersion:1,status:paymentAt?'CONFIRMED':'PENDING',createdAt}).returning({id:billingInvoices.id});
      if(paymentAt){
        const [p]=await db.insert(billingPayments).values({invoiceId:i.id,userId,mode,confirmedAt:paymentAt}).returning({id:billingPayments.id});
        if(period)await db.insert(billingPeriods).values({paymentId:p.id,userId,mode,...period});
      }
    }
    // Same user creates two invoices, one confirmed: count one cohort user.
    await invoice('converted','LIVE',month);
    await invoice('converted','LIVE',month,now,{startsAt:now,endsAt:at(now,day)});
    await invoice('pending','LIVE',month);
    // Impossible chronology is local invoice cohort but not proven confirmed.
    await invoice('invalid','LIVE',month,at(month,-1000),{startsAt:at(month,-1000),endsAt:at(month,day)});
    // A prior-month invoice paid now contributes recorded revenue but must not
    // enter this month's created-invoice conversion denominator.
    await invoice('prior','LIVE',prior,now,{startsAt:now,endsAt:at(now,day)});
    const first=async(label:typeof labels[number])=>invoice(label,'LIVE',at(firstStart,-day),firstStart,{startsAt:firstStart,endsAt:firstEnd});
    await first('renewed');await invoice('renewed','LIVE',at(firstEnd,-2*day),at(firstEnd,-day),{startsAt:firstEnd,endsAt:secondEnd});
    await first('lapsed');await invoice('lapsed','LIVE',firstEnd,at(firstEnd,day),{startsAt:at(firstEnd,day),endsAt:at(secondEnd,day)});
    await invoice('missing','LIVE',at(firstStart,-day),firstStart);
    await first('overlap');await invoice('overlap','LIVE',firstStart,at(firstStart,day),{startsAt:at(firstStart,day),endsAt:firstEnd});
    // Two earliest local receipts at exactly the same timestamp are ambiguous
    // evidence of which first period belonged to the earliest purchase.
    await first('tied');await invoice('tied','LIVE',at(firstStart,-day),firstStart,{startsAt:firstEnd,endsAt:secondEnd});
    // A clean first term, but contradictory overlapping renewal terms do not
    // establish a coherent contiguous-renewal receipt pattern.
    await first('nextOverlap');
    await invoice('nextOverlap','LIVE',at(firstEnd,-2*day),at(firstEnd,-day),{startsAt:firstEnd,endsAt:secondEnd});
    await invoice('nextOverlap','LIVE',at(firstEnd,-2*day),at(firstEnd,-1000),{startsAt:firstEnd,endsAt:secondEnd});
    await invoice('uninitialized','LIVE',month,now,{startsAt:now,endsAt:at(now,day)});
    await invoice('testOnly','TEST',month,now,{startsAt:now,endsAt:at(now,day)});
    await invoice('future','LIVE',at(now,day));

    const afterLive=await read('LIVE'),afterTest=await read('TEST');
    const delta=(key:'maturedUsers'|'renewedWithoutGapUsers'|'notMaturedUsers'|'unassessableUsers')=>
      afterLive.analytics.firstPaidPeriodRenewal[key]-beforeLive.analytics.firstPaidPeriodRenewal[key];
    assert.equal(delta('maturedUsers'),3);
    assert.equal(delta('renewedWithoutGapUsers'),1);
    assert.equal(delta('notMaturedUsers'),2);
    assert.equal(delta('unassessableUsers'),4);
    if(beforeLive.month===afterLive.month) {
      assert.equal(afterLive.analytics.invoiceConversion.invoiceUsers-beforeLive.analytics.invoiceConversion.invoiceUsers,3);
      assert.equal(afterLive.analytics.invoiceConversion.confirmedUsers-beforeLive.analytics.invoiceConversion.confirmedUsers,1);
    }
    if(beforeTest.month===afterTest.month) {
      assert.equal(afterTest.analytics.invoiceConversion.invoiceUsers-beforeTest.analytics.invoiceConversion.invoiceUsers,1);
      assert.equal(afterTest.analytics.invoiceConversion.confirmedUsers-beforeTest.analytics.invoiceConversion.confirmedUsers,1);
    }
    assert.equal(afterTest.analytics.firstPaidPeriodRenewal.notMaturedUsers-beforeTest.analytics.firstPaidPeriodRenewal.notMaturedUsers,1);
    assert.equal(afterTest.analytics.firstPaidPeriodRenewal.maturedUsers,beforeTest.analytics.firstPaidPeriodRenewal.maturedUsers);
    for(const result of [afterLive,afterTest]) {
      const a=result.analytics,invoiceRate=a.invoiceConversion,renewal=a.firstPaidPeriodRenewal;
      assert.equal(invoiceRate.percent,invoiceRate.invoiceUsers?Math.round(invoiceRate.confirmedUsers/invoiceRate.invoiceUsers*1000)/10:null);
      assert.equal(renewal.percent,renewal.maturedUsers?Math.round(renewal.renewedWithoutGapUsers/renewal.maturedUsers*1000)/10:null);
      assert.equal(a.scope,'LOCAL_LEDGER_SELECTED_MODE_CURRENT_AGENTS');
    }
  } finally {
    try {
      if(token)await db.delete(sessions).where(eq(sessions.tokenHash,sessionTokenHash(token)));
      await db.delete(billingPeriods).where(inArray(billingPeriods.userId,all));
      await db.delete(billingPayments).where(inArray(billingPayments.userId,all));
      await db.delete(billingInvoices).where(inArray(billingInvoices.userId,all));
      await db.delete(users).where(inArray(users.id,all));
    } finally {await closeDb();}
  }
});

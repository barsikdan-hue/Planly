import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { getDb, closeDb } from '../db/index.ts';
import { accountEmailVerifications, adminAuditEvents, billingEntitlements, billingInvoices, billingPayments, testPromoCodes, testSubscriptionSettings, testTrialGrants, users } from '../db/schema.ts';
import { createOwnerSession } from '../lib/server/auth/session.ts';
import { adminAuditUserRef } from '../lib/server/auth/admin-audit.ts';
import { BillingWriteDenied, readBillingAccess, requireBillingWrite } from '../lib/server/billing/access.ts';
import { GET as getSettings, PATCH as patchSettings } from '../app/api/admin/subscription-settings/route.ts';
import { GET as listCodes, POST as addCode } from '../app/api/admin/promo-codes/route.ts';
import { PATCH as patchCode } from '../app/api/admin/promo-codes/[id]/route.ts';
import { GET as listTrials, POST as addTrial } from '../app/api/admin/trials/route.ts';
import { GET as listUsers } from '../app/api/admin/users/route.ts';
import { POST as getQuote } from '../app/api/billing/promo-quote/route.ts';
const db=getDb(); after(closeDb);

test('native TEST admin settings/promo persist, normalized duplicate denied, single trial gives no paid entitlement, audit and isolation',async()=>{
 const actor=randomUUID(), alternate=randomUUID(), target=randomUUID(), unverified=randomUUID(), ids=[actor,alternate,target,unverified]; const origin='https://accept.lentaro.ru';
 const names=['OWNER_EMAIL','LENTARO_ACCOUNT_ENROLLMENT_ENABLED','LENTARO_BILLING_ENFORCEMENT_ENABLED','LENTARO_BILLING_MODE','PLANLY_PUBLIC_ORIGIN'];
 const before=Object.fromEntries(names.map(x=>[x,process.env[x]])); const fetchBefore=globalThis.fetch; let network=0;
 globalThis.fetch=async()=>{network++;throw new Error('Unexpected non-fixture network');};
 Object.assign(process.env,{OWNER_EMAIL:actor+'@example.invalid',LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true',LENTARO_BILLING_ENFORCEMENT_ENABLED:'true',LENTARO_BILLING_MODE:'TEST',PLANLY_PUBLIC_ORIGIN:origin});
 const promo='P-'+randomUUID().replaceAll('-','').slice(0,20).toUpperCase(); const expiredPromo='E-'+randomUUID().replaceAll('-','').slice(0,20).toUpperCase(); let promoId:string|null=null; const [previous]=await db.select().from(testSubscriptionSettings).where(eq(testSubscriptionSettings.id,1));
 function req(path:string,token:string,method='GET',body?:unknown,override:Record<string,string>={}) {return new Request(origin+path,{method,headers:{...(token?{cookie:'planly_session='+token}:{}),origin,'sec-fetch-site':'same-origin','content-type':'application/json','x-planly-admin-subscription':'1',...override},...(body===undefined?{}:{body:JSON.stringify(body)})});}
 async function body(response:Response,status:number) { assert.equal(response.status,status);assert.match(response.headers.get('cache-control')??'',/no-store/);return response.json(); }
 try {
  await db.insert(users).values(ids.map(id=>({id,email:id+'@example.invalid',displayName:'Synthetic fixture',role:id===actor||id===alternate?'ADMIN' as const:'USER' as const,authInitialized:true,accessState:'ACTIVE' as const})));
  await db.insert(accountEmailVerifications).values({userId:target,verifiedAt:new Date()}); const token=await createOwnerSession(actor), alternateToken=await createOwnerSession(alternate), userToken=await createOwnerSession(target);
  const settingsPath='/api/admin/subscription-settings', codesPath='/api/admin/promo-codes', trialsPath='/api/admin/trials';
  const defaults=await body(await getSettings(req(settingsPath,token)),200); assert.equal(defaults.mode,'TEST');
  if(!previous)assert.deepEqual(defaults.settings,{trialDays:7,discountPercent:10,usesPerUser:1,validDays:30,updatedAt:null});
  const input={trialDays:6,discountPercent:12,usesPerUser:2,validDays:45};
  await body(await getSettings(req(settingsPath,'')),401); await body(await getSettings(req(settingsPath,userToken)),403);
  await body(await getSettings(req(settingsPath,alternateToken)),403);await body(await patchSettings(req(settingsPath,alternateToken,'PATCH',input)),403);
  await body(await listCodes(req(codesPath,alternateToken)),403);await body(await listTrials(req(trialsPath,alternateToken)),403);await body(await addCode(req(codesPath,alternateToken,'POST',{code:promo})),403);await body(await addTrial(req(trialsPath,alternateToken,'POST',{userId:target,expectedTrialDays:6})),403);
  await body(await patchSettings(req(settingsPath,token,'PATCH',input,{origin:'https://forged.example.invalid'})),403);
  await body(await patchSettings(req(settingsPath,token,'PATCH',{...input,discountPercent:100})),422);
  const saved=await body(await patchSettings(req(settingsPath,token,'PATCH',input)),200); assert.deepEqual(saved.settings,{...input,updatedAt:saved.settings.updatedAt}); assert.ok(saved.settings.updatedAt);
  assert.deepEqual(await body(await getSettings(req(settingsPath,token)),200),saved);
  const created=await body(await addCode(req(codesPath,token,'POST',{code:' '+promo.toLowerCase()+' '})),201);promoId=created.promo.id;
  assert.equal(created.promo.code,promo);
  const deniedCodes=await body(await listCodes(req(codesPath,alternateToken)),403);assert.ok(!JSON.stringify(deniedCodes).includes(promo));
  await body(await patchCode(req(codesPath+'/'+promoId,alternateToken,'PATCH',{active:false}),{params:Promise.resolve({id:promoId!})}),403);assert.equal(created.promo.discountPercent,12);assert.equal(created.promo.usesPerUser,2);assert.equal(created.promo.validDays,45);assert.equal(created.promo.simulatedAmountKopeks,88000);
  assert.equal(Date.parse(created.promo.expiresAt)-Date.parse(created.promo.createdAt),45*86400000);
  const quote=(code:string,session=userToken,headers:Record<string,string>={})=>getQuote(req('/api/billing/promo-quote',session,'POST',{code},{'x-planly-promo-quote':'1',...headers}));
  await body(await quote(promo,''),401);await body(await quote(promo,token),403);await body(await quote(promo,userToken,{origin:'https://forged.example.invalid'}),403);
  const firstQuote=await body(await quote(promo.toLowerCase()),200);
  assert.deepEqual(firstQuote,{quote:{originalAmountKopeks:100000,quotedAmountKopeks:88000,discountPercent:12,usesPerUser:2,validUntil:created.promo.expiresAt,paymentAvailable:false,redemptionAvailable:false,usageEnforced:false}});
  for(const secret of [promo,promoId,target])assert.ok(!JSON.stringify(firstQuote).includes(secret!));
  assert.deepEqual(await body(await quote(promo),200),firstQuote); // read-only; no redemption/reservation increments
  const absent=await body(await quote('NO-'+randomUUID().replaceAll('-','').slice(0,20)),422);
  const oldStart=new Date(Date.now()-2*86400000);await db.insert(testPromoCodes).values({code:expiredPromo,discountPercent:10,usesPerUser:1,validDays:1,createdAt:oldStart,expiresAt:new Date(+oldStart+86400000)});
  assert.deepEqual(await body(await quote(expiredPromo),422),absent);

  await body(await addCode(req(codesPath,token,'POST',{code:promo})),409);
  const change=(patch:unknown)=>patchCode(req(codesPath+'/'+promoId,token,'PATCH',patch),{params:Promise.resolve({id:promoId!})});
  const disabled=await body(await change({active:false,discountPercent:15,validDays:7}),200);assert.deepEqual(await body(await quote(promo),422),absent);assert.equal(disabled.promo.status,'DISABLED');assert.equal(disabled.promo.simulatedAmountKopeks,null);assert.equal(Date.parse(disabled.promo.expiresAt)-Date.parse(disabled.promo.createdAt),7*86400000);
  const enabled=await body(await change({active:true}),200);assert.equal(enabled.promo.simulatedAmountKopeks,85000);assert.equal(enabled.promo.status,'ACTIVE');assert.equal((await body(await quote(promo),200)).quote.quotedAmountKopeks,85000);
  const listed=await body(await listCodes(req(codesPath,token)),200);assert.deepEqual(listed.promos.find((p:{id:string})=>p.id===promoId),enabled.promo);
  await body(await addTrial(req(trialsPath,token,'POST',{userId:actor,expectedTrialDays:6})),403);await body(await addTrial(req(trialsPath,token,'POST',{userId:unverified,expectedTrialDays:6})),403); await body(await addTrial(req(trialsPath,userToken,'POST',{userId:target,expectedTrialDays:6})),403);
  // The owner reviewed seven days before the configured duration changed to six.
  // Missing/stale duration must fail before either the one-time grant or audit event.
  await body(await addTrial(req(trialsPath,token,'POST',{userId:target})),422);
  const staleGrant=await body(await addTrial(req(trialsPath,token,'POST',{userId:target,expectedTrialDays:7})),409);
  assert.equal(staleGrant.code,'TRIAL_SETTINGS_CHANGED');
  assert.equal((await db.select().from(testTrialGrants).where(eq(testTrialGrants.userId,target))).length,0);
  const beforeGrantAudit=await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.actorRef,adminAuditUserRef(actor)));
  assert.equal(beforeGrantAudit.filter(event=>event.action==='USER_GRANT_TRIAL').length,0);
  assert.equal((await readBillingAccess(db,target,new Date(),'TEST')).mode,'READ_ONLY');
  const results=await Promise.all([addTrial(req(trialsPath,token,'POST',{userId:target,expectedTrialDays:6})),addTrial(req(trialsPath,token,'POST',{userId:target,expectedTrialDays:6}))]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]); const granted=await body(results.find(r=>r.status===201)!,201);assert.equal(granted.trial.userId,target);assert.equal(granted.trial.active,true);
  const [row]=await db.select().from(testTrialGrants).where(eq(testTrialGrants.userId,target)); assert.equal(row.grantedDays,6);assert.equal(+row.endsAt-+row.startsAt,6*86400000);
  assert.deepEqual(await readBillingAccess(db,target,row.startsAt,'TEST'),{mode:'TRIAL',paidThrough:null,emailVerified:true,trialStartedAt:row.startsAt.toISOString(),trialThrough:row.endsAt.toISOString()});
  assert.equal((await readBillingAccess(db,target,new Date(+row.startsAt-1),'TEST')).mode,'READ_ONLY'); assert.equal((await readBillingAccess(db,target,row.endsAt,'TEST')).mode,'READ_ONLY');assert.equal((await readBillingAccess(db,target,row.startsAt,'LIVE')).mode,'READ_ONLY');
  await db.transaction(async tx=>{await tx.select().from(users).where(eq(users.id,target)).for('update');await requireBillingWrite(tx,target,[]); await requireBillingWrite(tx,target,[row.startsAt]); for(const due of [new Date(+row.startsAt-1),new Date(+row.startsAt+86400000),new Date(+row.endsAt-1),row.endsAt,new Date(+row.endsAt+1)])await assert.rejects(requireBillingWrite(tx,target,[due]),BillingWriteDenied);});
  assert.equal((await db.select().from(billingInvoices).where(eq(billingInvoices.userId,target))).length,0); assert.equal((await db.select().from(billingEntitlements).where(eq(billingEntitlements.userId,target))).length,0); assert.equal((await db.select().from(billingPayments).where(eq(billingPayments.userId,target))).length,0);
  const listedTrials=await body(await listTrials(req(trialsPath,token)),200); assert.deepEqual(listedTrials.trials.find((t:{userId:string})=>t.userId===target),granted.trial);
  const managed=(await body(await listUsers(req('/api/admin/users',token)),200)).users.find((u:{id:string})=>u.id===target); assert.equal(managed.billing.paidThrough,null);assert.equal(managed.billing.trialThrough,granted.trial.endsAt);assert.equal(managed.effectiveAccess.canPublish,true);
  await db.update(users).set({accessState:'BLOCKED'}).where(eq(users.id,target));assert.equal((await readBillingAccess(db,target,new Date(),'TEST')).mode,'READ_ONLY');assert.equal((await body(await listTrials(req(trialsPath,token)),200)).trials.find((t:{userId:string})=>t.userId===target).active,false);
  const audit=await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.actorRef,adminAuditUserRef(actor)));assert.deepEqual(audit.map(x=>x.action).sort(),['SUBSCRIPTION_SETTINGS_UPDATE','PROMO_CREATE','PROMO_UPDATE','PROMO_UPDATE','USER_GRANT_TRIAL'].sort());
  assert.equal(audit.find(x=>x.action==='USER_GRANT_TRIAL')?.targetUserRef,adminAuditUserRef(target));assert.equal((await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.actorRef,adminAuditUserRef(alternate)))).length,0);assert.ok(!JSON.stringify(audit).includes(promo));assert.equal(network,0);
  process.env.LENTARO_BILLING_MODE='LIVE';await body(await quote(promo),503);await body(await patchSettings(req(settingsPath,token,'PATCH',input)),503);assert.equal((await body(await getSettings(req(settingsPath,token)),200)).mode,'UNAVAILABLE');
 } finally {
  globalThis.fetch=fetchBefore;
  try { await db.delete(testTrialGrants).where(inArray(testTrialGrants.userId,ids));await db.delete(testPromoCodes).where(inArray(testPromoCodes.code,[promo,expiredPromo]));
    if(previous)await db.insert(testSubscriptionSettings).values(previous).onConflictDoUpdate({target:testSubscriptionSettings.id,set:previous});else await db.delete(testSubscriptionSettings).where(eq(testSubscriptionSettings.id,1));
    await db.delete(users).where(inArray(users.id,ids));
  } finally {for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;}
 }
});

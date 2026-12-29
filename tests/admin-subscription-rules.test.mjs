import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
const url=new URL('../lib/server/billing/subscription-rules.ts',import.meta.url);
async function rules(){assert.ok(existsSync(url),'subscription rules must exist');return import(url.href);}
const at=new Date('2027-01-01T10:00:00Z');
test('safe TEST-only settings defaults and strict bounded integer input',async()=>{
 const m=await rules(); assert.deepEqual(m.subscriptionDefaults,{trialDays:7,discountPercent:10,usesPerUser:1,validDays:30});
 assert.deepEqual(m.parseSubscriptionSettings({trialDays:30,discountPercent:90,usesPerUser:10,validDays:365}),{trialDays:30,discountPercent:90,usesPerUser:10,validDays:365});
 for(const body of [null,[],{...m.subscriptionDefaults,trialDays:0},{...m.subscriptionDefaults,discountPercent:100},{...m.subscriptionDefaults,usesPerUser:1.5},{...m.subscriptionDefaults,validDays:'30'},{...m.subscriptionDefaults,mode:'LIVE'}]) assert.throws(()=>m.parseSubscriptionSettings(body),/SUBSCRIPTION_INPUT_INVALID/);
});
test('configured TEST plus exact accept origin only, no stage/production/LEGACY',async()=>{
 const m=await rules();const base={LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true',LENTARO_BILLING_ENFORCEMENT_ENABLED:'true',LENTARO_BILLING_MODE:'TEST',PLANLY_PUBLIC_ORIGIN:'https://accept.lentaro.ru'};
 assert.equal(m.subscriptionMode(base),'TEST');
 for(const env of [{...base,LENTARO_BILLING_MODE:'LIVE'},{...base,PLANLY_PUBLIC_ORIGIN:'https://lentaro.ru'},{...base,PLANLY_PUBLIC_ORIGIN:'https://stage.lentaro.ru'},{...base,PLANLY_PUBLIC_ORIGIN:'https://accept.lentaro.ru.evil.test'},{...base,LENTARO_BILLING_ENFORCEMENT_ENABLED:'false'},{}])assert.equal(m.subscriptionMode(env),'UNAVAILABLE');
});
test('promo validation normalizes unique code, strict patch and accurate TEST only price',async()=>{
 const m=await rules();assert.deepEqual(m.parseNewPromo({code:' welcome-10 '},m.subscriptionDefaults),{code:'WELCOME-10',discountPercent:10,usesPerUser:1,validDays:30});
 for(const x of [{code:'A'},{code:'bad space'},{code:'ABCDE',active:true},{code:'ABCDE',discountPercent:100},{code:'ABCDE',usesPerUser:0}])assert.throws(()=>m.parseNewPromo(x,m.subscriptionDefaults),/SUBSCRIPTION_INPUT_INVALID/);
 assert.deepEqual(m.parsePromoPatch({active:false,discountPercent:7}),{active:false,discountPercent:7});
 for(const x of [{},{id:'x'},{active:'true'},{validDays:366},{code:'RENAMED'}])assert.throws(()=>m.parsePromoPatch(x),/SUBSCRIPTION_INPUT_INVALID/);
 const exp=m.addUtcDays(at,30); assert.equal(exp.toISOString(),'2027-01-31T10:00:00.000Z');
 assert.equal(m.promoStatus(true,exp,new Date(+exp-1)),'ACTIVE'); assert.equal(m.promoStatus(true,exp,exp),'EXPIRED');assert.equal(m.promoStatus(false,exp,at),'DISABLED');
 assert.equal(m.simulatedPromoAmount(100000,10,'ACTIVE','TEST'),90000);assert.equal(m.simulatedPromoAmount(100000,10,'EXPIRED','TEST'),null);assert.equal(m.simulatedPromoAmount(100000,10,'ACTIVE','UNAVAILABLE'),null);
});
test('trial is a separate exclusive interval and cannot bridge a coverage gap',async()=>{
 const m=await rules();assert.deepEqual(m.parseTrialGrant({userId:'synthetic-user'}),{userId:'synthetic-user'}); for(const input of [{},{userId:''},{userId:'a b'},{userId:'x',endsAt:'2030-01-01'},{userId:'x',mode:'LIVE'}])assert.throws(()=>m.parseTrialGrant(input),/SUBSCRIPTION_INPUT_INVALID/); const until=m.addUtcDays(at,7);assert.equal(until.toISOString(),'2027-01-08T10:00:00.000Z');
 assert.equal(m.trialActive(at,until,at),true);assert.equal(m.trialActive(at,until,new Date(+at-1)),false);assert.equal(m.trialActive(at,until,until),false);
 assert.equal(m.trialCovers(at,until,new Date(+at-1),new Date(+at+1)),false);assert.equal(m.trialCovers(at,until,at,new Date(+until-1)),true);assert.equal(m.trialCovers(at,until,at,until),false);
});
test('mutations require exact origin, JSON, CSRF header and reject forged selectors or query',async()=>{
 const m=await rules(); const origin='https://accept.lentaro.ru';const make=(headers={},url=origin+'/api/admin/promo-codes')=>new Request(url,{method:'POST',headers:{origin,'content-type':'application/json','x-planly-admin-subscription':'1','sec-fetch-site':'same-origin',...headers}});
 assert.equal(m.validSubscriptionMutationRequest(make(),origin),true);
 for(const request of [make({origin:'https://evil.test'}),make({'sec-fetch-site':'cross-site'}),make({'x-planly-admin-subscription':'0'}),make({'content-type':'text/plain'}),make({'x-user-id':'forged'}),make({},origin+'/api/admin/promo-codes?ownerId=forged')])assert.equal(m.validSubscriptionMutationRequest(request,origin),false);
});

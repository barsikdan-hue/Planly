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
 const m=await rules();assert.deepEqual(m.parseTrialGrant({userId:'synthetic-user',expectedTrialDays:7}),{userId:'synthetic-user',expectedTrialDays:7}); for(const input of [{},{userId:'x'},{userId:'',expectedTrialDays:7},{userId:'a b',expectedTrialDays:7},{userId:'x',expectedTrialDays:0},{userId:'x',expectedTrialDays:31},{userId:'x',expectedTrialDays:7.5},{userId:'x',expectedTrialDays:'7'},{userId:'x',expectedTrialDays:7,endsAt:'2030-01-01'},{userId:'x',expectedTrialDays:7,mode:'LIVE'}])assert.throws(()=>m.parseTrialGrant(input),/SUBSCRIPTION_INPUT_INVALID/); const until=m.addUtcDays(at,7);assert.equal(until.toISOString(),'2027-01-08T10:00:00.000Z');
 assert.equal(m.trialActive(at,until,at),true);assert.equal(m.trialActive(at,until,new Date(+at-1)),false);assert.equal(m.trialActive(at,until,until),false);
 assert.equal(m.trialCovers(at,until,new Date(+at-1),new Date(+at+1)),false);assert.equal(m.trialCovers(at,until,at,new Date(+until-1)),true);assert.equal(m.trialCovers(at,until,at,until),false);
});
test('mutations require exact origin, JSON, CSRF header and reject forged selectors or query',async()=>{
 const m=await rules(); const origin='https://accept.lentaro.ru';const make=(headers={},url=origin+'/api/admin/promo-codes')=>new Request(url,{method:'POST',headers:{origin,'content-type':'application/json','x-planly-admin-subscription':'1','sec-fetch-site':'same-origin',...headers}});
 assert.equal(m.validSubscriptionMutationRequest(make(),origin),true);
 for(const request of [make({origin:'https://evil.test'}),make({'sec-fetch-site':'cross-site'}),make({'x-planly-admin-subscription':'0'}),make({'content-type':'text/plain'}),make({'x-user-id':'forged'}),make({},origin+'/api/admin/promo-codes?ownerId=forged')])assert.equal(m.validSubscriptionMutationRequest(request,origin),false);
});

test('quote uses persisted discount and explicit unexpired eligibility without redeem or payment',async()=>{
 const m=await rules(); assert.equal(typeof m.parsePromoQuote,'function','quote input validator missing'); assert.equal(typeof m.quotePersistedPromo,'function','quote rule missing');
 assert.deepEqual(m.parsePromoQuote({code:' welcome-10 '}),{code:'WELCOME-10'});
 for(const body of [{},{code:'bad space'},{code:'AB'},{code:'GOOD',userId:'other'},{code:'GOOD',amountKopeks:1}])assert.throws(()=>m.parsePromoQuote(body),/SUBSCRIPTION_INPUT_INVALID/);
 const row={active:true,expiresAt:m.addUtcDays(at,30),discountPercent:10,usesPerUser:1};
 const quote=m.quotePersistedPromo(row,at,100000,'TEST');
 assert.deepEqual(quote,{originalAmountKopeks:100000,quotedAmountKopeks:90000,discountPercent:10,usesPerUser:1,validUntil:row.expiresAt.toISOString(),paymentAvailable:false,redemptionAvailable:false,usageEnforced:false});
 for(const [r,now,mode] of [[{...row,active:false},at,'TEST'],[row,row.expiresAt,'TEST'],[row,at,'UNAVAILABLE']])assert.equal(m.quotePersistedPromo(r,now,100000,mode),null);
 assert.equal(Object.hasOwn(quote,'code'),false);assert.equal(Object.hasOwn(quote,'id'),false);
});
test('quote boundary uses its own explicit CSRF marker, not admin mutation marker',async()=>{
 const m=await rules(); assert.equal(typeof m.validPromoQuoteRequest,'function','quote boundary missing');const origin='https://accept.lentaro.ru';
 const make=(headers={},method='POST',query='')=>new Request(origin+'/api/billing/promo-quote'+query,{method,headers:{origin,'content-type':'application/json','x-planly-promo-quote':'1','sec-fetch-site':'same-origin',...headers}});
 assert.equal(m.validPromoQuoteRequest(make(),origin),true);
 for(const r of [make({origin:'https://evil.test'}),make({'x-planly-promo-quote':'0','x-planly-admin-subscription':'1'}),make({'x-user-id':'forged'}),make({},'GET'),make({},'POST','?userId=other')])assert.equal(m.validPromoQuoteRequest(r,origin),false);
});

test('trial worker handoff requires all supplied times due by database clock and within exclusive trial',async()=>{
 const m=await rules(); assert.equal(typeof m.trialHandoffAllowed,'function','trial worker handoff guard missing');
 const start=new Date('2027-01-01T10:00:00Z'), now=new Date('2027-01-03T10:00:00Z'), end=new Date('2027-01-08T10:00:00Z');
 assert.equal(m.trialHandoffAllowed(start,end,now,[]),true,'draft/scheduling admission with no handoff due time');
 assert.equal(m.trialHandoffAllowed(start,end,now,[start,new Date(+now-1),now]),true);
 for(const due of [new Date(+start-1),new Date(+now+1),new Date(+end-1),end,new Date(+end+1),new Date(NaN)]) assert.equal(m.trialHandoffAllowed(start,end,now,[due]),false,`deny ${due}`);
 assert.equal(m.trialHandoffAllowed(start,end,end,[]),false,'exclusive expiry even without due time');
 assert.equal(m.trialHandoffAllowed(start,end,now,[start,end]),false,'one invalid target fails entire admission');
});

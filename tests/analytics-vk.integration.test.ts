import './helpers/require-disposable-fixture.ts';
import test,{beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {eq} from 'drizzle-orm';
import {getDb,closeDb} from '../db/index.ts';
import {posts,postTargets,publications,socialAccounts,publicationMetrics} from '../db/schema.ts';
import {analyticsFixture} from './helpers/analytics-fixture.ts';
import {listAnalytics} from '../lib/server/analytics/repository.ts';
import {refreshVkAnalytics} from '../lib/server/analytics/refresh.ts';
import {POST} from '../app/api/analytics/refresh/route.ts';
import {createOwnerSession,SESSION_COOKIE_NAME} from '../lib/server/auth/session.ts';
const now=new Date('2026-10-08T12:00:00Z');
const query={provider:'vk' as const,period:7 as const,page:0};
beforeEach(async()=>{
  await analyticsFixture();
  await getDb().insert(socialAccounts).values(['a','b'].map(userId=>({id:userId+'-VK',userId,provider:'VK' as const,displayName:'VK fixture',providerAccountId:'-123',enabled:true,connectionStatus:'CONNECTED' as const})));
});
after(closeDb);
async function publication(id:string,owner='a',remoteId='-123_42'){
  const db=getDb();await db.insert(posts).values({id,userId:owner,baseText:'Synthetic test',status:'READY'});
  await db.insert(postTargets).values({id:'target-'+id,postId:id,socialAccountId:owner+'-VK'});
  await db.insert(publications).values({id,userId:owner,postId:id,postTargetId:'target-'+id,provider:'VK',status:'PUBLISHED',publishedAt:new Date('2026-10-07T12:00:00Z'),providerRemoteId:remoteId,providerUrl:'https://vk.com/wall'+remoteId,idempotencyKey:'key-'+id});
}
test('VK owner cohort, exact receipt ownership, real zero and missing observation',async()=>{
  await publication('own');await publication('foreign','b');await publication('wrong','a','-456_43');
  const first=await listAnalytics('a',query,now);assert.equal(first.eligibleCount,2);assert.equal(first.total,null);
  let calls=0;
  const reader={async read(expected:{destinationId:string;remoteId:string}){calls++;assert.deepEqual(expected,{destinationId:'-123',remoteId:'-123_42'});return {coverage:'AVAILABLE' as const,value:0,error:null};}};
  const r=await refreshVkAnalytics('a',query,{now,reader});
  assert.equal(r.observed,1);assert.equal(r.skipped,1);assert.equal(calls,1);
  const own=await listAnalytics('a',query,now);assert.equal(own.total,0);assert.equal(own.observedCount,1);
  assert.equal((await listAnalytics('b',query,now)).total,null);
  const [stored]=await getDb().select().from(publicationMetrics);assert.equal(stored.source,'VK_WALL_POST');assert.equal(stored.destinationId,'-123');
});
test('VK late response after rebind cannot save; collection errors preserve observed zero',async()=>{
  await publication('own');
  const ok={async read(){return {coverage:'AVAILABLE' as const,value:0,error:null};}};
  await refreshVkAnalytics('a',query,{now,reader:ok});
  const later=new Date(now.getTime()+900000);
  await refreshVkAnalytics('a',query,{now:later,reader:{async read(){return {coverage:'NO_DATA' as const,value:null,error:'ACCESS_DENIED' as const};}}});
  let value=(await listAnalytics('a',query,later)).rows[0].metric;assert.equal(value.value,0);assert.equal(value.collectionError,'ACCESS_DENIED');
  await refreshVkAnalytics('a',query,{now:new Date(later.getTime()+900000),reader:{async read(){await getDb().update(socialAccounts).set({providerAccountId:'-999'}).where(eq(socialAccounts.id,'a-VK'));return {coverage:'AVAILABLE',value:999,error:null};}}});
  value=(await listAnalytics('a',query,later)).rows[0].metric;assert.equal(value.value,0);
});
test('disabled VK collector refuses even valid authorized refresh without any network request',async()=>{
  await publication('own');const cookie=SESSION_COOKIE_NAME+'='+await createOwnerSession('a');
  const old=process.env.LENTARO_VK_ANALYTICS_ENABLED;const original=globalThis.fetch;let calls=0;
  delete process.env.LENTARO_VK_ANALYTICS_ENABLED;globalThis.fetch=async()=>{calls++;throw Error('unexpected network')};
  try{
    const r=await POST(new Request('https://planly.test/api/analytics/refresh',{method:'POST',headers:{cookie,'content-type':'application/json','X-Planly-Analytics':'1','Sec-Fetch-Site':'same-origin'},body:JSON.stringify(query)}));
    assert.equal(r.status,503);assert.equal(calls,0);
    assert.equal((await listAnalytics('a',query,now)).collectionEnabled,false);
  }finally{globalThis.fetch=original;if(old===undefined)delete process.env.LENTARO_VK_ANALYTICS_ENABLED;else process.env.LENTARO_VK_ANALYTICS_ENABLED=old;}
});
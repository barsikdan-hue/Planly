import './helpers/require-disposable-fixture.ts';
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {eq} from 'drizzle-orm';
import {getDb,closeDb} from '../db/index.ts';
import {users,accountEmailVerifications,socialAccounts,socialBindings,posts,postTargets,publications,publicationMetrics} from '../db/schema.ts';
import {analyticsFixture} from './helpers/analytics-fixture.ts';
import {createOwnerSession,SESSION_COOKIE_NAME} from '../lib/server/auth/session.ts';
import {socialConnectionConfig} from '../lib/server/social-connections/config.ts';
import {GET} from '../app/api/analytics/route.ts';
import {POST} from '../app/api/analytics/refresh/route.ts';
after(closeDb);
// Future authorized disposable PostgreSQL/Redis CI only. No external provider
// call: the exact read paths below are faked, all other requests rejected.
test('native MAX agent observation binds current session/receipt, stores zero, reserves rate and discards after generation changes',async()=>{
 await analyticsFixture();const envNames=['OWNER_EMAIL','LENTARO_ACCOUNT_ENROLLMENT_ENABLED','LENTARO_BILLING_ENFORCEMENT_ENABLED','LENTARO_MAX_AGENT_ANALYTICS_ENABLED','MAX_BOT_TOKEN','MAX_MINI_APP_URL'];const prior=Object.fromEntries(envNames.map(name=>[name,process.env[name]]));const original=globalThis.fetch;
 const fakeToken='SYNTHETIC_MAX_ANALYTICS_TOKEN',origin='https://planly.test';
 Object.assign(process.env,{OWNER_EMAIL:'owner@example.test',LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true',LENTARO_BILLING_ENFORCEMENT_ENABLED:'true',LENTARO_MAX_AGENT_ANALYTICS_ENABLED:'true',MAX_BOT_TOKEN:fakeToken,MAX_MINI_APP_URL:'https://max.ru/test_bot'});
 const db=getDb();const created:string[]=[];
 try{
  for(const [index,revoke] of [false,true].entries()){
   const id='max-agent-native-'+randomUUID(),accountId=id+'-account',postId=id+'-post',targetId=id+'-target',publicationId=id+'-publication',destination=String(-123-index),remoteId='mid.fixture'+index;created.push(id);
   await db.insert(users).values({id,email:id+'@example.invalid',displayName:'Synthetic agent',role:'USER',authInitialized:true,accessState:'ACTIVE',sessionVersion:3});
   await db.insert(accountEmailVerifications).values({userId:id,verifiedAt:new Date()});
   await db.insert(socialAccounts).values({id:accountId,userId:id,provider:'MAX',displayName:'Synthetic MAX',providerAccountId:destination,enabled:true,connectionStatus:'CONNECTED',connectionGeneration:4,bindingRevision:9});
   await db.insert(socialBindings).values({accountId,userId:id,provider:'MAX',destinationId:destination,humanId:'12',botId:'23',configRevision:socialConnectionConfig('MAX').revision,sessionVersion:3,revision:9,checkedAt:new Date()});
   await db.insert(posts).values({id:postId,userId:id,baseText:'Synthetic owned post',status:'READY'});
   await db.insert(postTargets).values({id:targetId,postId,socialAccountId:accountId});
   await db.insert(publications).values({id:publicationId,userId:id,postId,postTargetId:targetId,provider:'MAX',status:'PUBLISHED',publishedAt:new Date(Date.now()-1000),providerRemoteId:remoteId,analyticsDestinationId:destination,socialBindingRevision:9,socialBindingDestinationId:destination,attemptCount:1,idempotencyKey:id+'-key'});
   const cookie=`${SESSION_COOKIE_NAME}=${await createOwnerSession(id)}`,paths:string[]=[];
   const chat='/chats/'+destination,message='/messages/'+remoteId;
   globalThis.fetch=async (input,init)=>{
    const url=new URL(String(input)),path=url.pathname+url.search;assert.equal(url.origin,'https://platform-api2.max.ru');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'error');assert.equal(new Headers(init?.headers).get('authorization'),fakeToken);paths.push(path);
    let payload:unknown;if(path==='/me')payload={is_bot:true,user_id:23};else if(path===chat)payload={chat_id:Number(destination),type:'channel',status:'active'};else if(path===chat+'/members/me')payload={user_id:23,is_bot:true,is_owner:true,is_admin:true};else if(path===chat+'/members?user_ids=12')payload={members:[{user_id:12,is_bot:false,is_owner:true,is_admin:true}]};else if(path===message){payload={recipient:{chat_id:Number(destination)},body:{mid:remoteId},stat:{views:0}};if(revoke)await db.update(socialAccounts).set({connectionGeneration:5}).where(eq(socialAccounts.id,accountId));}else throw Error('Forbidden synthetic transport');
    const response=Response.json(payload);Object.defineProperty(response,'url',{value:url.toString()});return response;
   };
   const get=()=>GET(new Request(origin+'/api/analytics?provider=max&period=7&page=0',{headers:{cookie}}));
   const post=()=>POST(new Request(origin+'/api/analytics/refresh',{method:'POST',headers:{cookie,'content-type':'application/json','sec-fetch-site':'same-origin','X-Planly-Analytics':'1','X-Lentaro-Analytics-Actor':id},body:JSON.stringify({provider:'max',period:7,page:0})}));
   assert.equal((await(await get()).json()).collectionStatus,'AGENT_CAN_REQUEST');assert.deepEqual(paths,[]);
   const response=await post();assert.equal(response.status,200);const summary=await response.json();assert.deepEqual(paths,['/me',chat,chat+'/members/me',chat+'/members?user_ids=12',chat,message]);assert.doesNotMatch(JSON.stringify(summary),/SYNTHETIC_MAX_ANALYTICS_TOKEN|mid\.fixture/);
   const stored=await db.select().from(publicationMetrics).where(eq(publicationMetrics.publicationId,publicationId));
   if(revoke){assert.equal(summary.observed,0);assert.equal(summary.agentError,'BINDING_CHANGED');assert.deepEqual(stored,[]);}
   else{assert.equal(summary.observed,1);assert.equal(stored.length,1);assert.equal(stored[0].value,0);assert.equal((await(await get()).json()).total,0);const nextPost=id+'-next-post',nextTarget=id+'-next-target',nextPublication=id+'-next-publication';await db.insert(posts).values({id:nextPost,userId:id,baseText:'Another due synthetic post',status:'READY'});await db.insert(postTargets).values({id:nextTarget,postId:nextPost,socialAccountId:accountId});await db.insert(publications).values({id:nextPublication,userId:id,postId:nextPost,postTargetId:nextTarget,provider:'MAX',status:'PUBLISHED',publishedAt:new Date(),providerRemoteId:'mid.nextfixture',analyticsDestinationId:destination,socialBindingRevision:9,socialBindingDestinationId:destination,attemptCount:1,idempotencyKey:id+'-next-key'});const second=await post();assert.equal(second.status,200);const limited=await second.json();assert.equal(limited.observed,0);assert.equal(limited.agentError,'RATE_LIMITED');assert.equal(paths.length,6);assert.deepEqual(await db.select().from(publicationMetrics).where(eq(publicationMetrics.publicationId,nextPublication)),[]);}
  }
 }finally{globalThis.fetch=original;for(const id of created)await db.delete(users).where(eq(users.id,id));for(const name of envNames){if(prior[name]===undefined)delete process.env[name];else process.env[name]=prior[name];}}
});

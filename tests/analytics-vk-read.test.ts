import test from 'node:test';
import assert from 'node:assert/strict';
import { createVkAnalyticsReader, parseVkWallIdentity, parseVkViews } from '../lib/server/analytics/vk.ts';
const expected={destinationId:'-123',remoteId:'-123_42'};
const item={id:42,owner_id:-123,from_id:-123,post_type:'post',views:{count:0}};
const wrap=(items:unknown[])=>({response:{items}});
const value=(n:number)=>({coverage:'AVAILABLE',value:n,error:null});
const none=(error:null|string)=>({coverage:'NO_DATA',value:null,error});
test('VK receipt identity is one exact negative community + positive post, both safe integers',()=>{
  assert.deepEqual(parseVkWallIdentity(expected.remoteId),expected);
  for(const x of ['123_42','-0123_42','-123_0','-123_42_hash','-123_42,-123_43','-9007199254740992_42','-123_9007199254740992'])assert.equal(parseVkWallIdentity(x),null,x);
});
test('VK 5.199 responses preserve measured zero and absence separately',()=>{
  assert.deepEqual(parseVkViews(wrap([item]),expected),value(0));
  assert.deepEqual(parseVkViews(wrap([{...item,views:{count:19}}]),expected),value(19));
  const {views,...without}=item;
  assert.deepEqual(parseVkViews(wrap([without]),expected),none(null));
  assert.deepEqual(parseVkViews(wrap([]),expected),none('NOT_FOUND_OR_INACCESSIBLE'));
});
test('VK mismatched, duplicate, malformed and deleted post never becomes a metric',()=>{
  for(const bad of [{...item,owner_id:-124},{...item,id:43},{...item,views:{count:-1}},{...item,views:{count:1.5}},{...item,views:{count:'0'}},{...item,is_deleted:true},{...item,post_type:'reply'}]){
    assert.deepEqual(parseVkViews(wrap([bad]),expected),none('INVALID_RESPONSE'));
  }
  assert.deepEqual(parseVkViews(wrap([item,item]),expected),none('INVALID_RESPONSE'));
  assert.deepEqual(parseVkViews(wrap([item]),{...expected,destinationId:'-555'}),none('INVALID_RESPONSE'));
});
test('VK fixed POST endpoint and API token only in body; no real calls in fixture',async()=>{
  let calls=0;
  const reader=createVkAnalyticsReader({token:'synthetic-vk-token',fetcher:async(url,init)=>{
    calls++;assert.equal(String(url),'https://api.vk.com/method/wall.getById');
    assert.equal(init?.method,'POST');assert.equal(init?.redirect,'error');
    const body=init?.body as URLSearchParams;
    assert.equal(body.get('posts'),'-123_42');assert.equal(body.get('v'),'5.199');
    assert.equal(body.get('access_token'),'synthetic-vk-token');assert.equal(body.get('extended'),'0');
    return Response.json(wrap([item]));
  }});
  assert.deepEqual(await reader.read(expected),value(0));assert.equal(calls,1);
  assert.deepEqual(await reader.read({destinationId:'-888',remoteId:expected.remoteId}),none('INVALID_RESPONSE'));assert.equal(calls,1);
});
test('VK provider and HTTP failures return only safe categories without retry or leaking descriptions',async()=>{
  for(const [code,category] of [[5,'ACCESS_DENIED'],[7,'ACCESS_DENIED'],[15,'ACCESS_DENIED'],[6,'RATE_LIMITED'],[29,'RATE_LIMITED'],[100,'INVALID_RESPONSE'],[10,'UNAVAILABLE']] as const){
    let calls=0;const reader=createVkAnalyticsReader({token:'synthetic',fetcher:async()=>{calls++;return Response.json({error:{error_code:code,error_msg:'private marker'}});}});
    assert.deepEqual(await reader.read(expected),none(category));assert.equal(calls,1);
  }
  for(const [status,category] of [[401,'ACCESS_DENIED'],[403,'ACCESS_DENIED'],[404,'NOT_FOUND_OR_INACCESSIBLE'],[429,'RATE_LIMITED'],[503,'UNAVAILABLE']] as const){
    const reader=createVkAnalyticsReader({token:'synthetic',fetcher:async()=>new Response('private marker',{status})});assert.deepEqual(await reader.read(expected),none(category));
  }
  let calls=0;const missing=createVkAnalyticsReader({token:'',fetcher:async()=>{calls++;return Response.json(wrap([item]));}});
  assert.deepEqual(await missing.read(expected),none('ACCESS_DENIED'));assert.equal(calls,0);
});
test('VK rejects malformed JSON and oversize response, aborts bounded read',async()=>{
  const bad=createVkAnalyticsReader({token:'synthetic',fetcher:async()=>new Response('{bad')});assert.deepEqual(await bad.read(expected),none('INVALID_RESPONSE'));
  const large=createVkAnalyticsReader({token:'synthetic',fetcher:async()=>new Response('a'.repeat(1_048_577))});assert.deepEqual(await large.read(expected),none('INVALID_RESPONSE'));
  const parent=new AbortController();parent.abort();const cancelled=createVkAnalyticsReader({token:'synthetic',fetcher:async()=>{throw new Error('not expected');}});assert.deepEqual(await cancelled.read(expected,parent.signal),none('UNAVAILABLE'));
});
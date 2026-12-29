import assert from 'node:assert/strict';
import test from 'node:test';
import { probeAdminRedis } from '../lib/server/admin-redis-probe.ts';

test('one authorized probe connects, pings and closes without queue mutation',async()=>{
  const calls:string[]=[];
  const result=await probeAdminRedis(()=>({
    async connect(){calls.push('connect');},
    async ping(){calls.push('ping');return 'PONG';},
    disconnect(reconnect){assert.equal(reconnect,false);calls.push('disconnect');},
  }));
  assert.deepEqual(calls,['connect','ping','disconnect']);
  assert.equal(result.redis,'REACHABLE');assert.ok(result.redisObservedAt);
  assert.equal(typeof result.redisLatencyMs,'number');
});
test('unknown config and rejected/invalid PING cannot be healthy or leak private errors',async()=>{
  assert.deepEqual(await probeAdminRedis(()=>{throw new Error('redis://secret');}),{redis:'UNKNOWN',redisObservedAt:null,redisLatencyMs:null});
  for(const ping of [async()=>{throw new Error('redis://secret')},async()=> 'NOT-PONG']){
    let closed=0;
    const r=await probeAdminRedis(()=>({async connect(){},ping,disconnect(){closed++;}}));
    assert.equal(r.redis,'UNAVAILABLE');assert.equal(r.redisLatencyMs,null);assert.equal(closed,1);
    assert.ok(!JSON.stringify(r).includes('secret'));
  }
});
test('bounded stuck connect disconnects once and late completion cannot dispatch PING',async()=>{
  let resolve!:()=>void,pings=0,closes=0;
  const r=await probeAdminRedis(()=>({
    connect:()=>new Promise<void>(r=>{resolve=r}),
    async ping(){pings++;return 'PONG'},disconnect(){closes++},
  }),15);
  assert.equal(r.redis,'UNAVAILABLE');assert.equal(closes,1);
  resolve();await new Promise(r=>setImmediate(r));
  assert.equal(pings,0);assert.equal(closes,1);
});
test('bounded stuck PING is unavailable even if a late success occurs',async()=>{
  let resolve!:(x:string)=>void,closes=0;
  const r=await probeAdminRedis(()=>({
    async connect(){},ping:()=>new Promise<string>(r=>{resolve=r}),disconnect(){closes++},
  }),15);
  assert.equal(r.redis,'UNAVAILABLE');assert.equal(closes,1);
  resolve('PONG');await new Promise(r=>setImmediate(r));
  assert.equal(closes,1);
});

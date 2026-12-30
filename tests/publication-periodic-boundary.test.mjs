import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const runner=fileURLToPath(new URL('./helpers/publication-periodic-vm.mjs',import.meta.url));
for(const name of [
  'periodic >batch uses limited keyset and visits every eligible row',
  'persistent first error advances and later due work is never starved',
  'producer unavailable spends bounded budget and next slice resumes after attempted row',
  'fast outage pauses after bounded failures rather than hammer reconnect',
  'insert and deleted cursor cannot skip rows forever; upper bound freezes cycle tail',
  'continuous appended rows cannot extend current high-water cycle',
  'restart fresh cursor safely revisits stable IDs and then all rows',
  'pending and failed cycles emit no heartbeat; only complete healthy recovery does',
  'blocked before or during a batch emits no heartbeat and preserves cursor',
  'original startup still requires complete successful initial sweep before consumer',
  'failed periodic tasks are caught and each can run again',
  'same-worker periodic tasks single-flight independently and drain on shutdown',
  'catalog expiration failure is independent, retries, single-flights and drains',
  'VK stage maintenance failure remains independent, single-flights and drains',
])test(name,()=>{
  const child=spawnSync(process.execPath,['--experimental-vm-modules',runner,name],{env:process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{},encoding:'utf8',timeout:10000,maxBuffer:1024*1024});
  assert.ifError(child.error);assert.equal(child.status,0,child.stderr);assert.match(child.stdout,/^PASS /);
});

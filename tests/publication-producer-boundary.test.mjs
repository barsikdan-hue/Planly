import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const runner=fileURLToPath(new URL('./helpers/publication-producer-vm.mjs',import.meta.url));
for(const name of [
  'producer and blocking consumer have separate lifecycle and finite options',
  'never-ready mirror fails within bound and disposes old generation',
  'initializing shared wrapper keeps error forwarding until raw readiness settles',
  'stalled ready and end are bounded, then late initialization safely closes the old wrapper',
  'stalled command and wrapper close cannot pin caller or retired generation',
  'explicit shutdown retires a never-ready producer and drains waiting operation',
  'raw queue readiness is bounded without a publication request',
  'unanswered command disconnects and drains, never adds after deadline',
  'deadline awaits actual end and bounded disposer before reporting failure',
  'actual producer disconnect settles in-flight fake commands and a new generation recovers',
  'generation retirement cancels concurrent mirror waiters without affecting replacement',
  'post-commit mirror returns even if queue unavailable; durable data untouched',
  'unknown enqueue acknowledgement is reconciled by stable job id, not replayed',
  'all queue changes share one finite mirror budget',
  'healthy idempotency, active lock race, and blocked removal remain safe',
  'account deletion retains durable task unless inactive job absence is proved',
  'uncertain replacement removal stops without a second state read or enqueue',
  'cancel mirror with uncertain removal never adds or resumes old producer',
])test(name,()=>{
  const child=spawnSync(process.execPath,['--experimental-vm-modules','--unhandled-rejections=strict',runner,name],{env:process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{},encoding:'utf8',timeout:10000,maxBuffer:1024*1024});
  assert.ifError(child.error);assert.equal(child.status,0,child.stderr);assert.match(child.stdout,/^PASS /);
});

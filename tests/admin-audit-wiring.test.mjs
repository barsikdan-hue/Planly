import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
test('exact admin audit mutation wiring and atomic rollback fixture',()=>{
  const runner=fileURLToPath(new URL('./helpers/admin-audit-wiring-vm.mjs',import.meta.url));
  const child=spawnSync(process.execPath,['--experimental-vm-modules','--test','--test-concurrency=1',runner],{env:process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{},encoding:'utf8',timeout:20_000,maxBuffer:1024*1024});
  assert.ifError(child.error);assert.equal(child.status,0,child.stdout+child.stderr);assert.match(child.stdout,/pass 5\b/);
});

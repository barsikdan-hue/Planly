import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const runner=fileURLToPath(new URL('./helpers/login-reservation-vm.mjs',import.meta.url));
for(const name of ['concurrent-admission','expired-preflight','same-ms-aba','older-success','sequential-policy','denied-readback','validation-and-csrf','fail-closed','existing-auth-gates'])test(name,()=>{
  const child=spawnSync(process.execPath,['--experimental-vm-modules',runner,name],{env:process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{},encoding:'utf8',timeout:10_000,maxBuffer:1024*1024});
  assert.ifError(child.error);assert.equal(child.status,0,child.stderr);assert.match(child.stdout,/^PASS /);
});

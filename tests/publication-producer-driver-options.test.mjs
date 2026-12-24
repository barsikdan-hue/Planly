import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
// Actual pinned driver constructors only. The child replaces every socket/DNS
// entry point before importing ioredis/BullMQ; no fixture DB or Redis needed.
test('locked driver keeps producer safety options ahead of URL query and exact job timestamp',()=>{
  const runner=fileURLToPath(new URL('./helpers/publication-producer-driver-options.mjs',import.meta.url));
  const child=spawnSync(process.execPath,['--experimental-vm-modules',runner],{env:process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{},encoding:'utf8',timeout:10000,maxBuffer:1024*1024});
  assert.ifError(child.error);assert.equal(child.status,0,child.stderr);assert.match(child.stdout,/PASS actual lazy ioredis/);assert.match(child.stdout,/PASS actual BullMQ Job timestamp/);
});

// Fault injection through a disposable ephemeral loopback peer, never through
// the application Redis fixture. Strip all inherited endpoint/credential env.
import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const helper=fileURLToPath(new URL('./helpers/publication-producer-locked-transport.mjs',import.meta.url));
for(const scenario of ['loading','command-timeout','connection-loss','lost-add-ack','confirmed-removal','shared-deadline']){
  test('locked producer wire regression: '+scenario,()=>{
    const child=spawnSync(process.execPath,['--experimental-vm-modules','--unhandled-rejections=strict',helper,scenario],{
      env:process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{},
      encoding:'utf8',timeout:15000,maxBuffer:1024*1024,
    });
    assert.ifError(child.error);assert.equal(child.status,0,child.stderr);assert.ok(child.stdout.includes('PASS '+scenario+' '),child.stdout);
  });
}

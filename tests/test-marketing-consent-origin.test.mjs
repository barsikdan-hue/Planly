import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';

// Exercise the exact private origin-admission function only, with synthetic
// Requests. No DB/auth session/provider or Next runtime imports. Configured
// origin stub represents the existing readAccountOrigin validated result.
const source=readFileSync(new URL('../lib/server/auth/test-marketing-consent.ts',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const start=source.indexOf('function requireWithdrawalOrigin(');
const end=source.indexOf('\n}',start);
assert.ok(start>=0&&end>start,'exact admission function exists');
const code=stripTypeScriptTypes(source.slice(start,end+2),{mode:'strip'});
class ForbiddenError extends Error {}
function admission(configured){
  return runInNewContext(code+'\nrequireWithdrawalOrigin',{URL,ForbiddenError,readAccountOrigin:()=>{if(configured===undefined)throw new Error('No configured origin');return configured;}});
}
const internal='http://127.0.0.1:4320/api/auth/marketing-consent';
const publicOrigin='http://localhost:4320';
const configured='https://consent.example.test';
const request=(origin,site)=>new Request(internal,{method:'POST',headers:{...(origin===undefined?{}:{origin}),...(site===undefined?{}:{'sec-fetch-site':site})},body:'{}'});

test('same-origin browser metadata allows external origin to differ from internal listen URL without configured origin',()=>{
  assert.doesNotThrow(()=>admission(undefined)(request(publicOrigin,'same-origin')));
  assert.doesNotThrow(()=>admission(configured)(request(publicOrigin,'same-origin')));
});
test('without browser metadata only an exact internal or configured origin is admitted',()=>{
  assert.doesNotThrow(()=>admission(undefined)(request('http://127.0.0.1:4320',undefined)));
  assert.doesNotThrow(()=>admission(configured)(request(configured,undefined)));
  assert.throws(()=>admission(configured)(request(publicOrigin,undefined)),ForbiddenError);
  assert.throws(()=>admission(configured)(request('https://foreign.example.test',undefined)),ForbiddenError);
});
test('missing or opaque Origin and any non-same-origin metadata fail closed, even on exact origin',()=>{
  for(const origin of [undefined,'','null'])assert.throws(()=>admission(configured)(request(origin,'same-origin')),ForbiddenError);
  for(const site of ['cross-site','same-site','none',''])assert.throws(()=>admission(configured)(request('http://127.0.0.1:4320',site)),ForbiddenError);
});

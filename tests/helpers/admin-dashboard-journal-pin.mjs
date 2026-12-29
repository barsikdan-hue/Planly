// Test-only migration admission for dashboard event fixture.
// Only exact J30, J31 subscription-controls, or the exact J33 VK append.
// Never infer a later schema is safe merely from a longer journal.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const J30_DIGEST='bb999c5d6d4afdb10c8851e607503cb0f6e2824278467f7293c19e5129afc5f5';
const J31_DIGEST='2b2d4e891e38d23331cbd9df37dfe972055a184f4fd3340be89ab53ee0eb9361';
const J33_DIGEST='e38b3d547d3ed0fbcdbf14b88333a54898ff0e3b4e3477eb9294bcf5eed03109';
const J33_APPEND=[
  {idx:31,tag:'0033_vk_video_publication_stages',when:1798520324600,version:'7',breakpoints:true,hash:'0e2e9c4c706e1f221a9df88879965b7f752ecc011669dd059db656e0857d6778'},
  {idx:32,tag:'0034_vk_video_mutation_intents',when:1798520324601,version:'7',breakpoints:true,hash:'4a96651844f4fd16783eac18726968ee00b08ec3360ab872bcead00ef91cb117'},
];
const J31_LAST={
  idx:30,tag:'0032_admin_subscription_controls',when:1798520324599,version:'7',breakpoints:true,
  hash:'acbf5e5ef35371beaa6ec25169f5e5cfb68e6b2519aacb5d5829c61c43b7c749',
};
export function pinnedDashboardJournal(entries,readSql,{windowsCheckout=false}={}) {
  assert.ok(Array.isArray(entries));
  assert.ok([30,31,33].includes(entries.length),'Only exact J30, J31 or J33');
  const actual=[],canonical=[];
  for(const [i,e] of entries.entries()) {
    assert.equal(e.idx,i);assert.match(e.tag,/^\d{4}_[a-z0-9_]+$/);
    const raw=readSql(e.tag);
    const hash=sha(raw);
    // Git autocrlf on Windows changes raw SQL line endings; preserve actual
    // raw hash for the migration DB journal, but compare tracked LF source pin.
    // CI Linux must match actual raw bytes with no normalization.
    const normalized=windowsCheckout?Buffer.from(raw.toString('utf8').replaceAll('\r\n','\n'),'utf8'):raw;
    actual.push({id:i+1,hash,created_at:String(e.when)});
    canonical.push({idx:e.idx,tag:e.tag,when:e.when,version:e.version,breakpoints:e.breakpoints,hash:sha(normalized)});
  }
  assert.equal(sha(JSON.stringify(canonical.slice(0,30))),J30_DIGEST,'exact J30 prefix');
  if(canonical.length>=31){
    assert.deepEqual(canonical[30],J31_LAST,'exact J31 append');
    assert.equal(sha(JSON.stringify(canonical.slice(0,31))),J31_DIGEST,'exact J31 full journal');
  }
  if(canonical.length===33){
    assert.deepEqual(canonical.slice(31),J33_APPEND,'exact VK append');
    assert.equal(sha(JSON.stringify(canonical)),J33_DIGEST,'exact J33 full journal');
  }
  return {version:canonical.length,expectedRows:actual,canonicalDigest:sha(JSON.stringify(canonical))};
}
export function readPinnedDashboardJournal() {
  const entries=JSON.parse(readFileSync('drizzle/meta/_journal.json','utf8')).entries;
  return pinnedDashboardJournal(entries,tag=>readFileSync('drizzle/'+tag+'.sql'),{windowsCheckout:process.platform==='win32'});
}

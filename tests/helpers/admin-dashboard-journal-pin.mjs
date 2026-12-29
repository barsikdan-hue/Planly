// Test-only migration admission for dashboard event fixture.
// Only the exact PR152 J30 prefix or exact J31 subscription-controls append.
// Never infer that any later schema is safe merely from a longer journal.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const J30_DIGEST='bb999c5d6d4afdb10c8851e607503cb0f6e2824278467f7293c19e5129afc5f5';
const J31_DIGEST='2b2d4e891e38d23331cbd9df37dfe972055a184f4fd3340be89ab53ee0eb9361';
const J31_LAST={
  idx:30,tag:'0032_admin_subscription_controls',when:1798520324599,version:'7',breakpoints:true,
  hash:'acbf5e5ef35371beaa6ec25169f5e5cfb68e6b2519aacb5d5829c61c43b7c749',
};
export function pinnedDashboardJournal(entries,readSql,{windowsCheckout=false}={}) {
  assert.ok(Array.isArray(entries));
  assert.ok(entries.length===30||entries.length===31,'Only exact J30 or approved J31');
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
  if(canonical.length===31){
    assert.deepEqual(canonical[30],J31_LAST,'exact J31 append');
    assert.equal(sha(JSON.stringify(canonical)),J31_DIGEST,'exact J31 full journal');
  }
  return {version:canonical.length,expectedRows:actual,canonicalDigest:sha(JSON.stringify(canonical))};
}
export function readPinnedDashboardJournal() {
  const entries=JSON.parse(readFileSync('drizzle/meta/_journal.json','utf8')).entries;
  return pinnedDashboardJournal(entries,tag=>readFileSync('drizzle/'+tag+'.sql'),{windowsCheckout:process.platform==='win32'});
}

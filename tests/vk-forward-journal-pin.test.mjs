import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pinnedDashboardJournal } from './helpers/admin-dashboard-journal-pin.mjs';

const entries=JSON.parse(readFileSync('drizzle/meta/_journal.json','utf8')).entries;
const raw=tag=>readFileSync('drizzle/'+tag+'.sql');
const checkout={windowsCheckout:process.platform==='win32'};
const read=(rows,sql=raw)=>pinnedDashboardJournal(rows,sql,checkout);

test('exact immutable J30/J31 prefixes and forward J33 VK append are admitted; unreviewed lengths rejected',()=>{
 const j30=read(entries.slice(0,30)), j31=read(entries.slice(0,31)), j33=read(entries);
 assert.equal(j30.canonicalDigest,'bb999c5d6d4afdb10c8851e607503cb0f6e2824278467f7293c19e5129afc5f5');
 assert.equal(j31.canonicalDigest,'2b2d4e891e38d23331cbd9df37dfe972055a184f4fd3340be89ab53ee0eb9361');
 assert.equal(j33.canonicalDigest,'e38b3d547d3ed0fbcdbf14b88333a54898ff0e3b4e3477eb9294bcf5eed03109');
 assert.deepEqual(j33.expectedRows.slice(0,31),j31.expectedRows);
 assert.deepEqual(j33.expectedRows.slice(31).map(r=>r.created_at),['1798520324600','1798520324601']);
 assert.equal(j33.version,33);
 assert.throws(()=>read(entries.slice(0,32)));
 assert.throws(()=>read([...entries,{...entries[32],idx:33,tag:'0035_arbitrary',when:1798520324602}]));
});

test('tampering with old or new journal entries / actual SQL bytes fails closed',()=>{
 for (const index of [0,30,31,32]){
  for (const patch of [{when:entries[index].when+1},{breakpoints:false}]){
   const altered=entries.map((entry,i)=>i===index?{...entry,...patch}:entry);
   assert.throws(()=>read(altered));
  }
  assert.throws(()=>read(entries,tag=>tag===entries[index].tag?Buffer.concat([raw(tag),Buffer.from(' -- altered fixture')]):raw(tag)));
 }
 // Explicitly reproduce the historical Drizzle skip risk.
 const older=entries.map((e,i)=>i===31?{...e,when:1798520324597}:i===32?{...e,when:1798520324598}:e);
 assert.throws(()=>read(older));
});

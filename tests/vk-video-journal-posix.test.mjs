// Actual Linux-only filesystem proof using synthetic marker data; never calls
// any provider, app worker, native transport or live protocol. On Windows this
// test is explicitly skipped (not a POSIX durability pass).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, constants, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createOfflinePosixJournalStore } from '../lib/server/vk-video/synthetic-upload-protocol.ts';
import { journalRootPinDigest, observeLinuxJournalRootPin } from '../lib/server/vk-video/journal-root-pin.ts';

const moduleUrl=new URL('../lib/server/vk-video/synthetic-upload-protocol.ts',import.meta.url).href;
const op=s=>createHash('sha256').update('offline-fixture:'+s).digest('hex');
const childScript=`
import { openSync, constants, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createOfflinePosixJournalStore } from ${JSON.stringify(moduleUrl)};
const f=JSON.parse(process.env.VK_SYNTHETIC_POSIX_FIXTURE);
const w=createOfflinePosixJournalStore(f.root,f.pin).claim(f.op);
if(!w){writeSync(1,JSON.stringify({claimed:false}));process.exit(0);}
if(f.kind==='empty-crash'){writeSync(1,JSON.stringify({claimed:true}));process.kill(process.pid,'SIGKILL');}
if(f.kind==='partial-crash'){
 const fd=openSync(join(f.root,f.op,'10-allocate-intent.json'),constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
 writeSync(fd,'{"fixture_partial":'); // deliberately no file fsync/close; only synthetic crash proof
 writeSync(1,JSON.stringify({claimed:true}));process.kill(process.pid,'SIGKILL');
}
const first=w.writeExclusive('00-admission.json','{"fixture":true}\\n');
const second=w.writeExclusive('00-admission.json','{"fixture":false}\\n');w.close?.();
writeSync(1,JSON.stringify({claimed:true,first,second,rootPinSha256:w.rootPinSha256}));`;
function child(root,pin,hash,kind='race'){
 return new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',childScript],{env:{...process.env,NODE_ENV:'test',VK_SYNTHETIC_POSIX_FIXTURE:JSON.stringify({root,pin,op:hash,kind})},stdio:['ignore','pipe','pipe']});
  let out='',err='';const timer=setTimeout(()=>p.kill('SIGKILL'),15000);
  p.stdout.on('data',x=>{out+=String(x);if(out.length>4096)p.kill('SIGKILL');});p.stderr.on('data',x=>{err+=String(x);if(err.length>16384)p.kill('SIGKILL');});
  p.once('error',e=>{clearTimeout(timer);reject(e);});p.once('close',(code,signal)=>{clearTimeout(timer);try{resolve({code,signal,result:JSON.parse(out)});}catch{reject(Error('POSIX fake child missing receipt: '+code+' '+signal+' '+err.slice(0,1000)));}});
 });
}
function syncDir(p){const fd=openSync(p,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(fd);}finally{closeSync(fd);}}

test('native entrypoint cannot select filesystem writer outside Linux test mode',()=>{
 const prev=process.env.NODE_ENV;process.env.NODE_ENV='production';try{assert.equal(createOfflinePosixJournalStore('/no-such-fixture',{}).claim(op('disabled')),null);}finally{if(prev===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=prev;}
});
test('Linux native pinned marker: cross-process exclusive claim/file, fsync, abrupt partial retention, replacement denied',{skip:process.platform!=='linux'?'Linux-only native POSIX proof':false,timeout:60000},async t=>{
 process.env.NODE_ENV='test';const home=realpathSync(homedir()),root=mkdtempSync(join(home,'.vk-journal-proof-')),moved=root+'-moved';
 chmodSync(root,0o700);syncDir(home);
 // Cleanup ONLY this test's known, owned temporary paths, never a service root.
 t.after(()=>{for(const p of [root,moved])if(existsSync(p)){assert.equal(dirname(p),home);assert.ok(basename(p).startsWith('.vk-journal-proof-'));assert.equal(realpathSync(p),p);assert.equal(lstatSync(p).uid,process.geteuid());rmSync(p,{recursive:true});}});
 const pin=observeLinuxJournalRootPin(root,process.geteuid(),true,op('fixture-only-exclusive-writer'));
 assert.ok(pin,'Linux fixture ancestor chain must be canonical root/operator-owned and not group/other writable; this is an environment gate, not permission to change home');
 const digest=journalRootPinDigest(pin),claim=op('race');
 const race=await Promise.all([child(root,pin,claim),child(root,pin,claim)]);
 assert.equal(race.filter(x=>x.result.claimed).length,1);assert.ok(race.every(x=>x.code===0&&x.signal===null));
 const winner=race.find(x=>x.result.claimed).result;assert.deepEqual(winner,{claimed:true,first:true,second:false,rootPinSha256:digest});
 assert.equal(readFileSync(join(root,claim,'00-admission.json'),'utf8'),'{"fixture":true}\n');assert.equal(lstatSync(join(root,claim)).mode&0o777,0o700);assert.equal(lstatSync(join(root,claim,'00-admission.json')).mode&0o777,0o600);
 const repeat=await child(root,pin,claim);assert.deepEqual(repeat.result,{claimed:false});
 for(const kind of ['empty-crash','partial-crash']){
  const hash=op(kind),crash=await child(root,pin,hash,kind);assert.equal(crash.signal,'SIGKILL');assert.equal(crash.result.claimed,true);
  assert.ok(lstatSync(join(root,hash)).isDirectory());if(kind==='empty-crash')assert.deepEqual(readdirSync(join(root,hash)),[]);else assert.equal(readFileSync(join(root,hash,'10-allocate-intent.json'),'utf8'),'{"fixture_partial":');
  const restart=await child(root,pin,hash);assert.deepEqual(restart.result,{claimed:false});
 }
 const badParent=join(root,'writable-parent'),badRoot=join(badParent,'journal');mkdirSync(badParent,{mode:0o700});chmodSync(badParent,0o777);mkdirSync(badRoot,{mode:0o700});
 assert.equal(observeLinuxJournalRootPin(badRoot,process.geteuid(),true,op('bad')),null);
 const alias=join(root,'symlink');symlinkSync(badRoot,alias,'dir');assert.equal(observeLinuxJournalRootPin(alias,process.geteuid(),true,op('alias')),null);
 // An already-open writer is fd-anchored but must also HOLD on renamed root.
 const openWriter=createOfflinePosixJournalStore(root,pin).claim(op('open-at-replacement'));assert.ok(openWriter);
 renameSync(root,moved);mkdirSync(root,{mode:0o700});syncDir(home);
 try{
  const replacement=observeLinuxJournalRootPin(root,process.geteuid(),true,op('fixture-only-exclusive-writer'));assert.ok(replacement);assert.notEqual(journalRootPinDigest(replacement),digest);
  assert.equal(openWriter.writeExclusive('00-admission.json','{"must_not_write":true}\n'),false);
  assert.equal(createOfflinePosixJournalStore(root,pin).claim(op('new-marker')),null);assert.equal(createOfflinePosixJournalStore(moved,pin).claim(op('alternate-path')),null);
  assert.equal(existsSync(join(moved,op('open-at-replacement'),'00-admission.json')),false);assert.deepEqual(readdirSync(root),[]);
 }finally{openWriter.close?.();}
});

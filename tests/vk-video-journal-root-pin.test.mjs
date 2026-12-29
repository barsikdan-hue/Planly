import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyJournalRootPin, journalRootPinDigest } from '../lib/server/vk-video/journal-root-pin.ts';
const root='/opt/lentaro-acceptance/vk-journal',uid=1001,receipt='a'.repeat(64);
const chain=[
 {path:'/',device:'2049',inode:'2',uid:0,gid:0,mode:0o755},
 {path:'/opt',device:'2049',inode:'9007199254740993',uid:0,gid:0,mode:0o755},
 {path:'/opt/lentaro-acceptance',device:'2049',inode:'1003',uid, gid:1001,mode:0o755},
 {path:root,device:'2049',inode:'1004',uid,gid:1001,mode:0o700},
];
const pin={format:1,rootPath:root,operatorUid:uid,exclusiveWriterConfirmed:true,exclusiveWriterEvidenceSha256:receipt,chain};
const verify=(p=pin,r=root,u=uid,observed=chain)=>verifyJournalRootPin(p,r,u,observed);
test('exact canonical path and full bigint device/inode/owner/mode chain required across restarts',()=>{
 assert.equal(verify(),true);assert.match(journalRootPinDigest(pin),/^[a-f0-9]{64}$/);
 for(const field of ['device','inode','uid','gid','mode']){const observed=structuredClone(chain);observed[2][field]=typeof observed[2][field]==='number'?observed[2][field]+1:'99999999999';assert.equal(verify(pin,root,uid,observed),false,field);}
 assert.equal(verify(pin,root+'/../vk-journal'),false);assert.equal(verify(pin,root+'/'),false);assert.equal(verify(pin,root+'-alternate'),false);assert.equal(verify(pin,root,uid+1),false);
 assert.equal(verify(pin,root,uid,chain.slice(1)),false);assert.equal(verify(pin,root,uid,[...chain,{...chain[3]}]),false);
 const alternate=structuredClone(pin);alternate.chain[3].inode='2004';assert.notEqual(journalRootPinDigest(alternate),journalRootPinDigest(pin));assert.equal(verify(alternate),false);
});
test('writable or foreign ancestor, nonprivate root or missing exclusive writer evidence always HOLD',()=>{
 for(const changes of [{mode:0o775},{mode:0o777},{mode:0o1777},{uid:3333}]){const observed=structuredClone(chain);Object.assign(observed[2],changes);const forged={...pin,chain:observed};assert.equal(verify(forged,root,uid,observed),false);assert.equal(journalRootPinDigest(forged),null);}
 for(const changes of [{mode:0o755},{mode:0o2700},{uid:0}]){const observed=structuredClone(chain);Object.assign(observed[3],changes);assert.equal(verify({...pin,chain:observed},root,uid,observed),false);}
 for(const change of [{exclusiveWriterConfirmed:false},{exclusiveWriterEvidenceSha256:'not-a-digest'},{operatorUid:-1},{format:2}])assert.equal(verify({...pin,...change}),false);
});
test('unsafe path/number representations and symlink or omitted directory evidence cannot mint root pin',()=>{
 for(const bad of [{rootPath:'/opt//lentaro-acceptance/vk-journal'},{rootPath:'relative'},{rootPath:'/'},{rootPath:root+'\u0000'},{chain:[]},{chain:[...chain.slice(0,3),{...chain[3],inode:1004}]},{chain:[...chain.slice(0,3),{...chain[3],inode:'01004'}]}])assert.equal(journalRootPinDigest({...pin,...bad}),null);
 const wrong=structuredClone(chain);wrong[1].path='/alternate';assert.equal(verify(pin,root,uid,wrong),false);
 const getter={...pin};Object.defineProperty(getter,'chain',{get(){throw Error('MUST_NOT_READ')}});assert.equal(journalRootPinDigest(getter),null);
});

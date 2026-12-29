import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { randomUUID } from 'node:crypto';

// Dependency-free wiring regression; the native integration test additionally
// runs the real route with the PostgreSQL audit wrapper.
const source = await readFile(new URL('../lib/server/shared-library.ts', import.meta.url), 'utf8');
const start = source.indexOf('export async function setLibraryShared(');
const end = source.indexOf('async function replayCopyReceipt(',start);
assert.ok(start >= 0 && end > start);
const code = stripTypeScriptTypes(source.slice(start,end).replace('export async function','async function'),{mode:'strip'});
function fixture(){
  const libraryItems={id:'id',userId:'userId'}, sharedLibraryItems={id:'id',sourceId:'sourceId'};
  const actor='admin-fixture';
  const sources=[{id:'one',userId:actor,status:'READY'},{id:'archived',userId:actor,status:'ARCHIVED'},{id:'foreign',userId:'other',status:'READY'}];
  let shared=[],events=[],failAudit=false;
  const eq=(k,value)=>row=>row[k]===value;
  const and=(...f)=>row=>f.every(fn=>fn(row));
  const tx={
    select(){return {from(table){this.table=table;return this;},where(filter){this.filter=filter;return this;},for(){return Promise.resolve(sources.filter(this.filter));},then(ok,bad){return Promise.resolve((this.table===sharedLibraryItems?shared:sources).filter(this.filter)).then(ok,bad);}};},
    insert(){return {values(row){const changed=!shared.some(r=>r.sourceId===row.sourceId);return {onConflictDoNothing(){return this;},returning(){if(changed)shared.push(row);return Promise.resolve(changed?[{id:row.id}]:[]);},then(ok,bad){if(changed)shared.push(row);return Promise.resolve().then(ok,bad);}};}};},
    update(){return {set(values){return {where(filter){return {returning(){const changed=shared.filter(filter);shared=shared.map(row=>filter(row)?{...row,...values}:row);return Promise.resolve(changed.map(r=>({id:r.id})));}};}};}};},
    delete(){return {where(filter){const removed=shared.filter(filter);return {returning(){shared=shared.filter(r=>!filter(r));return Promise.resolve(removed.map(r=>({id:r.id})));},then(ok,bad){shared=shared.filter(r=>!filter(r));return Promise.resolve().then(ok,bad);}};}};},
  };
  class SharedLibraryError extends Error{constructor(status,code,message){super(message);this.status=status;this.code=code;}}
  const unavailable=()=>{throw new SharedLibraryError(404,'UNAVAILABLE','source unavailable');};
  const withAdmin=async(_req,fn)=>fn(tx,actor);
  const withAuditedAdmin=async(_req,id,fn)=>{
    const snapshot=structuredClone(shared);
    try{
      const changed=await fn(tx,actor);
      if(failAudit)throw Error('audit unavailable');
      events.push({operationId:id,...changed.event});return changed.result;
    }catch(error){shared=snapshot;throw error;}
  };
  const make=new Function('libraryItems','sharedLibraryItems','eq','and','withAdmin','withAuditedAdmin','unavailable','SharedLibraryError','randomUUID',code+'\nreturn setLibraryShared;');
  const share=make(libraryItems,sharedLibraryItems,eq,and,withAdmin,withAuditedAdmin,unavailable,SharedLibraryError,randomUUID);
  return {share,events:()=>events,shared:()=>shared,fail:()=>{failAudit=true;}};
}
test('real share/unshare wiring records committed and idempotent no-change actions',async()=>{
  const x=fixture();
  await x.share({},'one',true);await x.share({},'one',true);await x.share({},'one',false);await x.share({},'one',false);
  assert.deepEqual(x.events().map(({action,reason,outcome,subjectId})=>[action,reason,outcome,subjectId]),[
    ['LIBRARY_SHARE','CATALOG_CHANGE','DB_COMMITTED','one'],
    ['LIBRARY_SHARE','CATALOG_CHANGE','NO_CHANGE','one'],
    ['LIBRARY_UNSHARE','CATALOG_CHANGE','DB_COMMITTED','one'],
    ['LIBRARY_UNSHARE','CATALOG_CHANGE','NO_CHANGE','one'],
  ]);
  assert.equal(new Set(x.events().map(e=>e.operationId)).size,4);
  assert.deepEqual(x.shared(),[]);
});
test('foreign/archived reject and audit error rolls back publication',async()=>{
  const x=fixture();
  await assert.rejects(x.share({},'foreign',true),e=>e.status===404);
  await assert.rejects(x.share({},'archived',true),e=>e.status===409);
  assert.equal(x.events().length,0);
  x.fail();
  await assert.rejects(x.share({},'one',true),/audit unavailable/);
  assert.deepEqual(x.shared(),[]);
});
test('expiry mutation is audited, explicit null clears, omitted preserves, and past rejects',async()=>{
  const x=fixture();const date=new Date(Date.now()+3600_000).toISOString();
  await x.share({},'one',true,date);assert.equal(x.shared()[0].expiresAt.toISOString(),date);
  await x.share({},'one',true);assert.equal(x.shared()[0].expiresAt.toISOString(),date);
  await x.share({},'one',true,date);assert.equal(x.shared()[0].expiresAt.toISOString(),date);
  await x.share({},'one',true,null);assert.equal(x.shared()[0].expiresAt,null);
  await assert.rejects(x.share({},'one',true,new Date(Date.now()-1000).toISOString()),e=>e.status===422);
  assert.deepEqual(x.events().map(e=>e.outcome),['DB_COMMITTED','NO_CHANGE','NO_CHANGE','DB_COMMITTED']);
});

test('catalog create-only share conflict preserves expiry and ordinary callers can still change it',async()=>{
 const x=fixture();const date1=new Date(Date.now()+3600_000).toISOString(),date2=new Date(Date.now()+7200_000).toISOString();
 await x.share({},'one',true,date1,true);await x.share({},'one',true,date1,true);
 await assert.rejects(x.share({},'one',true,date2,true),e=>e.status===409);assert.equal(x.shared()[0].expiresAt.toISOString(),date1);
 await assert.rejects(x.share({},'one',false,undefined,true),e=>e.status===409);assert.equal(x.shared().length,1);
 await x.share({},'one',true,date2);assert.equal(x.shared()[0].expiresAt.toISOString(),date2);
});

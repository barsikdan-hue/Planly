// Behavioral model of the actual shared-library service. No PostgreSQL, Redis,
// network or provider execution. Shared/exclusive compatibility is a model,
// not evidence of native database lock scheduling; separate admitted CI must verify it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import {catalogShareActive,catalogPreviewTtl} from '../lib/contracts/shared-library.ts';
const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
const sources=Object.fromEntries(['lib/server/shared-library.ts','lib/server/auth/admin.ts','lib/server/shared-feed.ts'].map(n=>[n,read(n)]));
const sha=txt=>createHash('sha256').update(txt).digest('hex');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
function deferred(){let release;const promise=new Promise(r=>release=r);return {promise,release};}

function model(mode){
 const als=new AsyncLocalStorage(), events=[], locks=new Map(), active=new Set(), storageGate=deferred();
 const mark=(kind,detail={},context=als.getStore())=>{const e={sequence:events.length,label:context?.label,tx:context?.tx?.id,kind,...detail};events.push(e);return e;};
 const tbls=['users','sessions','libraryItems','libraryItemMedia','mediaAssets','sharedLibraryItems','sharedLibraryCopyReceipts'];
 const schema=Object.fromEntries(tbls.map(table=>[table,new Proxy({_table:table},{get:(target,name)=>name==='_table'?table:{table,name}})]));
 const bytes=Buffer.from('synthetic image bytes'), creation=new Date('2026-12-24T00:00:00Z');
 const agents=['a','b','c','d','admin'];
 const data=new Map(tbls.map(n=>[n,[]]));
 data.set('users',agents.map(id=>({id,authInitialized:true,accessState:'ACTIVE',sessionVersion:1,role:id==='admin'?'ADMIN':'USER'})));
 data.set('sessions',agents.map(id=>({id:'s-'+id,userId:id,tokenHash:'token-'+id,sessionVersion:1,expiresAt:new Date('2099-01-01')})));
 for(const [id,media,share] of [['a-source','a-media','share-pop'],['z-source','z-media','share-distinct']]){
  data.get('libraryItems').push({id,userId:'admin',status:'READY',title:id,bodyText:id+'-text',createdAt:creation,updatedAt:creation});
  data.get('libraryItemMedia').push({libraryItemId:id,mediaId:media,position:0});
  data.get('mediaAssets').push({id:media,userId:'admin',storageKey:'source/'+media,originalName:media+'.png',mimeType:'image/png',byteSize:bytes.length,checksum:sha(bytes),createdAt:creation,updatedAt:creation});
  data.get('sharedLibraryItems').push({id:share,sourceId:id});
 }
 const objects=new Map([['source/a-media',bytes],['source/z-media',bytes]]);
 let sequence=0;
 const rowKey=(table,row)=>table+':'+(row.id??(row.userId+':'+row.operationId));
 function compatible(entry,mode){return entry.holders.size===0 || mode==='share'&&[...entry.holders.values()].every(value=>value==='share');}
 function advance(key,entry){
  while(entry.queue.length&&compatible(entry,entry.queue[0].mode)){
   const next=entry.queue.shift();entry.holders.set(next.tx,next.mode);next.resolve();
  }
  if(!entry.holders.size&&!entry.queue.length)locks.delete(key);
 }
 async function acquire(tx,key,mode){
  assert.ok(['update','share'].includes(mode));
  if(tx.held.has(key)){
   assert.ok(tx.held.get(key)===mode||tx.held.get(key)==='update','unexpected shared-to-exclusive lock upgrade of '+key);
   return;
  }
  let entry=locks.get(key);if(!entry){entry={holders:new Map(),queue:[]};locks.set(key,entry);}
  if(entry.queue.length||!compatible(entry,mode)){
   mark('wait',{key,mode});let resolve;const pending=new Promise(r=>resolve=r);entry.queue.push({tx,mode,resolve});advance(key,entry);await pending;
  }else entry.holders.set(tx,mode);
  tx.held.set(key,mode);mark('lock',{key,mode});
 }
 function release(tx){
  for(const key of tx.held.keys()){
   const entry=locks.get(key);assert.ok(entry.holders.delete(tx));advance(key,entry);
  }
  tx.held.clear();active.delete(tx);
 }
 function visible(tx,table){
  return [...data.get(table),...tx.inserts.filter(x=>x.table===table).map(x=>x.row)].filter(row=>!tx.deletes.some(x=>x.table===table&&x.pred(row))).map(row=>{let updated=row;for(const change of tx.updates)if(change.table===table&&change.pred(updated))updated={...updated,...change.value};return updated;});
 }
 const orm={eq:(column,value)=>row=>row[column.name]===value,gt:(column,value)=>row=>row[column.name]>value,
  inArray:(column,values)=>row=>values.includes(row[column.name]),and:(...predicates)=>row=>predicates.every(pred=>pred(row)),asc:column=>column.name};
 function select(tx,fields){
  let table,where=()=>true,order=[],limit=Infinity,lock;
  const builder={from(t){table=t._table;return this;},where(p){where=p;return this;},orderBy(...o){order=o;return this;},limit(n){limit=n;return this;},for(m){lock=m;return this;},
    then(resolve,reject){execute().then(resolve,reject);}};
  async function execute(){
   const rows=()=>visible(tx,table).filter(where).sort((a,b)=>{for(const col of order){if(a[col]!==b[col])return a[col]<b[col]?-1:1;}return 0;}).slice(0,limit);
   if(lock)for(const row of rows())await acquire(tx,rowKey(table,row),lock);
   const result=rows();
   return fields?result.map(row=>Object.fromEntries(Object.entries(fields).map(([field,column])=>[field,row[column.name]]))):result;
  }
  return builder;
 }
 const db={async transaction(callback){
   const context=als.getStore(),tx={id:++sequence,label:context.label,held:new Map(),inserts:[],deletes:[],updates:[]};
   tx.select=fields=>select(tx,fields);
   tx.insert=t=>({values:async value=>{const rows=Array.isArray(value)?value:[value];for(const row of rows)tx.inserts.push({table:t._table,row});mark('insert',{table:t._table,count:rows.length});}});
   tx.delete=t=>({where:pred=>{
    const execute=()=>{const affected=visible(tx,t._table).filter(pred);tx.deletes.push({table:t._table,pred});mark('delete',{table:t._table});return affected;};
    return {then(ok,bad){return Promise.resolve().then(execute).then(ok,bad);},returning(fields){return Promise.resolve().then(execute).then(rows=>rows.map(row=>Object.fromEntries(Object.entries(fields).map(([field,column])=>[field,row[column.name]]))));}};
   }});
   tx.update=t=>({set:value=>({where:async pred=>{tx.updates.push({table:t._table,value,pred});mark('update',{table:t._table});}})});
   active.add(tx);
   return als.run({...context,tx},async()=>{
    mark('begin');
    try{const result=await callback(tx);
     for(const {table,row} of tx.inserts)data.get(table).push(row);
     for(const {table,pred} of tx.deletes)data.set(table,data.get(table).filter(row=>!pred(row)));
     for(const {table,pred,value} of tx.updates)data.set(table,data.get(table).map(row=>pred(row)?{...row,...value}:row));
     mark('commit');return result;
    }catch(error){mark('rollback',{name:error.name});throw error;}
    finally{release(tx);mark('unlock');}
   });
 }};
 class UnauthorizedError extends Error{constructor(){super('fixture unauthorized');this.name='UnauthorizedError';}} class ForbiddenError extends Error{} class BillingWriteDenied extends Error{} class ManualAccessExpiredError extends Error{}
 const owner={requireApiOwner:async req=>({id:req.actor}),requestCookie:req=>'token-'+req.actor,UnauthorizedError};
 const session={SESSION_COOKIE_NAME:'fixture',sessionTokenHash:x=>x};
 const common={'node:crypto':{createHash,randomUUID},'drizzle-orm':orm,'../../db/index.ts':{getDb:()=>db},
  '../../../db/index.ts':{getDb:()=>db},'../../db/schema.ts':schema,'../../../db/schema.ts':schema,
  './auth/owner.ts':owner,'./owner.ts':owner,'./auth/session.ts':session,'./session.ts':session,
  './access.ts':{ForbiddenError},'./auth/access.ts':{ForbiddenError},
 };
 function evaluate(name,mocks){
  const loaded={exports:{}};
  const source=ts.transpileModule(sources[name],{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  runInNewContext(source,{module:loaded,exports:loaded.exports,require:id=>{if(!(id in mocks))throw Error('UNMOCKED DEPENDENCY: '+id);return mocks[id];},AbortSignal,Date,JSON,Map,Set,Promise,Buffer,setTimeout});
  return loaded.exports;
 }
 const admin=evaluate('lib/server/auth/admin.ts',common);
 const lockSnapshot=()=>Object.fromEntries(als.getStore().tx.held);
 const storage={
  async put(key,value){mark('PUT-begin',{locks:lockSnapshot(),active:active.size});objects.set(key,value);
   if(mode==='put-failure'&&als.getStore().label==='A'){await storageGate.promise;mark('PUT-uncertain-failure');throw Error('mock PUT response lost');}
   mark('PUT-end');},
  async delete(key){mark('cleanup-delete',{txActive:als.getStore().tx?active.has(als.getStore().tx):false});objects.delete(key);},
  async signedGetUrl(){mark('local-sign');return 'fixture:preview';}
 };
 const service=evaluate('lib/server/shared-library.ts',{
  ...common,'../contracts/shared-library.ts':{sharedLibraryCopyInputSchema:{parse:x=>x},sharedLibraryOperationKeySchema:{parse:x=>x},catalogShareActive,catalogPreviewTtl},
  './auth/admin.ts':admin,'./auth/admin-audit.ts':{withAuditedAdmin:(request,_operationId,work)=>admin.withAdmin(request,async(tx,actor)=>(await work(tx,actor)).result)},'./storage.ts':{getObjectStorage:()=>storage,readMediaObjectBytes:async key=>{
   mark('GET-begin',{locks:lockSnapshot(),active:active.size});
   if(mode==='GET-held'&&als.getStore().label==='A'){await storageGate.promise;}
   mark('GET-end');return objects.get(key);
  }},'./http.ts':{apiError:()=>{},json:()=>{}},'../manual-access.ts':{hasManualAccess:()=>true},
  './auth/manual-access.ts':{ManualAccessExpiredError},'./billing/access.ts':{BillingWriteDenied,requireBillingWrite:async()=>{}}
 });
 const invoke=(label,actor,fn,method='POST')=>als.run({label},async()=>{mark('request');try{const result=await fn({actor,method});mark('response');return result;}catch(error){mark('response-error',{code:error.code});throw error;}});
 const copy=(label,actor,id,key=label)=>invoke(label,actor,req=>service.copySharedLibrary(req,{ids:[id]},key));
 const list=(label,actor)=>invoke(label,actor,req=>service.listSharedLibrary(req),'GET');
 const unshare=()=>invoke('Admin','admin',req=>service.setLibraryShared(req,'a-source',false));
 // Model only the verified original writer lock/mutation contract; the native
 // library/media writer modules are not executed in this mock.
 const writer=kind=>invoke('Admin','admin',req=>admin.withAdmin(req,async(tx,user)=>{
  const table=kind==='media'?schema.mediaAssets:schema.libraryItems, id=kind==='media'?'a-media':'a-source';
  const [original]=await tx.select().from(table).where(orm.and(orm.eq(table.id,id),orm.eq(table.userId,user))).for('update');
  assert.ok(original);
  if(kind==='edit')await tx.update(table).set({title:'edited',updatedAt:new Date('2026-12-25')}).where(orm.eq(table.id,id));
  if(kind==='delete'){
   await tx.delete(schema.sharedLibraryItems).where(orm.eq(schema.sharedLibraryItems.sourceId,id));
   await tx.delete(table).where(orm.eq(table.id,id));
  }
  if(kind==='media')assert.equal((await tx.select().from(schema.libraryItemMedia).where(orm.eq(schema.libraryItemMedia.mediaId,id))).length,1);
 }));
 async function until(predicate){for(let i=0;i<100;i++){if(predicate())return;await wait(5);}throw Error('expected event missing');}
 const find=(label,kind)=>events.find(e=>e.label===label&&e.kind===kind);
 return {events,active,data,objects,storageGate,copy,list,unshare,writer,until,find};
}



function guardWriterSourceContracts(){
 const native=read('lib/server/library-items.ts'), media=read('lib/server/media.ts');
 for(const name of ['updateLibraryItem','deleteLibraryItem']){
  const body=native.split('export async function '+name+'(')[1].split('export async function ')[0];
  assert.match(body,/from\(libraryItems\)[\s\S]*?\.for\('update'\)/);
 }
 const deleteMedia=media.split('export async function deleteMediaAsset(')[1].split('export async function ')[0];
 assert.match(deleteMedia,/from\(mediaAssets\)[\s\S]*?\.for\('update'\)/);
 assert.match(sources['lib/server/shared-feed.ts'],/tx\.update\(libraryItems\)[\s\S]*?eq\(libraryItems\.id,copy\.id\)/);
}

test('cross-agent catalogue read and same-source copy finish before held GET; unshare and same-key retry still wait', async () => {
 const m=model('GET-held'),a=m.copy('A','a','share-pop','same-key');
 const jobs=[a];let saved;
 try {
  await m.until(()=>m.find('A','GET-begin'));
  const b=m.list('B','b'),c=m.copy('C','c','share-pop');jobs.push(b,c);
  await m.until(()=>['B','C'].every(name=>m.find(name,'response')||m.find(name,'wait')));
  assert.ok(m.find('B','response')&&m.find('C','response'),'B catalogue and C same-source copier must not wait on A shared read locks');
  const [shown,copied]=await Promise.all([b,c]);assert.equal(shown.length,2);assert.equal(copied.length,1);
  assert.ok(!m.find('A','response'));
  const held=m.find('A','GET-begin').locks;assert.equal(held['users:a'],'update');assert.equal(held['libraryItems:a-source'],'share');assert.equal(held['mediaAssets:a-media'],'share');
  const admin=m.unshare(),retry=m.copy('A-retry','a','share-pop','same-key');jobs.push(admin,retry);
  await m.until(()=>m.find('Admin','wait')&&m.find('A-retry','wait'));
  assert.equal(m.find('Admin','wait').key,'libraryItems:a-source');assert.equal(m.find('A-retry','wait').key,'users:a');
  m.storageGate.release();[saved]=await Promise.all([a,admin,retry]);const retried=await retry;
  assert.equal(saved[0].id,retried[0].id);assert.ok(!m.find('A-retry','PUT-begin'));
  assert.equal(m.find('A','PUT-begin').locks['libraryItems:a-source'],'share');
  assert.ok(m.find('A','commit').sequence<m.find('Admin','commit').sequence);
  await assert.rejects(m.copy('AfterUnshare','d','share-pop'),e=>e.code==='SHARED_SOURCE_UNAVAILABLE');
  assert.equal((await m.list('AfterUnshareList','d')).length,1);
 } finally {m.storageGate.release();await Promise.allSettled(jobs);}
});

for(const writer of ['edit','delete','media'])test('exclusive '+writer+' writer remains blocked by shared source/media locks',async()=>{
 guardWriterSourceContracts();const m=model('GET-held'),a=m.copy('A','a','share-pop');const jobs=[a];
 try{
  await m.until(()=>m.find('A','GET-begin'));const mutation=m.writer(writer);jobs.push(mutation);
  await m.until(()=>m.find('Admin','wait'));
  assert.equal(m.find('Admin','wait').key,writer==='media'?'mediaAssets:a-media':'libraryItems:a-source');assert.ok(!m.find('Admin','commit'));
  m.storageGate.release();await Promise.all([a,mutation]);assert.ok(m.find('A','commit').sequence<m.find('Admin','commit').sequence);
  if(writer==='delete')await assert.rejects(m.copy('AfterDelete','b','share-pop'),e=>e.code==='SHARED_SOURCE_UNAVAILABLE');
  if(writer==='edit')assert.equal((await m.copy('AfterEdit','b','share-pop'))[0].title,'edited');
 }finally{m.storageGate.release();await Promise.allSettled(jobs);}
});

test('held ambiguous PUT no longer blocks catalogue read, rolls back and compensates outside transaction',async()=>{
 const m=model('put-failure'),a=m.copy('A','a','share-pop').then(()=>assert.fail('expected mock storage failure'),error=>error);const jobs=[a];
 try{
  await m.until(()=>m.find('A','PUT-begin'));const b=m.list('B','b');jobs.push(b);
  await m.until(()=>m.find('B','response')||m.find('B','wait'));
  assert.ok(m.find('B','response'),'catalogue reader must finish while A waits on PUT');assert.ok(!m.find('A','response-error'));
  m.storageGate.release();const [error,listed]=await Promise.all([a,b]);assert.equal(error.code,'SHARED_COPY_FAILED');assert.equal(listed.length,2);
  assert.ok(!m.data.get('libraryItems').some(row=>row.userId==='a'));assert.ok(!m.data.get('sharedLibraryCopyReceipts').some(row=>row.userId==='a'));
  assert.equal(m.objects.size,2);assert.equal(m.find('A','cleanup-delete').txActive,false);assert.ok(m.find('A','rollback').sequence<m.find('A','cleanup-delete').sequence);
 }finally{m.storageGate.release();await Promise.allSettled(jobs);}
});


test('current actor access and session expiry still stop catalogue/copy before shared rows or media',async()=>{
 const m=model('GET-held');
 const user=m.data.get('users').find(row=>row.id==='b');user.accessState='BLOCKED';
 await assert.rejects(m.list('BlockedList','b'),{name:'UnauthorizedError'});
 await assert.rejects(m.copy('BlockedCopy','b','share-pop'),{name:'UnauthorizedError'});
 user.accessState='ACTIVE';m.data.get('sessions').find(row=>row.userId==='b').expiresAt=new Date('2000-01-01');
 await assert.rejects(m.list('ExpiredList','b'),{name:'UnauthorizedError'});
 await assert.rejects(m.copy('ExpiredCopy','b','share-pop'),{name:'UnauthorizedError'});
 assert.ok(m.events.every(event=>!['GET-begin','PUT-begin','local-sign'].includes(event.kind)));
 assert.ok(m.events.filter(event=>event.kind==='lock').every(event=>event.key==='users:b'));
 assert.equal(m.data.get('sharedLibraryCopyReceipts').length,0);
});

test('expired shared material disappears and cannot be acquired; saved replay survives',async()=>{
 const m=model('normal'); const first=await m.copy('A','a','share-pop','saved');
 const expired=m.data.get('sharedLibraryItems').find(row=>row.id==='share-pop');expired.expiresAt=new Date(Date.now()-1000);
 const listed=await m.list('B','b');assert.deepEqual(Array.from(listed,row=>row.id),['share-distinct']);
 await assert.rejects(m.copy('B-copy','b','share-pop','new'),e=>e.code==='SHARED_SOURCE_UNAVAILABLE');
 const replay=await m.copy('A-retry','a','share-pop','saved');assert.equal(replay[0].id,first[0].id);
 assert.equal(m.data.get('libraryItems').filter(row=>row.userId==='a').length,1);
 assert.ok(!m.find('B-copy','PUT-begin'));
});

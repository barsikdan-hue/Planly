import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const file = new URL('../lib/server/auth/admin-audit.ts', import.meta.url);
const contractFile = new URL('../lib/contracts/admin-audit.ts', import.meta.url);
const routeFile = new URL('../app/api/admin/audit/route.ts', import.meta.url);
const ids = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000004',
];
const actor = 'synthetic-legacy-admin-opaque-id';
const target = 'synthetic-legacy-client-opaque-id';
const secret = 'fixture-untrusted-content@example.test';
class UnauthorizedError extends Error {}
class ForbiddenError extends Error {}
const fields = ['operationId','relatedOperationId','actorRef','subjectRef','targetUserRef','action','reason','outcome','occurredAt'];
const columns = Object.fromEntries(fields.map(x=>[x,x]));
function compile(url, deps) {
  assert.ok(existsSync(url), 'A06 audit contract/primitive/GET route must exist');
  const js = ts.transpileModule(readFileSync(url,'utf8'), {
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
  }).outputText;
  const exports = {};
  vm.runInNewContext('(function(require,exports){'+js+'\n})', {
    Date,URL,Request,Response,console:{error(){throw Error('raw logging forbidden')}},
  }, {filename:url.pathname})(id=>{
    if(Object.hasOwn(deps,id)) return deps[id];
    if(id==='node:crypto') return require(id);
    throw Error('unapproved import: '+id);
  },exports);
  return exports;
}
function fixture() {
  let records = [], writes = 0, attempted = 0, failInsert = false, forceCollision = false, dbError = false;
  const whereEq = (column,value) => row=>row[column]===value;
  const whereLt = (column,value) => row=>row[column]<value;
  const eq = (column,value) => column==='occurredAt'? row=>+row[column]===+value : whereEq(column,value);
  const lt = (column,value) => column==='occurredAt'? row=>+row[column]<+value : whereLt(column,value);
  const and = (...fns) => row=>fns.filter(Boolean).every(fn=>fn(row));
  const or = (...fns) => row=>fns.filter(Boolean).some(fn=>fn(row));
  const tx = {
    select(selection) {
      let predicate=()=>true, order=[];
      const query={
        from(table){assert.equal(table,columns);return query;},
        where(p){predicate=p??predicate;return query;},
        orderBy(...keys){order=keys;return query;},
        limit(n){
          if(dbError) throw Error(secret);
          return Promise.resolve(records.filter(predicate).sort((a,b)=>{
            for(const k of order){if(a[k]<b[k])return 1;if(a[k]>b[k])return -1;}return 0;
          }).slice(0,n).map(row=>selection?Object.fromEntries(Object.keys(selection).map(k=>[k,row[k]])):row));
        },
      };
      return query;
    },
    insert(table) {
      assert.equal(table,columns);
      return { values(row) { return { onConflictDoNothing() { return { returning() {
        if(failInsert) throw Error(secret);
        if(forceCollision || records.some(r=>r.operationId===row.operationId))return Promise.resolve([]);
        const value={...row,occurredAt:new Date('2026-12-25T06:00:00.123Z')};
        records.push(value);return Promise.resolve([{operationId:row.operationId}]);
      }}; }}; }};
    },
  };
  const requireAdmin = async (request, work) => {
    if(request.headers.get('x-fixture-role')==='USER') throw new ForbiddenError();
    if(request.headers.get('x-fixture-role')!=='ADMIN') throw new UnauthorizedError();
    const snapshot=[...records], oldWrites=writes;
    try{return await work(tx,actor);}
    catch(error){records=snapshot;writes=oldWrites;throw error;}
  };
  const contract=compile(contractFile,{});
  const mod=compile(file,{'drizzle-orm':{and,or,eq,lt,desc:x=>x},
    '../../../db/schema.ts':{adminAuditEvents:columns},
    './admin.ts':{withAdmin:requireAdmin},
    '../../contracts/admin-audit.ts':contract,
    './access.ts':{ForbiddenError},'./owner.ts':{UnauthorizedError}});
  const route=compile(routeFile,{'../../../../lib/server/auth/admin-audit.ts':mod,
    '../../../../lib/server/auth/access.ts':{ForbiddenError},
    '../../../../lib/server/auth/owner.ts':{UnauthorizedError}});
  const request=(role='ADMIN',query='')=>new Request('http://test.local/api/admin/audit'+query,{headers:{'x-fixture-role':role}});
  const event=(overrides={})=>({action:'USER_BLOCK',subjectId:target,reason:'OWNER_REQUEST',outcome:'DB_COMMITTED',...overrides});
  const mutate=(operationId, payload=event(), role='ADMIN')=>mod.withAuditedAdmin(request(role), operationId, async (callerTx,caller)=>{
    assert.equal(callerTx,tx);assert.equal(caller,actor);
    writes++;attempted++;
    return {result:'mutated',event:payload};
  });
  return {mod,route,request,mutate,event,records:()=>records,writes:()=>writes,attempted:()=>attempted,
    failInsert:()=>{failInsert=true;}, forceCollision:()=>{forceCollision=true;}, dbError:()=>{dbError=true;}};
}
test('A06 authenticated mutation records exactly one pseudonymous typed event and returns original result', async()=>{
  const f=fixture();
  assert.equal(await f.mutate(ids[0]),'mutated');
  const [row]=f.records();assert.equal(f.writes(),1);
  assert.equal(row.operationId,ids[0]);assert.equal(row.action,'USER_BLOCK');assert.equal(row.outcome,'DB_COMMITTED');
  for(const key of ['actorRef','subjectRef','targetUserRef'])assert.match(row[key],/^[a-f0-9]{64}$/);
  assert.equal(row.subjectRef,row.targetUserRef);
  assert.ok(!JSON.stringify(row).includes(actor));assert.ok(!JSON.stringify(row).includes(target));
});
test('A06 duplicate operation is rejected without repeating mutation; a racing unique conflict rolls back', async()=>{
  const f=fixture();await f.mutate(ids[0]);
  await assert.rejects(f.mutate(ids[0]),/ADMIN_AUDIT_OPERATION_CONFLICT/);
  assert.equal(f.attempted(),1);assert.equal(f.writes(),1);assert.equal(f.records().length,1);
  const g=fixture();g.forceCollision();
  await assert.rejects(g.mutate(ids[1]),/ADMIN_AUDIT_OPERATION_CONFLICT/);
  assert.equal(g.attempted(),1);assert.equal(g.writes(),0);assert.equal(g.records().length,0);
});
test('A06 missing/invalid event or insert failure rolls back the domain mutation', async()=>{
  for(const invalid of [undefined, {...{action:'USER_BLOCK',subjectId:target,reason:'OWNER_REQUEST',outcome:'DB_COMMITTED'},raw:secret},
    {action:'USER_BLOCK',subjectId:target,reason:secret,outcome:'DB_COMMITTED'},
    {action:'USER_BLOCK',subjectId:target,reason:'OWNER_REQUEST',outcome:'UNKNOWN'},
    {action:'USER_DELETE',subjectId:target,reason:'OWNER_REQUEST',outcome:'DB_COMMITTED'}]){
    const f=fixture();
    if(invalid===undefined) await assert.rejects(f.mod.withAuditedAdmin(f.request(),ids[0],async()=>({result:true})),/ADMIN_AUDIT_INVALID/);
    else await assert.rejects(f.mutate(ids[0],invalid),/ADMIN_AUDIT_INVALID/);
    assert.equal(f.records().length,0);assert.equal(f.writes(),0);
  }
  const f=fixture();f.failInsert();
  await assert.rejects(f.mutate(ids[0]),/ADMIN_AUDIT_UNAVAILABLE/);
  assert.equal(f.writes(),0);assert.equal(f.records().length,0);
});
test('A06 outcomes distinguish database mutation, no-change and external pending', async()=>{
  const f=fixture();
  await f.mutate(ids[0],f.event({outcome:'NO_CHANGE'}));
  await f.mutate(ids[1],f.event({action:'USER_DELETE',outcome:'CLEANUP_PENDING'}));
  await f.mutate(ids[2],f.event({action:'POST_RESCHEDULE',subjectId:'target-internal-1',targetUserId:target,reason:'SCHEDULE_CHANGE',outcome:'QUEUE_RECONCILE_PENDING'}));
  await f.mod.recordAdminAuditObservation(f.request(),ids[3],ids[2],
    f.event({action:'POST_RESCHEDULE',subjectId:'target-internal-1',targetUserId:target,reason:'SCHEDULE_CHANGE',outcome:'UNKNOWN'}));
  assert.deepEqual(f.records().map(x=>x.outcome),['NO_CHANGE','CLEANUP_PENDING','QUEUE_RECONCILE_PENDING','UNKNOWN']);
  assert.equal(f.records()[3].relatedOperationId,ids[2]);assert.equal(f.writes(),3);
});
test('A06 role denied before mutation and GET returns safe no-store errors', async()=>{
  const f=fixture();
  await assert.rejects(f.mutate(ids[0],f.event(),'USER'),ForbiddenError);
  assert.equal(f.writes(),0);assert.equal(f.records().length,0);
  for(const [role,status] of [['USER',403],['ANON',401]]){
    const res=await f.route.GET(f.request(role));
    assert.equal(res.status,status);assert.match(res.headers.get('cache-control'),/no-store/);
    assert.ok(!(await res.text()).includes(secret));
  }
  f.dbError();const res=await f.route.GET(f.request());
  assert.equal(res.status,500);assert.ok(!(await res.text()).includes(secret));
});
test('A06 GET page bounded, stable same-millisecond tie cursor and explicit filter', async()=>{
  const f=fixture();
  await f.mutate(ids[0]);await f.mutate(ids[1],f.event({action:'USER_RESTORE'}));await f.mutate(ids[2]);
  const first=await f.route.GET(f.request('ADMIN','?limit=1&action=USER_BLOCK'));
  assert.equal(first.status,200);assert.match(first.headers.get('cache-control'),/no-store/);
  const a=await first.json();assert.equal(a.events.length,1);assert.equal(a.events[0].operationId,ids[2]);
  assert.ok(a.nextCursor);assert.ok(!JSON.stringify(a).includes(actor));assert.ok(!JSON.stringify(a).includes(target));
  const second=await f.route.GET(f.request('ADMIN','?limit=1&action=USER_BLOCK&cursor='+encodeURIComponent(a.nextCursor)));
  const b=await second.json();assert.equal(b.events.length,1);assert.equal(b.events[0].operationId,ids[0]);assert.equal(b.nextCursor,null);
  for(const q of ['?limit=101','?limit=0','?limit=1&limit=2','?action=SECRET','?cursor=invalid','?userId=forged','?unknown=x']){
    const res=await f.route.GET(f.request('ADMIN',q));assert.equal(res.status,400,q);
  }
});

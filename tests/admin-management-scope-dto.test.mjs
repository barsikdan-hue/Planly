// Actual page + actual admin user API/service under explicit synthetic DB doubles.
// Real Drizzle SQL compilation, no network/DB connector, no credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as orm from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as schema from '../db/schema.ts';
import * as zod from 'zod';
import * as jsx from 'react/jsx-runtime';
const dialect=new PgDialect(), root=new URL('../',import.meta.url);
const never=()=>{throw new Error('Unexpected non-fixture operation');};
function load(path, imports, env={}) {
  const output=ts.transpileModule(fs.readFileSync(new URL(path,root),'utf8'),{fileName:path,reportDiagnostics:true,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ESNext,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}});
  assert.equal(output.diagnostics?.filter(item=>item.category===ts.DiagnosticCategory.Error).length,0);
  const compiled={exports:{}};
  vm.compileFunction(output.outputText,['module','exports','require','process'],{filename:path})(compiled,compiled.exports,spec=>{
    assert.ok(Object.hasOwn(imports,spec),`unexpected import ${spec}`);return imports[spec];
  },{env});return compiled.exports;
}
const ownerEmail='owner@example.test';
function fixture({ mode='TEST', features='ENFORCED', actor='admin', actorRole='ADMIN', actorState='ACTIVE', actorInitialized=true, paidThrough=new Date('2099-01-01T00:00:00Z'), verifiedAt=new Date('2026-01-01T00:00:00Z'), manualExpires=null }={}) {
  const make=(id,role='USER',authInitialized=true,email=id+'@example.test')=>({id,email,displayName:'fixture '+id,role,authInitialized,accessState:'ACTIVE',accessExpiresAt:null,createdAt:new Date('2026-01-01T00:00:00Z')});
  const rows=[make('admin','ADMIN'),make('second-admin','ADMIN'),make('owner','USER',true,ownerEmail),make('uninitialized','USER',false),make('agent'),make('other')];
  Object.assign(rows[0],{role:actorRole,accessState:actorState,authInitialized:actorInitialized});Object.assign(rows.find(r=>r.id==='agent'),{accessExpiresAt:manualExpires});
  const state={rows,mode,features,paidThrough,verifiedAt,queries:[],writes:0};
  function matches(row,condition){
    if(!condition)return true;
    const {sql,params}=dialect.sqlToQuery(condition);
    // Recognize exact generated predicates; no fake blanket authorization.
    const clauses=[[/"users"\."id" = \$(\d+)/,(r,v)=>r.id===v],[/"users"\."id" <> \$(\d+)/,(r,v)=>r.id!==v],[/"users"\."role" = \$(\d+)/,(r,v)=>r.role===v],[/"users"\."auth_initialized" = \$(\d+)/,(r,v)=>r.authInitialized===v],[/lower\(trim\("users"\."email"\)\) <> \$(\d+)/,(r,v)=>r.email.trim().toLowerCase()!==v]];
    return clauses.every(([pattern,compare])=>{const m=pattern.exec(sql);return !m||compare(row,params[Number(m[1])-1]);});
  }
  const tx={select(columns){let table,condition;const joins=[];const q={from(t){table=t;return q;},where(c){condition=c;return q;},leftJoin(t,expr){joins.push({table:t,query:dialect.sqlToQuery(expr)});return q;},groupBy(){return q;},orderBy(){return q;},limit(){return q;},for(){return q;},then(resolve,reject){try{
    let records;
    if(table===schema.accountDeletionTasks)records=[{count:0}];
    else if(table===schema.billingInvoices)records=[{userId:'agent',status:'PENDING',count:1},{userId:'agent',status:'CONFIRMED',count:2}];
    else if(table===schema.users&&Object.hasOwn(columns,'verifiedAt'))records=[{userId:'agent',verifiedAt:state.verifiedAt,paidThrough:state.paidThrough}];
    else if(table===schema.users)records=rows.filter(row=>matches(row,condition)).map(row=>Object.fromEntries(Object.keys(columns).map(key=>[key,row[key]])));
    else never();
    state.queries.push({columns:Object.keys(columns),query:condition?dialect.sqlToQuery(condition):null,joins,count:records.length});resolve(records);
  }catch(e){reject(e);}}};return q;},update(table){assert.equal(table,schema.users);return {set(values){return {where(condition){state.writes++;for(const row of rows.filter(r=>matches(r,condition)))Object.assign(row,values);}};}};}};
  const config={readM2Features:()=>({kind:features})};
  const scopeImports={'drizzle-orm':orm,'../../../db/schema.ts':schema,'../env.ts':{getOwnerEmail:()=>ownerEmail}};
  const scopePath='lib/server/auth/managed-user-scope.ts';
  const scope=fs.existsSync(new URL(scopePath,root))?load(scopePath,scopeImports):{};
  const manualPath='lib/manual-access.ts';
  const manual=load(manualPath,{});
  const service=load('lib/server/auth/user-management.ts',{'node:crypto':{randomUUID},'drizzle-orm':orm,zod,'../../../db/schema.ts':schema,'./account-config.ts':config,'../env.ts':{getOwnerEmail:()=>ownerEmail},'./managed-user-scope.ts':scope,'../../manual-access.ts':manual,'./access.ts':{ForbiddenError:class extends Error{},rejectIdentityPayload:()=>{},setUserAccessStateInTransaction:async(_tx,id,accessState)=>{state.writes++;rows.find(r=>r.id===id).accessState=accessState;}},'./admin.ts':{withAdmin:(_r,action)=>action(tx,actor)},'./admin-audit.ts':{withAuditedAdmin:async(_r,id,action)=>{assert.match(id,/^[a-f0-9-]{36}$/);const {result,event}=await action(tx,actor);assert.equal(event.subjectId,'agent');return result;}},'./owner.ts':{UnauthorizedError:class extends Error{}},'./password-reset.ts':{issuePasswordReset:never},'./account-deletion.ts':{AccountDeletionConflictError:class extends Error{},prepareAccountDeletion:never}},{LENTARO_BILLING_MODE:mode});
  const api=load('app/api/admin/users/[id]/route.ts',{'../../../../../lib/server/auth/user-management.ts':service});
  const listApi=load('app/api/admin/users/route.ts',{'../../../../lib/server/auth/user-management.ts':service});
  const page=load('app/admin/users/[id]/page.tsx',{'drizzle-orm':orm,'next/navigation':{redirect:path=>{throw new Error('redirect:'+path);}},'../../../../db/index':{getDb:()=>tx},'../../../../db/schema':schema,'../../../../lib/server/auth/next-owner':{requireOwner:async()=>({id:actor})},'../../../../lib/server/auth/managed-user-scope':scope,'../../../../lib/server/auth/managed-user-scope.ts':scope,'../../../../components/planner/managed-user-posts':{ManagedUserPosts:()=>null},'react/jsx-runtime':jsx,'../users.css':{}});
  return {state,async list(){const response=await listApi.GET(new Request('https://fixture.test/api/admin/users'));assert.equal(response.status,200);return (await response.json()).users.find(row=>row.id==='agent');},async change(action){const response=await api.POST(new Request('https://fixture.test/api/admin/users/agent',{method:'POST',body:JSON.stringify(action)}),{params:Promise.resolve({id:'agent'})});assert.equal(response.status,200);return (await response.json()).user;},open:id=>page.default({params:Promise.resolve({id})})};
}

test('actual admin API block and restore return the same authoritative M2 billing shape and current paid period',async()=>{
  const f=fixture(), before=await f.list();
  assert.deepEqual(before.billing,{mode:'TEST',emailVerified:true,paidThrough:'2099-01-01T00:00:00.000Z',pending:1,confirmed:2});
  const blocked=await f.change({action:'block'});
  assert.deepEqual(blocked.billing,before.billing);assert.equal(blocked.accessState,'BLOCKED');
  assert.deepEqual(blocked.effectiveAccess,{canPublish:false,reason:'ACCOUNT_BLOCKED'});
  f.state.paidThrough=new Date('2099-02-01T00:00:00Z');
  const restored=await f.change({action:'restore'});
  assert.equal(restored.billing.paidThrough,'2099-02-01T00:00:00.000Z');assert.deepEqual(restored.effectiveAccess,{canPublish:true,reason:'ALLOWED'});
  assert.deepEqual(restored,await f.list());
});
test('effective account rights distinguish unpaid, email, manual expiry, unavailable configuration and legacy',async()=>{
  for(const [options,reason] of [[{paidThrough:null},'SUBSCRIPTION_REQUIRED'],[{verifiedAt:null},'EMAIL_UNVERIFIED'],[{manualExpires:new Date('2000-01-01')},'MANUAL_ACCESS_EXPIRED'],[{mode:'INVALID'},'BILLING_UNAVAILABLE'],[{features:'CONFIG_UNAVAILABLE'},'BILLING_UNAVAILABLE']]){
    const f=fixture(options), row=await f.list();assert.deepEqual(row.effectiveAccess,{canPublish:false,reason});
  }
  const unpaid=fixture({paidThrough:null,manualExpires:new Date('2000-01-01')});const unlimited=await unpaid.change({action:'unlimited'});assert.equal(unlimited.accessExpiresAt,null);assert.equal(unlimited.billing.paidThrough,null);assert.deepEqual(unlimited.effectiveAccess,{canPublish:false,reason:'SUBSCRIPTION_REQUIRED'});
  const legacy=await fixture({features:'LEGACY'}).list();assert.equal(Object.hasOwn(legacy,'billing'),false);assert.deepEqual(legacy.effectiveAccess,{canPublish:true,reason:'ALLOWED'});
});
test('direct ADMIN card rejects a USER, blocked or uninitialized actor before selecting any target identity',async()=>{
  for(const options of [{actorRole:'USER'},{actorState:'BLOCKED'},{actorInitialized:false}]){
    const f=fixture(options);await assert.rejects(f.open('agent'),/redirect:/);
    assert.equal(f.state.queries.some(q=>q.columns.includes('email')&&q.columns.includes('displayName')),false);
  }
});
test('direct ADMIN card is scoped to initialized USER excluding actor, other ADMIN, configured owner, uninitialized and unknown',async()=>{
  const f=fixture();
  for(const id of ['admin','second-admin','owner','uninitialized','missing'])await assert.rejects(f.open(id),/redirect:/);
  const targetReads=f.state.queries.filter(q=>q.columns.includes('email')&&q.columns.includes('displayName'));
  assert.ok(targetReads.every(q=>q.count===0),'forbidden identity must not be returned by query');
  const result=await f.open('agent');assert.equal(result.props.userId,'agent');assert.equal(result.props.displayName,'fixture agent');
});

test('ADMIN billing projection scopes both entitlement join and invoice counts to exact selected mode',async()=>{
  for(const mode of ['TEST','LIVE']){
    const f=fixture({mode}),row=await f.list();assert.equal(row.billing.mode,mode);
    const entitlement=f.state.queries.flatMap(q=>q.joins).find(j=>j.table===schema.billingEntitlements);
    assert.match(entitlement.query.sql,/"billing_entitlements"\."mode" = \$/);assert.ok(entitlement.query.params.includes(mode));
    const invoices=f.state.queries.find(q=>q.columns.includes('count')&&q.columns.includes('status'));
    assert.match(invoices.query.sql,/"billing_invoices"\."mode" = \$/);assert.ok(invoices.query.params.includes(mode));
    assert.ok(!entitlement.query.params.includes(mode==='LIVE'?'TEST':'LIVE'));
    assert.ok(!invoices.query.params.includes(mode==='LIVE'?'TEST':'LIVE'));
  }
});

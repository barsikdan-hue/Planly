// Exact existing admin HTTP handlers, lifecycle primitives and audit wrapper,
// executed with one in-memory transaction and deny-all external dependencies.
// This tests wiring/rollback, not a native PostgreSQL commit or authorization.
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
const never=()=>{throw new Error('Unexpected non-fixture operation');};
const source=path=>readFile(new URL('../../'+path,import.meta.url),'utf8');
const table=name=>new Proxy({name},{get:(_,key)=>key==='name'?name:key==='then'?undefined:{table:name,key}});
const schema=Object.fromEntries(['users','sessions','passwordResetTokens','accountActionTokens','accountMailOutbox','accountEmailVerifications','billingEntitlements','billingInvoices','testTrialGrants','accountDeletionTasks','mediaUploadIntents','publications','vkVideoPublicationStages','mediaAssets','userInvitations','loginRateLimits','adminAuditEvents'].map(name=>[name,table(name)]));
const actor='synthetic-admin',target='synthetic-agent',targetEmail='agent@example.test',ownerEmail='owner@example.test';
const marker='SYNTHETIC_PRIVATE_ERROR_MARKER';
const eq=(a,b)=>row=>row[a.key]===b;
const ne=(a,b)=>row=>row[a.key]!==b;
const and=(...checks)=>row=>checks.filter(Boolean).every(fn=>fn(row));
const or=(...checks)=>row=>checks.filter(Boolean).some(fn=>fn(row));
const gt=(a,b)=>row=>row[a.key]>b;
const lte=(a,b)=>row=>row[a.key]<=b;
const lt=(a,b)=>row=>row[a.key]<b;
const isNull=a=>row=>row[a.key]===null;
const inArray=(a,vs)=>row=>vs.includes(row[a.key]);
const desc=a=>a, count=()=>({count:true});
function sql(chunks,...values){
  const text=chunks.join('?');
  if(values[0]===schema.vkVideoPublicationStages){
    const [stage,pub,requestedUser]=values;
    assert.equal(values.length,3);assert.equal(stage,schema.vkVideoPublicationStages);assert.equal(pub,schema.publications);
    assert.match(text.replace(/\s+/g,' '),/exists \(select 1 from \? inner join \? on "vk_video_publication_stages"\."publication_id" = "publications"\."id" where "publications"\."user_id" = \?\)/);
    return {stageOwner:requestedUser};
  }
  if(/exists \(select 1/.test(text))return {answer:false};
  if(/\+\s*1/.test(text))return {increment:values[0].key};
  if(/lower\(/.test(text)){
    const [column,value]=values;
    return row=>text.includes('<>')?row[column.key].trim().toLowerCase()!==value:row[column.key].trim().toLowerCase()===value;
  }
  return never();
}
const drizzle={eq,ne,and,or,gt,lte,lt,isNull,inArray,desc,count,sql};
class UnauthorizedError extends Error {}
async function fixture(){
  const data=Object.fromEntries(Object.keys(schema).map(k=>[k,[]]));
  data.users.push(
    {id:actor,email:'admin@example.test',displayName:'Fixture ADMIN',role:'ADMIN',authInitialized:true,accessState:'ACTIVE',accessExpiresAt:null,sessionVersion:1,createdAt:new Date()},
    {id:target,email:targetEmail,displayName:'Fixture USER',role:'USER',authInitialized:true,accessState:'ACTIVE',accessExpiresAt:null,sessionVersion:1,createdAt:new Date()},
  );
  data.sessions.push({userId:target,id:'fixture-session'});
  let failAudit=false,transactions=0,external=0,legal=true;
  // The new named export must link, but this explicitly LEGACY fixture must
  // never access TEST trial storage; that behavior is covered in native tests.
  const rows=t=>{assert.notEqual(t,schema.testTrialGrants,'LEGACY fixture must not access TEST trial grants');assert.ok(Object.hasOwn(data,t.name));return data[t.name];};
  const view=(r,shape)=>shape?Object.fromEntries(Object.entries(shape).map(([field,column])=>[field,Object.hasOwn(column,'answer')?column.answer:column.stageOwner!==undefined?data.publications.some(p=>p.userId===column.stageOwner&&data.vkVideoPublicationStages.some(s=>s.publicationId===p.id)):column.count?1:r[column.key]])):{...r};
  const tx={
    select(shape){let target,predicate=()=>true,limit;return {from(t){target=t;return this;},where(p){predicate=p;return this;},limit(n){limit=n;return this;},orderBy(){return this;},for(kind){assert.equal(kind,'update');return this;},then(ok,bad){return Promise.resolve().then(()=>rows(target).filter(predicate).slice(0,limit??Infinity).map(r=>view(r,shape))).then(ok,bad);}};},
    update(t){return {set(values){return {async where(predicate){for(const row of rows(t).filter(predicate))for(const [key,value] of Object.entries(values)){if(value?.increment)row[key]++;else row[key]=value;}}};}};},
    delete(t){return {async where(predicate){data[t.name]=rows(t).filter(r=>!predicate(r));}};},
    insert(t){return {values(value){let run=false;const execute=()=>Promise.resolve().then(()=>{
      assert.equal(run,false);run=true;
      if(t===schema.adminAuditEvents){if(failAudit)throw new Error(marker);if(rows(t).some(r=>r.operationId===value.operationId))return [];value={...value,occurredAt:new Date()};}
      if(t===schema.userInvitations)value={...value,status:'PENDING'};
      rows(t).push({...value});return [value];
    });return {then(ok,bad){return execute().then(ok,bad);},onConflictDoNothing(){return this;},returning(shape){return execute().then(rs=>rs.map(r=>view(r,shape)));}};}};},
  };
  const ctx=vm.createContext({Error,Date,JSON,Request,Response,Headers,URL,Buffer,Uint8Array,process:{env:{}},fetch:()=>{external++;return never();}});
  function stub(spec,values){return new vm.SyntheticModule(Object.keys(values),function(){for(const [k,v] of Object.entries(values))this.setExport(k,v);},{context:ctx,identifier:spec});}
  async function load(path,deps){const m=new vm.SourceTextModule(stripTypeScriptTypes(await source(path),{mode:'strip'}),{context:ctx,identifier:path,importModuleDynamically:never});await m.link(spec=>{assert.ok(Object.hasOwn(deps,spec),'Unexpected import: '+spec);return deps[spec] instanceof vm.Module?deps[spec]:stub(spec,deps[spec]);});await m.evaluate();return m;}
  const common={'node:crypto':{createHash,randomBytes,randomUUID},'drizzle-orm':drizzle,'../../../db/index.ts':{getDb:never},'../../../db/schema.ts':schema,'../env.ts':{getOwnerEmail:()=>ownerEmail},'./password.ts':{hashOwnerPassword:never,verifyOwnerPassword:never},'zod':{z,ZodError:z.ZodError}};
  const manual=await load('lib/manual-access.ts',{});
  const access=await load('lib/server/auth/access.ts',{...common,'../../manual-access.ts':manual});
  const admin={withAdmin:async(request,fn)=>{
    const role=request.headers.get('x-fixture-role');
    if(role!=='ADMIN')throw role==='USER'?new access.namespace.ForbiddenError():new UnauthorizedError();
    transactions++;
    const snapshot=structuredClone(data);
    try{return await fn(tx,actor);}catch(error){Object.assign(data,snapshot);throw error;}
  }};
  const contract=await load('lib/contracts/admin-audit.ts',{});
  const audit=await load('lib/server/auth/admin-audit.ts',{...common,'./admin.ts':admin,'../../contracts/admin-audit.ts':contract});
  const resetHelper=await load('lib/server/auth/reset-capabilities.ts',common);
  const reset=await load('lib/server/auth/password-reset.ts',{...common,'./reset-capabilities.ts':resetHelper});
  const deletion=await load('lib/server/auth/account-deletion.ts',{...common,'./accept-synthetic-enrollment.ts':{readAcceptSyntheticScope:()=>null},'../storage.ts':{getObjectStorage:()=>{external++;return never();}},'../scheduler/queue.ts':{removePublicationJobConfirmed:()=>{external++;return never();}}});
  const scope=await load('lib/server/auth/managed-user-scope.ts',common);
  const features={readM2Features:()=>({kind:'LEGACY'}),readAccountMailConfig:never};
  const owners={'./owner.ts':{UnauthorizedError}};
  const users=await load('lib/server/auth/user-management.ts',{...common,...owners,'./account-config.ts':features,'./managed-user-scope.ts':scope,'../../manual-access.ts':manual,'./access.ts':access,'./admin.ts':admin,'./admin-audit.ts':audit,'./password-reset.ts':reset,'./account-deletion.ts':deletion});
  const accountContract=await load('lib/contracts/account.ts',{'zod':common.zod});
  const invites=await load('lib/server/auth/invitations.ts',{...common,'../../contracts/account.ts':accountContract,'./admin.ts':admin,'./admin-audit.ts':audit,'./access.ts':access,'./session.ts':{createSessionInTransaction:never},'./account-email-lock.ts':{lockAccountEmail:async(actual)=>assert.equal(actual,tx)},'./account-actions.ts':{queueAccountAction:never},'./account-config.ts':features,'./legal.ts':{evidence:z.any(),legalEvidenceInput:z.any(),enrollmentReceipt:never,acceptSyntheticEnrollmentReceipt:never,LegalUnavailable:class extends Error{},legalDocuments:()=>legal?{}:null},'./accept-synthetic-enrollment.ts':{readAcceptSyntheticScope:()=>null,isReservedSyntheticEmail:()=>false,acceptSyntheticInviteAllowed:never}});
  const invHttp=await load('lib/server/auth/invitation-http.ts',{'zod':common.zod,'./access.ts':access,...owners,'./invitations.ts':invites});
  const userRoute=await load('app/api/admin/users/[id]/route.ts',{'../../../../../lib/server/auth/user-management.ts':users});
  const invRoute=await load('app/api/admin/invitations/route.ts',{'../../../../lib/server/auth/invitations.ts':invites,'../../../../lib/server/auth/invitation-http.ts':invHttp});
  const revokeRoute=await load('app/api/admin/invitations/[id]/route.ts',{'../../../../../lib/server/auth/invitations.ts':invites,'../../../../../lib/server/auth/invitation-http.ts':invHttp});
  const request=(path,method,body,role='ADMIN')=>new Request('https://fixture.example.test'+path,{method,headers:{'x-fixture-role':role,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const change=(body,role='ADMIN')=>userRoute.namespace.POST(request('/api/admin/users/'+target,'POST',body,role),{params:Promise.resolve({id:target})});
  const create=(email='invite@example.test',role='ADMIN')=>invRoute.namespace.POST(request('/api/admin/invitations','POST',{email},role));
  const revoke=(id,role='ADMIN')=>revokeRoute.namespace.DELETE(request('/api/admin/invitations/'+id,'DELETE',null,role),{params:Promise.resolve({id})});
  return {data,change,create,revoke,readInvites:()=>invRoute.namespace.GET(request('/api/admin/invitations','GET')),fail:()=>{failAudit=true;},unfail:()=>{failAudit=false;},disableLegal:()=>{legal=false;},counts:()=>({transactions,external}),user:()=>data.users.find(r=>r.id===target)};
}
const userRef=id=>createHash('sha256').update('lentaro-admin-audit-v1\0USER\0'+id).digest('hex');
const inviteRef=id=>createHash('sha256').update('lentaro-admin-audit-v1\0INVITATION\0'+id).digest('hex');
function checkEvents(f,expected){
  const events=f.data.adminAuditEvents;
  assert.equal(events.length,expected.length);
  assert.deepEqual(events.map(r=>[r.action,r.outcome]),expected);
  assert.equal(new Set(events.map(r=>r.operationId)).size,events.length);
  for(const row of events){
    assert.equal(row.actorRef,userRef(actor));assert.equal(row.relatedOperationId,null);
    assert.match(row.operationId,/^[a-f0-9-]{36}$/);
    assert.deepEqual(Object.keys(row).sort(),['action','actorRef','occurredAt','operationId','outcome','reason','relatedOperationId','subjectRef','targetUserRef'].sort());
  }
}
test('real admin lifecycle route wires all existing actions and truthful outcomes to one journal',async()=>{
  const f=await fixture();
  for(const action of ['block','block','restore','restore','expire','unlimited']){
    const response=await f.change({action,...(action==='expire'?{expiresAt:'2030-01-01T00:00:00Z'}:{})});
    assert.equal(response.status,200);assert.ok((await response.json()).user);
  }
  assert.equal(f.user().accessExpiresAt,null);assert.equal(f.user().sessionVersion,3);
  const reset=await f.change({action:'reset-password'});assert.equal(reset.status,200);
  const resetBody=await reset.json();assert.match(resetBody.resetToken,/^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.data.passwordResetTokens.length,1);
  const deleted=await f.change({action:'delete',confirmedEmail:targetEmail});assert.equal(deleted.status,200);
  const deletedBody=await deleted.json();assert.equal(deletedBody.deleted,true);assert.equal(deletedBody.cleanupPending,true);
  assert.equal(f.data.accountDeletionTasks.length,1);assert.equal(f.data.accountDeletionTasks[0].id,deletedBody.deletionId);assert.equal(f.user(),undefined);
  checkEvents(f,[['USER_BLOCK','DB_COMMITTED'],['USER_BLOCK','NO_CHANGE'],['USER_RESTORE','DB_COMMITTED'],['USER_RESTORE','NO_CHANGE'],
    ['USER_SET_EXPIRY','DB_COMMITTED'],['USER_UNLIMITED','DB_COMMITTED'],['USER_RESET_PASSWORD','DB_COMMITTED'],['USER_DELETE','CLEANUP_PENDING']]);
  assert.ok(f.data.adminAuditEvents.every(row=>row.subjectRef===userRef(target)&&row.targetUserRef===row.subjectRef&&row.reason==='OWNER_REQUEST'));
  const journal=JSON.stringify(f.data.adminAuditEvents);
  assert.ok(!journal.includes(resetBody.resetToken)&&!journal.includes(targetEmail)&&!journal.includes(deletedBody.deletionId));
  assert.deepEqual(f.counts(),{transactions:8,external:0});
});
test('delete returns a safe 409 only for owned retained VK history, without cleanup, success audit or external action',async()=>{
  for(const own of [true,false]){
    const f=await fixture(),other='unrelated-synthetic-user';
    f.data.publications.push({id:'sensitive-publication',userId:own?target:other,status:'FAILED',providerErrorCode:null});
    // Copied scope alone never identifies the holder; follow the publication FK.
    f.data.vkVideoPublicationStages.push({publicationId:'sensitive-publication',userId:own?other:target});
    const before=structuredClone(f.data);
    const response=await f.change({action:'delete',confirmedEmail:targetEmail});
    assert.equal(response.status,own?409:200);
    if(own){
      const body=await response.json();assert.match(body.error,/VK/);
      assert.ok(!body.error.includes(targetEmail)&&!body.error.includes('sensitive-publication'));
      assert.deepEqual(f.data,before);checkEvents(f,[]);
    }else{checkEvents(f,[['USER_DELETE','CLEANUP_PENDING']]);}
    assert.equal(f.counts().external,0);
  }
});
test('existing invite create/revoke routes record only stable internal ID refs; expiry normalization and no-change distinguished',async()=>{
  const f=await fixture();
  const response=await f.create();assert.equal(response.status,201);const invitation=await response.json();
  assert.match(invitation.token,/^[A-Za-z0-9_-]{43}$/);
  assert.equal((await f.revoke(invitation.id)).status,200);assert.equal(f.data.userInvitations[0].status,'REVOKED');
  assert.equal((await f.revoke(invitation.id)).status,200);
  const expired=await (await f.create('expired@example.test')).json();
  f.data.userInvitations.find(r=>r.id===expired.id).expiresAt=new Date(0);
  assert.equal((await f.revoke(expired.id)).status,200);assert.equal(f.data.userInvitations.find(r=>r.id===expired.id).status,'EXPIRED');
  assert.equal((await f.readInvites()).status,200);
  checkEvents(f,[['INVITATION_CREATE','DB_COMMITTED'],['INVITATION_REVOKE','DB_COMMITTED'],['INVITATION_REVOKE','NO_CHANGE'],['INVITATION_CREATE','DB_COMMITTED'],['INVITATION_REVOKE','DB_COMMITTED']]);
  assert.ok(f.data.adminAuditEvents.every(row=>row.targetUserRef===null&&row.reason==='INVITE_MANAGEMENT'));
  assert.ok(f.data.adminAuditEvents.slice(0,3).every(row=>row.subjectRef===inviteRef(invitation.id)));
  const journal=JSON.stringify(f.data.adminAuditEvents);assert.ok(!journal.includes(invitation.token)&&!journal.includes(invitation.email)&&!journal.includes(invitation.id));
  assert.equal(f.counts().external,0);
});
test('journal append failure rolls back every existing admin mutation, never leaks or invokes provider',async()=>{
  for(const action of ['block','restore','expire','unlimited','reset-password','delete']){
    const f=await fixture();
    if(action==='restore')f.user().accessState='BLOCKED';
    const before=structuredClone(f.data);
    f.fail();const response=await f.change({action,...(action==='delete'?{confirmedEmail:targetEmail}:action==='expire'?{expiresAt:'2030-01-01T00:00:00Z'}:{})});
    assert.equal(response.status,500,action);assert.ok(!(await response.text()).includes(marker));assert.deepEqual(f.data,before);assert.equal(f.counts().external,0);
  }
  const f=await fixture();
  f.fail();const rejected=await f.create();assert.equal(rejected.status,500);assert.ok(!(await rejected.text()).includes(marker));assert.equal(f.data.userInvitations.length,0);
  f.unfail();const invitation=await (await f.create()).json();const before=structuredClone(f.data);
  f.fail();const revoke=await f.revoke(invitation.id);assert.equal(revoke.status,500);assert.deepEqual(f.data,before);assert.ok(!(await revoke.text()).includes(marker));
  assert.equal(f.counts().external,0);
});
test('denied or rejected admin operations do not commit a fictional success',async()=>{
  const f=await fixture();
  assert.equal((await f.change({action:'block'},'USER')).status,403);
  assert.equal((await f.change({action:'delete',confirmedEmail:'wrong@example.test'})).status,403);
  assert.equal((await f.create('denied@example.test','USER')).status,403);
  assert.equal((await f.revoke('missing')).status,404);
  f.disableLegal();assert.equal((await f.create()).status,503);
  assert.equal(f.data.adminAuditEvents.length,0);assert.equal(f.data.accountDeletionTasks.length,0);assert.equal(f.user().accessState,'ACTIVE');
  assert.equal(f.data.userInvitations.length,0);assert.equal(f.counts().external,0);
});

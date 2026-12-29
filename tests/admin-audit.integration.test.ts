import './helpers/require-disposable-fixture.ts';
// Real PostgreSQL verification, deliberately admitted only by the existing
// disposable fixture gate. Never run this against the real environment.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { getDb, closeDb } from '../db/index.ts';
import { accountEmailVerifications, adminAuditEvents, users } from '../db/schema.ts';
import { createOwnerSession } from '../lib/server/auth/session.ts';
import { adminAuditUserRef, recordAdminAuditObservation, withAuditedAdmin } from '../lib/server/auth/admin-audit.ts';
import { GET } from '../app/api/admin/audit/route.ts';

const db=getDb();
const actor=randomUUID(),subject=randomUUID(),emailSuffix=randomUUID();
let initialized=false;
async function setup(){
  if(initialized)return;
  await db.insert(users).values([
    {id:actor,email:'admin-audit-'+emailSuffix+'@example.test',displayName:'Fixture ADMIN',role:'ADMIN',accessState:'ACTIVE',authInitialized:true},
    {id:subject,email:'admin-audit-client-'+emailSuffix+'@example.test',displayName:'Fixture USER',role:'USER',accessState:'ACTIVE',authInitialized:true},
  ]);
  await db.insert(accountEmailVerifications).values({userId:subject,verifiedAt:new Date()});
  initialized=true;
}
after(async()=>{
  if(initialized){
    await db.delete(users).where(eq(users.id,subject));
    await db.delete(users).where(eq(users.id,actor));
  }
  // Audit rows intentionally survive; the disposable database is torn down
  // by its harness. No audit cleanup via DELETE/TRUNCATE.
  await closeDb();
});
function request(token:string,query=''){
  return new Request('http://planly.test/api/admin/audit'+query,{headers:{cookie:'planly_session='+token}});
}
const event={action:'USER_BLOCK',subjectId:subject,reason:'OWNER_REQUEST',outcome:'DB_COMMITTED'} as const;

test('native audit rolls back domain change on invalid event; valid event is atomic, duplicate ID cannot mutate, read access is ADMIN only',async()=>{
  await setup();
  const token=await createOwnerSession(actor), userToken=await createOwnerSession(subject);
  const op=randomUUID();
  await assert.rejects(withAuditedAdmin(request(token),op,async tx=>{
    await tx.update(users).set({displayName:'Rolled back'}).where(eq(users.id,subject));
    // Invalid semantic outcome is rejected after the domain change.
    return {result:true,event:{...event,action:'USER_DELETE'}};
  }),/ADMIN_AUDIT_INVALID/);
  assert.equal((await db.select().from(users).where(eq(users.id,subject)))[0].displayName,'Fixture USER');
  assert.equal((await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.operationId,op))).length,0);
  assert.equal(await withAuditedAdmin(request(token),op,async tx=>{
    await tx.update(users).set({accessState:'BLOCKED'}).where(eq(users.id,subject));
    return {result:'committed',event};
  }),'committed');
  const [row]=await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.operationId,op));
  assert.equal(row.actorRef,adminAuditUserRef(actor));
  assert.equal(row.targetUserRef,adminAuditUserRef(subject));
  assert.equal(row.outcome,'DB_COMMITTED');
  await assert.rejects(withAuditedAdmin(request(token),op,async()=>assert.fail('duplicate reached domain work')),/ADMIN_AUDIT_OPERATION_CONFLICT/);
  // Blocked subject token is unauthorized; an independently active USER
  // session is forbidden rather than granted access to the owner journal.
  assert.equal((await GET(request(userToken))).status,401);
  await db.update(users).set({accessState:'ACTIVE'}).where(eq(users.id,subject));
  const activeToken=await createOwnerSession(subject);
  assert.equal((await GET(request(activeToken))).status,403);
  const result=await GET(request(token,'?targetUserRef='+adminAuditUserRef(subject)+'&limit=1'));
  assert.equal(result.status,200);
  assert.match(result.headers.get('cache-control')??'',/no-store/);
  const body=await result.json();
  assert.equal(body.events.length,1);assert.equal(body.events[0].operationId,op);
  assert.ok(!JSON.stringify(body).includes(emailSuffix));
  assert.ok(!JSON.stringify(body).includes(subject));
});

test('native audit append-only trigger rejects UPDATE, DELETE and TRUNCATE; schema survives user removal',async()=>{
  await setup();
  const token=await createOwnerSession(actor),op=randomUUID(),observation=randomUUID();
  await withAuditedAdmin(request(token),op,async()=>({result:true,event:{...event,outcome:'NO_CHANGE'}}));
  await recordAdminAuditObservation(request(token),observation,op,{...event,outcome:'UNKNOWN'});
  await assert.rejects(db.update(adminAuditEvents).set({outcome:'NO_CHANGE'}).where(eq(adminAuditEvents.operationId,op)),
    error=>String((error as Error & {cause?:Error}).cause?.message??'').includes('ADMIN_AUDIT_APPEND_ONLY'));
  await assert.rejects(db.delete(adminAuditEvents).where(eq(adminAuditEvents.operationId,op)),
    error=>String((error as Error & {cause?:Error}).cause?.message??'').includes('ADMIN_AUDIT_APPEND_ONLY'));
  // If trigger is broken, rollback unconditionally; the negative test cannot
  // erase other test audit events.
  await assert.rejects(db.transaction(async tx=>{
    await tx.execute(sql.raw('TRUNCATE TABLE admin_audit_events'));
    throw new Error('APPEND_ONLY_TRIGGER_MISSING');
  }),error=>String((error as Error & {cause?:Error}).cause?.message??'').includes('ADMIN_AUDIT_APPEND_ONLY'));
  await db.delete(users).where(eq(users.id,subject));
  const [kept]=await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.operationId,op));
  assert.equal(kept.targetUserRef,adminAuditUserRef(subject));
  const [observed]=await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.operationId,observation));
  assert.equal(observed.outcome,'UNKNOWN');assert.equal(observed.relatedOperationId,op);
});

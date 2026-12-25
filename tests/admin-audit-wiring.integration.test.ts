import './helpers/require-disposable-fixture.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { getDb, closeDb } from '../db/index.ts';
import { accountDeletionTasks, adminAuditEvents, userInvitations, users } from '../db/schema.ts';
import { testEvidence } from './helpers/legal-fixture.ts';
import { adminAuditUserRef } from '../lib/server/auth/admin-audit.ts';
import { createOwnerSession } from '../lib/server/auth/session.ts';
import { POST as changeUser } from '../app/api/admin/users/[id]/route.ts';
import { POST as createInvite } from '../app/api/admin/invitations/route.ts';
import { DELETE as revokeInvite } from '../app/api/admin/invitations/[id]/route.ts';
import { GET as readAudit } from '../app/api/admin/audit/route.ts';

const db = getDb();
after(closeDb);

test('native existing admin routes append their own verified events without exposing secrets or claiming physical cleanup', async () => {
  const actor = 'audit-wiring-admin-' + randomUUID(), target = 'audit-wiring-user-' + randomUUID();
  const actorEmail = actor + '@example.test', email = target + '@example.test';
  const invitationEmail = 'audit-wiring-invite-' + randomUUID() + '@example.test';
  const before = Object.fromEntries(['OWNER_EMAIL','LENTARO_BILLING_MODE','LENTARO_LEGAL_FIXTURE',
    'LENTARO_ACCOUNT_ENROLLMENT_ENABLED','LENTARO_BILLING_ENFORCEMENT_ENABLED'].map(name=>[name,process.env[name]]));
  const originalFetch = globalThis.fetch;
  let external = 0;
  globalThis.fetch = async () => { external++; throw new Error('Unexpected non-fixture network'); };
  Object.assign(process.env, { OWNER_EMAIL: actorEmail, LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'false', LENTARO_BILLING_ENFORCEMENT_ENABLED:'false' });
  const origin = 'https://fixture.example.test';
  function request(path:string,token:string,method='GET',body?:unknown) {
    return new Request(origin+path,{method,headers:{cookie:'planly_session='+token,
      origin,'sec-fetch-site':'same-origin','content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  }
  try {
    testEvidence();
    await db.insert(users).values([
      {id:actor,email:actorEmail,displayName:'Fixture ADMIN',role:'ADMIN',accessState:'ACTIVE',authInitialized:true},
      {id:target,email,displayName:'Fixture USER',role:'USER',accessState:'ACTIVE',authInitialized:true,sessionVersion:1,passwordHash:'synthetic-fixture-hash'},
    ]);
    const adminToken = await createOwnerSession(actor), userToken = await createOwnerSession(target);
    const change = (body:unknown,token=adminToken) => changeUser(request('/api/admin/users/'+target,token,'POST',body),{params:Promise.resolve({id:target})});
    assert.equal((await change({action:'block'},userToken)).status,403);
    assert.equal((await readAudit(request('/api/admin/audit',userToken))).status,403);
    const inviteResponse = await createInvite(request('/api/admin/invitations',adminToken,'POST',{email:invitationEmail}));
    assert.equal(inviteResponse.status,201);
    const invite: {id:string;token:string;email:string}=await inviteResponse.json();
    assert.equal(invite.email,invitationEmail);assert.ok(invite.token.length===43);
    for(let i=0;i<2;i++) {
      const result = await revokeInvite(request('/api/admin/invitations/'+invite.id,adminToken,'DELETE'),{params:Promise.resolve({id:invite.id})});
      assert.equal(result.status,200);assert.deepEqual(await result.json(),{ok:true});
    }
    const [revoked]=await db.select({status:userInvitations.status}).from(userInvitations).where(eq(userInvitations.id,invite.id));
    assert.equal(revoked.status,'REVOKED');
    for(const action of ['block','block','restore','restore','expire','unlimited']) {
      const response=await change({action,...(action==='expire'?{expiresAt:'2030-01-01T00:00:00Z'}:{})});
      assert.equal(response.status,200,action);
      assert.equal((await response.json()).user.id,target);
    }
    const reset=await change({action:'reset-password'});
    assert.equal(reset.status,200);
    const resetBody:{resetToken:string}=await reset.json();
    assert.equal(resetBody.resetToken.length,43);
    const [unchangedPassword]=await db.select({passwordHash:users.passwordHash,accessExpiresAt:users.accessExpiresAt,accessState:users.accessState,sessionVersion:users.sessionVersion}).from(users).where(eq(users.id,target));
    assert.equal(unchangedPassword.passwordHash,'synthetic-fixture-hash');
    assert.equal(unchangedPassword.accessExpiresAt,null);assert.equal(unchangedPassword.accessState,'ACTIVE');
    assert.equal(unchangedPassword.sessionVersion,3);
    const deniedDelete=await change({action:'delete',confirmedEmail:'wrong@example.test'});assert.equal(deniedDelete.status,403);
    const deleted=await change({action:'delete',confirmedEmail:email});assert.equal(deleted.status,200);
    const result:{deleted:boolean;cleanupPending:boolean;deletionId:string}=await deleted.json();
    assert.equal(result.deleted,true);assert.equal(result.cleanupPending,true);
    const [task]=await db.select().from(accountDeletionTasks).where(eq(accountDeletionTasks.id,result.deletionId));
    assert.equal(task.userId,target);assert.deepEqual(task.storageKeys,[]);assert.deepEqual(task.publicationIds,[]);
    assert.equal((await db.select({id:users.id}).from(users).where(eq(users.id,target))).length,0);
    const expected=['INVITATION_CREATE:DB_COMMITTED','INVITATION_REVOKE:DB_COMMITTED','INVITATION_REVOKE:NO_CHANGE',
      'USER_BLOCK:DB_COMMITTED','USER_BLOCK:NO_CHANGE','USER_RESTORE:DB_COMMITTED','USER_RESTORE:NO_CHANGE',
      'USER_SET_EXPIRY:DB_COMMITTED','USER_UNLIMITED:DB_COMMITTED','USER_RESET_PASSWORD:DB_COMMITTED','USER_DELETE:CLEANUP_PENDING'].sort();
    const rows=await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.actorRef,adminAuditUserRef(actor)));
    assert.deepEqual(rows.map(row=>row.action+':'+row.outcome).sort(),expected);
    assert.equal(new Set(rows.map(row=>row.operationId)).size,expected.length);
    assert.ok(rows.filter(row=>row.action.startsWith('USER_')).every(row=>row.targetUserRef===adminAuditUserRef(target)));
    const audit=await readAudit(request('/api/admin/audit?actorRef='+adminAuditUserRef(actor)+'&limit=100',adminToken));
    assert.equal(audit.status,200);
    const visible=await audit.json();
    assert.equal(visible.events.length,expected.length);assert.equal(visible.nextCursor,null);
    const serialized=JSON.stringify(visible);
    for(const hidden of [actor,target,actorEmail,email,invitationEmail,invite.token,invite.id,resetBody.resetToken,result.deletionId]) assert.ok(!serialized.includes(hidden),'journal exposes raw fixture value');
    assert.equal(external,0);
  } finally {
    globalThis.fetch=originalFetch;
    try {
      // Only our exact synthetic account and its empty cleanup intent. Audit
      // rows are immutable and remain for the disposable cluster teardown.
      await db.delete(accountDeletionTasks).where(eq(accountDeletionTasks.userId,target));
      await db.delete(users).where(inArray(users.id,[actor,target]));
    } finally {
      for(const [name,value] of Object.entries(before)) if(value===undefined)delete process.env[name];else process.env[name]=value;
    }
  }
});

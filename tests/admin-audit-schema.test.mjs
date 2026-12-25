import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, desc, eq, lt, or } from 'drizzle-orm';
import { adminAuditEvents } from '../db/schema.ts';

const json = path=>JSON.parse(readFileSync(new URL('../'+path,import.meta.url),'utf8'));
const text = path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');

function assertAuditMigrationJournal(journal){
  assert.ok(Array.isArray(journal));
  assert.deepEqual(journal.map(entry=>entry.idx),journal.map((_,idx)=>idx));
  assert.equal(new Set(journal.map(entry=>entry.tag)).size,journal.length);
  const audit=journal.filter(entry=>entry.idx===27);
  assert.equal(audit.length,1);
  assert.equal(audit[0].tag,'0027_admin_audit_events');
}

test('0027 adds only audit table/enums, with no legacy data/schema changes or cascade',()=>{
  const prior=json('drizzle/meta/0026_snapshot.json'), next=json('drizzle/meta/0027_snapshot.json');
  assert.equal(next.prevId,prior.id);
  assert.deepEqual(Object.keys(next.tables).filter(k=>!(k in prior.tables)),['public.admin_audit_events']);
  for(const name of Object.keys(prior.tables))assert.deepEqual(next.tables[name],prior.tables[name],name);
  assert.deepEqual(Object.keys(next.enums).filter(k=>!(k in prior.enums)).sort(),[
    'public.admin_audit_action','public.admin_audit_outcome','public.admin_audit_reason',
  ]);
  for(const name of Object.keys(prior.enums))assert.deepEqual(next.enums[name],prior.enums[name],name);
  const t=next.tables['public.admin_audit_events'];
  assert.equal(t.columns.occurred_at.type,'timestamp (3) with time zone');
  assert.equal(t.columns.operation_id.primaryKey,true);
  assert.deepEqual(t.foreignKeys,{});
  assert.deepEqual(Object.keys(t.columns).sort(),[
    'action','actor_ref','occurred_at','operation_id','outcome','reason','related_operation_id','subject_ref','target_user_ref',
  ]);
  const migration=text('drizzle/0027_admin_audit_events.sql');
  assert.doesNotMatch(migration,/\b(?:ALTER TABLE|DROP TABLE|DROP TYPE|INSERT INTO|UPDATE\s+"|DELETE FROM)\b/i);
  assert.match(migration,/BEFORE UPDATE OR DELETE OR TRUNCATE ON "public"\."admin_audit_events"/);
  assert.match(migration,/FOR EACH STATEMENT EXECUTE FUNCTION "public"\."reject_admin_audit_mutation"\(\)/);
  assert.match(migration,/RAISE EXCEPTION 'ADMIN_AUDIT_APPEND_ONLY'/);
  const journal=json('drizzle/meta/_journal.json').entries;
  assertAuditMigrationJournal(journal);
});

test('0027 keeps its unique ordered journal entry when later migrations are appended',()=>{
  const journal=json('drizzle/meta/_journal.json').entries;
  const future={...journal.at(-1),idx:journal.length,
    tag:String(journal.length).padStart(4,'0')+'_future_fixture',when:journal.at(-1).when+1};
  assertAuditMigrationJournal(journal);
  assertAuditMigrationJournal([...journal,future]);
  const audit=journal.find(entry=>entry.idx===27);
  const reordered=[...journal];
  [reordered[26],reordered[27]]=[reordered[27],reordered[26]];
  for(const bad of [
    journal.filter(entry=>entry.idx!==27),
    journal.map(entry=>entry.idx===27?{...entry,tag:'0027_renamed_fixture'}:entry),
    [...journal,{...audit}],
    [...journal,{...future,tag:audit.tag}],
    reordered,
  ]) assert.throws(()=>assertAuditMigrationJournal(bad));
});

test('actual locked Drizzle compiles bounded parameterized keyset cursor and unique append without update',()=>{
  // drizzle.mock only builds SQL, no pg Pool, no socket and no database.
  const db=drizzle.mock();
  const id='00000000-0000-4000-8000-000000000001',at=new Date('2026-12-25T06:00:00.123Z'),ref='a'.repeat(64);
  const query=db.select({operationId:adminAuditEvents.operationId}).from(adminAuditEvents).where(and(
    eq(adminAuditEvents.action,'USER_BLOCK'),eq(adminAuditEvents.targetUserRef,ref),
    or(lt(adminAuditEvents.occurredAt,at),and(eq(adminAuditEvents.occurredAt,at),lt(adminAuditEvents.operationId,id))),
  )).orderBy(desc(adminAuditEvents.occurredAt),desc(adminAuditEvents.operationId)).limit(101).toSQL();
  assert.match(query.sql,/order by "admin_audit_events"\."occurred_at" desc, "admin_audit_events"\."operation_id" desc limit \$\d+/);
  assert.equal(query.params.at(-1),101);
  assert.equal(query.params.filter(x=>x===at.toISOString()).length,2);
  assert.ok(query.params.includes(ref));
  assert.ok(query.params.includes(id));
  assert.doesNotMatch(query.sql,new RegExp(ref));
  const insert=db.insert(adminAuditEvents).values({operationId:id,relatedOperationId:null,actorRef:ref,subjectRef:ref,targetUserRef:ref,
    action:'USER_BLOCK',reason:'OWNER_REQUEST',outcome:'DB_COMMITTED'}).onConflictDoNothing({target:adminAuditEvents.operationId})
    .returning({operationId:adminAuditEvents.operationId}).toSQL();
  assert.match(insert.sql,/on conflict \("operation_id"\) do nothing returning "operation_id"/);
  assert.doesNotMatch(insert.sql,/\bupdate\b/i);
});

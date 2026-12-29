import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { vkVideoMutationIntents } from '../db/schema.ts';
import { createVkVideoStage, advanceVkVideoStage, vkVideoStageFence } from '../lib/server/vk-video/stage-machine.ts';
import { encodeVkVideoStage, hydrateVkVideoStage } from '../lib/server/vk-video/stage-repository.ts';

// Actual pure row functions, not a DB or live admission test.
const at=1_800_000_000_000;
const lease='00000000-0000-4000-8000-000000000001';
const scope={publicationId:'fixture-pub',userId:'fixture-user',postId:'fixture-post',targetId:'fixture-target',
  accountId:'fixture-account',groupId:Number.MAX_SAFE_INTEGER,bindingRevision:1,connectionGeneration:0,attempt:1,
  mediaId:'fixture-media',mediaSha256:'a'.repeat(64),mediaBytes:20*1024*1024,contentFingerprint:'b'.repeat(64)};
const auth=now=>({scope,checkedAtMs:now,publicationStatus:'PUBLISHING',publicationMode:'live',featureEnabled:true,
  appVideoApproved:true,videoGrantVerified:true,communityControlVerified:true,connectionVerified:true,
  manualAccessAllowed:true,billingAccessAllowed:true,mediaVerified:true});
function initial(){const s=createVkVideoStage(scope,auth(at),at);assert.ok(s);return s;}
function roundtrip(state){
  const row=encodeVkVideoStage(state);assert.ok(row);assert.deepEqual(hydrateVkVideoStage(row),state);return row;
}
test('scalar codec roundtrips safe bigint and immutable exact signed receipt; no raw response or effect field',()=>{
  const pre=initial(), row=roundtrip(pre);
  assert.equal(row.groupId,Number.MAX_SAFE_INTEGER);assert.equal(row.videoId,null);assert.equal(row.leaseId,null);
  const a=advanceVkVideoStage(pre,vkVideoStageFence(pre),at+1,{kind:'BEGIN_ALLOCATION',leaseId:lease,authorization:auth(at+1)});
  assert.equal(a.kind,'APPLY');
  const allocating=roundtrip(a.next);assert.equal(allocating.leaseId,lease);
  const b=advanceVkVideoStage(a.next,vkVideoStageFence(a.next),at+2,{kind:'ALLOCATION_RESULT',leaseId:lease,evidence:{
    kind:'CONFIRMED',ownerId:-scope.groupId,videoId:Number.MAX_SAFE_INTEGER,
    uploadProof:{kind:'VERIFIED_IN_MEMORY',allocationNonce:lease,ownerId:-scope.groupId,videoId:Number.MAX_SAFE_INTEGER,expiresAtMs:at+10},
    rawBody:'PRIVATE_FIXTURE',accessKey:'SECRET_FIXTURE',
  }});
  assert.equal(b.kind,'APPLY');
  const known=roundtrip(b.next);
  assert.equal(known.videoOwnerId,-Number.MAX_SAFE_INTEGER);assert.equal(known.videoId,Number.MAX_SAFE_INTEGER);
  assert.equal(known.allocationNonce,lease); assert.equal(known.leaseId,null);
  assert.doesNotMatch(JSON.stringify(known),/PRIVATE_FIXTURE|SECRET_FIXTURE|effectAfterCommit|uploadUrl|accessToken/);
});
test('codec rejects partial tuples, wrong groups, unsafe amounts, unreachable phase and unknown extra state or row',()=>{
  const s=initial(), row=roundtrip(s);
  for(const bad of [{...row,leaseId:lease},{...row,leaseKind:'ALLOCATE'},{...row,leaseUntilMs:at+1},
    {...row,videoOwnerId:-scope.groupId},{...row,videoId:1},{...row,allocationNonce:lease},{...row,wallPostId:1},
    {...row,groupId:Number.MAX_SAFE_INTEGER+1},{...row,revision:7},{...row,readAttempts:1},{...row,phase:'VIDEO_READY'},
    {...row,confirmedAtMs:at},{...row,reason:'UNKNOWN'},{...row,rawBody:'PRIVATE_FIXTURE'}]) assert.equal(hydrateVkVideoStage(bad),null);
  for(const bad of [{...s,revision:7},{...s,scope:{...scope,mediaBytes:0}},{...s,scope:{...scope,groupId:0}},
    {...s,sensitive:'PRIVATE_FIXTURE'}]) assert.equal(encodeVkVideoStage(bad),null);
});
// This migration has one new table, its one FK, and two indexes. A conservative
// text guard is defense-in-depth, not a SQL parser or a native migration test.
const forbiddenMigrationSql=/\b(?:DROP|TRUNCATE)\b|\b(?:DELETE\s+FROM|INSERT\s+INTO)\b|\bUPDATE\b(?!\s+no\s+action\b)\s+|\bALTER\s+TABLE\b(?!\s+"vk_video_publication_stages"\s+ADD\s+CONSTRAINT\b)\s+/i;
test('migration mutation guard rejects destructive statements but accepts the scoped additive FK and indexes',()=>{
  for(const sql of ['DROP TABLE "publications"','DROP INDEX "old_idx"','TRUNCATE\tTABLE "publications"',
    'DELETE FROM "publications"','INSERT\nINTO "publications" VALUES (1)','UPDATE "publications" SET "id" = 1',
    'ALTER TABLE "publications" ADD COLUMN "unexpected" text',
    'ALTER TABLE "vk_video_publication_stages" DROP COLUMN "phase"']) assert.match(sql,forbiddenMigrationSql);
  for(const sql of ['CREATE TABLE "vk_video_publication_stages" ("publication_id" text);',
    'ALTER TABLE "vk_video_publication_stages" ADD CONSTRAINT "new_fk" FOREIGN KEY ("publication_id") REFERENCES "publications"("id") ON DELETE restrict ON UPDATE no action;',
    'CREATE INDEX "vkvs_user_publication_idx" ON "vk_video_publication_stages" ("publication_id");'])
    assert.doesNotMatch(sql,forbiddenMigrationSql);
});
const file=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
test('0033 only adds one scalar stage table; exact previous snapshot preserved; every SQL CHECK explicitly NULL-safe',()=>{
  const previous=JSON.parse(file('drizzle/meta/0032_snapshot.json'));
  const current=JSON.parse(file('drizzle/meta/0033_snapshot.json'));
  const newName='public.vk_video_publication_stages', stage=current.tables[newName];
  assert.ok(stage);assert.equal(current.prevId,previous.id);assert.notEqual(current.id,previous.id);
  const remainder={...current,tables:{...current.tables}};delete remainder.tables[newName];
  remainder.id=previous.id;remainder.prevId=previous.prevId;assert.deepEqual(remainder,previous);
  assert.equal(Object.keys(stage.columns).length,32);assert.equal(Object.keys(stage.foreignKeys).length,1);
  const fk=Object.values(stage.foreignKeys)[0];
  assert.deepEqual(fk.columnsFrom,['publication_id']);assert.equal(fk.tableTo,'publications');assert.equal(fk.onDelete,'restrict');
  assert.equal(Object.keys(stage.indexes).length,2);
  assert.match(stage.indexes.vkvs_due_read_idx.where,/next_read_at_ms.*IS NOT NULL/);
  const sql=file('drizzle/0033_vk_video_publication_stages.sql');
  for(const constraint of Object.values(stage.checkConstraints)){
    assert.match(constraint.value,/ IS TRUE$/);assert.ok(sql.includes('CONSTRAINT "'+constraint.name+'" CHECK ('+constraint.value+')'));
  }
  assert.equal(Object.keys(stage.checkConstraints).length,11);
  assert.match(sql,/ON DELETE restrict ON UPDATE no action/);
  assert.doesNotMatch(sql,forbiddenMigrationSql);
  const statementHeaders=[
    'CREATE TABLE "vk_video_publication_stages" (',
    'ALTER TABLE "vk_video_publication_stages" ADD CONSTRAINT "vk_video_publication_stages_publication_id_publications_id_fk" FOREIGN KEY (',
    'CREATE INDEX "vkvs_user_publication_idx" ON "vk_video_publication_stages" ',
    'CREATE INDEX "vkvs_due_read_idx" ON "vk_video_publication_stages" ',
  ];
  const statements=sql.trim().split('--> statement-breakpoint').map(statement=>statement.trim());
  assert.equal(statements.length,statementHeaders.length);
  for(const [index,statement] of statements.entries()){
    assert.ok(statement.startsWith(statementHeaders[index]));
    assert.match(statement,/^[^;]+;$/);
  }
  const journal=JSON.parse(file('drizzle/meta/_journal.json'));
  assert.equal(journal.entries[31].idx,31);assert.equal(journal.entries[31].tag,'0033_vk_video_publication_stages');
  assert.equal(journal.entries[31].when,1798520324600);assert.ok(journal.entries[30].when<journal.entries[31].when);
});

test('0034 adds only bounded journal table; SQL, prior snapshot and real Drizzle CHECK definitions agree',()=>{
  const prior=JSON.parse(file('drizzle/meta/0033_snapshot.json'));
  const current=JSON.parse(file('drizzle/meta/0034_snapshot.json'));
  const name='public.vk_video_mutation_intents', intent=current.tables[name];
  assert.ok(intent);assert.equal(current.prevId,prior.id);assert.notEqual(current.id,prior.id);
  const rest={...current,tables:{...current.tables},id:prior.id,prevId:prior.prevId};delete rest.tables[name];
  assert.deepEqual(rest,prior);
  assert.equal(Object.keys(intent.columns).length,16);
  assert.deepEqual(Object.keys(intent.indexes),[]);
  assert.deepEqual(intent.compositePrimaryKeys,{vkvi_publication_kind_pk:{
    name:'vkvi_publication_kind_pk',columns:['publication_id','kind'],
  }});
  assert.deepEqual(intent.uniqueConstraints,{vkvi_nonce_uq:{name:'vkvi_nonce_uq',nullsNotDistinct:false,columns:['nonce']}});
  assert.deepEqual(intent.foreignKeys,{vkvi_stage_fk:{name:'vkvi_stage_fk',tableFrom:'vk_video_mutation_intents',
    tableTo:'vk_video_publication_stages',columnsFrom:['publication_id'],columnsTo:['publication_id'],
    onDelete:'restrict',onUpdate:'no action'}});
  const migration=file('drizzle/0034_vk_video_mutation_intents.sql');
  assert.doesNotMatch(migration,/\b(?:DROP|TRUNCATE)\b|\b(?:DELETE\s+FROM|INSERT\s+INTO)\b|\bUPDATE\b(?!\s+no\s+action\b)\s+|\bALTER\s+TABLE\b(?!\s+"vk_video_mutation_intents"\s+ADD\s+CONSTRAINT\b)\s+/i);
  const statements=migration.trim().split('--> statement-breakpoint').map(statement=>statement.trim());
  assert.equal(statements.length,2);
  assert.ok(statements[0].startsWith('CREATE TABLE "vk_video_mutation_intents" ('));
  assert.ok(statements[1].startsWith('ALTER TABLE "vk_video_mutation_intents" ADD CONSTRAINT "vkvi_stage_fk" FOREIGN KEY ('));
  assert.match(statements[1],/REFERENCES "public"\."vk_video_publication_stages"\("publication_id"\) ON DELETE restrict ON UPDATE no action;/);
  for(const statement of statements)assert.match(statement,/^[^;]+;$/);
  const config=getTableConfig(vkVideoMutationIntents), dialect=new PgDialect();
  assert.equal(config.checks.length,6);assert.equal(Object.keys(intent.checkConstraints).length,6);
  for(const check of config.checks){
    const query=dialect.sqlToQuery(check.value);
    assert.deepEqual(query.params,[]);
    const expression=intent.checkConstraints[check.name].value;
    assert.equal(query.sql,expression);
    assert.match(expression,/ IS TRUE$/);
    assert.ok(migration.includes('CONSTRAINT "'+check.name+'" CHECK ('+expression+')'));
  }
  assert.deepEqual(config.columns.map(c=>[c.name,c.notNull,c.getSQLType()]),
    Object.values(intent.columns).map(c=>[c.name,c.notNull,c.type]));
  const journal=JSON.parse(file('drizzle/meta/_journal.json')).entries;
  assert.deepEqual(journal.map(e=>e.idx),journal.map((_,idx)=>idx));
  assert.equal(new Set(journal.map(e=>e.tag)).size,journal.length);
  assert.equal(journal[32].tag,'0034_vk_video_mutation_intents');
  assert.equal(journal[32].when,1798520324601);assert.ok(journal[32].when>journal[31].when);
});

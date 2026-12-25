import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
const file=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
test('0028 only adds one scalar stage table; exact previous snapshot preserved; every SQL CHECK explicitly NULL-safe',()=>{
  const previous=JSON.parse(file('drizzle/meta/0027_snapshot.json'));
  const current=JSON.parse(file('drizzle/meta/0028_snapshot.json'));
  const newName='public.vk_video_publication_stages', stage=current.tables[newName];
  assert.ok(stage);assert.equal(current.prevId,previous.id);assert.notEqual(current.id,previous.id);
  const remainder={...current,tables:{...current.tables}};delete remainder.tables[newName];
  remainder.id=previous.id;remainder.prevId=previous.prevId;assert.deepEqual(remainder,previous);
  assert.equal(Object.keys(stage.columns).length,32);assert.equal(Object.keys(stage.foreignKeys).length,1);
  const fk=Object.values(stage.foreignKeys)[0];
  assert.deepEqual(fk.columnsFrom,['publication_id']);assert.equal(fk.tableTo,'publications');assert.equal(fk.onDelete,'restrict');
  assert.equal(Object.keys(stage.indexes).length,2);
  assert.match(stage.indexes.vkvs_due_read_idx.where,/next_read_at_ms.*IS NOT NULL/);
  const sql=file('drizzle/0028_vk_video_publication_stages.sql');
  for(const constraint of Object.values(stage.checkConstraints)){
    assert.match(constraint.value,/ IS TRUE$/);assert.ok(sql.includes('CONSTRAINT "'+constraint.name+'" CHECK ('+constraint.value+')'));
  }
  assert.equal(Object.keys(stage.checkConstraints).length,11);
  assert.match(sql,/ON DELETE restrict ON UPDATE no action/);
  assert.doesNotMatch(sql,/(DROP|UPDATE|DELETE|TRUNCATE|INSERT)s+(?:TABLE|FROM|INTO)/i);
  const journal=JSON.parse(file('drizzle/meta/_journal.json'));
  assert.equal(journal.entries.at(-1).idx,28);assert.equal(journal.entries.at(-1).tag,'0028_vk_video_publication_stages');
});

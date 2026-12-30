import assert from 'node:assert/strict';
import test from 'node:test';
import {sharedFeedDecisionInputSchema,sharedFeedDecisionReceiptSchema} from '../lib/contracts/shared-feed.ts';
import {calendarEntries,fromServerPost,publicationLabel,toSavePostInput} from '../lib/planner.ts';
import type {PostDto} from '../lib/contracts/planner.ts';
import {initialEditorUi} from '../lib/client/editor-recovery.ts';
import {hasTestCalendarMarker,testCalendarCreationKey} from '../lib/test-calendar.ts';
import {creationKeySchema} from '../lib/server/post-idempotency.ts';
const op='00000000-0000-4000-8000-000000000001',share='00000000-0000-4000-8000-000000000002',date='2030-01-01T07:00:00.000Z';
const intent={operationId:op,shareId:share,sourceRevision:'2026-12-29T10:00:00.000Z',expectedActorId:'fixture',decision:'LIKE',approval:{providers:['telegram','max'],scheduledAt:date,inputMethod:'button',planOnly:true}};
test('plan-only is an explicit literal in immutable LIKE intent and receipt, not a normal mode default',()=>{
 const parsed=sharedFeedDecisionInputSchema.parse(intent);assert.equal(parsed.decision,'LIKE');if(parsed.decision==='LIKE')assert.equal(parsed.approval.planOnly,true);
 const receipt=sharedFeedDecisionReceiptSchema.parse({operationId:op,shareId:share,sourceRevision:intent.sourceRevision,decision:'LIKE',personalItemId:'fixture-copy',postId:'fixture-post',scheduledAt:date,planOnly:true});assert.equal(receipt.decision,'LIKE');if(receipt.decision==='LIKE')assert.equal(receipt.planOnly,true);
 assert.equal(sharedFeedDecisionInputSchema.safeParse({...intent,approval:{...intent.approval,planOnly:false}}).success,false);
});
test('marked and ordinary dated drafts appear without send, undated drafts remain hidden',()=>{
 const raw:PostDto={id:'fixture',title:'Fixture',baseText:'Synthetic',status:'DRAFT',planOnly:true,createdAt:date,updatedAt:date,mediaIds:[],targets:[{id:'tg',socialAccountId:'tg-acc',provider:'telegram',textOverride:null,scheduledAt:date},{id:'max',socialAccountId:'max-acc',provider:'max',textOverride:null,scheduledAt:date}]};
 const post=fromServerPost(raw);assert.equal(post.status,'draft');assert.equal(post.planOnly,true);assert.equal(initialEditorUi(post).publishMode,'scheduled');assert.equal(publicationLabel(post),'Черновик с датой · без отправки');assert.match(publicationLabel({...post,targets:post.targets.map(t=>({...t,publicationState:'CANCELLED'}))}),/требуется проверка/);const entries=calendarEntries([post]);assert.equal(entries.length,1);assert.equal(entries[0].date,'2030-01-01');assert.equal(entries[0].time,'10:00');assert.deepEqual(entries[0].networks,['telegram','max']);const changed=toSavePostInput({...post,text:'Edited synthetic'},'draft');assert.equal(changed.status,'DRAFT');assert.deepEqual(changed.targets.map(t=>t.scheduledAt),[date,date]);
 const ordinary=fromServerPost({...raw,planOnly:undefined});assert.equal(calendarEntries([ordinary]).length,1);assert.equal(publicationLabel(ordinary),'Черновик с датой · без отправки');assert.deepEqual(toSavePostInput(ordinary,'draft').targets.map(t=>t.scheduledAt),[null,null]);assert.deepEqual(calendarEntries([fromServerPost({...raw,targets:raw.targets.map(x=>({...x,scheduledAt:null}))})]),[]);
});

test('reserved server test calendar key cannot be minted by public Post idempotency API',()=>{
 const key=testCalendarCreationKey(op);assert.equal(hasTestCalendarMarker(key),true);assert.equal(creationKeySchema.safeParse(key).success,false);assert.equal(creationKeySchema.safeParse(op).success,true);assert.equal(hasTestCalendarMarker(op),false);
});

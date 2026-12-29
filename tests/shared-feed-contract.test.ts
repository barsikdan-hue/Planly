import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
const path='../lib/contracts/shared-feed.ts';
const contract=await import(path).catch(()=>null);
const base={operationId:randomUUID(),shareId:randomUUID(),sourceRevision:'2026-10-19T10:00:00.000Z'};
const intentBase={...base,expectedActorId:'owner-a'};
test('shared decision requires exact strict intent and per-card approval',()=>{
 assert.ok(contract?.sharedFeedDecisionInputSchema,'shared feed intent schema must exist');
 const parse=contract.sharedFeedDecisionInputSchema;
 assert.equal(parse.safeParse({...intentBase,decision:'DISLIKE'}).success,true);
 const like={...intentBase,decision:'LIKE',approval:{providers:['telegram','max'],scheduledAt:'2030-01-01T10:00:00.000Z',inputMethod:'gesture'}};
 assert.equal(parse.safeParse(like).success,true);
 for(const invalid of [{...base,decision:'LIKE'},{...like,decision:'DISLIKE'},{...like,userId:'other'}, {...like,approval:{...like.approval,providers:['telegram','telegram']}},{...like,approval:{...like.approval,providers:['vk']}},{...like,approval:{...like.approval,scheduledAt:'2030-01-01T10:00:01.000Z'}},{...like,approval:{...like.approval,extra:1}}])assert.equal(parse.safeParse(invalid).success,false);
});
test('decision binds the displayed actor without accepting an identity override',()=>{
 const parse=contract.sharedFeedDecisionInputSchema;
 assert.equal(parse.safeParse({...base,decision:'DISLIKE'}).success,false);
 for(const expectedActorId of ['', 'x'.repeat(201),123,null])assert.equal(parse.safeParse({...intentBase,decision:'DISLIKE',expectedActorId}).success,false);
 assert.equal(parse.safeParse({...intentBase,decision:'DISLIKE',expectedActorId:'x'.repeat(200)}).success,true);
 assert.equal(parse.safeParse({...intentBase,decision:'DISLIKE',userId:'owner-b'}).success,false);
});
test('new archive receipt identifies its personal copy and still cannot create a Post',()=>{
 assert.ok(contract?.sharedFeedDecisionReceiptSchema);
 const receipt={...base,decision:'DISLIKE',personalItemId:'private-archive-copy',postId:null,scheduledAt:null};
 assert.equal(contract.sharedFeedDecisionReceiptSchema.safeParse(receipt).success,true);
 assert.equal(contract.sharedFeedDecisionReceiptSchema.safeParse({...receipt,postId:'forbidden-post'}).success,false);
});

test('receipt schema rejects partial and inconsistent durable results',()=>{
 assert.ok(contract?.sharedFeedDecisionReceiptSchema,'shared feed receipt schema must exist');
 const parse=contract.sharedFeedDecisionReceiptSchema;
 const receipt={...base,decision:'DISLIKE',personalItemId:null,postId:null,scheduledAt:null};
 assert.equal(parse.safeParse(receipt).success,true);
 assert.equal(parse.safeParse({...receipt,decision:'LIKE'}).success,false);
 assert.equal(parse.safeParse({...receipt,postId:'unexpected'}).success,false);
 assert.equal(parse.safeParse({...receipt,decision:'LIKE',personalItemId:randomUUID(),postId:randomUUID(),scheduledAt:'2030-01-01T10:00:00.000Z'}).success,true);
});

test('VK shared-feed approval binds the displayed community, including mixed providers',()=>{
 const parse=contract!.sharedFeedDecisionInputSchema;const approval={scheduledAt:'2030-01-01T10:00:00.000Z',inputMethod:'gesture',expectedVkDestinationId:'-242095689'};
 for(const providers of [['vk'],['telegram','vk'],['telegram','max','vk']]){
  const value={...intentBase,decision:'LIKE',approval:{...approval,providers}};assert.equal(parse.safeParse(value).success,true);assert.equal(parse.safeParse({...value,approval:{...value.approval,expectedVkDestinationId:undefined}}).success,false);
 }
 for(const expectedVkDestinationId of ['242095689','-0','@other','-12.5'])assert.equal(parse.safeParse({...intentBase,decision:'LIKE',approval:{...approval,providers:['vk'],expectedVkDestinationId}}).success,false);
 assert.equal(parse.safeParse({...intentBase,decision:'LIKE',approval:{...approval,providers:['telegram']}}).success,false);
});

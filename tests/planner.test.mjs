import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validatePost,movePost,moscowDate} from '../lib/planner.ts';

test('provider-only content must belong to a selected network',()=>{
 const p={text:'',networks:['telegram'],date:'2030-01-01',time:'12:00',overrides:{telegram:'specific',max:'stale'}};
 assert.equal(validatePost(p,'scheduled',0),null);
 assert.ok(validatePost({...p,overrides:{max:'stale'}},'draft',0));
 assert.ok(validatePost({...p,overrides:{telegram:' \n '}},'draft',0));
});
test('empty posts and missing targets cannot be scheduled',()=>{
 assert.match(validatePost({text:' ',networks:['telegram'],date:'2030-01-01',time:'12:00'},'scheduled',0)??'',/текст/);
 assert.match(validatePost({text:'hello',networks:[],date:'2030-01-01',time:'12:00'},'scheduled',0)??'',/соцсеть/);
});
test('reject invalid and past times, accept future Moscow time',()=>{
 const p={text:'hello',networks:['telegram'],date:'2030-01-01',time:'12:00'};
 assert.equal(validatePost(p,'scheduled',0),null);
 assert.ok(validatePost({...p,date:'invalid'},'scheduled',0));
 assert.ok(validatePost(p,'scheduled',Date.parse('2031-01-01')));
 assert.equal(moscowDate('2030-01-01','12:00').toISOString(),'2030-01-01T09:00:00.000Z');
});
test('rescheduling preserves content and independent targets',()=>{
 const post={id:'a',text:'text',date:'2030-01-01',time:'12:00',targets:[{network:'telegram',status:'published'},{network:'vk',status:'failed'}]};
 const moved=movePost(post,'2030-01-02','15:00');
 assert.equal(moved.date,'2030-01-02');assert.deepEqual(moved.targets,post.targets);assert.equal(post.date,'2030-01-01');
});
test('invalid dates and times cannot silently roll into another day',()=>{
 const p={text:'hello',networks:['telegram'],date:'2030-02-31',time:'12:00'};
 assert.ok(validatePost(p,'scheduled',0));
 assert.ok(validatePost({...p,date:'2030-01-01',time:'24:00'},'scheduled',0));
 assert.ok(validatePost({...p,date:'2030-01-01',time:'12:60'},'scheduled',0));
});
test('drafts may omit social networks and schedule, but still require content',()=>{
 assert.equal(validatePost({text:'a draft',networks:[],date:'',time:''},'draft'),null);
});

test('media-only posts can be saved, published now and scheduled without a caption', async()=>{
 const {toSavePostInput,toPublishNowInput}=await import('../lib/planner.ts');
 const photo={text:'',networks:['telegram','max'],date:'2030-01-01',time:'12:00',mediaIds:['photo'],overrides:{}};
 for(const status of ['draft','scheduled']) assert.equal(validatePost(photo,status,0),null);
 assert.deepEqual(toSavePostInput(photo,'draft').mediaIds,['photo']);
 const now=toPublishNowInput(photo,0);
 assert.equal(now.baseText,'');
 assert.deepEqual(now.targets.map(t=>t.provider),['telegram','max']);
 assert.deepEqual(now.mediaIds,['photo']);
});

test('removing the last attachment still rejects a blank post and media does not bypass scheduling rules',()=>{
 const photo={text:' \n ',networks:['telegram'],date:'2030-01-01',time:'12:00',mediaIds:['photo']};
 assert.equal(validatePost(photo,'scheduled',0),null);
 assert.ok(validatePost({...photo,mediaIds:[]},'draft',0));
 assert.ok(validatePost({...photo,networks:[]},'scheduled',0));
 assert.ok(validatePost({...photo,date:'2030-02-31'},'scheduled',0));
 assert.ok(validatePost(photo,'scheduled',Date.parse('2031-01-01')));
});

test('confirmed Telegram publication and failed MAX remain independent in UI', async () => {
 const {fromServerPost}=await import('../lib/planner.ts');
 const post=fromServerPost({id:'real',title:null,baseText:'hello',status:'READY',mediaIds:[],createdAt:'2030-01-01T00:00:00Z',updatedAt:'2030-01-01T00:00:00Z',targets:[
  {id:'tg',socialAccountId:'a',provider:'telegram',textOverride:null,scheduledAt:'2030-01-01T09:00:00Z',publication:{status:'PUBLISHED',remoteId:'71',remoteUrl:'https://t.me/planly_test/71',error:null}},
  {id:'max',socialAccountId:'b',provider:'max',textOverride:null,scheduledAt:'2030-01-01T09:00:00Z',publication:{status:'FAILED',remoteId:null,remoteUrl:null,error:'Provider unavailable'}},
 ]});
 assert.deepEqual(post.targets.map(t=>[t.network,t.status]),[['telegram','published'],['max','failed']]);
 assert.equal(post.targets[0].remoteUrl,'https://t.me/planly_test/71');
 assert.equal(post.targets[1].error,'Provider unavailable');
 assert.equal(post.status,'failed');
});

test('publish now creates READY targets at the supplied time for the same queue path', async()=>{
 const planner=await import('../lib/planner.ts');
 assert.equal(typeof planner.toPublishNowInput,'function');
 const input=planner.toPublishNowInput({text:'now',networks:['telegram'],mediaIds:['photo'],overrides:{telegram:'specific'}},Date.parse('2030-01-01T09:12:34Z'));
 assert.equal(input.status,'READY');
 assert.deepEqual(input.targets,[{provider:'telegram',textOverride:'specific',scheduledAt:'2030-01-01T09:12:34.000Z'}]);
 assert.deepEqual(input.mediaIds,['photo']);
});

test('mixed failed and waiting targets keep status polling active until each target settles', async()=>{
 const planner=await import('../lib/planner.ts');
 assert.equal(typeof planner.hasPendingPublications,'function');
 const posts=[{status:'failed',targets:[{network:'telegram',status:'scheduled'},{network:'max',status:'failed'}]}];
 assert.equal(planner.hasPendingPublications(posts),true);
 posts[0].targets[0].status='published';
 assert.equal(planner.hasPendingPublications(posts),false);
});

test('Composer creation builders include Library source for draft, schedule and now but existing Posts clear it', async () => {
 const {blankPost,toSavePostInput,toPublishNowInput,fromServerPost}=await import('../lib/planner.ts');
 assert.equal(blankPost().sourceLibraryItemId,null);
 const draft={...blankPost(),text:'Prepared',sourceLibraryItemId:'library',date:'2030-01-01',time:'12:00'};
 assert.equal(toSavePostInput(draft,'draft').sourceLibraryItemId,'library');
 assert.equal(toSavePostInput(draft,'scheduled').sourceLibraryItemId,'library');
 assert.equal(toPublishNowInput(draft,0).sourceLibraryItemId,'library');
 assert.equal('sourceLibraryItemId' in toSavePostInput({...draft,id:'existing'},'draft'),false);
 const server=fromServerPost({id:'existing',title:null,baseText:'Prepared',status:'DRAFT',targets:[],mediaIds:[],createdAt:'2030-01-01T00:00:00Z',updatedAt:'2030-01-01T00:00:00Z'});
 assert.equal(server.sourceLibraryItemId,null);
});

test('returning a scheduled catalog post to drafts retains its title and removes the schedule', async () => {
  const { blankPost, fromServerPost, toSavePostInput } = await import('../lib/planner.ts');
  const scheduled = fromServerPost({
    id: 'existing', title: 'Catalog headline', baseText: 'Body', status: 'READY', mediaIds: ['cover'],
    targets: [{ provider: 'telegram', textOverride: null, scheduledAt: '2026-12-10T07:00:00Z' }],
  });
  const result = toSavePostInput({ ...blankPost(), ...scheduled }, 'draft');
  assert.equal(result.title, 'Catalog headline');
  assert.equal(result.status, 'DRAFT');
  assert.deepEqual(result.mediaIds, ['cover']);
  assert.equal(result.targets[0].scheduledAt, null);
});

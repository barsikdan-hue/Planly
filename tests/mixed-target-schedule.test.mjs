import test,{afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {cleanup,fixture,storage,find,text,item} from './helpers/library-editor-fixture.mjs';
import {fromServerPost,toSavePostInput,validatePost,movePost,calendarEntries} from '../lib/planner.ts';
import {writeRecovery,readRecovery,restoreRecovery,editorFields} from '../lib/client/editor-recovery.ts';
import {savePostInputSchema} from '../lib/contracts/planner.ts';
import {assertPostScheduleCurrent,isOnlyPostCancellation,hasNewScheduledTime} from '../lib/server/post-editability.ts';

afterEach(cleanup);
const times=['2030-01-02T07:00:31.123Z','2030-01-03T15:00:54.456Z'];
const raw={id:'fixture-split',baseText:'Original text',title:null,status:'READY',mediaIds:[],createdAt:new Date(0).toISOString(),updatedAt:new Date(0).toISOString(),
 targets:['telegram','max'].map((provider,i)=>({id:provider,socialAccountId:provider+'-1',provider,textOverride:null,scheduledAt:times[i],publication:{status:'SCHEDULED',remoteId:null,remoteUrl:null,error:null}}))};
const scheduled=input=>input.targets.map(t=>t.scheduledAt);

test('actual PlannerApp text-only edit of split schedule submits exact UTC for every target',async()=>{
 const f=fixture({scheduled:true,mutation:()=>Response.json({error:'OFFLINE_FIXTURE_NO_COMMIT'},{status:409})});
 f.snapshot.posts=[raw]; await f.settle(); await f.navigate('content');
 f.app.find('Content').props.editPost(f.app.find('Content').props.posts[0]); await f.settle();
 f.app.composer().setDraft(current=>({...current,text:'Only corrected text',mediaIds:['A']})); await f.settle();
 await f.app.composer().save(f.app.composer().draft,'scheduled');
 assert.equal(f.requests.length,1); assert.equal(f.requests[0].method,'PATCH'); assert.equal(f.requests[0].url,'/api/posts/fixture-split');
 assert.deepEqual(scheduled(f.requests[0].body),times);
});

test('same-tab cached split content and media restore without rewriting UTC schedules',()=>{
 const cache=storage(), post=fromServerPost(raw);
 assert.equal(writeRecovery(cache,'owner',{...post,text:'Recovered text',mediaIds:['A']}),true);
 const recovered=restoreRecovery(readRecovery(cache,'owner').editor,[post],[{id:'A'}]).draft;
 assert.equal(recovered.text,'Recovered text'); assert.deepEqual(recovered.mediaIds,['A']);
 assert.deepEqual(scheduled(toSavePostInput(recovered,'scheduled')),times);
});

test('mixed timing cannot silently normalize through direct move/save; explicit draft cancels',()=>{
 const post=fromServerPost(raw), moved=movePost(post,'2030-01-05','12:00');
 assert.ok(validatePost(moved,'scheduled',0));
 assert.throws(()=>toSavePostInput(moved,'scheduled'));
 assert.deepEqual(scheduled(toSavePostInput(post,'draft')),[null,null]);
});

test('previously canceled target remains unscheduled during normal text edits',()=>{
 const post=fromServerPost({...raw,targets:[raw.targets[0],{...raw.targets[1],scheduledAt:null,publication:{...raw.targets[1].publication,status:'CANCELLED'}}]});
 assert.deepEqual(scheduled(toSavePostInput({...post,text:'Corrected'},'scheduled')),[times[0],null]);
});

test('explicit common-time intent normalizes only when chosen and carries exact baseline',()=>{
 const post=fromServerPost(raw), next={...post,scheduleOverride:true,date:'2030-01-05',time:'12:00'};
 assert.equal(validatePost(next,'scheduled',0),null);
 const input=toSavePostInput(next,'scheduled');
 assert.deepEqual(scheduled(input),['2030-01-05T09:00:00.000Z','2030-01-05T09:00:00.000Z']);
 assert.deepEqual(input.expectedSchedule,[{provider:'telegram',scheduledAt:times[0]},{provider:'max',scheduledAt:times[1]}]);
 const added={...post,networks:['telegram','max','vk']};
 assert.ok(validatePost(added,'scheduled',0)); assert.throws(()=>toSavePostInput(added,'scheduled'));
});

test('legacy/stale cache restores content but refreshes server timing and selections without reusing stale override',()=>{
 const cache=storage(), previous=fromServerPost(raw);
 const replaced=fromServerPost({...raw,targets:[raw.targets[0],{...raw.targets[1],scheduledAt:'2030-01-04T20:01:07.789Z'}]});
 for(const legacy of [true,false]){
  const fields={...editorFields(previous),text:'Unsaved text',mediaIds:['A'],date:'2030-01-06',time:'11:00',scheduleOverride:true};
  if(legacy){delete fields.scheduleBaseline;delete fields.scheduleOverride;}
  assert.equal(writeRecovery(cache,'owner',fields),true);
  const restored=restoreRecovery(readRecovery(cache,'owner').editor,[replaced],[{id:'A'}]);
  assert.equal(restored.scheduleRefreshed,true);assert.equal(restored.draft.text,'Unsaved text');
  assert.equal(restored.draft.scheduleOverride,undefined);assert.deepEqual(restored.draft.mediaIds,['A']);
  assert.deepEqual(scheduled(toSavePostInput(restored.draft,'scheduled')),[times[0],'2030-01-04T20:01:07.789Z']);
 }
});

test('calendar separates actual Moscow dates and channels while keeping full schedule guard',()=>{
 const post=fromServerPost(raw), entries=calendarEntries([post]);
 assert.deepEqual(entries.map(e=>({id:e.id,date:e.date,time:e.time,networks:e.networks})),[
  {id:post.id,date:'2030-01-02',time:'10:00',networks:['telegram']},
  {id:post.id,date:'2030-01-03',time:'18:00',networks:['max']},
 ]);
 assert.ok(entries.every(e=>e.scheduleBaseline.length===2));
 const canceled=fromServerPost({...raw,targets:[raw.targets[0],{...raw.targets[1],scheduledAt:null,publication:{...raw.targets[1].publication,status:'CANCELLED'}}]});
 assert.deepEqual(calendarEntries([canceled]).map(e=>e.networks),[['telegram']]);
});

test('single or uniform schedules retain sub-minute time; explicit timing edit remains supported',()=>{
 for(const targets of [[raw.targets[0]],raw.targets.map(t=>({...t,scheduledAt:times[0]}))]){
  const p=fromServerPost({...raw,targets});
  assert.deepEqual(scheduled(toSavePostInput(p,'scheduled')),targets.map(()=>times[0]));
  const moved=movePost(p,'2030-01-08','13:25');
  assert.equal(validatePost(moved,'scheduled',0),null);
  assert.deepEqual(scheduled(toSavePostInput(moved,'scheduled')),targets.map(()=> '2030-01-08T10:25:00.000Z'));
 }
});

test('retained failed past target does not block editing an upcoming sibling, but a newly selected past target does',()=>{
 const post=fromServerPost({...raw,targets:[{...raw.targets[0],publication:{...raw.targets[0].publication,status:'FAILED'}},raw.targets[1]]});
 const now=Date.parse('2030-01-03T07:00:00Z');
 assert.equal(validatePost(post,'scheduled',now),null);
 assert.deepEqual(scheduled(toSavePostInput(post,'scheduled')),times);
 const uniform=fromServerPost({...raw,targets:[raw.targets[0]]});
 assert.ok(validatePost({...uniform,networks:['telegram','max']},'scheduled',now));
});

for (const state of ['SCHEDULED','BILLING_HOLD']) test(`actual calendar edit ${state} catalog cancellation retains the exact schedule precondition and releases its draft`,async()=>{
 const source={...item('catalog','USED'),sourcePostId:raw.id};
 const post={...raw,title:'Catalog',mediaIds:['A'],targets:raw.targets.map((target,i)=>({...target,
  scheduledAt:times[0],textOverride:i===1?'Override':null,publication:{...target.publication,status:state}}))};
 const expected={
  expectedSchedule:post.targets.map(t=>({provider:t.provider,scheduledAt:t.scheduledAt})),
  title:post.title,baseText:post.baseText,status:'DRAFT',mediaIds:post.mediaIds,
  targets:post.targets.map(t=>({provider:t.provider,textOverride:t.textOverride,scheduledAt:null})),
 };
 const draft={...post,status:'DRAFT',targets:post.targets.map(t=>({...t,scheduledAt:null,publication:{...t.publication,status:'CANCELLED'}}))};
 let releaseReads=0;
 const f=fixture({items:[source],scheduled:true,mutation:request=>{
  if(request.method==='PATCH'&&request.url==='/api/posts/'+raw.id)return Response.json(draft);
  if(!request.method&&request.url==='/api/library-items'){releaseReads++;return Response.json([{...source,status:'READY'}]);}
  throw Error('Unexpected request');
 }});
 f.snapshot.posts=[post];await f.settle();await f.navigate('calendar');
 const calendar=f.app.find('Calendar');assert.ok(calendar);
 calendar.props.openPost(calendar.props.posts[0]);await f.settle();
 const label=state==='BILLING_HOLD'?'Пересмотреть и выбрать время':'Редактировать / перенести';
 const edit=find(f.app.tree,node=>typeof node.props?.onClick==='function'&&text(node)===label);assert.ok(edit,label);
 edit.props.onClick();await f.settle();
 const editor=f.app.composer();assert.equal(editor.draft.id,raw.id);
 await editor.save(editor.draft,'draft');await f.settle();
 const writes=f.requests.filter(r=>r.method&&r.method!=='GET');
 assert.equal(writes.length,1);assert.equal(writes[0].method,'PATCH');assert.deepEqual(writes[0].body,expected);
 assert.equal(releaseReads,1);
 assert.equal(f.app.find('ContentLibrary').props.items[0].status,'READY');
 assert.equal(f.app.find('Content').props.posts.length,1);
 assert.equal(f.app.find('Content').props.posts[0].status,'draft');
 // The real route's parser and guards admit only this intentional draft
 // cancellation; timing drift would return a conflict before updates.
 const parsed=savePostInputSchema.parse(writes[0].body);
 const current=savePostInputSchema.parse({title:post.title,baseText:post.baseText,status:'READY',mediaIds:post.mediaIds,targets:post.targets});
 assert.doesNotThrow(()=>assertPostScheduleCurrent(current,parsed));
 assert.equal(isOnlyPostCancellation(current,parsed),true);assert.equal(hasNewScheduledTime(parsed),false);
 const stale={...current,targets:current.targets.map((t,i)=>i===1?{...t,scheduledAt:times[1]}:t)};
 assert.throws(()=>assertPostScheduleCurrent(stale,parsed),error=>error.code==='POST_SCHEDULE_CHANGED');
});

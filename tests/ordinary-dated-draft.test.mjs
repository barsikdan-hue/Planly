import test from 'node:test';
import assert from 'node:assert/strict';
import {blankPost,toSavePostInput,validateDatedDraft,fromServerPost,calendarEntries,publicationLabel,isDatedDraft,hasPendingPublications,datedUnsentDraftCount} from '../lib/planner.ts';
const date='2030-01-02T07:00:00.000Z';
const draft=()=>({...blankPost(),date:'2030-01-02',time:'10:00',text:'Fixture',networks:['telegram','max']});
const dto=(ids=[date,date],publication=null)=>({id:'draft',title:null,status:'DRAFT',baseText:'Fixture',mediaIds:[],createdAt:date,updatedAt:date,targets:ids.map((scheduledAt,index)=>({id:String(index),socialAccountId:'inc'+index,provider:index?'max':'telegram',textOverride:null,scheduledAt,publication}))});
test('explicit date-only intent yields normal DRAFT with exact Moscow timestamp, default draft still clears date',()=>{
 const raw=draft();assert.deepEqual(toSavePostInput(raw,'draft').targets.map(t=>t.scheduledAt),[null,null]);
 const timed=toSavePostInput({...raw,draftCalendarDate:true},'draft');assert.equal(timed.status,'DRAFT');assert.deepEqual(timed.targets.map(t=>t.scheduledAt),[date,date]);assert.equal('draftCalendarDate' in timed,false);assert.equal('planOnly' in timed,false);
 const scheduled=toSavePostInput(raw,'scheduled');assert.equal(scheduled.status,'READY');assert.deepEqual(scheduled.targets.map(t=>t.scheduledAt),[date,date]);
});
test('dated ordinary DRAFT is visible without runnable/published status; undated or contradictory state never receives safe label',()=>{
 const saved=fromServerPost(dto());assert.equal(isDatedDraft(saved),true);assert.equal(publicationLabel(saved),'Черновик с датой · без отправки');assert.equal(saved.status,'draft');assert.equal(hasPendingPublications([saved]),false);assert.equal(calendarEntries([saved]).length,1);
 assert.equal(calendarEntries([fromServerPost(dto([null,null]))]).length,0);
 const pending=fromServerPost(dto([date,date],{status:'PUBLISHING',remoteId:null,remoteUrl:null,error:null}));assert.equal(isDatedDraft(pending),false);assert.notEqual(publicationLabel(pending),'Черновик с датой · без отправки');
 const mixed=fromServerPost(dto([date,'2030-01-02T10:00:00.000Z']));assert.deepEqual(calendarEntries([mixed]).map(x=>[x.time,x.networks]),[['10:00',['telegram']],['13:00',['max']]]);
});
test('date-only does not convert an existing READY or owner-only marked draft and rejects missing/invalid date',()=>{
 for(const p of [{...draft(),id:'ready',status:'scheduled'},{...draft(),planOnly:true},{...draft(),networks:[]},{...draft(),date:'2030-02-31'}]){assert.ok(validateDatedDraft(p));assert.throws(()=>toSavePostInput({...p,draftCalendarDate:true},'draft'));}
 const raw=fromServerPost({...dto(),planOnly:true});assert.equal(raw.planOnly,true);assert.deepEqual(toSavePostInput(raw,'draft').targets.map(t=>t.scheduledAt),[date,date]);
 const ordinary=fromServerPost(dto());const moved=toSavePostInput({...ordinary,time:'11:00',draftCalendarDate:true},'draft');assert.equal(moved.status,'DRAFT');assert.deepEqual(moved.targets.map(t=>t.scheduledAt),['2030-01-02T08:00:00.000Z','2030-01-02T08:00:00.000Z']);assert.deepEqual(moved.expectedSchedule,ordinary.scheduleBaseline);
});

test('dashboard counts both safe dated draft types once, never queued or ambiguous drafts',()=>{
 const normal=fromServerPost(dto());
 const planOnly=fromServerPost({...dto(),id:'plan-only',planOnly:true});
 const mixed=fromServerPost({...dto([date,'2030-01-02T10:00:00.000Z']),id:'mixed'});
 const undated=fromServerPost({...dto([null,null]),id:'undated'});
 const uncertain=fromServerPost({...dto([date,date],{status:'PUBLISHING',remoteId:null,remoteUrl:null,error:null}),id:'uncertain',planOnly:true});
 const queued=fromServerPost({...dto(),id:'queued',status:'READY'});
 assert.equal(datedUnsentDraftCount([normal,planOnly,mixed,undated,uncertain,queued],['2030-01-02']),3);
 assert.equal(datedUnsentDraftCount([normal,planOnly,mixed],['2030-01-03']),0);
});

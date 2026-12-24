import test from 'node:test';
import assert from 'node:assert/strict';
import {fromServerPost, toSavePostInput, hasPendingPublications, statusNames, publicationLabel, notificationPosts} from '../lib/planner.ts';

const target=(s,remoteId=null,extra={})=>({id:'target',socialAccountId:'local',provider:'telegram',textOverride:null,scheduledAt:null,publication:s?{status:s,remoteId,remoteUrl:null,error:null}:null,...extra});
const dto=(targets,id='p',status='READY')=>({id,status,baseText:'Текст',title:null,targets,mediaIds:[]});
const pub=target('PUBLISHED','confirmed'), fail=target('FAILED'), hold=target('BILLING_HOLD'), cancelled=target('CANCELLED'), sending=target('PUBLISHING');
test('display projection is read-only and does not change action/queue state',()=>{
  const matrix=[
    [[], 'draft','Черновик'],[[sending],'scheduled','Отправляется'],[[pub,cancelled],'draft','Частично опубликовано · 1 из 2'],
    [[pub,hold],'held','На паузе · опубликовано 1 из 2'],[[pub,fail],'failed','Ошибка · опубликовано 1 из 2'],[[pub,pub],'published','Опубликовано'],
    [[target('PUBLISHED')],'scheduled','Результат не подтверждён'],[[cancelled],'draft','Отправка отменена'],
    [[target('SCHEDULED')],'scheduled','Запланировано'],[[target('QUEUED')],'scheduled','Запланировано'],
    [[fail,hold],'held','На паузе'],[[target('REQUIRES_RECONNECT')],'failed','Ошибка'],[[pub,sending],'scheduled','Отправляется · опубликовано 1 из 2'],
    [[target(null)],'scheduled','Запланировано'],
  ];
  for(const [targets,machine,label] of matrix){
    const raw=dto(targets,'p',targets.length?'READY':'DRAFT'), snapshot=structuredClone(raw);
    const post=fromServerPost(raw);
    assert.equal(post.status,machine);assert.equal(publicationLabel(post),label);
    assert.deepEqual(raw,snapshot);
    assert.equal(hasPendingPublications([post]),post.targets.some(t=>t.status==='scheduled'));
    assert.equal(toSavePostInput(post,'draft').targets.some(t=>'publicationState' in t),false);
  }
  assert.equal(publicationLabel({status:'draft',targets:[]}),statusNames.draft);
});
test('notification posts are deduplicated and only active failures with evidence are included',()=>{
  const ack={approvalCancelledAt:'2026-10-12T10:00:00Z',cancelApproval:{reason:'ALREADY_CANCELLED'}};
  const posts=[dto([fail,fail],'a'),dto([hold,fail],'b'),dto([target('REQUIRES_RECONNECT',null,ack)],'c'),dto([target('FAILED',null,{approvalCancelledAt:ack.approvalCancelledAt})],'d'),dto([pub],'e'),dto([sending],'f')].map(fromServerPost);
  assert.deepEqual(notificationPosts(posts).map(p=>p.id),['a','b','d']);
  assert.deepEqual(notificationPosts([]),[]);
});

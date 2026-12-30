import test,{afterEach} from 'node:test';
import assert from 'node:assert/strict';
import { cleanupEditors,mountEditor,memoryStorage,findAll } from './helpers/editor-mode-fixture.mjs';
import {readPendingCreation} from '../lib/client/pending-creation.ts';
import {targetLabel,fromServerPost} from '../lib/planner.ts';
afterEach(cleanupEditors);
const media=[{id:'video',originalName:'private-filename.mp4',mimeType:'video/mp4',byteSize:18400,width:640,height:360,durationMs:3000,source:'UPLOAD',createdAt:'2030-01-01T00:00:00Z'}];
const socialAccounts=[{id:'vk-account',provider:'vk',providerAccountId:'-123',displayName:'Fixture',enabled:true,connectionStatus:'CONNECTED',vkVideoWallAvailable:true}];
const reply=(r)=>({id:'saved-vk',title:r.body.title??null,baseText:r.body.baseText,status:r.body.status,mediaIds:r.body.mediaIds,createdAt:'2030-01-01T00:00:00Z',updatedAt:'2030-01-01T00:00:00Z',targets:r.body.targets.map(t=>({...t,id:'vk-target',socialAccountId:'vk-account',publication:{status:'PUBLISHING',remoteId:null,remoteUrl:null,error:null}}))});
async function prepare(x){await x.settle();x.app.composer().setDraft(p=>({...p,title:'Useful title',text:'Caption',networks:['vk'],mediaIds:['video']}));await x.settle();}
function txt(node){if(Array.isArray(node))return node.map(txt).join('');if(typeof node==='string')return node;return node?.props?txt(node.props.children):'';}
function press(x,label){const n=findAll(x.composer.tree,n=>n.props?.onClick&&txt(n)===label)[0];assert.ok(n,label);assert.equal(n.props.disabled,false);n.props.onClick();}

test('actual editor one action serializes title and intent once, lost response restores same idempotent request without a new post',async()=>{
 const cache=memoryStorage();const calls=[];const mutation=r=>{calls.push(r);if(calls.length===1)throw Error('response lost');return Response.json(reply(r));};
 const first=mountEditor({cache,media,socialAccounts,mutation});await prepare(first);
 press(first,'Опубликовать сейчас');await first.settle();press(first,'Отправить сейчас');await first.settle();
 assert.equal(calls.length,1);assert.equal(calls[0].body.vkVideoAction,'VIDEO_AND_WALL');assert.equal(calls[0].body.title,'Useful title');assert.equal(calls[0].body.expectedVkDestinationId,'-123');assert.ok(calls[0].key);
 const pending=readPendingCreation(cache,'owner');assert.equal(pending.input.vkVideoAction,'VIDEO_AND_WALL');assert.equal(pending.input.title,'Useful title');first.unmount();
 const second=mountEditor({cache,media,socialAccounts,mutation});await second.settle();assert.equal(calls.length,1);assert.equal(second.app.composer().draft.title,'Useful title');
 const recovery=findAll(second.app.tree,n=>n.props?.onClick&&txt(n)==='Повторить сохранение')[0];assert.ok(recovery);recovery.props.onClick();await second.settle();
 assert.equal(calls.length,2);assert.deepEqual(calls[1],calls[0]);assert.equal(readPendingCreation(cache,'owner'),null);
 const post=fromServerPost(reply(calls[0]));assert.equal(post.status,'scheduled');assert.notEqual(targetLabel(post.targets[0]),'Опубликовано');
});
test('unknown combined request with edited caption never silently PATCHes a second action',async()=>{
 const cache=memoryStorage(),calls=[];const mutation=r=>{calls.push(r);if(calls.length===1)throw Error('response lost');return Response.json(reply(r));};
 const first=mountEditor({cache,media,socialAccounts,mutation});await prepare(first);await first.app.composer().publishNow(first.app.composer().draft,'VIDEO_AND_WALL');await first.settle();
 assert.equal(calls[0].body.vkVideoAction,'VIDEO_AND_WALL');first.app.composer().setDraft(p=>({...p,text:'New unconfirmed text'}));await first.settle();
 await first.app.composer().publishNow(first.app.composer().draft,'VIDEO_AND_WALL');await first.settle();
 assert.equal(calls.length,2);assert.deepEqual(calls[1],calls[0]);assert.ok(calls.every(r=>r.method==='POST'));assert.equal(first.app.composer().draft.text,'New unconfirmed text');
});


test('draft has no combined action and scheduled submit uses the same explicit contract',async()=>{
 const calls=[];const x=mountEditor({media,socialAccounts,mutation:r=>{calls.push(r);return Response.json(reply(r));}});await prepare(x);
 x.app.composer().setDraft(p=>({...p,date:'2030-01-02',time:'10:00'}));await x.settle();
 await x.app.composer().save(x.app.composer().draft,'draft');await x.settle();assert.equal(calls[0].body.status,'DRAFT');assert.equal(calls[0].body.vkVideoAction,undefined);
 await x.navigate('create');await prepare(x);x.app.composer().setDraft(p=>({...p,date:'2030-01-02',time:'10:00'}));await x.settle();
 await x.app.composer().save(x.app.composer().draft,'scheduled','VIDEO_AND_WALL');await x.settle();assert.equal(calls[1].body.status,'READY');assert.equal(calls[1].body.vkVideoAction,'VIDEO_AND_WALL');assert.equal(calls[1].body.title,'Useful title');assert.equal(calls[1].body.targets[0].scheduledAt,'2030-01-02T07:00:00.000Z');
});

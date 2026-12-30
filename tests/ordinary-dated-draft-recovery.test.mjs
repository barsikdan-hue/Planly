import test,{afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {cleanupEditors,mountEditor,memoryStorage,findAll} from './helpers/editor-mode-fixture.mjs';
import {readPendingCreation} from '../lib/client/pending-creation.ts';
afterEach(cleanupEditors);
const reply=r=>({id:'dated-draft',title:null,baseText:r.body.baseText,status:r.body.status,mediaIds:r.body.mediaIds,createdAt:'2030-01-01T00:00:00Z',updatedAt:'2030-01-01T00:00:00Z',targets:r.body.targets.map(t=>({...t,id:'tg',socialAccountId:'tg',publication:null}))});
async function prepare(x){await x.settle();x.app.composer().setDraft(p=>({...p,text:'Draft copy',date:'2030-01-02',time:'10:00'}));await x.settle();}
function text(node){if(Array.isArray(node))return node.map(text).join('');if(typeof node==='string')return node;return node?.props?text(node.props.children):'';}

test('lost date-only response replays the original DRAFT key/date instead of scheduling or clearing it',async()=>{
 const cache=memoryStorage(),calls=[];const mutation=r=>{calls.push(r);if(calls.length===1)throw Error('response lost');return Response.json(reply(r));};
 const first=mountEditor({cache,mutation});await prepare(first);await first.app.composer().save({...first.app.composer().draft,draftCalendarDate:true},'draft');await first.settle();
 assert.equal(calls.length,1);assert.equal(calls[0].body.status,'DRAFT');assert.equal(calls[0].body.targets[0].scheduledAt,'2030-01-02T07:00:00.000Z');assert.equal(readPendingCreation(cache,'owner').intent,'dated-draft');first.unmount();
 const next=mountEditor({cache,mutation});await next.settle();assert.equal(calls.length,1);const retry=findAll(next.app.tree,n=>n.props?.onClick&&text(n)==='Повторить сохранение')[0];assert.ok(retry);retry.props.onClick();await next.settle();
 assert.equal(calls.length,2);assert.deepEqual(calls[1],calls[0]);assert.equal(readPendingCreation(cache,'owner'),null);
});
test('a different date-only/plain intent while the previous request is unknown is not applied as an implicit PATCH',async()=>{
 for(const dated of [true,false]){
  const cache=memoryStorage(),calls=[];const mutation=r=>{calls.push(r);if(calls.length===1)throw Error('response lost');return Response.json(reply(r));};
  const x=mountEditor({cache,mutation});await prepare(x);
  await x.app.composer().save({...x.app.composer().draft,...(dated?{draftCalendarDate:true}:{})},'draft');await x.settle();assert.equal(calls.length,1);
  await x.app.composer().save({...x.app.composer().draft,...(!dated?{draftCalendarDate:true}:{})},'draft');await x.settle();
  assert.equal(calls.length,2);assert.deepEqual(calls[1],calls[0]);assert.ok(calls.every(r=>r.method==='POST'));x.unmount();
 }
});

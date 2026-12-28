import test,{before,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'node:module';
import {createHarness} from './helpers/planner-hook-harness.mjs';
register('./helpers/planner-lifecycle-loader.mjs',import.meta.url);
let Invitations;
before(async()=>({Invitations}=await import('../components/planner/invitations.tsx')));
const original={fetch:globalThis.fetch,window:globalThis.window};let h;
afterEach(()=>{h?.unmount();Object.assign(globalThis,original);});
function text(n){
  if(typeof n==='string'||typeof n==='number')return String(n);
  if(!n||typeof n!=='object')return '';
  return (Array.isArray(n)?n:[n.props?.children]).flat().map(text).join('');
}
function nodes(node,pred){
  if(!node||typeof node!=='object')return [];
  const children=Array.isArray(node)?node:node.props?.children;
  return [...(pred(node)?[node]:[]),...(Array.isArray(children)?children:[children]).flatMap(n=>nodes(n,pred))];
}
function submit(){return nodes(h.tree,n=>n.type==='button'&&n.props.type==='submit')[0];}
function mount(){h=createHarness(()=>Invitations());h.render();return h;}
test('initial pending and error never show false empty or allow writes; retry can reach actual empty',async()=>{
  let resolveFirst,requests=0;
  globalThis.fetch=async()=>{requests++;return requests===1?new Promise(r=>resolveFirst=r):Response.json({invitations:[]});};
  mount();
  assert.match(text(h.tree),/Загружаем приглашения/);
  assert.doesNotMatch(text(h.tree),/Приглашений пока нет/);
  assert.equal(submit().props.disabled,true);
  resolveFirst(new Response(null,{status:503}));await h.settle();
  assert.match(text(h.tree),/Не удалось загрузить приглашения/);
  assert.doesNotMatch(text(h.tree),/Приглашений пока нет/);
  assert.equal(submit().props.disabled,true);
  const retry=nodes(h.tree,n=>n.type==='button'&&text(n)==='Повторить загрузку')[0];assert.ok(retry);
  retry.props.onClick();await h.settle();
  assert.match(text(h.tree),/Приглашений пока нет/);
  assert.equal(submit().props.disabled,false);
  assert.equal(requests,2);
});
for(const [status,path] of [[401,'/login'],[403,'/']])test('initial '+status+' redirects and never presents empty list',async()=>{
  let redirected;globalThis.window={location:{assign:p=>{redirected=p;}},sessionStorage:{setItem(){}}};
  globalThis.fetch=async()=>new Response(null,{status});
  mount();await h.settle();
  assert.equal(redirected,path);
  assert.doesNotMatch(text(h.tree),/Приглашений пока нет/);
  assert.equal(submit().props.disabled,true);
});
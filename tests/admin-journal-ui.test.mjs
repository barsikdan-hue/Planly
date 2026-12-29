import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as hooks from './helpers/planner-hook-harness.mjs';
import * as contract from '../lib/contracts/admin-audit.ts';

// Actual journal client and callbacks on JSX objects, every request synthetic.
// This does not start Next, DB, Redis, a browser or external provider.
const jsx=(type,props,key)=>({type,props,key});
const exported={};
const source=readFileSync(new URL('../components/planner/admin-audit-journal.tsx',import.meta.url),'utf8');
const output=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
let stubFetch=()=>{throw new Error('Unconfigured fixture fetch');};
runInNewContext(output,{exports:exported,require(name){
  if(name==='react')return hooks;
  if(name==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'fragment'};
  if(name==='next/link')return {__esModule:true,default:'a'};
  if(name==='../../lib/contracts/admin-audit')return contract;
  throw new Error('Unexpected import: '+name);
},fetch:(...args)=>stubFetch(...args),AbortController,setTimeout,clearTimeout,Intl,Date,URLSearchParams,Response});
const {AdminAuditJournal}=exported;
let app;
afterEach(()=>app?.unmount());
const expand=node=>{
  if(Array.isArray(node))return node.map(expand);
  if(!node||typeof node!=='object')return node;
  if(typeof node.type==='function')return expand(node.type(node.props));
  return {...node,props:{...node.props,children:expand(node.props?.children)}};
};
function all(node,predicate){
  if(Array.isArray(node))return node.flatMap(item=>all(item,predicate));
  if(!node||typeof node!=='object')return [];
  return [...(predicate(node)?[node]:[]),...all(node.props?.children,predicate)];
}
function text(node){
  if(Array.isArray(node))return node.map(text).join(' ');
  if(node==null||typeof node==='boolean')return '';
  return typeof node==='object'?text(node.props?.children):String(node);
}
const visible=node=>text(node).replace(/\s+/g,' ').trim();
const tree=()=>expand(app.tree);
const one=predicate=>all(tree(),predicate)[0];
const events=()=>all(tree(),n=>n.props?.['data-audit-event']);
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const actor='a'.repeat(64), subject='b'.repeat(64), target=subject, postTarget='c'.repeat(64);
const operation=i=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const event=(i=1,patch={})=>({operationId:operation(i),relatedOperationId:null,actorRef:actor,subjectRef:subject,targetUserRef:target,action:'USER_BLOCK',reason:'SECURITY',outcome:'DB_COMMITTED',occurredAt:new Date(Date.parse('2026-12-24T21:30:00.000Z')-(i-1)*60_000).toISOString(),...patch});
const page=(rows=[],nextCursor=null)=>({events:rows,nextCursor});
const cursorFor=row=>`${row.occurredAt}@${row.operationId}`;
function init(respond){
  const calls=[];
  stubFetch=async(url,options)=>{
    const parsed=new URL(url,'https://fixture.test');assert.equal(parsed.origin,'https://fixture.test');assert.equal(parsed.pathname,'/api/admin/audit');
    assert.equal(options?.method,'GET');assert.equal(options?.cache,'no-store');assert.equal(options?.credentials,'same-origin');assert.equal(parsed.searchParams.get('limit'),'25');
    calls.push(parsed);return respond(parsed);
  };
  app=hooks.createHarness(()=>AdminAuditJournal());app.render();return calls;
}
function field(name,value){one(n=>n.props?.['data-audit-filter']===name).props.onChange({currentTarget:{value}});}
function submit(){app.render();one(n=>n.props?.['data-audit-filters']).props.onSubmit({preventDefault(){}});}
function click(name){one(n=>n.props?.['data-audit-control']===name).props.onClick();app.render();}

test('journal renders MSK and distinct committed, no change, pending, rejected, failed, unknown outcomes without raw content',async()=>{
  const pending=deferred(),calls=init(()=>pending.promise);assert.match(visible(tree()),/Загрузка журнала/);assert.equal(events().length,0);
  const rows=[event(1,{email:'PRIVATE_EMAIL_FIXTURE',token:'SECRET_TOKEN_FIXTURE',baseText:'PRIVATE_CONTENT_FIXTURE'}),event(2,{action:'USER_RESTORE',reason:'OWNER_REQUEST',outcome:'NO_CHANGE'}),event(3,{action:'USER_DELETE',outcome:'CLEANUP_PENDING'}),event(4,{action:'POST_RESCHEDULE',subjectRef:postTarget,reason:'SCHEDULE_CHANGE',outcome:'QUEUE_RECONCILE_PENDING'}),event(5,{action:'POST_RESCHEDULE',subjectRef:postTarget,reason:'SCHEDULE_CHANGE',outcome:'REJECTED',relatedOperationId:operation(4)}),event(6,{action:'POST_RESCHEDULE',subjectRef:postTarget,reason:'SCHEDULE_CHANGE',outcome:'FAILED',relatedOperationId:operation(4)}),event(7,{action:'POST_RESCHEDULE',subjectRef:postTarget,reason:'SCHEDULE_CHANGE',outcome:'UNKNOWN',relatedOperationId:operation(4)}),event(8,{action:'USER_RESET_PASSWORD',reason:'OWNER_REQUEST'}),event(9,{action:'INVITATION_REVOKE',reason:'INVITE_MANAGEMENT',subjectRef:'d'.repeat(64),targetUserRef:null})];
  pending.resolve(Response.json(page(rows)));await app.settle();assert.equal(calls.length,1);assert.equal(events().length,9);
  const body=visible(tree());assert.match(body,/25\.12\.2026.*00:30/);assert.match(body,/МСК/);assert.match(body,/Блокировка пользователя/);
  for(const label of ['Изменение сохранено в базе','Без изменений','Очистка ожидала на момент записи','Сверка очереди ожидала на момент записи','Отклонено','Ошибка','Исход неизвестен'])assert.ok(body.includes(label),label);
  assert.match(body,/не подтверждены/);assert.match(body,/Коды записи/);assert.match(body,new RegExp(actor));assert.match(body,new RegExp(subject));assert.match(body,new RegExp(target));assert.match(body,new RegExp(postTarget));
  const rowText=id=>visible(events().find(row=>row.props['data-audit-event']===operation(id)));
  assert.match(rowText(2),/Снятие блокировки/);assert.match(rowText(2),/Административное решение/);assert.match(rowText(2),/не гарантирует доступ: оплата, подтверждение почты и срок доступа/);
  assert.match(rowText(8),/Выдача ссылки для сброса пароля/);assert.match(rowText(8),/не означает смену пароля/);
  assert.match(rowText(9),/Обработка запроса на отзыв приглашения/);assert.match(rowText(9),/истёкшего приглашения или отсутствие изменений, а не фактический отзыв/);
  assert.match(rowText(3),/Очистка ожидала на момент записи/);assert.match(rowText(3),/Текущий статус не проверяется/);
  assert.match(rowText(4),/Сверка очереди ожидала на момент записи/);assert.match(rowText(4),/текущий статус не проверяется/);
  assert.doesNotMatch(JSON.stringify(tree()),/PRIVATE_EMAIL_FIXTURE|SECRET_TOKEN_FIXTURE|PRIVATE_CONTENT_FIXTURE/);
});

test('bounded keyset next and previous preserve filters; filter change resets to first page',async()=>{
  const first=Array.from({length:25},(_,i)=>event(i+1));const cursor=cursorFor(first.at(-1));
  const calls=init(url=>Response.json(url.searchParams.has('cursor')?page([event(26)]):page(first,cursor)));await app.settle();assert.equal(events().length,25);
  assert.equal(one(n=>n.props?.['data-audit-control']==='previous').props.disabled,true);
  click('next');assert.equal(events().length,0);await app.settle();assert.equal(events().length,1);assert.equal(calls[1].searchParams.get('cursor'),cursor);assert.equal(one(n=>n.props?.['data-audit-control']==='next').props.disabled,true);
  click('previous');await app.settle();assert.equal(calls[2].searchParams.has('cursor'),false);assert.equal(events().length,25);
  click('next');await app.settle();field('action','USER_BLOCK');field('outcome','DB_COMMITTED');field('actorRef',actor);field('targetUserRef',target);submit();await app.settle();
  const query=calls.at(-1).searchParams;assert.equal(query.has('cursor'),false);assert.equal(query.get('action'),'USER_BLOCK');assert.equal(query.get('outcome'),'DB_COMMITTED');assert.equal(query.get('actorRef'),actor);assert.equal(query.get('targetUserRef'),target);assert.equal(one(n=>n.props?.['data-audit-control']==='previous').props.disabled,true);
  click('next');await app.settle();assert.equal(calls.at(-1).searchParams.get('actorRef'),actor);assert.equal(calls.at(-1).searchParams.get('cursor'),cursor);
  click('refresh');await app.settle();assert.equal(calls.at(-1).searchParams.has('cursor'),false);assert.equal(calls.at(-1).searchParams.get('action'),'USER_BLOCK');
});

test('invalid pasted identity never sent; exact empty state differs from filtered empty',async()=>{
  const calls=init(()=>Response.json(page()));await app.settle();assert.match(visible(tree()),/Записей пока нет/);assert.equal(events().length,0);
  field('targetUserRef','agent@example.test');submit();await app.settle();assert.equal(calls.length,1);assert.match(visible(tree()),/64-символьный код/);
  field('targetUserRef',target);submit();await app.settle();assert.equal(calls.length,2);assert.match(visible(tree()),/Нет записей по указанным фильтрам/);
  click('reset');await app.settle();assert.equal(calls.length,3);assert.equal(calls.at(-1).searchParams.has('targetUserRef'),false);assert.match(visible(tree()),/Записей пока нет/);
});

test('refresh clears stale rows; access and server failures or malformed identity/cursor are not empty or success',async()=>{
  const pending=deferred();let count=0;
  init(()=>++count===1?Response.json(page([event()])):pending.promise);await app.settle();assert.equal(events().length,1);
  click('refresh');assert.equal(events().length,0);pending.resolve(Response.json({code:'FORBIDDEN',private:'SECRET_FIXTURE'},{status:403}));await app.settle();assert.equal(events().length,0);assert.match(visible(tree()),/только администратору/i);assert.doesNotMatch(visible(tree()),/SECRET_FIXTURE|Записей пока нет/);app.unmount();
  for(const respond of [()=>Response.json({}, {status:401}),()=>Response.json({}, {status:400}),()=>Response.json({}, {status:500}),()=>Response.json(page([event(1,{subjectRef:'agent@example.test'})])),()=>Response.json(page([event()],cursorFor(event(2)))),()=>Promise.reject(new Error('SECRET_NETWORK_FIXTURE'))]){
    init(respond);await app.settle();assert.equal(events().length,0);assert.ok(one(n=>n.props?.role==='alert'));assert.doesNotMatch(visible(tree()),/agent@example.test|SECRET_NETWORK_FIXTURE|Записей пока нет/);app.unmount();
  }
});

test('nested admin entry preserves existing server layout gate and page has real journal component',()=>{
  const page=readFileSync(new URL('../app/admin/audit/page.tsx',import.meta.url),'utf8');
  const layout=readFileSync(new URL('../app/admin/layout.tsx',import.meta.url),'utf8');
  assert.match(page,/<AdminAuditJournal\s*\/>/);assert.match(layout,/await requireOwner\(\)/);assert.match(layout,/role !== 'ADMIN'/);assert.match(layout,/accessState !== 'ACTIVE'/);
});

test('old J30 audit reads exactly known newer J31 rows but never sends unsupported action filter',async()=>{
  const rows=[
    event(1,{action:'SUBSCRIPTION_SETTINGS_UPDATE',reason:'OWNER_REQUEST',targetUserRef:null}),
    event(2,{action:'PROMO_CREATE',reason:'OWNER_REQUEST',targetUserRef:null,code:'SECRET_PROMO_FIXTURE'}),
    event(3,{action:'PROMO_UPDATE',reason:'OWNER_REQUEST',targetUserRef:null}),
    event(4,{action:'USER_GRANT_TRIAL',reason:'OWNER_REQUEST'}),
    event(5,{action:'POST_RETRY',reason:'SUPPORT',outcome:'QUEUE_RECONCILE_PENDING'}),
  ];
  let response=rows;
  const calls=init(()=>Response.json(page(response)));await app.settle();
  assert.equal(events().length,5);
  const body=visible(tree());for(const label of ['Настройка пробного доступа и скидок','Создание промокода','Изменение промокода','Выдача пробного доступа','Запрос на возврат публикации в очередь'])assert.ok(body.includes(label),label);
  assert.match(body,/не означает оплату/);assert.match(body,/не подтверждает отправку/);assert.doesNotMatch(JSON.stringify(tree()),/SECRET_PROMO_FIXTURE/);
  const actionOptions=all(one(n=>n.props?.['data-audit-filter']==='action'),n=>n.type==='option').map(n=>n.props.value);
  assert.deepEqual(actionOptions,['',...contract.adminAuditActions]);
  for(const row of rows)assert.equal(actionOptions.includes(row.action),contract.adminAuditActions.includes(row.action));
  const unsupported=rows.find(row=>!contract.adminAuditActions.includes(row.action));
  if(unsupported){
    field('action',unsupported.action);submit();await app.settle();
    assert.equal(calls.length,1);assert.match(visible(tree()),/Неверный фильтр/);
  }
  field('action','USER_BLOCK');submit();await app.settle();
  assert.equal(calls.at(-1).searchParams.get('action'),'USER_BLOCK');assert.equal(events().length,0);assert.match(visible(tree()),/Журнал временно недоступен/);
  response=[event(1,{action:'USER_BLOCK'})];click('refresh');await app.settle();assert.equal(events().length,1);
  click('reset');await app.settle();assert.ok(!calls.at(-1).searchParams.has('action'));
  for(const bad of [{action:'UNRECOGNIZED_PRIVATE_ACTION'},{action:'PROMO_CREATE',actorRef:'private@example.test'},{action:'USER_GRANT_TRIAL',occurredAt:'2026-12-29T05:10:00Z'},{action:'POST_RETRY',reason:'UNRECOGNIZED_PRIVATE_REASON'},{action:'POST_RETRY',outcome:'UNRECOGNIZED_PRIVATE_OUTCOME'}]){
    response=[event(1,bad)];click('refresh');await app.settle();assert.equal(events().length,0);assert.match(visible(tree()),/Журнал временно недоступен/);assert.doesNotMatch(visible(tree()),/UNRECOGNIZED_PRIVATE|private@example.test/);
  }
});
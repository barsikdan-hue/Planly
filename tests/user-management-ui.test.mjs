import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'node:module';
import {createHarness} from './helpers/planner-hook-harness.mjs';
register('./helpers/planner-lifecycle-loader.mjs',import.meta.url);
const {UserManagement}=await import('../components/planner/user-management.tsx');
const originalFetch=globalThis.fetch,originalWindow=globalThis.window;
let app;
afterEach(()=>{app?.unmount();globalThis.fetch=originalFetch;globalThis.window=originalWindow;});
const colleague={id:'fixture-user',email:'colleague@example.test',displayName:'Коллега',accessState:'ACTIVE',createdAt:'2026-10-15T00:00:00.000Z'};
function find(node,predicate){if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of [node.props?.children??node].flat(Infinity)){if(child===node)continue;const found=find(child,predicate);if(found)return found;}return null;}
function text(node){if(typeof node==='string')return node;if(!node||typeof node!=='object')return '';return [node.props?.children??node].flat(Infinity).filter(x=>x!==node).map(text).join('');}
const button=label=>find(app.tree,node=>node.type==='button'&&text(node)===label);
async function setup(mutate){globalThis.window={location:{assign(){}}};globalThis.fetch=async(url,init)=>init?.method==='POST'?mutate(url,init):Response.json({users:[colleague]});app=createHarness(()=>UserManagement());await app.settle();}
test('cancelled confirmation never changes access; confirmed block updates the existing screen',async()=>{
  const writes=[];
  await setup(async(url,init)=>{writes.push({url,body:JSON.parse(init.body)});return Response.json({user:{...colleague,accessState:'BLOCKED'}});});
  button('Заблокировать').props.onClick();await app.settle();
  assert.ok(find(app.tree,n=>n.props?.role==='alertdialog'));assert.equal(writes.length,0);
  button('Отмена').props.onClick();await app.settle();assert.equal(writes.length,0);
  button('Заблокировать').props.onClick();await app.settle();
  await button('Подтвердить').props.onClick();await app.settle();
  assert.deepEqual(writes,[{url:'/api/admin/users/fixture-user',body:{action:'block'}}]);
  assert.ok(button('Снять блокировку'));assert.ok(find(app.tree,n=>n.props?.role==='status'));
});
test('expired ADMIN mutation cannot show success or retain a colleague action',async()=>{
  const redirects=[];await setup(async()=>Response.json({error:'Unauthorized'},{status:401}));
  window.location.assign=url=>redirects.push(url);
  button('Заблокировать').props.onClick();await app.settle();await button('Подтвердить').props.onClick();await app.settle();
  assert.deepEqual(redirects,['/login']);assert.equal(find(app.tree,n=>n.props?.role==='status'),null);
});
test('two confirmation callbacks while one mutation is pending send only once',async()=>{
  let release,writes=0;const held=new Promise(resolve=>{release=resolve;});
  await setup(async()=>{writes++;await held;return Response.json({user:{...colleague,accessState:'BLOCKED'}});});
  button('Заблокировать').props.onClick();await app.settle();const confirm=button('Подтвердить').props.onClick;
  const first=confirm(),second=confirm();assert.equal(writes,1);
  release();await Promise.all([first,second]);await app.settle();assert.ok(button('Снять блокировку'));
});

test('admin narrows the list locally by name, email and status and can recover an empty result',async()=>{
  let reads=0;
  globalThis.window={location:{assign(){}}};
  globalThis.fetch=async()=>{
    reads++;
    return Response.json({users:[colleague,{...colleague,id:'b',displayName:'Анна',email:'anna@example.test',accessState:'BLOCKED',billing:{mode:'TEST',emailVerified:false,pending:1,confirmed:0,paidThrough:null}}]});
  };
  app=createHarness(()=>UserManagement());await app.settle();
  const change=async(type,value)=>{
    find(app.tree,node=>node.type===type).props.onChange({target:{value}});
    await app.settle();
  };
  await change('input',' АННА ');
  assert.match(text(app.tree),/anna@example/);
  assert.doesNotMatch(text(app.tree),/colleague@example/);
  await change('select','ACTIVE');
  assert.match(text(app.tree),/Совпадений нет/);
  button('Сбросить фильтры').props.onClick();await app.settle();
  assert.match(text(app.tree),/Найдено 2 из 2/);
  for(const filter of ['BLOCKED','unverified','pending']){
    await change('select',filter);
    assert.match(text(app.tree),/anna@example/);
    assert.doesNotMatch(text(app.tree),/colleague@example/);
  }
  await change('select','all');await change('input','COLLEAGUE@');
  assert.doesNotMatch(text(app.tree),/anna@example/);
  assert.match(text(app.tree),/colleague@example/);
  assert.equal(reads,1);
});

test('admin sees account, manual and paid rights as independent facts and no delivery promise', async()=>{
  globalThis.window={location:{assign(){}}};
  globalThis.fetch=async()=>Response.json({users:[{...colleague,billing:{mode:'TEST',emailVerified:false,pending:1,confirmed:0,paidThrough:null},effectiveAccess:{canPublish:false,reason:'EMAIL_UNVERIFIED'}}]});
  app=createHarness(()=>UserManagement());await app.settle();
  const rendered=text(app.tree);
  assert.match(rendered,/Активен/);
  assert.match(rendered,/Проверочных периодов нет/);
  assert.match(rendered,/Право на публикации по условиям аккаунта: нет/);
  assert.match(rendered,/Почта не подтверждена/);
  assert.match(rendered,/не подтверждает доступность соцсети/);
});

test('block then restore keep the current server billing row and pending filter',async()=>{
  const writes=[];const known={...colleague,billing:{mode:'TEST',emailVerified:true,pending:1,confirmed:2,paidThrough:'2099-01-01T00:00:00Z'},effectiveAccess:{canPublish:true,reason:'ALLOWED'}};
  globalThis.window={location:{assign(){}}};globalThis.fetch=async(_url,init)=>{
    if(init?.method!=='POST')return Response.json({users:[known]});
    const {action}=JSON.parse(init.body);writes.push(action);
    return Response.json({user:{...known,accessState:action==='block'?'BLOCKED':'ACTIVE',billing:{...known.billing,paidThrough:action==='block'?known.billing.paidThrough:'2099-02-01T00:00:00Z'},effectiveAccess:action==='block'?{canPublish:false,reason:'ACCOUNT_BLOCKED'}:known.effectiveAccess}});
  };
  app=createHarness(()=>UserManagement());await app.settle();
  find(app.tree,node=>node.type==='select').props.onChange({target:{value:'pending'}});await app.settle();
  button('Заблокировать').props.onClick();await app.settle();await button('Подтвердить').props.onClick();await app.settle();
  assert.match(text(app.tree),/Найдено 1 из 1/);assert.match(text(app.tree),/Проверочный период до/);assert.match(text(app.tree),/Право на публикации по условиям аккаунта: нет/);
  button('Снять блокировку').props.onClick();await app.settle();await button('Подтвердить').props.onClick();await app.settle();
  assert.match(text(app.tree),/Найдено 1 из 1/);assert.match(text(app.tree),/Проверочный период до/);assert.match(text(app.tree),/Право на публикации по условиям аккаунта: есть/);assert.deepEqual(writes,['block','restore']);
});

test('unblocking does not promise login or publication access when other account requirements are unmet', async()=>{
  const blocked={...colleague,accessState:'BLOCKED',accessExpiresAt:'2020-01-01T00:00:00Z',billing:{mode:'TEST',emailVerified:false,pending:1,confirmed:0,paidThrough:null},effectiveAccess:{canPublish:false,reason:'ACCOUNT_BLOCKED'}};
  const restored={...blocked,accessState:'ACTIVE',effectiveAccess:{canPublish:false,reason:'MANUAL_ACCESS_EXPIRED'}};
  const writes=[];
  globalThis.window={location:{assign(){}}};
  globalThis.fetch=async(_url,init)=>{
    if(init?.method!=='POST')return Response.json({users:[blocked]});
    writes.push(JSON.parse(init.body));
    return Response.json({user:restored});
  };
  app=createHarness(()=>UserManagement());await app.settle();
  button('Снять блокировку').props.onClick();await app.settle();
  const dialog=find(app.tree,n=>n.props?.role==='alertdialog');
  assert.match(text(dialog),/Снять блокировку\?/);
  assert.match(text(dialog),/Старые сессии останутся недействительными/);
  assert.match(text(dialog),/Подтверждение почты проверяется отдельно/);
  assert.match(text(dialog),/Ручной срок и оплаченный период не изменятся/);
  button('Подтвердить').props.onClick();await app.settle();
  assert.deepEqual(writes,[{action:'restore'}]);
  const notice=text(find(app.tree,n=>n.props?.role==='status'));
  assert.match(notice,/Блокировка снята/);
  assert.match(notice,/нужна новая авторизация/);
  assert.match(notice,/Подтверждение почты, ручной срок и оплаченный период не изменены/);
  assert.doesNotMatch(notice,/Доступ восстановлен|сможет войти/);
  assert.match(text(app.tree),/Проверочных периодов нет/);
  assert.match(text(app.tree),/Право на публикации по условиям аккаунта: нет/);
  assert.match(text(app.tree),/Ручной срок истёк/);
});

test('a saved trial is displayed as access, never a paid period or receipt',async()=>{
  globalThis.window={location:{assign(){}}};
  globalThis.fetch=async()=>Response.json({users:[{...colleague,billing:{mode:'TEST',emailVerified:true,pending:0,confirmed:0,paidThrough:null,trialThrough:'2027-01-05T05:10:00.000Z'},effectiveAccess:{canPublish:true,reason:'ALLOWED'}}]});
  app=createHarness(()=>UserManagement());await app.settle();
  const rendered=text(app.tree);
  assert.match(rendered,/Пробный доступ до/);
  assert.match(rendered,/Приём платежей не подключён/);
  assert.doesNotMatch(rendered,/Оплаченный период до|TEST/);
  assert.match(rendered,/Право на публикации по условиям аккаунта: есть/);
});
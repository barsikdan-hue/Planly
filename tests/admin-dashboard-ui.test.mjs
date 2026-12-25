import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as hooks from './helpers/planner-hook-harness.mjs';

// Exercise the real client entry component/effects with synthetic fetch and
// JSX objects; no Next server, browser, DB, Redis, provider or external IO.
const jsx = (type, props, key) => ({ type, props, key });
const exported = {};
const source = readFileSync(new URL('../components/planner/admin-dashboard.tsx', import.meta.url), 'utf8');
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
let stubFetch = () => { throw new Error('Unconfigured fixture fetch'); };
runInNewContext(output, {
  exports: exported, require(name) {
    if (name === 'react') return hooks;
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' };
    if (name === 'next/link') return { __esModule: true, default: 'a' };
    throw new Error('Unexpected import: ' + name);
  }, fetch: (...args) => stubFetch(...args), AbortController, setTimeout, clearTimeout, Intl, Date, BigInt, Response,
});
const { AdminDashboard } = exported;
let app;
afterEach(() => app?.unmount());
const expand = node => {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object') return node;
  if (typeof node.type === 'function') return expand(node.type(node.props));
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
};
function all(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(item => all(item, predicate));
  if (!node || typeof node !== 'object') return [];
  return [...(predicate(node) ? [node] : []), ...all(node.props?.children, predicate)];
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join(' ');
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'object') return text(node.props?.children);
  return String(node);
}
const visible = node => text(node).replace(/\s+/g, ' ').trim();
const tree = () => expand(app.tree);
const kpis = () => all(tree(), n => n.props?.['data-kpi']);
const directions = () => all(tree(), n => n.props?.['data-admin-direction']);
const valid = (mode = 'TEST') => ({
  asOf:'2026-12-25T09:00:00.000Z',timeZone:'Europe/Moscow',monthStartMoscow:'2026-12-01',
  users:{scope:'CURRENT_DATABASE_UNCLASSIFIED',registered:7,createdThisMonth:2,newAccountBasis:'CURRENT_INITIALIZED_USER_ROWS_BY_CREATED_AT',liveRegistered:null},
  billing:{scope:'CURRENT_DATABASE_SELECTED_BILLING_MODE',status:'LOCAL_LEDGER_ONLY',mode,recordedActivePaidUsers:1,confirmedReceiptCount:2,grossConfirmedKopeks:'123456',currency:'RUB',paidSharePercent:null,paidShareReason:'MODE_SPECIFIC_USER_DENOMINATOR_UNAVAILABLE',refunds:null,netReceipts:null,providerReconciled:false,mrr:null},
  publications:{scope:'CURRENT_DATABASE_UNCLASSIFIED',dispatchBlocked:false,currentFailedTargets:1,ambiguousTargets:2,scopeAnomalyTargets:1,reconnectTargets:3,billingHoldTargets:0,publishingTargets:0,unresolvedPublishingTargets:4,recordedReceiptTargets:12,diagnosticsNonAdditive:true,dueNowPendingTargets:2,overduePendingTargets:1,duePendingWhileBlocked:null,overdueThresholdMinutes:15,undatedCurrentFailedTargets:0,historyBasis:'CURRENT_TARGET_SNAPSHOT_INDEPENDENT_EARLIEST_VALID_RECEIPT_AND_LATEST_CURRENT_FAILURE_ATTEMPT',history:Array.from({length:7},(_,i)=>({dayMoscow:`2026-12-${19+i}`,recordedSuccessfulTargets:i,currentFailedTargetsByLastAttempt:i===6?1:0,historicalFailedTargets:null})),externallyVerified:false},
  analytics:{conversion:null,retention:null},
});
function init(respond) {
  const calls=[];
  stubFetch = async (url, options) => {
    calls.push({url,method:options?.method,cache:options?.cache,credentials:options?.credentials});
    assert.equal(url,'/api/admin/dashboard');assert.equal(options?.method,'GET');assert.equal(options?.cache,'no-store');assert.equal(options?.credentials,'same-origin');
    return respond();
  };
  app=hooks.createHarness(()=>AdminDashboard());app.render();return calls;
}
const one = (selector) => all(tree(), selector)[0];
const cardText = name => visible(kpis().find(n=>n.props['data-kpi']===name));
const deferred = () => { let resolve; const promise=new Promise(r=>resolve=r);return {promise,resolve}; };

test('admin entry loads actual read-only TEST snapshot, four KPI, seven factual dates and nine honest directions', async()=>{
  const pending=deferred(),calls=init(()=>pending.promise);
  assert.match(visible(tree()),/Загрузка сводки/);assert.equal(kpis().length,0);
  pending.resolve(Response.json(valid()));await app.settle();
  assert.equal(calls.length,1);assert.equal(kpis().length,4);assert.equal(directions().length,9);
  assert.match(cardText('users'),/7/);assert.match(cardText('users'),/2/);assert.match(cardText('paid'),/TEST/);assert.match(cardText('paid'),/1/);
  assert.match(cardText('paid'),/Доля: нет данных/);assert.match(cardText('paid'),/Оплаченный период не гарантирует доступ/);assert.match(cardText('gross'),/1 234,56 ₽/);assert.match(cardText('gross'),/TEST/);
  assert.match(cardText('errors'),/1/);assert.match(cardText('errors'),/Неоднозначный исход/);assert.match(cardText('errors'),/Переподключение/);
  const days=all(tree(),n=>n.props?.['data-dashboard-day']);assert.equal(days.length,7);assert.equal(days[0].props['data-dashboard-day'],'2026-12-19');assert.equal(days[6].props['data-dashboard-day'],'2026-12-25');
  assert.match(visible(days[6]),/6/);assert.match(visible(days[6]),/1/);
  const body=visible(tree());assert.match(body,/История всех неудачных попыток: нет данных/);assert.match(body,/Конверсия: нет данных/);assert.match(body,/Удержание: нет данных/);assert.match(body,/Незавершённая отправка 4/);assert.match(body,/Цели с записью успешного исхода \(справочно\): 12/);
  const allowed=new Set(['/admin/users','/admin/invitations','/admin/help','#admin-publications','#admin-kpis']);
  assert.ok(all(tree(),n=>n.type==='a').every(n=>allowed.has(n.props.href)));
  for(const name of ['promos','notifications','audit'])assert.equal(all(directions().find(n=>n.props['data-admin-direction']===name),n=>n.type==='a').length,0);
  assert.match(visible(directions().find(n=>n.props['data-admin-direction']==='promos')), /Не утверждено/);
  assert.match(visible(directions().find(n=>n.props['data-admin-direction']==='notifications')), /Не подключено/);
  assert.doesNotMatch(visible(one(n=>n.props?.['aria-labelledby']==='admin-attention-heading')), /Цели с записью успешного исхода/);
});

test('LIVE ledger is still local gross, exact kopeks, no derived paid share; zero is legitimate only from data',async()=>{
  const data=valid('LIVE');data.users.registered=1;data.users.createdThisMonth=0;data.billing.recordedActivePaidUsers=0;
  data.billing.grossConfirmedKopeks='900719925474099312345';
  init(()=>Response.json(data));await app.settle();
  assert.match(cardText('users'),/1/);assert.match(cardText('paid'),/0/);assert.match(cardText('paid'),/LIVE/);assert.match(cardText('paid'),/Доля: нет данных/);
  assert.match(cardText('gross'),/9 007 199 254 740 993 123,45 ₽/);assert.match(cardText('gross'),/LIVE/);assert.match(cardText('gross'),/валовые/i);
  assert.match(visible(tree()),/Без сверки с платёжной системой/);
  app.unmount();
  const zero=valid('LIVE');Object.assign(zero.users,{registered:0,createdThisMonth:0});Object.assign(zero.billing,{recordedActivePaidUsers:0,confirmedReceiptCount:0,grossConfirmedKopeks:'0'});
  init(()=>Response.json(zero));await app.settle();assert.match(cardText('gross'),/0,00 ₽/);assert.match(cardText('paid'),/Доля: нет данных/);
});

test('missing billing configuration and absent additive diagnostics remain unknown; blocked dispatch is not a failure or health proof',async()=>{
  const data=valid();Object.assign(data.billing,{status:'CONFIG_UNAVAILABLE',mode:null,recordedActivePaidUsers:null,confirmedReceiptCount:null,grossConfirmedKopeks:null});
  Object.assign(data.publications,{dispatchBlocked:true,dueNowPendingTargets:null,overduePendingTargets:null,duePendingWhileBlocked:3});
  delete data.publications.unresolvedPublishingTargets;delete data.publications.recordedReceiptTargets;
  init(()=>Response.json(data));await app.settle();
  assert.match(cardText('paid'),/Нет данных/);assert.match(cardText('gross'),/Нет данных/);assert.doesNotMatch(cardText('gross'),/0 ₽/);
  const body=visible(tree());assert.match(body,/Режим оплаты не определён/);assert.match(body,/Отправка заблокирована/);assert.match(body,/Ожидают при блокировке 3/);
  assert.match(body,/Незавершённая отправка Нет данных/);assert.match(body,/Цели с записью успешного исхода \(справочно\): Нет данных/);
});

test('a refresh clears stale metrics and 403 / 401 / 503 / malformed responses do not render zeros',async()=>{
  const pending=deferred();let count=0;
  const calls=init(()=>++count===1?Response.json(valid()):pending.promise);await app.settle();assert.equal(kpis().length,4);
  one(n=>n.type==='button'&&n.props['data-admin-refresh']).props.onClick();app.render();assert.equal(kpis().length,0);
  pending.resolve(Response.json({error:'private-provider-detail'},{status:403}));await app.settle();assert.equal(kpis().length,0);assert.match(visible(tree()),/только владельцу/i);assert.doesNotMatch(visible(tree()),/private-provider-detail/);assert.equal(calls.length,2);
  app.unmount();
  for(const response of [()=>Response.json({}, {status:401}),()=>Response.json({}, {status:503}),()=>Response.json({users:{registered:0}}),()=>Promise.reject(new Error('fixture network unavailable'))]){
    init(response);await app.settle();assert.equal(kpis().length,0);assert.ok(one(n=>n.props?.role==='alert'));assert.doesNotMatch(visible(tree()),/fixture network unavailable/);app.unmount();
  }
});

test('owner-only page renders the dashboard and existing admin tabs preserve navigation',()=>{
  const page=readFileSync(new URL('../app/admin/page.tsx',import.meta.url),'utf8');
  const tabs=readFileSync(new URL('../components/planner/admin-tabs.tsx',import.meta.url),'utf8');
  assert.match(page,/await requireOwner\(\)/);assert.match(page,/role !== 'ADMIN'/);assert.match(page,/accessState !== 'ACTIVE'/);assert.match(page,/<AdminDashboard\s*\/>/);
  for(const href of ['/admin','/admin/users','/admin/invitations','/admin/help'])assert.ok(tabs.includes(`href: '${href}'`));
});

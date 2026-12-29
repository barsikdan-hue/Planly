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
const fixtureNow = Date.parse('2026-12-25T09:00:01.000Z');
let deviceNow = fixtureNow, monotonicNow = 0;
class FixtureDate extends Date { static now() { return deviceNow; } }
const statusExports = {};
const statusSource = readFileSync(new URL('../lib/contracts/admin-dashboard-status.ts', import.meta.url), 'utf8');
const statusOutput = ts.transpileModule(statusSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
runInNewContext(statusOutput, { exports: statusExports, Date: FixtureDate });
runInNewContext(output, {
  exports: exported, require(name) {
    if (name === 'react') return hooks;
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' };
    if (name === 'next/link') return { __esModule: true, default: 'a' };
    if (name === '../../lib/contracts/admin-dashboard-status') return statusExports;
    throw new Error('Unexpected import: ' + name);
  }, fetch: (...args) => stubFetch(...args), AbortController, setTimeout, clearTimeout, Intl, Date: FixtureDate, BigInt, Response, crypto: globalThis.crypto, performance: { now: () => monotonicNow },
});
const { AdminDashboard } = exported;
let app;
afterEach(() => { app?.unmount(); deviceNow = fixtureNow; monotonicNow = 0; });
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
  publications:{scope:'CURRENT_DATABASE_UNCLASSIFIED',dispatchBlocked:false,currentFailedTargets:1,ambiguousTargets:2,scopeAnomalyTargets:1,reconnectTargets:3,billingHoldTargets:0,publishingTargets:0,unresolvedPublishingTargets:4,recordedReceiptTargets:24,diagnosticsNonAdditive:true,dueNowPendingTargets:2,overduePendingTargets:1,duePendingWhileBlocked:null,overdueThresholdMinutes:15,undatedCurrentFailedTargets:0,historyBasis:'CURRENT_TARGET_SNAPSHOT_INDEPENDENT_EARLIEST_VALID_RECEIPT_AND_LATEST_CURRENT_FAILURE_ATTEMPT',history:Array.from({length:7},(_,i)=>({dayMoscow:`2026-12-${19+i}`,recordedSuccessfulTargets:i,currentFailedTargetsByLastAttempt:i===6?1:0,historicalFailedTargets:null})),externallyVerified:false},
  analytics:{conversion:null,retention:null},
});
const liveLedger = (paid=0, receipts=0, gross='0') => ({asOf:'2026-12-25T09:00:00.000Z',mode:'LIVE',configuredMode:'TEST',status:'LOCAL_LEDGER_ONLY',providerReconciled:false,items:[],nextCursor:null,summary:{monthStartMoscow:'2026-12-01',recordedActivePaidUsers:paid,confirmedReceiptCount:receipts,grossConfirmedKopeks:gross}});
function init(respond, receipt = true, liveRespond = () => Response.json(liveLedger())) {
  const calls=[]; calls.live=[];
  stubFetch = async (url, options) => {
    if (url === '/api/admin/operations/billing?limit=1&mode=LIVE') {
      calls.live.push({url,method:options?.method,cache:options?.cache,credentials:options?.credentials});
      assert.equal(options?.method,'GET');assert.equal(options?.cache,'no-store');assert.equal(options?.credentials,'same-origin');
      return liveRespond(options);
    }
    calls.push({url,method:options?.method,cache:options?.cache,credentials:options?.credentials});
    assert.equal(url,'/api/admin/dashboard');assert.equal(options?.method,'GET');assert.equal(options?.cache,'no-store');assert.equal(options?.credentials,'same-origin');
    const response = await respond(options);
    if (receipt && response.status === 200) {
      const id = options?.headers?.['x-lentaro-dashboard-receipt'];
      if (id) response.headers.set('x-lentaro-dashboard-receipt', `${id};${new Date(fixtureNow).toISOString()}`);
    }
    return response;
  };
  app=hooks.createHarness(()=>AdminDashboard());app.render();return calls;
}
const one = (selector) => all(tree(), selector)[0];
const cardText = name => visible(kpis().find(n=>n.props['data-kpi']===name));
const deferred = () => { let resolve; const promise=new Promise(r=>resolve=r);return {promise,resolve}; };

test('owner dashboard reads explicit real-payment ledger, hides simulated figures and exposes real admin directions', async()=>{
  const pending=deferred(),calls=init(()=>pending.promise);
  assert.match(visible(tree()),/Загрузка сводки/);assert.equal(kpis().length,0);
  pending.resolve(Response.json(valid()));await app.settle();
  assert.equal(calls.length,1);assert.equal(kpis().length,4);assert.equal(directions().length,9);
  assert.match(cardText('users'),/7/);assert.match(cardText('users'),/2/);
  assert.equal(calls.live.length,1);assert.match(cardText('paid'),/Приём платежей не подключён/);
  assert.equal(visible(one(n=>n.props?.className==='admin-kpi-value' && visible(n)==='0')),'0');
  assert.match(cardText('gross'),/0,00 ₽/);assert.doesNotMatch(cardText('gross'),/1 234,56 ₽|TEST/);assert.doesNotMatch(cardText('paid'),/TEST/);
  assert.match(cardText('errors'),/1/);assert.match(cardText('errors'),/Неоднозначный исход/);assert.match(cardText('errors'),/Переподключение/);
  const days=all(tree(),n=>n.props?.['data-dashboard-day']);assert.equal(days.length,7);assert.equal(days[0].props['data-dashboard-day'],'2026-12-19');assert.equal(days[6].props['data-dashboard-day'],'2026-12-25');
  assert.match(visible(days[6]),/6/);assert.match(visible(days[6]),/1/);
  const body=visible(tree());assert.match(body,/История всех неудачных попыток: нет данных/);assert.doesNotMatch(body,/Конверсия: нет данных|Удержание: нет данных/);assert.match(body,/Незавершённая отправка 4/);assert.match(body,/Цели с записью успешного исхода \(справочно\): 24/);
  const status=one(n=>n.props?.['data-admin-system-status']);
  assert.equal(status.props['data-status-sample'],'FRESH');
  const statusText=visible(status);
  assert.match(statusText,/База данных Отвечала при снимке/);
  assert.ok(all(status,n=>n.type==='a').some(n=>n.props.href==='/admin/system'));
  assert.doesNotMatch(statusText,/Redis Не подтверждено|Хост \/ VPS Не подтверждено|Оповещения о сбоях Канал не подключён/);
  assert.doesNotMatch(statusText,/Система исправна|Всё работает|Работает без сбоев/);
  assert.match(visible(one(n=>n.props?.['aria-labelledby']==='admin-attention-heading')), /Защитный запрет не был активен.*проверь настройки/i);
  const expected={users:'/admin/users',billing:'/admin/payments',publications:'/admin/publications',analytics:'/admin/analytics',promos:'/admin/subscriptions',invitations:'/admin/invitations',notifications:'/admin/notifications',system:'/admin/system',audit:'/admin/audit'};
  assert.deepEqual(Object.fromEntries(directions().map(n=>[n.props['data-admin-direction'],all(n,x=>x.type==='a')[0]?.props.href])),expected);
  assert.ok(!directions().some(n=>n.props['data-admin-direction']==='features'));
  const audit=all(directions().find(n=>n.props['data-admin-direction']==='audit'),n=>n.type==='a');
  assert.equal(audit.length,1);assert.equal(audit[0].props.href,'/admin/audit');assert.match(visible(audit[0]),/Открыть журнал/);
  // All-time recorded targets include the seven-day subset; each target's
  // earliest valid receipt contributes to only one calendar day.
  const snapshot=valid().publications;
  assert.ok(snapshot.history.reduce((sum,day)=>sum+day.recordedSuccessfulTargets,0)<=snapshot.recordedReceiptTargets);
  assert.doesNotMatch(visible(tree()),/Не утверждено|Частично|9 направлений/);
  assert.doesNotMatch(visible(one(n=>n.props?.['aria-labelledby']==='admin-attention-heading')), /Цели с записью успешного исхода/);
});

test('LIVE ledger is still local gross, exact kopeks, no derived paid share; zero is legitimate only from data',async()=>{
  const data=valid('LIVE');data.users.registered=1;data.users.createdThisMonth=0;data.billing.recordedActivePaidUsers=0;
  data.billing.grossConfirmedKopeks='900719925474099312345';
  init(()=>Response.json(data),true,()=>Response.json({...liveLedger(0,2,'900719925474099312345'),configuredMode:'LIVE'}));await app.settle();
  assert.match(cardText('users'),/1/);assert.match(cardText('paid'),/0/);assert.doesNotMatch(cardText('paid'),/LIVE/);
  assert.match(cardText('gross'),/9 007 199 254 740 993 123,45 ₽/);assert.doesNotMatch(cardText('gross'),/LIVE/);
  assert.match(visible(tree()),/Без сверки с платёжной системой/);
  app.unmount();
  const zero=valid('LIVE');Object.assign(zero.users,{registered:0,createdThisMonth:0});Object.assign(zero.billing,{recordedActivePaidUsers:0,confirmedReceiptCount:0,grossConfirmedKopeks:'0'});
  init(()=>Response.json(zero),true,()=>Response.json({...liveLedger(),configuredMode:'LIVE'}));await app.settle();assert.match(cardText('gross'),/0,00 ₽/);
});

test('missing billing configuration and absent additive diagnostics remain unknown; blocked dispatch is not a failure or health proof',async()=>{
  const data=valid();Object.assign(data.billing,{status:'CONFIG_UNAVAILABLE',mode:null,recordedActivePaidUsers:null,confirmedReceiptCount:null,grossConfirmedKopeks:null});
  Object.assign(data.publications,{dispatchBlocked:true,dueNowPendingTargets:null,overduePendingTargets:null,duePendingWhileBlocked:3});
  delete data.publications.unresolvedPublishingTargets;delete data.publications.recordedReceiptTargets;
  init(()=>Response.json(data),true,()=>Response.json({}, {status:503}));await app.settle();
  assert.match(cardText('paid'),/Нет данных/);assert.match(cardText('gross'),/Нет данных/);assert.doesNotMatch(cardText('gross'),/0 ₽/);
  const body=visible(tree());assert.match(body,/Режим оплаты не определён/);assert.match(body,/Текущий статус защиты не подтверждён/);assert.match(body,/Отправка заблокирована на снимке/);assert.match(body,/Ожидают при блокировке 3/);
  assert.match(body,/Незавершённая отправка Нет данных/);assert.match(body,/Цели с записью успешного исхода \(справочно\): Нет данных/);
  assert.equal(one(n=>n.props?.['data-admin-system-status']).props['data-status-sample'],'UNKNOWN');
  assert.match(visible(one(n=>n.props?.['data-admin-system-status'])),/База данных Не подтверждено/);
});

test('a refresh clears stale metrics and 403 / 401 / 503 / malformed responses do not render zeros',async()=>{
  const pending=deferred();let count=0;
  const calls=init(()=>++count===1?Response.json(valid()):pending.promise);await app.settle();assert.equal(kpis().length,4);
  one(n=>n.type==='button'&&n.props['data-admin-refresh']).props.onClick();app.render();assert.equal(kpis().length,0);
  pending.resolve(Response.json({error:'private-provider-detail'},{status:403}));await app.settle();assert.equal(kpis().length,0);assert.match(visible(tree()),/только владельцу/i);assert.doesNotMatch(visible(tree()),/private-provider-detail/);assert.equal(calls.length,2);
  assert.equal(one(n=>n.props?.['data-admin-system-status']),undefined);
  app.unmount();
  for(const response of [()=>Response.json({}, {status:401}),()=>Response.json({}, {status:503}),()=>Response.json({users:{registered:0}}),()=>Promise.reject(new Error('fixture network unavailable'))]){
    init(response);await app.settle();assert.equal(kpis().length,0);assert.ok(one(n=>n.props?.role==='alert'));assert.doesNotMatch(visible(tree()),/fixture network unavailable/);app.unmount();
  }
});

test('owner-only pages render dashboard/journal behind the existing admin layout and preserve navigation',()=>{
  const page=readFileSync(new URL('../app/admin/page.tsx',import.meta.url),'utf8');
  const tabs=readFileSync(new URL('../components/planner/admin-tabs.tsx',import.meta.url),'utf8');
  const layout=readFileSync(new URL('../app/admin/layout.tsx',import.meta.url),'utf8');
  const auditPage=readFileSync(new URL('../app/admin/audit/page.tsx',import.meta.url),'utf8');
  const auditApi=readFileSync(new URL('../app/api/admin/audit/route.ts',import.meta.url),'utf8');
  const auditService=readFileSync(new URL('../lib/server/auth/admin-audit.ts',import.meta.url),'utf8');
  assert.match(layout,/await requireOwner\(\)/);assert.match(layout,/role !== 'ADMIN'/);assert.match(layout,/accessState !== 'ACTIVE'/);
  assert.match(auditPage,/<AdminAuditJournal\s*\/>/);
  assert.match(auditApi,/await listAdminAudit\(request\)/);
  assert.match(auditService,/function listAdminAudit[\s\S]*?return withAdmin\(request,/);
  assert.match(page,/await requireOwner\(\)/);assert.match(page,/role !== 'ADMIN'/);assert.match(page,/accessState !== 'ACTIVE'/);assert.match(page,/<AdminDashboard\s*\/>/);
  for(const href of ['/admin','/admin/users','/admin/invitations','/admin/help','/admin/payments','/admin/publications','/admin/subscriptions','/admin/notifications','/admin/system','/admin/audit','/admin/analytics'])assert.ok(tabs.includes(`href: '${href}'`));
});

test('verified TEST protective effect does not infer a stopped worker or exact expected-disabled configuration',async()=>{
  const data=valid();Object.assign(data.publications,{dispatchBlocked:true,dueNowPendingTargets:null,overduePendingTargets:null,duePendingWhileBlocked:3});
  const calls=init(()=>Response.json(data));await app.settle();
  const status=one(n=>n.props?.['data-admin-system-status']),body=visible(status);
  assert.equal(status.props['data-status-sample'],'FRESH');
  assert.match(body,/Отправка приостановлена/);
  assert.match(body,/состояние обработчика и VPS не подтверждается этим снимком/i);
  assert.doesNotMatch(body,/штатно выключен|Redis работает|Система исправна/);
  const diagnostics=visible(one(n=>n.props?.['aria-labelledby']==='admin-attention-heading'));
  assert.match(diagnostics,/Ожидают при блокировке 3/);
  assert.match(diagnostics,/Незавершённая отправка при блокировке.*сверк/i);
  assert.equal(calls.length,1);
});

test('stale or future sample and failed refresh are unknown, not current web/DB health',async()=>{
  const stale=valid('LIVE');stale.asOf='2026-12-25T08:58:00.000Z';
  let calls=init(()=>Response.json(stale));await app.settle();
  let status=one(n=>n.props?.['data-admin-system-status']);
  assert.equal(status.props['data-status-sample'],'STALE');
  assert.match(visible(status),/Снимок устарел для оценки/);
  assert.match(visible(status),/База данных Не подтверждено/);
  assert.equal(calls.length,1);app.unmount();
  const future=valid('LIVE');future.asOf='2026-12-25T09:00:02.000Z';
  init(()=>Response.json(future));await app.settle();
  assert.equal(one(n=>n.props?.['data-admin-system-status']).props['data-status-sample'],'UNKNOWN');
  app.unmount();
  let n=0;calls=init(()=>++n===1?Response.json(valid('LIVE')):Response.json({error:'PRIVATE_SYNTHETIC_DETAIL'},{status:503}));await app.settle();
  assert.match(visible(one(x=>x.props?.['data-admin-system-status'])),/База данных Отвечала при снимке/);
  one(x=>x.type==='button'&&x.props['data-admin-refresh']).props.onClick();app.render();await app.settle();
  status=one(x=>x.props?.['data-admin-system-status']);
  assert.equal(status.props['data-status-sample'],'UNKNOWN');
  assert.match(visible(status),/База данных Не подтверждено/);
  assert.doesNotMatch(visible(tree()),/PRIVATE_SYNTHETIC_DETAIL|База данных Отвечала при снимке/);
  assert.equal(kpis().length,0);assert.equal(calls.length,2);
});


test('dashboard uses same-response server time, not the owner device clock in either direction', async () => {
  for (const skew of [-3000, 60_000]) {
    deviceNow = fixtureNow + skew;
    init(() => Response.json(valid())); await app.settle();
    assert.equal(one(n => n.props?.['data-admin-system-status']).props['data-status-sample'], 'FRESH');
    app.unmount();
  }
});

test('missing or replayed receipt and a slow delivery cannot make old diagnostics fresh', async () => {
  const sampleState = () => one(n => n.props?.['data-admin-system-status']).props['data-status-sample'];
  for (const stamp of [null, `11111111-1111-4111-8111-111111111111;${new Date(fixtureNow).toISOString()}`]) {
    init(() => Response.json(valid(), { headers: stamp ? { 'x-lentaro-dashboard-receipt': stamp } : {} }), false);
    await app.settle(); assert.equal(sampleState(), 'UNKNOWN'); assert.equal(kpis().length, 4); app.unmount();
  }
  // 43,999 ms old at the server + bounded 1,001 ms transport = 45s, stale.
  const near = valid(); near.asOf = new Date(fixtureNow - 43999).toISOString();
  init(() => { monotonicNow += 1001; return Response.json(near); }); await app.settle();
  assert.equal(sampleState(), 'STALE');
});

test('independent analytics route stays reachable when dashboard data is unavailable',async()=>{
  init(()=>Response.json({}, {status:503}));await app.settle();
  assert.equal(kpis().length,0);
  const row=directions().find(n=>n.props['data-admin-direction']==='analytics');
  assert.equal(all(row,n=>n.type==='a')[0]?.props.href,'/admin/analytics');
});
test('dashboard diagnostics opens the queue filter, not every publication',async()=>{
  init(()=>Response.json(valid()));await app.settle();
  const diagnostics=one(n=>n.props?.['aria-labelledby']==='admin-attention-heading');
  const queue=all(diagnostics,n=>n.type==='a'&&visible(n)==='Очередь публикаций');
  assert.equal(queue.length,1);
  assert.equal(queue[0].props.href,'/admin/publications?filter=queue');
  const overview=directions().find(n=>n.props['data-admin-direction']==='publications');
  assert.equal(all(overview,n=>n.type==='a')[0].props.href,'/admin/publications');
});

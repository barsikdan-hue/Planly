import test,{afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import * as hooks from './helpers/planner-hook-harness.mjs';
const jsx=(type,props,key)=>({type,props,key});
let app,calls=[],respond;
afterEach(()=>{app?.unmount();calls=[];app=null;});
function load(name,cache=new Map()) {
  if(cache.has(name))return cache.get(name);
  const output={};cache.set(name,output);
  const source=readFileSync(new URL('../components/planner/'+name,import.meta.url),'utf8');
  const compiled=ts.transpileModule(source,{reportDiagnostics:true,compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
  assert.equal(compiled.diagnostics?.filter(item=>item.category===ts.DiagnosticCategory.Error).length,0,name);
  runInNewContext(compiled.outputText,{exports:output,require(id){
    if(id==='react')return hooks;
    if(id==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'fragment'};
    if(id==='next/link')return {__esModule:true,default:'a'};
    if(id==='./admin-real-data')return load('admin-real-data.ts',cache);
    throw new Error(id);
  },fetch:async(url,options)=>{calls.push({url,...options});return respond(url,options);},AbortController,URLSearchParams,Intl,Date,BigInt,Response,setTimeout,clearTimeout});
  return output;
}
function all(node,predicate){if(Array.isArray(node))return node.flatMap(item=>all(item,predicate));if(!node||typeof node!=='object')return [];return [...(predicate(node)?[node]:[]),...all(node.props?.children,predicate)];}
function text(node){if(Array.isArray(node))return node.map(text).join(' ');if(node===null||node===undefined||typeof node==='boolean')return '';if(typeof node==='object')return text(node.props?.children);return String(node);}
const visible=(node=app.tree)=>text(node).replace(/\s+/g,' ').trim();
const get=(type,predicate=()=>true)=>all(app.tree,n=>n.type===type&&predicate(n))[0];
const metric=name=>all(app.tree,n=>n.props?.['data-analytics-metric']===name)[0];
const now='2026-12-29T05:10:00.000Z';
const metrics=(invoiceUsers=3,confirmedUsers=2,maturedUsers=4,renewedWithoutGapUsers=1,notMaturedUsers=2,unassessableUsers=3)=>({
  scope:'LOCAL_LEDGER_SELECTED_MODE_CURRENT_AGENTS',
  invoiceConversion:{invoiceUsers,confirmedUsers,percent:invoiceUsers?Math.round(confirmedUsers/invoiceUsers*1000)/10:null},
  firstPaidPeriodRenewal:{maturedUsers,renewedWithoutGapUsers,notMaturedUsers,unassessableUsers,percent:maturedUsers?Math.round(renewedWithoutGapUsers/maturedUsers*1000)/10:null}
});
const result=(mode='LIVE',analytics=metrics())=>({asOf:now,mode,configuredMode:'TEST',status:'LOCAL_LEDGER_ONLY',providerReconciled:false,items:[],nextCursor:null,summary:{monthStartMoscow:'2026-12-01',recordedActivePaidUsers:0,confirmedReceiptCount:0,grossConfirmedKopeks:'0',analytics}});
const json=data=>Response.json(data);
function mount(responder){const {AdminAnalytics}=load('admin-analytics.tsx');respond=responder;app=hooks.createHarness(()=>AdminAnalytics());app.render();}
const change=async(mode)=>{get('select',n=>n.props['aria-label']==='Режим аналитики').props.onChange({target:{value:mode}});app.render();await app.settle();};
const refresh=()=>get('button',n=>visible(n)==='Обновить').props.onClick();
test('actual analytics route is owner-layout guarded and accessible through navigation',()=>{
  const page=readFileSync(new URL('../app/admin/analytics/page.tsx',import.meta.url),'utf8');
  assert.match(page,/force-dynamic/);assert.match(page,/<AdminAnalytics\s*\/>/);
  const tabs=readFileSync(new URL('../components/planner/admin-tabs.tsx',import.meta.url),'utf8');
  assert.match(tabs,/href:\s*'\/admin\/analytics'/);
});
test('LIVE default displays exact denominators, numerators and local invoice/renewal definitions',async()=>{
  mount((url,options)=>{
    assert.equal(url,'/api/admin/operations/billing?limit=1&mode=LIVE');assert.equal(options.method,'GET');assert.equal(options.credentials,'same-origin');assert.equal(options.cache,'no-store');return json(result());
  });
  assert.ok(!metric('invoice'));await app.settle();
  assert.match(visible(metric('invoice')),/66,7\s*%/);assert.match(visible(metric('invoice')),/2 из 3/);
  assert.match(visible(metric('renewal')),/25\s*%/);assert.match(visible(metric('renewal')),/1 из 4/);
  assert.match(visible(),/Период ещё не закончился: 2/);assert.match(visible(),/Недостаточно данных для оценки: 3/);
  assert.match(visible(),/выставленных в текущем месяце/);assert.match(visible(),/тот же счёт/);assert.match(visible(),/не позднее окончания первого периода/);
  assert.match(visible(),/Без сверки с платёжной системой/);assert.match(visible(),/не является общей конверсией регистрации или удержанием/);
  assert.doesNotMatch(visible(),/TEST|LIVE|MRR/);assert.equal(calls.length,1);
});
test('mode switch clears preceding metrics, keeps actual zero distinct from no observations',async()=>{
  mount(url=>json(url.includes('mode=LIVE')?result():result('TEST',metrics(5,0,0,0,2,1))));await app.settle();
  await change('TEST');assert.ok(calls.at(-1).url.includes('mode=TEST'));
  assert.match(visible(),/Проверочные операции не являются реальными платежами/);
  assert.match(visible(metric('invoice')),/0\s*%/);assert.match(visible(metric('invoice')),/0 из 5/);
  assert.match(visible(metric('renewal')),/Нет завершившихся первых периодов/);assert.doesNotMatch(visible(metric('renewal')),/0\s*%/);
  assert.doesNotMatch(visible(),/66,7\s*%|1 из 4/);
  await change('LIVE');assert.match(visible(metric('invoice')),/66,7\s*%/);
});
test('zero-denominator and unavailable analytics never display false zero or private error',async()=>{
  let response=()=>json(result('LIVE',metrics(0,0,0,0,0,0)));
  mount(()=>response());await app.settle();
  assert.match(visible(metric('invoice')),/Нет выставленных счетов/);assert.match(visible(metric('renewal')),/Нет завершившихся первых периодов/);
  assert.doesNotMatch(visible(),/0\s*%/);
  for(const bad of [
    ()=>new Response('SECRET_ERROR',{status:503}),
    ()=>json({...result(),providerReconciled:true}),
    ()=>json(result('TEST')),
    ()=>json(result('LIVE',{...metrics(),scope:'OVERALL_RETENTION'})),
    ()=>json(result('LIVE',{...metrics(),invoiceConversion:{invoiceUsers:3,confirmedUsers:4,percent:100}})),
    ()=>json(result('LIVE',{...metrics(),firstPaidPeriodRenewal:{...metrics().firstPaidPeriodRenewal,percent:99}})),
    ()=>json(result('LIVE',{...metrics(),invoiceConversion:{invoiceUsers:0,confirmedUsers:0,percent:0}})),
    ()=>json({...result(),summary:{monthStartMoscow:'2026-12-01'}}),
  ]){
    response=bad;refresh();app.render();assert.ok(!metric('invoice'));await app.settle();
    assert.ok(!metric('invoice'));assert.ok(!metric('renewal'));assert.ok(get('p',n=>n.props.role==='alert'));assert.doesNotMatch(visible(),/SECRET_ERROR|0\s*%|66,7/);
  }
  response=()=>json(result());refresh();await app.settle();assert.match(visible(metric('invoice')),/66,7\s*%/);
});
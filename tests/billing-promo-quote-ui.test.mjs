import test,{afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import * as hooks from './helpers/planner-hook-harness.mjs';

const jsx=(type,props,key)=>({type,props,key});
const output={};
const file=readFileSync(new URL('../components/account/billing-status.tsx',import.meta.url),'utf8');
const compiled=ts.transpileModule(file,{reportDiagnostics:true,compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
assert.equal(compiled.diagnostics?.filter(item=>item.category===ts.DiagnosticCategory.Error).length,0);
let origin='https://accept.lentaro.ru',calls=[],respond,app;
const win={location:{get origin(){return origin;}}};
runInNewContext(compiled.outputText,{exports:output,require(id){if(id==='react')return hooks;if(id==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'fragment'};throw new Error(id);},window:win,Intl,Date,AbortController,setTimeout,clearTimeout,fetch:async(url,options)=>{calls.push({url,...options});return respond(url,options);},Response});
const {BillingStatus}=output;
const fixture={mode:'READ_ONLY',paidThrough:null,emailVerified:true};
const now=new Date('2026-12-29T05:10:00.000Z');
const quote={originalAmountKopeks:100000,quotedAmountKopeks:90000,discountPercent:10,usesPerUser:1,validUntil:'2027-01-29T05:10:00.000Z',paymentAvailable:false,redemptionAvailable:false,usageEnforced:false};
const json=value=>Response.json(value);
function mount(access=fixture,testMode=true,responder=()=>json({quote})){
  respond=responder;app=hooks.createHarness(()=>BillingStatus({access,now,testMode}));app.render();
}
afterEach(()=>{app?.unmount();app=null;origin='https://accept.lentaro.ru';calls=[];});
function traverse(node,predicate){if(Array.isArray(node))return node.flatMap(item=>traverse(item,predicate));if(!node||typeof node!=='object')return [];return [...(predicate(node)?[node]:[]),...traverse(node.props?.children,predicate)];}
function text(node){if(Array.isArray(node))return node.map(text).join(' ');if(node===null||node===undefined||typeof node==='boolean')return '';if(typeof node==='object')return text(node.props?.children);return String(node);}
const visible=()=>text(app.tree).replace(/\s+/g,' ').trim();
const get=(type,predicate=()=>true)=>traverse(app.tree,n=>n.type===type&&predicate(n))[0];
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};};
const submit=()=>get('form',n=>n.props['aria-label']==='Проверить промокод').props.onSubmit({preventDefault(){}});
const input=async value=>{get('input',n=>n.props.name==='promoCode').props.onChange({target:{value}});await app.settle();};

test('quote is a deliberate read-only request with exact normalized code and honest computed price and scope',async()=>{
  mount();assert.equal(get('form'),undefined);await app.settle();
  assert.ok(get('form',n=>n.props['aria-label']==='Проверить промокод'));assert.equal(calls.length,0);
  await input(' sale10 ');submit();submit();await app.settle();
  assert.equal(calls.length,1);const call=calls[0];
  assert.equal(call.url,'/api/billing/promo-quote');assert.equal(call.method,'POST');assert.equal(call.cache,'no-store');assert.equal(call.credentials,'same-origin');
  assert.equal(call.headers['Content-Type'],'application/json');assert.equal(call.headers['X-Planly-Promo-Quote'],'1');assert.deepEqual(JSON.parse(call.body),{code:'SALE10'});
  assert.match(visible(),/Приём реальных платежей не подключён/);assert.match(visible(),/Проверка оплаты — деньги не списываются/);
  assert.match(visible(),/Обычная цена: 1 000,00 ₽/);assert.match(visible(),/Цена со скидкой: 900,00 ₽/);assert.match(visible(),/Скидка: 10\s*%/);
  assert.match(visible(),/на момент проверки/);assert.match(visible(),/Лимит использований пока не применяется/);assert.match(visible(),/не меняет счёт/);
  assert.doesNotMatch(visible(),/TEST|Тестовый|Оплатить/);
  await input('CHANGE');assert.doesNotMatch(visible(),/900,00 ₽/);assert.equal(calls.length,1);
});
test('quote form never appears for wrong origin, unverified user, owner, unknown or real mode',async()=>{
  const variants=[
    ['https://stage.lentaro.ru',fixture,true],['https://lentaro.ru',fixture,true],['https://accept.lentaro.ru',{...fixture,emailVerified:false},true],['https://accept.lentaro.ru',{...fixture,mode:'OWNER_LEGACY'},true],['https://accept.lentaro.ru',null,true],['https://accept.lentaro.ru',fixture,false]
  ];
  for(const [where,access,mode] of variants){origin=where;mount(access,mode);await app.settle();assert.ok(!get('form'));assert.equal(calls.length,0);app.unmount();}
});
test('invalid input, failure, malformed quote and stale prior result never become success',async()=>{
  let response=()=>json({quote});
  mount(fixture,true,()=>response());await app.settle();
  await input('bad !!!');submit();await app.settle();assert.equal(calls.length,0);assert.match(visible(),/от 3 до 32/i);
  await input('SALE10');submit();await app.settle();assert.match(visible(),/900,00 ₽/);
  for(const bad of [
    ()=>new Response('SECRET_RAW_PROVIDER',{status:422}),
    ()=>json({quote:{...quote,paymentAvailable:true}}),
    ()=>json({quote:{...quote,usageEnforced:true}}),
    ()=>json({quote:{...quote,quotedAmountKopeks:100}}),
    ()=>json({quote:{...quote,validUntil:'invalid'}}),
    ()=>new Response('SECRET_RAW_PROVIDER',{status:401}),
  ]){
    response=bad;submit();await app.settle();assert.doesNotMatch(visible(),/900,00 ₽|SECRET_RAW_PROVIDER/);
    assert.ok(get('p',n=>n.props.role==='alert'));
  }
  response=()=>json({quote});submit();await app.settle();assert.match(visible(),/900,00 ₽/);
});
test('an in-flight quote issues no duplicate request and does not restore an old price after edit',async()=>{
  const pending=deferred();mount(fixture,true,()=>pending.promise);await app.settle();
  await input('SALE10');submit();submit();await app.settle();assert.equal(calls.length,1);
  assert.equal(get('button',n=>n.props.type==='submit').props.disabled,true);
  await input('NEWCODE');pending.resolve(json({quote}));await app.settle();
  assert.doesNotMatch(visible(),/900,00 ₽/);assert.equal(calls.length,1);assert.equal(get('input').props.value,'NEWCODE');
});
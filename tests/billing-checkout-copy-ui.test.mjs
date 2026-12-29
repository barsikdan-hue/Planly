import test,{afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import * as hooks from './helpers/planner-hook-harness.mjs';
const jsx=(type,props,key)=>({type,props,key});
const output={};
const file=readFileSync(new URL('../components/account/billing-checkout.tsx',import.meta.url),'utf8');
const compiled=ts.transpileModule(file,{reportDiagnostics:true,compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
assert.equal(compiled.diagnostics?.filter(item=>item.category===ts.DiagnosticCategory.Error).length,0);
let app,calls=[],response;
runInNewContext(compiled.outputText,{exports:output,require(id){if(id==='react')return hooks;if(id==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'fragment'};if(id==='next/link')return {__esModule:true,default:'a'};throw new Error(id);},crypto:globalThis.crypto,fetch:async(url,options)=>{calls.push({url,...options});return response;},Response});
const {BillingCheckout}=output;
const invoice={status:'PENDING',invId:'123',checkout:{action:'https://auth.robokassa.ru/Merchant/Index.aspx',fields:{InvId:'123',OutSum:'1000.00',IsTest:'1'}}};
const mount=(initialInvoice,testMode,intent={purpose:'SUBSCRIBE',expectedPaidThrough:null})=>{app=hooks.createHarness(()=>BillingCheckout({initialInvoice,testMode,intent}));app.render();};
afterEach(()=>{app?.unmount();calls=[];});
function all(node,predicate){if(Array.isArray(node))return node.flatMap(item=>all(item,predicate));if(!node||typeof node!=='object')return [];return [...(predicate(node)?[node]:[]),...all(node.props?.children,predicate)];}
function text(node){if(Array.isArray(node))return node.map(text).join(' ');if(node===null||node===undefined||typeof node==='boolean')return '';if(typeof node==='object')return text(node.props?.children);return String(node);}
const visible=()=>text(app.tree).replace(/\s+/g,' ').trim();
const get=(type,predicate=()=>true)=>all(app.tree,n=>n.type===type&&predicate(n))[0];

test('synthetic checkout copy identifies verification and never invents real payment',()=>{
  mount(invoice,true);
  assert.match(visible(),/Предварительный тариф/);assert.match(visible(),/деньги не списываются/);
  assert.match(visible(),/Проверочный счёт №\s*123/);assert.match(visible(),/Проверить оплату/);
  assert.doesNotMatch(visible(),/Тестовый|TEST|Перейти к оплате/);
  assert.equal(get('form',n=>n.props.method==='post').props.action,invoice.checkout.action);
  const fields=Object.fromEntries(all(app.tree,n=>n.type==='input').map(n=>[n.props.name,n.props.value]));assert.deepEqual(fields,invoice.checkout.fields);assert.equal(calls.length,0);
  app.unmount();mount({status:'PAID',invId:'123'},true);
  assert.match(visible(),/Проверка оплаты завершена. Деньги не списаны/);assert.doesNotMatch(visible(),/Счёт.*оплачен/);assert.equal(calls.length,0);
});
test('genuine payment wording stays unchanged and invoice request has no promo or quote side effects',async()=>{
  mount(invoice,false);assert.match(visible(),/1 000 ₽ за календарный месяц/);assert.match(visible(),/Перейти к оплате/);assert.doesNotMatch(visible(),/Проверка оплаты|деньги не списываются/);
  app.unmount();mount({status:'PAID',invId:'123'},false);assert.match(visible(),/Счёт №\s*123 оплачен/);
  app.unmount();const intent={purpose:'RENEW',expectedPaidThrough:'2027-01-18T14:04:00.000Z'};mount(null,true,intent);assert.match(visible(),/Проверить продление/);
  response=Response.json(invoice);get('form',n=>typeof n.props.onSubmit==='function').props.onSubmit({preventDefault(){}});await app.settle();
  assert.equal(calls.length,1);assert.equal(calls[0].url,'/api/billing/invoices');const body=JSON.parse(calls[0].body);assert.match(body.operationId,/^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(body).sort(),['expectedPaidThrough','operationId','purpose']);assert.equal(body.purpose,intent.purpose);assert.equal(body.expectedPaidThrough,intent.expectedPaidThrough);
});
test('billing history distinguishes actual synthetic confirmation from real paid records',()=>{
  const page=readFileSync(new URL('../app/billing/page.tsx',import.meta.url),'utf8');
  assert.match(page,/mode==='TEST'\?'История проверок оплаты':'Последние оплаты'/);
  assert.match(page,/mode==='TEST'\?'Проверка подтверждена':'Оплачен'/);
  assert.match(page,/mode==='TEST'\?'Проверочный период до':'Период до'/);
});
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as hooks from './helpers/planner-hook-harness.mjs';

const jsx=(type,props,key)=>({type,props,key});
let app, calls=[], respond;
const fixtureClock=Date.parse('2026-12-29T05:10:00.000Z');
let measuredNow=fixtureClock;
class FixtureDate extends Date {static now(){return measuredNow;}}
afterEach(()=>{app?.unmount();app=null;calls=[];measuredNow=fixtureClock;});
function load(name,cache=new Map()) {
  if(cache.has(name))return cache.get(name);
  const output={};cache.set(name,output);
  const src=readFileSync(new URL('../components/planner/'+name,import.meta.url),'utf8');
  const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
  runInNewContext(js,{exports:output, require(id){
    if(id==='react')return hooks;
    if(id==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'fragment'};
    if(id==='next/link')return {__esModule:true,default:'a'};
    if(id==='next/navigation')return {useSearchParams:()=>new URLSearchParams(''),useRouter:()=>({})};
    if(id.startsWith('./'))return load(id.slice(2)+(id.endsWith('data')?'.ts':'.tsx'),cache);
    throw new Error('Unexpected import '+id);
  },fetch:async(url,options)=>{calls.push({url,...options});return respond(url,options);},AbortController,URLSearchParams,Intl,Date:FixtureDate,BigInt,Response,setTimeout,clearTimeout,performance});
  return output;
}
function expand(node){
  if(Array.isArray(node))return node.map(expand);
  if(!node||typeof node!=='object')return node;
  if(typeof node.type==='function')return expand(node.type(node.props));
  return {...node,props:{...node.props,children:expand(node.props?.children)}};
}
function all(node,predicate){
  if(Array.isArray(node))return node.flatMap(item=>all(item,predicate));
  if(!node||typeof node!=='object')return [];
  return [...(predicate(node)?[node]:[]),...all(node.props?.children,predicate)];
}
function text(node) {if(Array.isArray(node))return node.map(text).join(' ');if(node===null||node===undefined||typeof node==='boolean')return '';if(typeof node==='object')return text(node.props?.children);return String(node);}
const tree=()=>expand(app.tree), visible=(node=tree())=>text(node).replace(/\s+/g,' ').trim();
const get=(type,match)=>all(tree(),n=>n.type===type&&(typeof match==='string'?visible(n)===match:match(n)))[0];
const event=value=>({target:{value},currentTarget:{value},preventDefault(){}});
function mount(component,props,responder){respond=responder;app=hooks.createHarness(()=>component(props));app.render();}
const now='2026-12-29T05:10:00.000Z';
const invoice={id:'invoice-1',userId:'user-1',mode:'LIVE',amountKopeks:100000,currency:'RUB',status:'CONFIRMED',createdAt:now,confirmedAt:now,startsAt:now,endsAt:'2027-01-29T05:10:00.000Z',paidThrough:'2027-01-29T05:10:00.000Z',receiptStatus:'LOCAL_CONFIRMED',subscriptionStatus:'ACTIVE_LOCAL_PERIOD'};
const ledger=(mode='LIVE',items=[])=>({asOf:now,mode,configuredMode:'TEST',items,nextCursor:null,providerReconciled:false,status:'LOCAL_LEDGER_ONLY',summary:{monthStartMoscow:'2026-12-01',recordedActivePaidUsers:items.length,confirmedReceiptCount:items.length,grossConfirmedKopeks:items.length?'100000':'0'}});
const publication={id:'post-1',userId:'user-1',provider:'vk',status:'FAILED',scheduledAt:now,nextRetryAt:null,lastAttemptAt:now,updatedAt:now,attemptCount:1,issue:'FAILED',errorType:'VALIDATION',retryEligible:false,retryReason:'DISPATCH_BLOCKED',targetCurrent:true,scopeConsistent:true,hasRecordedReceipt:false};
const pubPage=(items=[])=>({asOf:now,dispatchBlocked:true,scope:'CURRENT_DATABASE_UNCLASSIFIED',items,nextCursor:null});
const status={asOf:now,database:'REACHABLE',dispatch:'BLOCKED',queue:'UNKNOWN',redis:'REACHABLE',redisObservedAt:now,redisLatencyMs:1.2,worker:'UNKNOWN',workerAdmission:'BLOCKED_CONFIG',provider:'NOT_CHECKED',webProcess:{rssBytes:32*1048576,heapUsedBytes:5*1048576,uptimeSeconds:90},responseMs:17,host:null,connections:[{provider:'telegram',connected:2,connectedEnabled:1,connectedDisabled:1,disconnected:0,error:0},{provider:'max',connected:0,connectedEnabled:0,connectedDisabled:0,disconnected:1,error:0},{provider:'vk',connected:0,connectedEnabled:0,connectedDisabled:0,disconnected:0,error:1}],billingMode:'TEST',lastRecordedPublicationAt:{telegram:null,max:null,vk:null}};
const settings={trialDays:7,discountPercent:10,usesPerUser:1,validDays:30,updatedAt:null};
const promo={id:'promo-1',code:'DEMO10',discountPercent:10,usesPerUser:1,validDays:30,active:true,createdAt:now,expiresAt:'2027-01-28T05:10:00.000Z',simulatedAmountKopeks:90000,status:'ACTIVE'};
const trial={userId:'user-1',startsAt:now,endsAt:'2027-01-05T05:10:00.000Z',active:true};
const users=[{id:'user-1',displayName:'Тестовый агент',email:'synthetic@example.invalid',accessState:'ACTIVE',accessExpiresAt:null,billing:{mode:'TEST',emailVerified:true,paidThrough:null,pending:0,confirmed:0}}];
const json=body=>Response.json(body);
function paths(){return calls.map(c=>c.url);}
function verifyMutation(call,method,body) {
  assert.equal(call.method,method);assert.equal(call.cache,'no-store');assert.equal(call.credentials,'same-origin');
  assert.equal(call.headers['Content-Type'],'application/json');assert.equal(call.headers['X-Planly-Admin-Subscription'],'1');assert.deepEqual(JSON.parse(call.body),body);
}
test('real admin destinations exist under the protected layout',()=>{
  for(const name of ['payments','publications','subscriptions','notifications','system'])assert.match(readFileSync(new URL('../app/admin/'+name+'/page.tsx',import.meta.url),'utf8'),/force-dynamic/);
});
test('payments show actual LIVE rows, explicit separate checked mode, and clear old totals on failure',async()=>{
  const {AdminPayments}=load('admin-operations.tsx');
  let fail=false;
  mount(AdminPayments,{},(url,options)=>{
    assert.equal(options.method,'GET');assert.equal(options.cache,'no-store');assert.equal(options.credentials,'same-origin');
    const mode=new URL(url,'https://local.invalid').searchParams.get('mode');if(fail)return new Response('private error',{status:503});
    return json(ledger(mode,mode==='TEST'?[{...invoice,mode:'TEST',subscriptionStatus:'FUTURE_LOCAL_PERIOD'}]:[]));
  });
  await app.settle();assert.ok(paths()[0].includes('mode=LIVE'));assert.match(visible(),/Платежей пока нет/);assert.match(visible(),/0,00 ₽/);assert.doesNotMatch(visible(),/1 000,00 ₽|TEST|LIVE/);
  get('select',n=>n.props['aria-label']==='Режим реестра').props.onChange(event('TEST'));await app.settle();
  assert.ok(paths().at(-1).includes('mode=TEST'));assert.match(visible(),/Проверочные операции/);assert.match(visible(),/1 000,00 ₽/);
  assert.match(visible(),/не являются реальными платежами/i);assert.match(visible(),/Период ещё не наступил/);
  fail=true;get('button','Обновить').props.onClick();await app.settle();assert.match(visible(),/Не удалось загрузить/);assert.doesNotMatch(visible(),/1 000,00 ₽|Платежей пока нет|private error/);
});
test('attention uses current issue filter, no fake retry or notification ack, and actual user link',async()=>{
  const {AdminPublications}=load('admin-operations.tsx');
  mount(AdminPublications,{attentionOnly:true},()=>json(pubPage([publication])));
  await app.settle();assert.ok(paths()[0].includes('filter=attention'));assert.match(visible(),/ВКонтакте/);assert.match(visible(),/Ошибка публикации/);
  assert.match(visible(),/Отправка приостановлена/);assert.ok(get('a',n=>n.props.href==='/admin/users/user-1'));
  assert.ok(!all(tree(),n=>n.type==='button').some(n=>/Повторить|Прочитано/.test(visible(n))));assert.ok(calls.every(c=>c.method==='GET'));
});
test('system distinguishes database, redis and app process from unmeasured worker/host/provider',async()=>{
  const {AdminSystem}=load('admin-operations.tsx');
  mount(AdminSystem,{},()=>json(status));await app.settle();
  assert.match(visible(),/База данных Отвечает/);assert.match(visible(),/Redis Отвечает/);assert.match(visible(),/Отправка приостановлена/);
  assert.match(visible(),/Память приложения 32/);assert.match(visible(),/VPS.*не измеря/i);assert.match(visible(),/Обработчик.*не провер/i);
  assert.match(visible(),/Telegram 2 1 1 0 0/);assert.doesNotMatch(visible(),/Всё работает|TEST|LIVE/);
});
test('settings save actual bounded server configuration, no automatic or duplicate mutation',async()=>{
  const {AdminSubscriptionSettings}=load('admin-subscription-settings.tsx');
  let saved={...settings};
  mount(AdminSubscriptionSettings,{},(url,options)=>{
    if(url.endsWith('/subscription-settings')){if(options.method==='PATCH'){saved={...JSON.parse(options.body),updatedAt:now};}return json({settings:saved,mode:'TEST'});}
    if(url.endsWith('/promo-codes'))return json({promos:[],mode:'TEST'});
    if(url.endsWith('/trials'))return json({trials:[],mode:'TEST'});
    if(url.endsWith('/users'))return json({users});
    throw new Error(url);
  });
  await app.settle();assert.match(visible(),/Приём платежей не подключён/);assert.equal(get('input',n=>n.props.name==='trialDays').props.value,'7');
  assert.equal(get('input',n=>n.props.name==='discountPercent').props.value,'10');
  get('input',n=>n.props.name==='trialDays').props.onChange(event('8'));await app.settle();
  const form=get('form',n=>n.props['aria-label']==='Настройки подписки');
  form.props.onSubmit(event());form.props.onSubmit(event());await app.settle();
  const mutation=calls.filter(c=>c.method==='PATCH');assert.equal(mutation.length,1);verifyMutation(mutation[0],'PATCH',{trialDays:8,discountPercent:10,usesPerUser:1,validDays:30});
  assert.match(visible(),/Настройки сохранены/);assert.equal(get('input',n=>n.props.name==='trialDays').props.value,'8');
});
test('promo creation and trial grant are explicit, with conflict not reported as success',async()=>{
  const {AdminSubscriptionSettings}=load('admin-subscription-settings.tsx');
  let promos=[],trials=[],grantFail=true;
  mount(AdminSubscriptionSettings,{},(url,options)=>{
    if(url.endsWith('/subscription-settings'))return json({settings,mode:'TEST'});
    if(url.endsWith('/promo-codes')){if(options.method==='POST'){promos=[promo];return json({promo});}return json({promos,mode:'TEST'});}
    if(url.endsWith('/promo-codes/promo-1')&&options.method==='PATCH'){const updated={...promo,...JSON.parse(options.body),status:'DISABLED'};promos=[updated];return json({promo:updated});}
    if(url.endsWith('/trials')){if(options.method==='POST'){if(grantFail)return new Response('raw secret',{status:409});trials=[trial];return json({trial});}return json({trials,mode:'TEST'});}
    if(url.endsWith('/users'))return json({users});
    throw new Error(url);
  });
  await app.settle();
  get('input',n=>n.props.name==='promoCode').props.onChange(event('demo10'));await app.settle();
  get('form',n=>n.props['aria-label']==='Создать промокод').props.onSubmit(event());await app.settle();
  const create=calls.find(c=>c.method==='POST'&&c.url.endsWith('/promo-codes'));verifyMutation(create,'POST',{code:'DEMO10'});
  assert.match(visible(),/DEMO10/);assert.match(visible(),/Скидка не применяется к реальным платежам/);
  get('button','Отключить').props.onClick();await app.settle();verifyMutation(calls.find(c=>c.method==='PATCH'&&c.url.endsWith('/promo-codes/promo-1')),'PATCH',{active:false});assert.match(visible(),/Отключён/);
  get('select',n=>n.props.name==='trialUser').props.onChange(event('user-1'));await app.settle();
  get('input',n=>n.props.name==='trialConfirm').props.onChange({target:{checked:true}});await app.settle();
  get('form',n=>n.props['aria-label']==='Выдать пробный доступ').props.onSubmit(event());await app.settle();
  verifyMutation(calls.find(c=>c.method==='POST'&&c.url.endsWith('/trials')),'POST',{userId:'user-1',expectedTrialDays:7});
  assert.match(visible(),/Не удалось подтвердить/);assert.doesNotMatch(visible(),/Доступ выдан|raw secret/);
  assert.equal(get('button','Сохранить настройки').props.disabled,true);
  grantFail=false;get('button','Обновить').props.onClick();await app.settle();
  get('select',n=>n.props.name==='trialUser').props.onChange(event('user-1'));await app.settle();
  get('input',n=>n.props.name==='trialConfirm').props.onChange({target:{checked:true}});await app.settle();
  get('form',n=>n.props['aria-label']==='Выдать пробный доступ').props.onSubmit(event());await app.settle();
  assert.match(visible(),/Пробный доступ выдан/);assert.match(visible(),/Доступ действует/);
  assert.equal(get('select',n=>n.props.name==='trialUser').props.disabled,true);
  assert.equal(calls.filter(c=>c.method==='POST'&&c.url.endsWith('/trials')).length,2);
});
test('unavailable subscription mode never presents defaults or empty arrays as measured settings, codes, grants or eligible agents',async()=>{
  const {AdminSubscriptionSettings}=load('admin-subscription-settings.tsx');
  const disabled={mode:'UNAVAILABLE'};
  mount(AdminSubscriptionSettings,{},(url,options)=>{
    assert.equal(options.method,'GET');
    if(url.endsWith('/subscription-settings'))return json({...disabled,settings});
    if(url.endsWith('/promo-codes'))return json({...disabled,promos:[]});
    if(url.endsWith('/trials'))return json({...disabled,trials:[]});
    if(url.endsWith('/users'))return json({users});
    throw new Error(url);
  });
  await app.settle();
  assert.match(visible(),/Настройки пробного доступа недоступны/);
  assert.match(visible(),/Реестр промокодов недоступен/);
  assert.match(visible(),/Реестр пробного доступа недоступен/);
  assert.doesNotMatch(visible(),/Промокодов пока нет|Выдач пробного доступа пока нет|Нет подходящих агентов|Настройки по умолчанию|TEST|UNAVAILABLE/);
  assert.equal(all(tree(),n=>n.type==='form').length,0);
  assert.equal(calls.length,4);assert.ok(calls.every(call=>call.method==='GET'));
});
test('refresh from measured subscription state to unavailable removes previously visible rows, defaults and write controls',async()=>{
  const {AdminSubscriptionSettings}=load('admin-subscription-settings.tsx');
  let mode='TEST';
  mount(AdminSubscriptionSettings,{},(url,options)=>{
    assert.equal(options.method,'GET');
    if(url.endsWith('/subscription-settings'))return json({mode,settings});
    if(url.endsWith('/promo-codes'))return json({mode,promos:mode==='TEST'?[promo]:[]});
    if(url.endsWith('/trials'))return json({mode,trials:mode==='TEST'?[trial]:[]});
    if(url.endsWith('/users'))return json({users});
    throw new Error(url);
  });
  await app.settle();assert.match(visible(),/DEMO10/);assert.match(visible(),/Доступ действует/);
  mode='UNAVAILABLE';get('button','Обновить').props.onClick();app.render();
  assert.doesNotMatch(visible(),/DEMO10|Доступ действует/);
  await app.settle();
  assert.match(visible(),/Реестр промокодов недоступен/);
  assert.match(visible(),/Реестр пробного доступа недоступен/);
  assert.doesNotMatch(visible(),/DEMO10|Доступ действует|Промокодов пока нет|Выдач пробного доступа пока нет/);
  assert.equal(all(tree(),n=>n.type==='form').length,0);
});

test('promo re-enable uses the measured response time and rechecks expiry at the explicit click',async()=>{
  const {AdminSubscriptionSettings}=load('admin-subscription-settings.tsx');
  const inactive={...promo,active:false,status:'DISABLED',simulatedAmountKopeks:null};
  mount(AdminSubscriptionSettings,{},(url,options)=>{
    assert.equal(options.method,'GET');
    if(url.endsWith('/subscription-settings'))return json({settings,mode:'TEST'});
    if(url.endsWith('/promo-codes'))return json({promos:[inactive],mode:'TEST'});
    if(url.endsWith('/trials'))return json({trials:[],mode:'TEST'});
    if(url.endsWith('/users'))return json({users});
    throw new Error(url);
  });
  await app.settle();
  const enable=get('button','Включить настройку');assert.ok(enable);
  measuredNow=Date.parse(inactive.expiresAt);
  // A render is not a new measurement. The explicit action must still reject
  // an expired code, never issue a stale PATCH, then require a fresh read.
  app.render();assert.ok(get('button','Включить настройку'));
  enable.props.onClick();await app.settle();
  assert.match(visible(),/Срок промокода истёк/);assert.ok(calls.every(call=>call.method==='GET'));
  get('button','Обновить').props.onClick();await app.settle();
  assert.ok(!get('button','Включить настройку'));
});

// A fresh configuration read cannot silently expand the owner's confirmed duration.
test('trial consent binds the displayed duration, rejects changed settings, and requires fresh confirmation',async()=>{
  const {AdminSubscriptionSettings}=load('admin-subscription-settings.tsx');
  let currentDays=7,grants=[];
  mount(AdminSubscriptionSettings,{},(url,options)=>{
    if(url.endsWith('/subscription-settings'))return json({settings:{...settings,trialDays:currentDays},mode:'TEST'});
    if(url.endsWith('/promo-codes'))return json({promos:[],mode:'TEST'});
    if(url.endsWith('/users'))return json({users});
    if(url.endsWith('/trials')){
      if(options.method==='POST'){
        const body=JSON.parse(options.body);
        if(body.expectedTrialDays!==currentDays)return Response.json({code:'TRIAL_SETTINGS_CHANGED'}, {status:409});
        const granted={...trial,endsAt:new Date(Date.parse(trial.startsAt)+currentDays*86400000).toISOString()};
        grants=[granted];return json({trial:granted});
      }
      return json({trials:grants,mode:'TEST'});
    }
    throw new Error(url);
  });
  await app.settle();
  const choose=async()=>{get('select',n=>n.props.name==='trialUser').props.onChange(event('user-1'));await app.settle();};
  const confirm=async()=>{get('input',n=>n.props.name==='trialConfirm').props.onChange({target:{checked:true}});await app.settle();};
  const submit=async()=>{get('form',n=>n.props['aria-label']==='Выдать пробный доступ').props.onSubmit(event());await app.settle();};
  await choose();await confirm();assert.match(visible(),/на 7 дней/);
  currentDays=30;
  await submit();verifyMutation(calls.find(c=>c.method==='POST'&&c.url.endsWith('/trials')),'POST',{userId:'user-1',expectedTrialDays:7});
  assert.equal(grants.length,0);assert.doesNotMatch(visible(),/Пробный доступ выдан/);assert.match(visible(),/заново подтверди срок/);
  get('button','Обновить').props.onClick();await app.settle();await choose();
  assert.match(visible(),/на 30 дней/);assert.equal(get('input',n=>n.props.name==='trialConfirm').props.checked,false);assert.equal(get('button','Выдать пробный доступ').props.disabled,true);
  await confirm();await submit();
  const mutations=calls.filter(c=>c.method==='POST'&&c.url.endsWith('/trials'));assert.equal(mutations.length,2);verifyMutation(mutations[1],'POST',{userId:'user-1',expectedTrialDays:30});
  assert.equal(grants.length,1);assert.equal(Date.parse(grants[0].endsAt)-Date.parse(grants[0].startsAt),30*86400000);assert.match(visible(),/Пробный доступ выдан/);
});

test('trial success must match confirmed duration, not merely the agent and active flag',async()=>{
  const {AdminSubscriptionSettings}=load('admin-subscription-settings.tsx');
  mount(AdminSubscriptionSettings,{},(url,options)=>{
    if(url.endsWith('/subscription-settings'))return json({settings,mode:'TEST'});
    if(url.endsWith('/promo-codes'))return json({promos:[],mode:'TEST'});
    if(url.endsWith('/users'))return json({users});
    if(url.endsWith('/trials'))return options.method==='POST'?json({trial:{...trial,endsAt:new Date(Date.parse(trial.startsAt)+30*86400000).toISOString()}}):json({trials:[],mode:'TEST'});
    throw new Error(url);
  });
  await app.settle();get('select',n=>n.props.name==='trialUser').props.onChange(event('user-1'));await app.settle();
  get('input',n=>n.props.name==='trialConfirm').props.onChange({target:{checked:true}});await app.settle();
  get('form',n=>n.props['aria-label']==='Выдать пробный доступ').props.onSubmit(event());await app.settle();
  assert.doesNotMatch(visible(),/Пробный доступ выдан/);assert.match(visible(),/Не удалось подтвердить/);assert.match(visible(),/заново подтверди срок/);
  assert.equal(get('select',n=>n.props.name==='trialUser').props.disabled,true);
});

test('saving a revised trial duration in the same admin tab invalidates its previous checkbox',async()=>{
  const {AdminSubscriptionSettings}=load('admin-subscription-settings.tsx');let saved={...settings};
  mount(AdminSubscriptionSettings,{},(url,options)=>{
    if(url.endsWith('/subscription-settings')){if(options.method==='PATCH')saved={...JSON.parse(options.body),updatedAt:now};return json({settings:saved,mode:'TEST'});}
    if(url.endsWith('/promo-codes'))return json({promos:[],mode:'TEST'});
    if(url.endsWith('/users'))return json({users});
    if(url.endsWith('/trials'))return json({trials:[],mode:'TEST'});
    throw new Error(url);
  });
  await app.settle();get('select',n=>n.props.name==='trialUser').props.onChange(event('user-1'));await app.settle();
  get('input',n=>n.props.name==='trialConfirm').props.onChange({target:{checked:true}});await app.settle();
  assert.equal(get('input',n=>n.props.name==='trialConfirm').props.checked,true);
  get('input',n=>n.props.name==='trialDays').props.onChange(event('30'));await app.settle();
  get('form',n=>n.props['aria-label']==='Настройки подписки').props.onSubmit(event());await app.settle();
  assert.match(visible(),/на 30 дней/);assert.equal(get('input',n=>n.props.name==='trialConfirm').props.checked,false);assert.equal(get('button','Выдать пробный доступ').props.disabled,true);
  assert.ok(calls.every(c=>c.method!=='POST'));
});

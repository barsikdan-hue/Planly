'use client';

import Link from 'next/link';
import { useState } from 'react';
import { amount, bool, cursor, date, integer, list, member, nullableDate, record, rub, string, unique, useRead, when, type Load } from './admin-real-data';

const modes=['LIVE','TEST'] as const;
type Mode=typeof modes[number];
const providers=['telegram','max','vk'] as const;
const providerLabels={telegram:'Telegram',max:'MAX',vk:'ВКонтакте'};
const publicationStatuses=['SCHEDULED','QUEUED','PUBLISHING','PUBLISHED','FAILED','CANCELLED','REQUIRES_RECONNECT','BILLING_HOLD'] as const;
const publicationLabels={SCHEDULED:'Запланирована',QUEUED:'В очереди',PUBLISHING:'В обработке',PUBLISHED:'Записан успешный результат',FAILED:'Ошибка публикации',CANCELLED:'Отменена',REQUIRES_RECONNECT:'Нужно переподключение',BILLING_HOLD:'Ограничение оплаты'};
const issues=['AMBIGUOUS','SCOPE_MISMATCH','INCOMPLETE_RECEIPT','FAILED','RECONNECT','BILLING_HOLD','PUBLISHING','OVERDUE','DUE_WHILE_BLOCKED'] as const;
const issueLabels={AMBIGUOUS:'Неоднозначный исход',SCOPE_MISMATCH:'Несоответствие связанных записей',INCOMPLETE_RECEIPT:'Неполная запись результата',FAILED:'Ошибка публикации',RECONNECT:'Нужно переподключить сеть',BILLING_HOLD:'Ограничено оплатой',PUBLISHING:'Незавершённая отправка',OVERDUE:'Ожидание отправки',DUE_WHILE_BLOCKED:'Ожидает при приостановленной отправке'};
const errorTypes=['TEMPORARY','AUTH','VALIDATION','PERMANENT'] as const;
const errorLabels={TEMPORARY:'Временная ошибка',AUTH:'Ошибка доступа',VALIDATION:'Ошибка данных',PERMANENT:'Постоянная ошибка'};
const receiptStatuses=['LOCAL_CONFIRMED','PENDING','INCONSISTENT'] as const;
const receiptLabels={LOCAL_CONFIRMED:'Локально подтверждён',PENDING:'Ожидает подтверждения',INCONSISTENT:'Несогласованные записи'};
const subscriptionStatuses=['ACTIVE_LOCAL_PERIOD','FUTURE_LOCAL_PERIOD','EXPIRED_LOCAL_PERIOD','NO_LOCAL_PERIOD','INCONSISTENT'] as const;
const subscriptionLabels={ACTIVE_LOCAL_PERIOD:'Период действует по реестру',FUTURE_LOCAL_PERIOD:'Период ещё не наступил',EXPIRED_LOCAL_PERIOD:'Период истёк',NO_LOCAL_PERIOD:'Нет оплаченного периода',INCONSISTENT:'Несогласованные записи'};

function invoice(raw:unknown) {
  const x=record(raw);
  if(x.currency!=='RUB')throw new Error('Invalid invoice currency');
  return {id:string(x.id),userId:string(x.userId),mode:member(x.mode,modes),amountKopeks:integer(x.amountKopeks),status:member(x.status,['PENDING','CONFIRMED'] as const),createdAt:date(x.createdAt),confirmedAt:nullableDate(x.confirmedAt),startsAt:nullableDate(x.startsAt),endsAt:nullableDate(x.endsAt),paidThrough:nullableDate(x.paidThrough),receiptStatus:member(x.receiptStatus,receiptStatuses),subscriptionStatus:member(x.subscriptionStatus,subscriptionStatuses)};
}
function billing(raw:unknown) {
  const x=record(raw),asOf=date(x.asOf),mode=x.mode===null?null:member(x.mode,modes),configuredMode=x.configuredMode===null?null:member(x.configuredMode,modes),status=member(x.status,['CONFIG_UNAVAILABLE','LOCAL_LEDGER_ONLY'] as const);
  if(x.providerReconciled!==false)throw new Error('Invalid receipt source');
  const items=unique(list(x.items,invoice,50),i=>i.id);
  if(items.some(i=>i.mode!==mode))throw new Error('Mixed billing modes');
  const nextCursor=cursor(x.nextCursor);
  if(status==='CONFIG_UNAVAILABLE'){
    if(mode!==null||items.length||nextCursor||x.summary!==null)throw new Error('Invalid unavailable billing');
    return {asOf,mode,configuredMode,items,nextCursor,summary:null};
  }
  if(mode===null)throw new Error('Missing billing mode');
  const s=record(x.summary), monthStartMoscow=string(s.monthStartMoscow,10);
  const localMonth=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(asOf)).slice(0,7)+'-01';
  if(monthStartMoscow!==localMonth)throw new Error('Invalid month');
  const summary={monthStartMoscow,recordedActivePaidUsers:integer(s.recordedActivePaidUsers),confirmedReceiptCount:integer(s.confirmedReceiptCount),grossConfirmedKopeks:amount(s.grossConfirmedKopeks)};
  if(summary.confirmedReceiptCount===0&&summary.grossConfirmedKopeks!=='0')throw new Error('Invalid receipt total');
  return {asOf,mode,configuredMode,items,nextCursor,summary};
}
function publication(raw:unknown) {
  const x=record(raw);
  return {id:string(x.id),userId:string(x.userId),provider:member(x.provider,providers),status:member(x.status,publicationStatuses),scheduledAt:nullableDate(x.scheduledAt),nextRetryAt:nullableDate(x.nextRetryAt),lastAttemptAt:nullableDate(x.lastAttemptAt),updatedAt:date(x.updatedAt),attemptCount:integer(x.attemptCount),issue:x.issue===null?null:member(x.issue,issues),errorType:x.errorType===null?null:member(x.errorType,errorTypes),targetCurrent:bool(x.targetCurrent),scopeConsistent:bool(x.scopeConsistent),hasRecordedReceipt:bool(x.hasRecordedReceipt),retryEligible:bool(x.retryEligible),retryReason:member(x.retryReason,['NOT_AVAILABLE','DISPATCH_BLOCKED'] as const)};
}
function publicationPage(raw:unknown) {
  const x=record(raw);
  if(x.scope!=='CURRENT_DATABASE_UNCLASSIFIED')throw new Error('Invalid scope');
  return {asOf:date(x.asOf),dispatchBlocked:bool(x.dispatchBlocked),items:unique(list(x.items,publication,50),i=>i.id),nextCursor:cursor(x.nextCursor)};
}
function nonNegative(value:unknown):number {if(typeof value!=='number'||!Number.isFinite(value)||value<0)throw new Error('Invalid measurement');return value;}
function system(raw:unknown) {
  const x=record(raw),proc=record(x.webProcess),last=record(x.lastRecordedPublicationAt);
  if(x.database!=='REACHABLE'||x.queue!=='UNKNOWN'||x.worker!=='UNKNOWN'||x.provider!=='NOT_CHECKED'||x.host!==null)throw new Error('Invalid system evidence');
  const connections=unique(list(x.connections,v=>{const c=record(v),connected=integer(c.connected),connectedEnabled=integer(c.connectedEnabled),connectedDisabled=integer(c.connectedDisabled);if(connectedEnabled+connectedDisabled!==connected)throw new Error('Invalid connection totals');return {provider:member(c.provider,providers),connected,connectedEnabled,connectedDisabled,disconnected:integer(c.disconnected),error:integer(c.error)};},3),i=>i.provider);
  if(connections.length!==providers.length)throw new Error('Missing provider rows');
  const redis=member(x.redis,['REACHABLE','UNAVAILABLE','UNKNOWN'] as const),redisObservedAt=nullableDate(x.redisObservedAt),redisLatencyMs=x.redisLatencyMs===null?null:nonNegative(x.redisLatencyMs);
  if(redis==='REACHABLE'&&(redisObservedAt===null||redisLatencyMs===null))throw new Error('Missing Redis evidence');
  const dispatch=member(x.dispatch,['BLOCKED','ENABLED_CONFIG'] as const),workerAdmission=member(x.workerAdmission,['BLOCKED_CONFIG','ENABLED_CONFIG'] as const);
  return {asOf:date(x.asOf),dispatch,workerAdmission,redis,redisObservedAt,redisLatencyMs,webProcess:{rssBytes:integer(proc.rssBytes),heapUsedBytes:integer(proc.heapUsedBytes),uptimeSeconds:nonNegative(proc.uptimeSeconds)},responseMs:nonNegative(x.responseMs),billingMode:x.billingMode===null?null:member(x.billingMode,modes),connections,lastRecordedPublicationAt:{telegram:nullableDate(last.telegram),max:nullableDate(last.max),vk:nullableDate(last.vk)}};
}
function LoadMessage({state}:{state:Load<unknown>}) {
  if(state.kind==='ready')return null;
  if(state.kind==='loading')return <p role="status">Загрузка данных…</p>;
  if(state.kind==='unauthorized')return <p role="alert">Сессия истекла. <Link href="/login">Войти снова</Link></p>;
  if(state.kind==='forbidden')return <p role="alert">Доступ закрыт. <Link href="/">Вернуться в Lentaro</Link></p>;
  return <p role="alert">Не удалось загрузить данные. Обнови страницу или попробуй позже.</p>;
}
function Pager({page,hasNext,previous,next}:{page:number,hasNext:boolean,previous:()=>void,next:()=>void}) {
  return <div className="admin-ops-pagination"><button type="button" disabled={page===1} onClick={previous}>Назад</button><span>Страница {page}</span><button type="button" disabled={!hasNext} onClick={next}>Далее</button></div>;
}
export function AdminPayments() {
  const [mode,setMode]=useState<Mode>('LIVE'),[cursors,setCursors]=useState<string[]>([]);
  const params=new URLSearchParams({limit:'50',mode});
  const cursor=cursors.at(-1);if(cursor)params.set('cursor',cursor);
  const {state,refresh}=useRead('/api/admin/operations/billing?'+params.toString(),billing);
  const data=state.kind==='ready'&&state.value.mode===mode?state.value:null;
  return <main className="admin-ops"><header className="admin-ops-heading"><div><Link href="/admin">← Обзор</Link><h1>Подписки и платежи</h1><p>Локальные записи об оплатах и сроках действия подписок.</p></div><button type="button" onClick={()=>{setCursors([]);refresh();}} disabled={state.kind==='loading'}>Обновить</button></header>
    <div className="admin-ops-toolbar"><label>Режим реестра<select aria-label="Режим реестра" value={mode} onChange={e=>{setMode(e.target.value==='TEST'?'TEST':'LIVE');setCursors([]);refresh();}}><option value="LIVE">Реальные записи</option><option value="TEST">Проверочные операции</option></select></label><Link href="/admin/subscriptions">Настроить пробный доступ и промокоды →</Link></div>
    <LoadMessage state={state}/>
    {state.kind==='ready'&&!data&&<p role="alert">Режим реестра не подтверждён. Данные не показаны.</p>}
    {data&&<><p className="admin-ops-meta">Снимок: {when(data.asOf)}. {data.configuredMode==='TEST'?'Приём платежей не подключён.':data.configuredMode===null?'Режим приёма платежей не определён.':'В реестре записей приложения; без прямой сверки с платёжной системой.'}</p>
      {mode==='TEST'&&<p className="admin-ops-warning">Проверочные операции не являются реальными платежами.</p>}
      {data.summary&&<div className="admin-ops-metrics"><div><span>Действующие {mode==='TEST'?'проверочные':'оплаченные'} периоды</span><strong>{data.summary.recordedActivePaidUsers}</strong></div><div><span>Подтверждённые записи за месяц</span><strong>{data.summary.confirmedReceiptCount}</strong></div><div><span>{mode==='TEST'?'Проверочная сумма':'Поступления по реестру'} за месяц</span><strong>{rub(data.summary.grossConfirmedKopeks)}</strong></div></div>}
      {!data.items.length?<p className="admin-ops-card">{cursors.length?'На этой странице записей нет.':mode==='TEST'?'Проверочных операций пока нет.':'Платежей пока нет.'}</p>:<div className="admin-ops-card admin-ops-table-wrap"><table><caption>Реестр {mode==='TEST'?'проверочных операций':'реальных записей'}</caption><thead><tr><th>Агент и запись</th><th>Сумма и статус</th><th>Подписка</th></tr></thead><tbody>{data.items.map(item=><tr key={item.id}><td><Link href={'/admin/users/'+encodeURIComponent(item.userId)}>Карточка агента</Link><small>Запись {item.id}</small><small>{when(item.createdAt)}</small></td><td><strong>{rub(item.amountKopeks)}</strong><small>{receiptLabels[item.receiptStatus]}</small>{item.confirmedAt&&<small>Подтверждение: {when(item.confirmedAt)}</small>}</td><td>{subscriptionLabels[item.subscriptionStatus]}<small>Начало: {when(item.startsAt)}</small><small>Конец: {when(item.endsAt)}</small>{item.paidThrough&&<small>Период до: {when(item.paidThrough)}</small>}</td></tr>)}</tbody></table></div>}
      {(cursors.length>0||data.nextCursor)&&<Pager page={cursors.length+1} hasNext={!!data.nextCursor} previous={()=>{setCursors(c=>c.slice(0,-1));refresh();}} next={()=>{if(data.nextCursor&&!cursors.includes(data.nextCursor)){setCursors(c=>[...c,data.nextCursor!]);refresh();}}}/>}
      <details className="admin-ops-meta"><summary>Что означают суммы</summary><p>Поступления — валовая сумма подтверждённых локальных записей с начала месяца (МСК), не чистая выручка. Отдельная запись не подтверждает факт расчёта или текущее право пользователя на доступ.</p></details>
    </>}
  </main>;
}
type Filter='all'|'queue'|'attention';
export function AdminPublications({attentionOnly=false,initialFilter='all'}:{attentionOnly?:boolean,initialFilter?:Filter}) {
  const [selected,setSelected]=useState<Filter>(initialFilter),[cursors,setCursors]=useState<string[]>([]);
  const filter=attentionOnly?'attention':selected;
  const params=new URLSearchParams({limit:'50',filter});const cursor=cursors.at(-1);if(cursor)params.set('cursor',cursor);
  const {state,refresh}=useRead('/api/admin/operations/publications?'+params.toString(),publicationPage);
  const data=state.kind==='ready'?state.value:null;
  return <main className="admin-ops"><header className="admin-ops-heading"><div><Link href="/admin">← Обзор</Link><h1>{attentionOnly?'Уведомления':'Публикации'}</h1><p>{attentionOnly?'Текущие события, требующие внимания.':'Очередь и записанные результаты отправки.'}</p></div><button type="button" disabled={state.kind==='loading'} onClick={()=>{setCursors([]);refresh();}}>Обновить</button></header>
    <div className="admin-ops-toolbar">{attentionOnly?<Link href="/admin/publications?filter=attention">Открыть проблемные публикации →</Link>:<><label>Показать<select aria-label="Фильтр публикаций" value={filter} onChange={e=>{const val=e.target.value;setSelected(val==='attention'||val==='queue'?val:'all');setCursors([]);refresh();}}><option value="all">Все публикации</option><option value="queue">Очередь</option><option value="attention">Требуют внимания</option></select></label><Link href="/admin/notifications">Уведомления →</Link></>}</div>
    <LoadMessage state={state}/>
    {data&&<><p className={data.dispatchBlocked?'admin-ops-warning':'admin-ops-meta'}>{data.dispatchBlocked?'Отправка приостановлена.':'Защитный запрет отправки не активен на снимке.'} Снимок: {when(data.asOf)}</p>
      {!data.items.length?<p className="admin-ops-card">{filter==='attention'?'Нет текущих событий, требующих внимания.':filter==='queue'?'В очереди нет записей.':'Публикаций пока нет.'}</p>:<div className="admin-ops-card admin-ops-table-wrap"><table><caption>{attentionOnly?'Текущие события':'Публикации'}</caption><thead><tr><th>Агент и площадка</th><th>Текущее состояние</th><th>Время и попытки</th><th>Действие</th></tr></thead><tbody>{data.items.map(item=><tr key={item.id}><td><strong>{providerLabels[item.provider]}</strong><small>Запись {item.id}</small><small><Link href={'/admin/users/'+encodeURIComponent(item.userId)}>Карточка агента</Link></small></td><td><strong>{publicationLabels[item.status]}</strong>{item.issue&&<small>{issueLabels[item.issue]}</small>}{item.errorType&&<small>{errorLabels[item.errorType]}</small>}{item.hasRecordedReceipt&&<small>Имеется запись результата</small>}{!item.targetCurrent&&<small>Не текущая цель</small>}{!item.scopeConsistent&&<small>Нужно проверить связи записей</small>}</td><td><small>По плану: {when(item.scheduledAt)}</small><small>Последняя попытка: {when(item.lastAttemptAt)}</small>{item.nextRetryAt&&<small>Следующая попытка: {when(item.nextRetryAt)}</small>}<small>Попыток: {item.attemptCount}</small></td><td><Link href={'/admin/users/'+encodeURIComponent(item.userId)}>Разобрать с агентом</Link></td></tr>)}</tbody></table></div>}
      {(cursors.length>0||data.nextCursor)&&<Pager page={cursors.length+1} hasNext={!!data.nextCursor} previous={()=>{setCursors(c=>c.slice(0,-1));refresh();}} next={()=>{if(data.nextCursor&&!cursors.includes(data.nextCursor)){setCursors(c=>[...c,data.nextCursor!]);refresh();}}}/>}
      <details className="admin-ops-meta"><summary>Источник данных</summary><p>Текущие записи публикаций в базе. Это не независимая проверка на площадке. История всех неудачных попыток и доставка уведомлений не измеряются. Повтор вручную доступен только при доказанно безопасной операции.</p></details>
    </>}
  </main>;
}
export function AdminSystem() {
  const {state,refresh}=useRead('/api/admin/operations/status',system);
  const data=state.kind==='ready'?state.value:null;
  const mb=(bytes:number)=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1}).format(bytes/1048576)+' МиБ';
  return <main className="admin-ops"><header className="admin-ops-heading"><div><Link href="/admin">← Обзор</Link><h1>Состояние системы</h1><p>Измерения приложения и локальных подключений.</p></div><button type="button" disabled={state.kind==='loading'} onClick={refresh}>Обновить</button></header>
    <LoadMessage state={state}/>
    {data&&<><p className="admin-ops-meta">Снимок базы: {when(data.asOf)}. Не обновляется автоматически.</p>
      <div className="admin-ops-metrics"><div><span>База данных</span><strong>Отвечает</strong></div><div><span>Redis</span><strong>{data.redis==='REACHABLE'?'Отвечает':data.redis==='UNAVAILABLE'?'Не ответил':'Не проверен'}</strong>{data.redisObservedAt&&<small>{when(data.redisObservedAt)}</small>}{data.redisLatencyMs!==null&&<small>{data.redisLatencyMs} мс</small>}</div><div><span>Ответ приложения</span><strong>{data.responseMs} мс</strong></div><div><span>Память приложения</span><strong>{mb(data.webProcess.rssBytes)}</strong><small>JS-куча: {mb(data.webProcess.heapUsedBytes)}</small><small>Процесс работает {Math.floor(data.webProcess.uptimeSeconds)} сек.</small></div></div>
      <p className={data.dispatch==='BLOCKED'?'admin-ops-warning':'admin-ops-meta'}>{data.dispatch==='BLOCKED'?'Отправка приостановлена.':'Защитный запрет отправки не активен.'} {data.billingMode==='TEST'?'Приём платежей не подключён.':data.billingMode===null?'Режим оплаты не определён.':'Режим локального учёта оплаты.'}</p>
      <section className="admin-ops-card"><h2>Подключения соцсетей</h2><p className="admin-ops-meta">Записи базы, без обращения к внешним площадкам.</p><div className="admin-ops-table-wrap"><table><thead><tr><th>Площадка</th><th>Подключено</th><th>Включено в настройках</th><th>Приостановлено в настройках</th><th>Нет подключения</th><th>Ошибки</th><th>Последняя запись результата</th></tr></thead><tbody>{data.connections.map(row=><tr key={row.provider}><th scope="row">{providerLabels[row.provider]}</th><td>{row.connected}</td><td>{row.connectedEnabled}</td><td>{row.connectedDisabled}</td><td>{row.disconnected}</td><td>{row.error}</td><td>{when(data.lastRecordedPublicationAt[row.provider])}</td></tr>)}</tbody></table></div><Link href="/admin/notifications">Посмотреть текущие ошибки публикаций →</Link></section>
      <details className="admin-ops-meta"><summary>Что ещё не проверено</summary><p>VPS: память, диск и процессор не измеряются приложением. Обработчик очереди не проверен: ответ Redis не доказывает работу очереди или воркера. Доступность внешних площадок не проверена. Память и время работы относятся только к текущему процессу приложения, не к VPS.</p></details>
    </>}
  </main>;
}
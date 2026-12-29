'use client';

import Link from 'next/link';
import { useState } from 'react';
import { date, integer, member, record, string, useRead, when } from './admin-real-data';

const modes=['LIVE','TEST'] as const;
type Mode=typeof modes[number];
const numberFormat=new Intl.NumberFormat('ru-RU');
const percentFormat=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1});
function ratio(raw:unknown,numerator:number,denominator:number):number|null {
  if(numerator>denominator)throw new Error('Invalid ratio counts');
  if(denominator===0){if(raw!==null)throw new Error('No observed ratio');return null;}
  if(typeof raw!=='number'||!Number.isFinite(raw)||raw<0||raw>100||
     raw!==Math.round(numerator/denominator*1000)/10)throw new Error('Invalid ratio');
  return raw;
}
function analytics(raw:unknown) {
  const x=record(raw),asOf=date(x.asOf),mode=x.mode===null?null:member(x.mode,modes),configuredMode=x.configuredMode===null?null:member(x.configuredMode,modes);
  if(x.providerReconciled!==false)throw new Error('Unexpected analytics source');
  if(x.status==='CONFIG_UNAVAILABLE'&&mode===null&&x.summary===null)return {asOf,mode,configuredMode,summary:null};
  if(x.status!=='LOCAL_LEDGER_ONLY'||mode===null)throw new Error('Invalid ledger mode');
  const summary=record(x.summary), monthStartMoscow=string(summary.monthStartMoscow,10);
  const localMonth=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(asOf)).slice(0,7)+'-01';
  if(monthStartMoscow!==localMonth)throw new Error('Invalid ledger month');
  const metrics=record(summary.analytics);
  if(metrics.scope!=='LOCAL_LEDGER_SELECTED_MODE_CURRENT_AGENTS')throw new Error('Invalid analytics scope');
  const invoice=record(metrics.invoiceConversion),invoiceUsers=integer(invoice.invoiceUsers),confirmedUsers=integer(invoice.confirmedUsers);
  const renewal=record(metrics.firstPaidPeriodRenewal),maturedUsers=integer(renewal.maturedUsers),renewedWithoutGapUsers=integer(renewal.renewedWithoutGapUsers),notMaturedUsers=integer(renewal.notMaturedUsers),unassessableUsers=integer(renewal.unassessableUsers);
  return {asOf,mode,configuredMode,summary:{monthStartMoscow,invoiceConversion:{invoiceUsers,confirmedUsers,percent:ratio(invoice.percent,confirmedUsers,invoiceUsers)},
    firstPaidPeriodRenewal:{maturedUsers,renewedWithoutGapUsers,notMaturedUsers,unassessableUsers,percent:ratio(renewal.percent,renewedWithoutGapUsers,maturedUsers)}}};
}
const pct=(value:number|null,absent:string)=>value===null?absent:percentFormat.format(value)+'%';
const observed=(part:number,whole:number)=>numberFormat.format(part)+' из '+numberFormat.format(whole);

export function AdminAnalytics() {
  const [mode,setMode]=useState<Mode>('LIVE');
  const params=new URLSearchParams({limit:'1',mode});
  const {state,refresh}=useRead('/api/admin/operations/billing?'+params.toString(),analytics);
  const data=state.kind==='ready'&&state.value.mode===mode?state.value:null;
  const invoice=data?.summary?.invoiceConversion,renewal=data?.summary?.firstPaidPeriodRenewal;
  return <main className="admin-ops"><header className="admin-ops-heading"><div><Link href="/admin">← Обзор</Link><h1>Аналитика</h1><p>Показатели выставленных счетов и повторных периодов доступа.</p></div><button type="button" disabled={state.kind==='loading'} onClick={refresh}>Обновить</button></header>
    <div className="admin-ops-toolbar"><label>Режим аналитики<select aria-label="Режим аналитики" value={mode} onChange={event=>{setMode(event.target.value==='TEST'?'TEST':'LIVE');refresh();}}><option value="LIVE">Реальные записи</option><option value="TEST">Проверочные операции</option></select></label><Link href="/admin/payments">Открыть реестр платежей →</Link></div>
    {state.kind==='loading'&&<p role="status">Загрузка аналитики…</p>}
    {state.kind==='unauthorized'&&<p role="alert">Сессия истекла. <Link href="/login">Войти снова</Link></p>}
    {state.kind==='forbidden'&&<p role="alert">Доступ закрыт. <Link href="/">Вернуться в Lentaro</Link></p>}
    {(state.kind==='error'||state.kind==='ready'&&(!data||!data.summary))&&<p role="alert">Нет достоверных данных аналитики. Обнови страницу.</p>}
    {data&&invoice&&renewal&&<><p className="admin-ops-meta">Снимок: {when(data.asOf)}. {data.configuredMode==='TEST'?'Приём платежей не подключён.':data.configuredMode===null?'Режим оплаты не определён.':''} Без сверки с платёжной системой.</p>
      {mode==='TEST'&&<p className="admin-ops-warning">Проверочные операции не являются реальными платежами.</p>}
      <div className="admin-ops-metrics">
        <div data-analytics-metric="invoice"><span>Счёт → подтверждённая {mode==='TEST'?'проверка оплаты':'оплата'}</span><strong>{pct(invoice.percent,'Нет выставленных счетов')}</strong><small>{observed(invoice.confirmedUsers,invoice.invoiceUsers)} агентов</small><p className="admin-ops-meta">Доля агентов с подтверждённой локальной записью по одному из счетов, выставленных в текущем месяце (с начала месяца МСК). Подтверждён тот же счёт, а не любой другой платёж агента.</p></div>
        <div data-analytics-metric="renewal"><span>Беспрерывное продление первого периода</span><strong>{pct(renewal.percent,'Нет завершившихся первых периодов')}</strong><small>{observed(renewal.renewedWithoutGapUsers,renewal.maturedUsers)} агентов</small><p className="admin-ops-meta">Из агентов с завершившимся первым локально подтверждённым {mode==='TEST'?'проверочным':'оплаченным'} периодом: доля тех, у кого непрерывное продление было подтверждено не позднее окончания первого периода.</p><small>Период ещё не закончился: {numberFormat.format(renewal.notMaturedUsers)}</small><small>Недостаточно данных для оценки: {numberFormat.format(renewal.unassessableUsers)}</small></div>
      </div>
      <details className="admin-ops-meta"><summary>Как считаются показатели</summary><p>Выборка — текущие зарегистрированные агенты, без владельца и незавершённых аккаунтов. В каждом показателе агент учитывается не более одного раза в выбранном режиме. В продлении учитываются только первые периоды с проверяемыми локальными записями: ещё не завершившиеся или неоднозначные периоды не включаются в знаменатель.</p><p>Эта аналитика не является общей конверсией регистрации или удержанием всех пользователей. История удалённых аккаунтов, возвраты, признанная выручка и данные платёжной системы по этим показателям не подтверждаются. Ноль процентов показывается только при ненулевом размере выборки.</p></details>
    </>}
  </main>;
}
'use client';

import { redirectUnauthorized } from '../../lib/client/session-notice.ts';
import {useEffect, useRef, useState} from 'react';
import Link from 'next/link.js';
import { ManagedUserLifecycle } from './managed-user-lifecycle';

type EffectiveAccess = { canPublish: boolean; reason: 'ACCOUNT_BLOCKED'|'MANUAL_ACCESS_EXPIRED'|'BILLING_UNAVAILABLE'|'EMAIL_UNVERIFIED'|'SUBSCRIPTION_REQUIRED'|'ALLOWED' };
const effectiveReasons: Record<EffectiveAccess['reason'], string> = { ACCOUNT_BLOCKED: 'Аккаунт заблокирован', MANUAL_ACCESS_EXPIRED: 'Ручной срок истёк', BILLING_UNAVAILABLE: 'Сведения об оплате недоступны', EMAIL_UNVERIFIED: 'Почта не подтверждена', SUBSCRIPTION_REQUIRED: 'Нет действующего оплаченного периода', ALLOWED: 'Условия доступа выполнены' };
type Colleague = {id:string; email:string; displayName:string; accessState:'ACTIVE'|'BLOCKED'; accessExpiresAt?:string|null; createdAt:string; effectiveAccess?:EffectiveAccess; billing?: { mode: 'TEST'|'LIVE'; emailVerified: boolean; paidThrough: string|null; trialThrough?: string; pending: number; confirmed: number }};
type Selection = {user:Colleague; action:'block'|'restore'};

export function UsersEntry() {
  const [allowed,setAllowed]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    void fetch('/api/admin/users',{cache:'no-store',signal:controller.signal})
      .then(response=>{if(!controller.signal.aborted)setAllowed(response.ok);}).catch(()=>{});
    return ()=>controller.abort();
  },[]);
    return allowed?<p><Link href="/admin/users">Пользователи</Link></p>:null;
}

export function UserManagement() {
  const billingDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow' });
  const [colleagues,setColleagues]=useState<Colleague[]>([]);
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState('all');
  const term=query.trim().toLocaleLowerCase('ru-RU');
  const matching=colleagues.filter(user=>{
    const matchesName=[user.email,user.displayName].some(field=>field.toLocaleLowerCase('ru-RU').includes(term));
    if(!matchesName)return false;
    if(filter==='unverified')return user.billing?.emailVerified===false;
    if(filter==='pending')return (user.billing?.pending ?? 0)>0;
    return filter==='all'||user.accessState===filter;
  });
  const [loading,setLoading]=useState(true);
  const [selection,setSelection]=useState<Selection|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const lifetime=useRef<AbortController|null>(null);
  const mutation=useRef(false);
  const dialog=useRef<HTMLDialogElement|null>(null);

  function denied(status:number) {
    if(status!==401&&status!==403)return false;
    setColleagues([]);setSelection(null);setNotice('');
    if (status === 401) redirectUnauthorized(); else window.location.assign('/');return true;
  }
  useEffect(()=>{
    const controller=new AbortController();lifetime.current=controller;
    void fetch('/api/admin/users',{cache:'no-store',signal:controller.signal})
      .then(async response=>{
        if(controller.signal.aborted)return;
        if(denied(response.status))return;
        if(!response.ok)throw new Error('Не удалось загрузить пользователей.');
        const body=await response.json();if(!controller.signal.aborted){setColleagues(body.users);if(body.pendingDeletionCount)setNotice(`Фоновая очистка удалённых аккаунтов: ${body.pendingDeletionCount}. Она ещё не завершена.`);}
      }).catch(()=>{if(!controller.signal.aborted)setError('Не удалось загрузить пользователей. Обнови страницу.');})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[]);
  useEffect(()=>{
    if(!selection)return;
    const element=dialog.current;element?.showModal();
    return ()=>{if(element?.open)element.close();};
  },[selection]);

  function choose(user:Colleague) {
    if(mutation.current)return;
    setSelection({user,action:user.accessState==='ACTIVE'?'block':'restore'});setError('');setNotice('');
  }
  async function confirm() {
    const controller=lifetime.current;
    if(!selection||mutation.current||!controller||controller.signal.aborted)return;
    mutation.current=true;setBusy(true);setError('');setNotice('');
    const chosen=selection;
    try {
      const response=await fetch(`/api/admin/users/${encodeURIComponent(chosen.user.id)}`,{method:'POST',cache:'no-store',signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({action:chosen.action})});
      if(controller.signal.aborted)return;
      if(denied(response.status))return;
      if(!response.ok)throw new Error('Не удалось подтвердить изменение доступа. Обнови список перед повтором.');
      const body=await response.json();if(controller.signal.aborted)return;
      setColleagues(current=>current.map(user=>user.id===body.user.id?body.user:user));
      setSelection(null);setNotice(chosen.action==='block'?'Пользователь заблокирован. Все его сессии отозваны.':'Блокировка снята. Старые сессии недействительны; нужна новая авторизация. Подтверждение почты, ручной срок и оплаченный период не изменены.');
    } catch {if(!controller.signal.aborted){setSelection(null);setError('Не удалось подтвердить изменение доступа. Обнови страницу перед повтором.');}}
    finally {mutation.current=false;if(!controller.signal.aborted)setBusy(false);}
  }
  return <main className="users-shell"><section className="users-card">
    <Link href="/admin">← Администрирование</Link><div className="agents-heading">
      <h1>Пользователи</h1>
      {colleagues.length>0&&<Link href="/admin/invitations">+ Пригласить агента</Link>}
    </div>
    <p>Открой карточку агента, чтобы посмотреть календарь и публикации. Право по условиям аккаунта не подтверждает доступность соцсети или успешную отправку.</p>
    {colleagues.length>0&&<>
      <div className="agents-tools">
        <label>Поиск агента<input type="search" autoComplete="off" placeholder="Имя или почта" value={query} onChange={event=>setQuery(event.target.value)}/></label>
        <label>Статус<select value={filter} onChange={event=>setFilter(event.target.value)}>
          <option value="all">Все пользователи</option>
          <option value="ACTIVE">Активные</option>
          <option value="BLOCKED">Заблокированные</option>
          {(colleagues.some(user=>user.billing)||filter==='unverified'||filter==='pending')&&<>
            <option value="unverified">Почта не подтверждена</option>
            <option value="pending">Есть неоплаченный счёт</option>
          </>}
        </select></label>
        {(query||filter!=='all')&&<button type="button" onClick={()=>{setQuery('');setFilter('all');}}>Сбросить фильтры</button>}
      </div>
      <p aria-live="polite">{matching.length ? `Найдено ${matching.length} из ${colleagues.length}` : 'Совпадений нет. Измени поиск или сбрось фильтры.'}</p>
    </>}
    {loading?<p>Загрузка пользователей…</p>:!colleagues.length&&!error?<p>Зарегистрированных коллег пока нет. <Link href="/admin/invitations">Пригласить коллегу</Link></p>:null}
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    {matching.length>0&&<table role="table" className="users-list"><caption className="users-visually-hidden">Доступ зарегистрированных коллег</caption><thead><tr><th scope="col">Коллега</th><th scope="col">Статус</th><th scope="col">Дата регистрации</th><th scope="col">Действие</th></tr></thead><tbody>{matching.map(user=><tr role="row" key={user.id}>
      <td><strong><Link href={`/admin/users/${encodeURIComponent(user.id)}`}>{user.displayName || user.email}</Link></strong><span>{user.email}</span></td>
      <td><span className={user.accessState==='ACTIVE'?'user-active':'user-blocked'}>{user.accessState==='ACTIVE'?'Активен':'Заблокирован'}</span>{user.billing && <div className="user-billing">
        <span>{user.billing.mode === 'TEST' ? 'Приём платежей не подключён' : 'Подписка'}</span>
        <span>{user.billing.emailVerified ? 'Почта подтверждена' : 'Почта не подтверждена'}</span>
        {user.billing.trialThrough&&<span>Пробный доступ до {billingDate.format(new Date(user.billing.trialThrough))} МСК</span>}
        {user.billing.paidThrough ? <span>{user.billing.mode === 'TEST' ? 'Проверочный период до' : 'Оплаченный период до'}  {billingDate.format(new Date(user.billing.paidThrough))} МСК</span> : <span>{user.billing.mode === 'TEST' ? 'Проверочных периодов нет' : 'Оплаченных периодов нет'}</span>}
        <span>{user.billing.mode === 'TEST' ? 'Проверочные операции: ' : 'Подтверждено: '}{user.billing.confirmed} · {user.billing.mode === 'TEST' ? 'Проверочные счета: ' : 'Ожидают оплаты: '}{user.billing.pending}</span>
      </div>}
      {user.effectiveAccess ? <div className="user-billing"><span>Право на публикации по условиям аккаунта: {user.effectiveAccess.canPublish ? 'есть' : 'нет'}</span><span>{effectiveReasons[user.effectiveAccess.reason] ?? 'Причина не определена'}</span></div> : <div className="user-billing">Право на публикации по условиям аккаунта: не проверено</div>}</td>
      <td><time dateTime={user.createdAt}>{new Date(user.createdAt).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'})}</time></td>
      <td><button className={user.accessState==="ACTIVE"?"agent-block":"agent-restore"} type="button" disabled={busy} onClick={()=>choose(user)}>{user.accessState==='ACTIVE'?'Заблокировать':'Снять блокировку'}</button><ManagedUserLifecycle user={user} onChanged={updated=>setColleagues(current=>current.map(row=>row.id===updated.id?{...row,billing:undefined,effectiveAccess:undefined,...updated}:row))} onDeleted={()=>{setColleagues(current=>current.filter(row=>row.id!==user.id));setNotice('Аккаунт удалён. Фоновая очистка файлов и очереди ещё не подтверждена.');}} /></td>
    </tr>)}</tbody></table>}
    {selection&&<dialog ref={dialog} role="alertdialog" aria-labelledby="user-action-title" aria-describedby="user-action-description" onCancel={event=>{event.preventDefault();if(!mutation.current)setSelection(null);}}>
      <h2 id="user-action-title">{selection.action==='block'?'Заблокировать пользователя?':'Снять блокировку?'}</h2>
      <p><strong>{selection.user.email}</strong></p><p id="user-action-description">{selection.action==='block'?'Пользователь потеряет доступ, все его сессии будут отозваны.':'Блокировка будет снята. Старые сессии останутся недействительными; нужна новая авторизация. Подтверждение почты проверяется отдельно. Ручной срок и оплаченный период не изменятся.'}</p>
      <div className="user-confirm-actions"><button type="button" className="user-cancel" autoFocus disabled={busy} onClick={()=>setSelection(null)}>Отмена</button><button type="button" disabled={busy} onClick={()=>{void confirm();}}>Подтвердить</button></div>
    </dialog>}
  </section></main>;
}

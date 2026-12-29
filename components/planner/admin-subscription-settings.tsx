'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { bool, date, integer, list, member, nullableDate, record, rub, string, unique, useMutation, useRead, when, type Load } from './admin-real-data';

const modes=['TEST','UNAVAILABLE'] as const;
function settings(raw:unknown) {
  const x=record(raw);
  return {trialDays:integer(x.trialDays,1,30),discountPercent:integer(x.discountPercent,1,90),usesPerUser:integer(x.usesPerUser,1,10),validDays:integer(x.validDays,1,365),updatedAt:nullableDate(x.updatedAt)};
}
type Settings=ReturnType<typeof settings>;
function settingsPage(raw:unknown) {
  const x=record(raw);
  return {settings:settings(x.settings),mode:member(x.mode,modes)};
}
function promo(raw:unknown) {
  const x=record(raw),code=string(x.code,32);
  if(!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(code))throw new Error('Invalid promo code');
  const createdAt=date(x.createdAt),expiresAt=date(x.expiresAt),validDays=integer(x.validDays,1,365);
  if(Date.parse(expiresAt)-Date.parse(createdAt)!==validDays*86400000)throw new Error('Invalid promo period');
  return {id:string(x.id),code,discountPercent:integer(x.discountPercent,1,90),usesPerUser:integer(x.usesPerUser,1,10),validDays,createdAt,expiresAt,simulatedAmountKopeks:x.simulatedAmountKopeks===null?null:integer(x.simulatedAmountKopeks),active:bool(x.active),status:member(x.status,['ACTIVE','DISABLED','EXPIRED'] as const)};
}
type Promo=ReturnType<typeof promo>;
// Only invoked on a user's explicit change request, never in the render path.
const expiredAtAction=(row:Promo)=>Date.parse(row.expiresAt)<=Date.now();
function promosPage(raw:unknown) {
  const x=record(raw);
  // The parser runs when the GET response is received, not during render.
  return {promos:unique(list(x.promos,promo),p=>p.id),mode:member(x.mode,modes),observedAt:Date.now()};
}
function trial(raw:unknown) {
  const x=record(raw), startsAt=date(x.startsAt),endsAt=date(x.endsAt);
  if(Date.parse(endsAt)<=Date.parse(startsAt))throw new Error('Invalid trial period');
  return {userId:string(x.userId),startsAt,endsAt,active:bool(x.active)};
}
function trialsPage(raw:unknown) {
  const x=record(raw);
  return {trials:unique(list(x.trials,trial),t=>t.userId),mode:member(x.mode,modes)};
}
function managedRows(raw:unknown) {
  const x=record(raw);
  return unique(list(x.users,item=>{
    const row=record(item),billing=row.billing===undefined||row.billing===null?null:record(row.billing);
    const displayName=typeof row.displayName==='string'&&row.displayName.length?string(row.displayName,256):'Агент';
    const eligible=billing!==null&&billing.mode==='TEST'&&billing.emailVerified===true&&billing.paidThrough===null&&billing.pending===0&&billing.confirmed===0&&row.accessState==='ACTIVE'&&(row.accessExpiresAt===null||(typeof row.accessExpiresAt==='string'&&Date.parse(row.accessExpiresAt)>Date.now()));
    return {id:string(row.id),label:displayName+' · '+string(row.email,320),eligible};
  }),r=>r.id);
}
type SettingsDraft={trialDays:string,discountPercent:string,usesPerUser:string,validDays:string};
type PromoDraft=Pick<SettingsDraft,'discountPercent'|'usesPerUser'|'validDays'>;
const draftOf=(s:Settings|Promo):SettingsDraft=>({trialDays:'trialDays' in s?String(s.trialDays):'',discountPercent:String(s.discountPercent),usesPerUser:String(s.usesPerUser),validDays:String(s.validDays)});
function numeric(text:string,min:number,max:number):number {
  if(!/^\d+$/.test(text))throw new Error('Invalid number');
  return integer(Number(text),min,max);
}
function promoValues(draft:PromoDraft) {return {discountPercent:numeric(draft.discountPercent,1,90),usesPerUser:numeric(draft.usesPerUser,1,10),validDays:numeric(draft.validDays,1,365)};}
function settingsValues(draft:SettingsDraft) {return {trialDays:numeric(draft.trialDays,1,30),...promoValues(draft)};}
const labels={trialDays:'Дней пробного доступа',discountPercent:'Скидка (%)',usesPerUser:'Использований на человека',validDays:'Срок промокода (дней)'};
const bounds={trialDays:[1,30],discountPercent:[1,90],usesPerUser:[1,10],validDays:[1,365]};
const promoStatus={ACTIVE:'Настроен',DISABLED:'Отключён',EXPIRED:'Срок истёк'};
function NumberFields({draft,onChange,includeTrial=false,disabled=false,prefix=''}:{draft:PromoDraft|SettingsDraft,onChange:(key:keyof SettingsDraft,value:string)=>void,includeTrial?:boolean,disabled?:boolean,prefix?:string}) {
  const keys:(keyof SettingsDraft)[]=includeTrial?['trialDays','discountPercent','usesPerUser','validDays']:['discountPercent','usesPerUser','validDays'];
  return <div className="admin-ops-form-grid">{keys.map(key=><label key={key}>{labels[key]}<input name={prefix+key} type="number" inputMode="numeric" min={bounds[key][0]} max={bounds[key][1]} step={1} required disabled={disabled} value={key==='trialDays'&& !('trialDays' in draft)?'':(draft as SettingsDraft)[key]} onChange={e=>onChange(key,e.target.value)}/></label>)}</div>;
}
function ReadError({state}:{state:Load<unknown>}) {
  if(state.kind==='ready')return null;
  if(state.kind==='loading')return <p role="status">Загрузка…</p>;
  return <p role="alert">{state.kind==='unauthorized'?'Сессия истекла. Войди снова.':state.kind==='forbidden'?'Доступ закрыт.':'Не удалось загрузить данные. Обнови перед изменением.'}</p>;
}
const errorText='Не удалось подтвердить изменение. Обнови данные перед повтором.';
export function AdminSubscriptionSettings() {
  const s=useRead('/api/admin/subscription-settings',settingsPage);
  const p=useRead('/api/admin/promo-codes',promosPage);
  const t=useRead('/api/admin/trials',trialsPage);
  const u=useRead('/api/admin/users',managedRows);
  const mutation=useMutation();
  const [settingsDraft,setSettingsDraft]=useState<SettingsDraft|null>(null);
  const [promoCode,setPromoCode]=useState('');
  const [editId,setEditId]=useState<string|null>(null);
  const [editDraft,setEditDraft]=useState<PromoDraft|null>(null);
  const [trialUser,setTrialUser]=useState('');
  const [trialConfirmedDays,setTrialConfirmedDays]=useState<number|null>(null);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const [hold,setHold]=useState(false);
  const sv=s.state.kind==='ready'?s.state.value:null,pv=p.state.kind==='ready'?p.state.value:null,tv=t.state.kind==='ready'?t.state.value:null,uv=u.state.kind==='ready'?u.state.value:null;
  const writable=!mutation.busy&&!hold&&sv?.mode==='TEST';
  const promoWritable=writable&&pv?.mode==='TEST';
  const trialWritable=writable&&tv?.mode==='TEST'&&uv!==null;
  const displayedTrialDays=sv?.mode==='TEST'?sv.settings.trialDays:null;
  const trialConfirm=trialConfirmedDays!==null&&trialConfirmedDays===displayedTrialDays;
  const d=sv?.mode==='TEST'?(settingsDraft??draftOf(sv.settings)):null;
  const available=uv&&tv?.mode==='TEST'?uv.filter(row=>row.eligible&&!tv.trials.some(trial=>trial.userId===row.id)):[];
  const refresh=()=>{
    setHold(false);setSettingsDraft(null);setEditId(null);setEditDraft(null);setTrialConfirmedDays(null);setTrialUser('');setNotice('');setError('');
    s.refresh();p.refresh();t.refresh();u.refresh();
  };
  function localError(message:string){setNotice('');setError(message);}
  function outcome(result:{kind:string},message:string,readback:()=>void,failureMessage=errorText) {
    if(result.kind==='ignored')return;
    if(result.kind==='ready'){setNotice(message);setError('');readback();}
    else {setHold(true);setError(failureMessage);setNotice('');}
  }
  async function saveSettings(event:FormEvent) {
    event.preventDefault();if(!writable||!d)return;
    let values;try{values=settingsValues(d);}catch{localError('Проверь допустимые значения настроек.');return;}
    const r=await mutation.run('/api/admin/subscription-settings','PATCH',values,raw=>{
      const v=settingsPage(raw);
      if(v.mode!=='TEST'||v.settings.updatedAt===null||Object.entries(values).some(([k,val])=>v.settings[k as keyof Settings]!==val))throw new Error('Unconfirmed settings');
      return v;
    });
    if(r.kind==='ready'){setSettingsDraft(null);setTrialConfirmedDays(null);}
    outcome(r,'Настройки сохранены.',s.refresh);
  }
  async function createPromo(event:FormEvent) {
    event.preventDefault();if(!promoWritable||!sv)return;
    const code=promoCode.trim().toUpperCase();
    if(!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(code)){localError('Код: от 3 до 32 латинских букв, цифр, дефисов или подчёркиваний.');return;}
    const r=await mutation.run('/api/admin/promo-codes','POST',{code},raw=>{
      const v=promo(record(raw).promo);if(v.code!==code||!v.active||v.status!=='ACTIVE')throw new Error('Unconfirmed promo');return v;
    });
    if(r.kind==='ready')setPromoCode('');
    outcome(r,'Промокод сохранён.',p.refresh);
  }
  async function updatePromo(row:Promo,values:Partial<ReturnType<typeof promoValues>> & {active?:boolean}) {
    if(!promoWritable||!pv?.promos.some(item=>item.id===row.id))return;
    // Expiration may pass after the last read. Recheck on the explicit click;
    // the server remains the authority for an active, unexpired discount.
    if(values.active===true&&expiredAtAction(row)){localError('Срок промокода истёк. Обнови данные перед изменением.');return;}
    const r=await mutation.run('/api/admin/promo-codes/'+encodeURIComponent(row.id),'PATCH',values,raw=>{
      const v=promo(record(raw).promo);
      if(v.id!==row.id||v.code!==row.code||Object.entries(values).some(([k,val])=>v[k as keyof Promo]!==val))throw new Error('Unconfirmed promo update');return v;
    });
    if(r.kind==='ready'){setEditId(null);setEditDraft(null);}
    outcome(r,'Промокод обновлён.',p.refresh);
  }
  async function savePromo(event:FormEvent,row:Promo) {
    event.preventDefault();if(!editDraft||editId!==row.id)return;
    let values;try{values=promoValues(editDraft);}catch{localError('Проверь допустимые значения промокода.');return;}
    await updatePromo(row,values);
  }
  async function grant(event:FormEvent) {
    event.preventDefault();
    if(!trialWritable||!trialConfirm||trialConfirmedDays===null||!available.some(row=>row.id===trialUser))return;
    const id=trialUser,expectedTrialDays=trialConfirmedDays;
    const r=await mutation.run('/api/admin/trials','POST',{userId:id,expectedTrialDays},raw=>{
      const v=trial(record(raw).trial);if(v.userId!==id||!v.active||Date.parse(v.endsAt)-Date.parse(v.startsAt)!==expectedTrialDays*86400000)throw new Error('Unconfirmed trial');return v;
    });
    if(r.kind!=='ignored'){setTrialConfirmedDays(null);setTrialUser('');}
    outcome(r,'Пробный доступ выдан.',()=>{t.refresh();u.refresh();},'Не удалось подтвердить выдачу. Обнови данные, проверь список выданных доступов и заново подтверди срок.');
  }
  function changeField(key:keyof SettingsDraft,value:string){if(d)setSettingsDraft({...d,[key]:value});}
  return <main className="admin-ops"><header className="admin-ops-heading"><div><Link href="/admin">← Обзор</Link><h1>Промокоды и пробный доступ</h1><p>Настрой правила и выдай доступ конкретному агенту.</p></div><button type="button" disabled={mutation.busy} onClick={refresh}>Обновить</button></header>
    <p className="admin-ops-warning">{sv?.mode==='TEST'?'Приём платежей не подключён. Изменения относятся к проверочному доступу и настройкам скидок; оплаты не создаются.':'Изменения недоступны, пока разрешённый режим не подтверждён.'}</p>
    {notice&&<p role="status" className="admin-ops-notice">{notice}</p>}{error&&<p role="alert" className="admin-ops-warning">{error}</p>}
    <section className="admin-ops-card"><h2>Настройки пробного доступа и скидок</h2><ReadError state={s.state}/>
      {sv?.mode==='UNAVAILABLE'&&<p>Настройки пробного доступа недоступны в текущем режиме.</p>}
      {sv?.mode==='TEST'&&d&&<form aria-label="Настройки подписки" onSubmit={saveSettings}><NumberFields draft={d} onChange={changeField} includeTrial disabled={!writable}/><p className="admin-ops-meta">Пробный срок применяется к новым выдачам. Настройки промокода — к новым кодам.</p><button type="submit" disabled={!writable||!settingsDraft}>Сохранить настройки</button><small>{sv.settings.updatedAt?'Последнее изменение: '+when(sv.settings.updatedAt):'Настройки по умолчанию'}</small></form>}
    </section>
    <section className="admin-ops-card"><h2>Промокоды</h2><ReadError state={p.state}/>
      {pv?.mode==='UNAVAILABLE'&&<p>Реестр промокодов недоступен в текущем режиме.</p>}
      {pv?.mode==='TEST'&&<><p>Скидка не применяется к реальным платежам, пока приём платежей не подключён. Значение «Использований» — настройка на будущее; фактическое погашение кодов сейчас недоступно.</p><form aria-label="Создать промокод" className="admin-ops-toolbar" onSubmit={createPromo}><label>Новый промокод<input name="promoCode" autoComplete="off" maxLength={32} minLength={3} required value={promoCode} onChange={e=>setPromoCode(e.target.value)} disabled={!promoWritable}/></label><button type="submit" disabled={!promoWritable||!promoCode.trim()}>Создать промокод</button></form>
        {pv.promos.length===0?<p>Промокодов пока нет.</p>:<div className="admin-ops-row-list">{pv.promos.map(row=><article key={row.id}><div className="admin-ops-row-title"><h3>{row.code}</h3><span>{promoStatus[row.status]}</span></div><p>{row.discountPercent}% · до {row.usesPerUser} использований на человека · {row.validDays} дней от создания</p><p className="admin-ops-meta">Создан: {when(row.createdAt)} · срок до: {when(row.expiresAt)}</p>{row.simulatedAmountKopeks!==null&&<p className="admin-ops-meta">Расчётная цена со скидкой: {rub(row.simulatedAmountKopeks)} (не платёж)</p>}
          {editId===row.id&&editDraft?<form aria-label={'Изменить '+row.code} onSubmit={e=>savePromo(e,row)}><NumberFields draft={editDraft} prefix="edit-" onChange={(key,value)=>setEditDraft(d=>d?{...d,[key]:value}:null)} disabled={!promoWritable}/><p className="admin-ops-meta">При изменении срока дата окончания пересчитывается от даты создания, не от сегодняшнего дня.</p><div className="admin-ops-toolbar"><button type="submit" disabled={!promoWritable}>Сохранить</button><button type="button" className="admin-ops-secondary" disabled={mutation.busy} onClick={()=>{setEditId(null);setEditDraft(null);}}>Отмена</button></div></form>:<div className="admin-ops-toolbar"><button type="button" disabled={!promoWritable} onClick={()=>{setEditId(row.id);setEditDraft(draftOf(row));}}>Изменить</button>{row.active?<button type="button" className="admin-ops-secondary" disabled={!promoWritable} onClick={()=>updatePromo(row,{active:false})}>Отключить</button>:row.status!=='EXPIRED'&&Date.parse(row.expiresAt)>pv.observedAt?<button type="button" className="admin-ops-secondary" disabled={!promoWritable} onClick={()=>updatePromo(row,{active:true})}>Включить настройку</button>:null}</div>}
        </article>)}</div>}
      </>}
    </section>
    <section className="admin-ops-card"><h2>Пробный доступ агентам</h2><ReadError state={t.state}/>
      {tv?.mode==='UNAVAILABLE'&&<p>Реестр пробного доступа недоступен в текущем режиме.</p>}{tv?.mode==='TEST'&&<ReadError state={u.state}/>}
      {tv?.mode==='TEST'&&uv&&<><p>Одна выдача на агента, без создания фиктивного платежа. Доступ не отменяет блокировку аккаунта, проверку почты и ручные ограничения.</p><form aria-label="Выдать пробный доступ" onSubmit={grant}><div className="admin-ops-toolbar"><label>Агент<select name="trialUser" value={trialUser} disabled={!trialWritable||available.length===0} onChange={e=>{setTrialUser(e.target.value);setTrialConfirmedDays(null);}}><option value="">Выбрать агента</option>{available.map(row=><option key={row.id} value={row.id}>{row.label}</option>)}</select></label></div>
        {available.length===0?<p className="admin-ops-meta">Нет подходящих агентов. <Link href="/admin/invitations">Пригласить агента</Link></p>:<><label className="admin-ops-check"><input name="trialConfirm" type="checkbox" checked={trialConfirm} onChange={e=>setTrialConfirmedDays(e.target.checked?displayedTrialDays:null)} disabled={!trialWritable||!trialUser}/> Подтверждаю однократную выдачу пробного доступа{sv?.mode==='TEST'?' на '+sv.settings.trialDays+' дней':''} выбранному агенту.</label><button type="submit" disabled={!trialWritable||!trialConfirm||!trialUser}>Выдать пробный доступ</button></>}
      </form>{tv.trials.length===0?<p>Выдач пробного доступа пока нет.</p>:<div className="admin-ops-row-list">{tv.trials.map(row=><article key={row.userId}><div className="admin-ops-row-title"><h3><Link href={'/admin/users/'+encodeURIComponent(row.userId)}>{uv.find(user=>user.id===row.userId)?.label??'Карточка агента'}</Link></h3><span>{row.active?'Доступ действует':'Доступ не действует'}</span></div><p>{when(row.startsAt)} — {when(row.endsAt)}</p></article>)}</div>}</>}
    </section>
  </main>;
}
'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import type { BillingAccess } from '../../lib/contracts/billing';

const date = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Moscow',
});
const money = new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB',minimumFractionDigits:2,maximumFractionDigits:2});
const acceptOrigin='https://accept.lentaro.ru';
// Origin cannot change within the same document. Hydration uses a false
// server snapshot, then React reads the actual browser origin without an
// effect-driven setState. The API independently enforces identity and mode.
const subscribeOrigin=()=>()=>{};
const clientOrigin=()=>typeof window!=='undefined'&&window.location.origin===acceptOrigin;
const serverOrigin=()=>false;
type Quote={originalAmountKopeks:number;quotedAmountKopeks:number;discountPercent:number;usesPerUser:number;validUntil:string};
function parseQuote(raw:unknown):Quote {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('Invalid quote');
  const q=(raw as Record<string,unknown>).quote;
  if(!q||typeof q!=='object'||Array.isArray(q))throw new Error('Invalid quote');
  const value=q as Record<string,unknown>;
  const original=value.originalAmountKopeks,quoted=value.quotedAmountKopeks,discount=value.discountPercent,uses=value.usesPerUser,until=value.validUntil;
  if(typeof original!=='number'||!Number.isSafeInteger(original)||original<1||original>1_000_000_000||
     typeof quoted!=='number'||!Number.isSafeInteger(quoted)||quoted<0||quoted>original||
     typeof discount!=='number'||!Number.isInteger(discount)||discount<1||discount>90||
     typeof uses!=='number'||!Number.isInteger(uses)||uses<1||uses>10||
     quoted!==Math.floor(original*(100-discount)/100)||
     typeof until!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(until)||
     !Number.isFinite(Date.parse(until))||new Date(until).toISOString()!==until||
     value.paymentAvailable!==false||value.redemptionAvailable!==false||value.usageEnforced!==false)throw new Error('Invalid quote');
  return {originalAmountKopeks:original,quotedAmountKopeks:quoted,discountPercent:discount,usesPerUser:uses,validUntil:until};
}
function formattedAmount(kopeks:number):string {return money.format(kopeks/100);}

export function BillingStatus({ access, now, testMode, promoEligible=false }: {
  access: BillingAccess | null;
  now: Date;
  testMode: boolean;
  promoEligible?: boolean;
}) {
  const owner = access?.mode === 'OWNER_LEGACY';
  const active = access?.mode === 'PAID';
  const trial = access?.mode === 'TRIAL';
  const end = access?.paidThrough ? new Date(access.paidThrough) : null;
  const trialEnd = trial && access?.trialThrough ? new Date(access.trialThrough) : null;
  const title = !access ? 'Статус доступа недоступен' : owner ? 'Доступ владельца'
    : active ? (testMode?'Проверочный период действует':'Подписка активна') : trial ? 'Пробный доступ' : testMode?'Проверочный доступ не действует':'Оплаченный доступ не действует';
  const onAccept=useSyncExternalStore(subscribeOrigin,clientOrigin,serverOrigin);
  const [code,setCode]=useState('');
  const [quote,setQuote]=useState<Quote|null>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const request=useRef<AbortController|null>(null);
  const mayQuote=testMode&&promoEligible&&onAccept&&!owner&&access?.emailVerified===true;
  useEffect(()=>()=>{request.current?.abort();request.current=null;},[]);
  function changeCode(value:string) {
    request.current?.abort();request.current=null;
    setBusy(false);setCode(value);setQuote(null);setError('');
  }
  async function calculate(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!mayQuote||request.current)return;
    const normalized=code.trim().toUpperCase();
    setQuote(null);setError('');
    if(code.length>64||!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(normalized)){
      setError('Промокод: от 3 до 32 латинских букв, цифр, дефисов или подчёркиваний.');return;
    }
    const controller=new AbortController();request.current=controller;setBusy(true);
    const current=()=>request.current===controller&&!controller.signal.aborted;
    const timeout=setTimeout(()=>{
      if(request.current!==controller)return;
      controller.abort();request.current=null;setBusy(false);setError('Не удалось получить расчёт. Попробуй проверить код снова.');
    },10000);
    try {
      const response=await fetch('/api/billing/promo-quote',{
        method:'POST',cache:'no-store',credentials:'same-origin',signal:controller.signal,
        headers:{'Content-Type':'application/json','X-Planly-Promo-Quote':'1'},
        body:JSON.stringify({code:normalized}),
      });
      if(!current())return;
      if(!response.ok){
        setError(response.status===401?'Войди в Lentaro снова.':response.status===403?'Расчёт недоступен для этого аккаунта.':response.status===422?'Промокод недоступен. Проверь код и срок его действия.':'Не удалось получить расчёт. Попробуй проверить код снова.');
        return;
      }
      const result=parseQuote(await response.json());
      if(current())setQuote(result);
    } catch {if(current())setError('Не удалось получить расчёт. Попробуй проверить код снова.');}
    finally {clearTimeout(timeout);if(request.current===controller){request.current=null;setBusy(false);}}
  }

  return <>
    {testMode && <div className="billing-test"><strong>Приём реальных платежей не подключён</strong><p>Проверка оплаты — деньги не списываются.</p></div>}
    <section className="billing-status" data-enabled={owner || active || trial} aria-label="Доступ">
      <h2>{title}</h2>
      {owner && <p>Для этого аккаунта продление не требуется.</p>}
      {trial && trialEnd && <p>Пробный доступ до <time dateTime={trialEnd.toISOString()}>{date.format(trialEnd)} МСК</time>. Это не оплаченный период. Если администратор ограничил доступ аккаунта, он может закончиться раньше.</p>}
      {!owner && !trial && end && <p>{testMode?(active?'Проверочный период до':end<=now?'Проверочный период закончился':'Конец проверочного периода'):active ? 'Оплачено до' : end <= now ? 'Оплаченный период закончился' : 'Конец оплаченного периода'}{' '}
        <time dateTime={end.toISOString()}>{date.format(end)} МСК</time></p>}
      {access?.mode === 'READ_ONLY' && <p>Сейчас доступен только просмотр.</p>}
    </section>
    {mayQuote&&<section className="billing-status" aria-label="Расчёт скидки">
      <h2>Промокод</h2>
      <p>Посмотри стоимость со скидкой. Сейчас код можно проверить, но не применить к оплате.</p>
      <form aria-label="Проверить промокод" onSubmit={calculate}>
        <label>Промокод<input name="promoCode" value={code} maxLength={64} autoComplete="off" autoCapitalize="characters" spellCheck={false} onChange={event=>changeCode(event.target.value)} aria-invalid={!!error}/></label>
        <button type="submit" disabled={busy||!code.trim()}>{busy?'Проверяем код…':'Проверить промокод'}</button>
      </form>
      {error&&<p className="login-error" role="alert">{error}</p>}
      {quote&&<div role="status" aria-live="polite">
        <p>Обычная цена: {formattedAmount(quote.originalAmountKopeks)}</p>
        <p><strong>Цена со скидкой: {formattedAmount(quote.quotedAmountKopeks)}</strong></p>
        <p>Скидка: {quote.discountPercent}%</p>
        <p>Код действовал на момент проверки. Срок до <time dateTime={quote.validUntil}>{date.format(new Date(quote.validUntil))} МСК</time>.</p>
        <p>Настроено использований на человека: {quote.usesPerUser}. Лимит использований пока не применяется.</p>
        <p>Расчёт не меняет счёт и не резервирует скидку. Реальная оплата недоступна.</p>
      </div>}
    </section>}
  </>;
}
'use client';

import Link from 'next/link';
import { useRef, useState } from 'react';
import type { InvoiceDto, InvoiceIntent } from '../../lib/contracts/billing.ts';

export function BillingCheckout({ initialInvoice, testMode, intent }: {
  initialInvoice: InvoiceDto | null; testMode: boolean; intent: InvoiceIntent;
}) {
  const operation = useRef<string | null>(null);
  const submitting = useRef(false);
  const [invoice, setInvoice] = useState(initialInvoice);
  const [retry, setRetry] = useState(false);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function prepareInvoice() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      operation.current ??= crypto.randomUUID();
      const response = await fetch('/api/billing/invoices', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: operation.current, ...intent }),
      });
      if (!response.ok) {
        if (response.status === 409) {
          const conflict = await response.json() as { code?: string };
          if (conflict.code === 'BILLING_STATE_CHANGED' || conflict.code === 'BILLING_PENDING_REVIEW') {
            setRetry(false);
            setReview(true);
            setError(conflict.code === 'BILLING_STATE_CHANGED'
              ? 'Доступ изменился. Обнови страницу, прежде чем продолжать.'
              : 'Открытые счета требуют сверки. Не оплачивай повторно.');
            return;
          }
        }
        setRetry(true);
        setError(response.status === 401 ? 'Войди в Lentaro снова.' : 'Не удалось подготовить счёт. Повтори попытку.');
        return;
      }
      setInvoice(await response.json() as InvoiceDto);
    } catch { setRetry(true); setError('Не удалось получить ответ. Повтори запрос этого же счёта.'); }
    finally { submitting.current = false; setBusy(false); }
  }

  return <>
    <p>{testMode ? 'Предварительный тариф — 1 000 ₽ за 30 дней. Проверка оплаты — деньги не списываются. Продление вручную, без автосписания. При досрочном продлении 30 дней добавятся к текущему проверочному сроку.' : '1 000 ₽ за календарный месяц. Продление вручную.'}</p>
    {error && <p className="login-error" role="alert">{error}</p>}
    {!invoice && !review && <form onSubmit={event => { event.preventDefault(); void prepareInvoice(); }}>
      <button type="submit" disabled={busy}>{retry ? (busy ? 'Проверяем счёт…' : 'Повторить запрос счёта') : (busy ? 'Готовим счёт…' : intent.purpose === 'RENEW' ? (testMode?'Проверить продление':'Продлить подписку') : 'Подготовить счёт')}</button>
    </form>}
    {invoice?.checkout && <form method="post" action={invoice.checkout.action}>
      {Object.entries(invoice.checkout.fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      <p>{testMode?'Проверочный счёт':'Счёт'} №{invoice.invId} ожидает подтверждения.</p>
      <button type="submit">{testMode?'Проверить оплату':'Перейти к оплате'}</button>
    </form>}
    {invoice?.status === 'PENDING' && <>
      <p>Подготовка счёта не означает оплату и не меняет срок подписки.</p>
      <Link href="/#settings" prefetch={false}>Вернуться без оплаты</Link>
    </>}
    {invoice?.status === 'PAID' && <p role="status">{testMode?'Проверка оплаты завершена. Деньги не списаны.':<>Счёт №{invoice.invId} оплачен.</>}</p>}
    {(invoice || review) && <form action="/billing" method="get"><button type="submit">Обновить статус</button></form>}
  </>;
}

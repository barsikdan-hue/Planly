'use client';

import { useRef, useState } from 'react';
import type { InvoiceDto } from '../../lib/contracts/billing.ts';

export function BillingCheckout({ initialInvoice, testMode }: { initialInvoice: InvoiceDto | null; testMode: boolean }) {
  const operation = useRef<string | null>(null);
  const submitting = useRef(false);
  const [invoice, setInvoice] = useState(initialInvoice);
  const [retry, setRetry] = useState(false);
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
        body: JSON.stringify({ operationId: operation.current }),
      });
      if (!response.ok) {
        setRetry(true);
        setError(response.status === 401 ? 'Войди в Lentaro снова.' : 'Не удалось подготовить счёт. Повтори попытку.');
        return;
      }
      setInvoice(await response.json() as InvoiceDto);
    } catch { setRetry(true); setError('Не удалось получить ответ. Повтори запрос этого же счёта.'); }
    finally { submitting.current = false; setBusy(false); }
  }

  return <>
    <p>{testMode ? 'Тестовый тариф — 1 000 ₽ за 30 дней. Продление вручную, без автосписания. При досрочном продлении 30 дней добавятся к текущему сроку.' : '1 000 ₽ за календарный месяц. Продление вручную.'}</p>
    {error && <p className="login-error" role="alert">{error}</p>}
    {!invoice && <form onSubmit={event => { event.preventDefault(); void prepareInvoice(); }}>
      <button type="submit" disabled={busy}>{retry ? (busy ? 'Проверяем счёт…' : 'Повторить запрос счёта') : (busy ? 'Готовим счёт…' : 'Подготовить счёт')}</button>
    </form>}
    {invoice?.checkout && <form method="post" action={invoice.checkout.action}>
      {Object.entries(invoice.checkout.fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      <p>Счёт №{invoice.invId} ожидает подтверждения.</p>
      <button type="submit">Перейти к оплате</button>
    </form>}
    {invoice?.status === 'PAID' && <p role="status">Счёт №{invoice.invId} оплачен.</p>}
    {invoice && <form action="/billing" method="get"><button type="submit">Обновить статус</button></form>}
  </>;
}

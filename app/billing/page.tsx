import Link from 'next/link';
import { notFound } from 'next/navigation';
import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '@/db/index';
import { billingInvoices, billingPayments, billingPeriods } from '@/db/schema';
import { readM2Features } from '@/lib/server/auth/account-config';
import { requireOwner } from '@/lib/server/auth/next-owner';
import { readBillingAccess } from '@/lib/server/billing/access';
import { readOpenInvoices } from '@/lib/server/billing/invoices';
import { readCheckoutConfig, toCheckoutInvoice } from '@/lib/server/billing/checkout';
import { BillingCheckout } from '@/components/account/billing-checkout';
import { BillingStatus } from '@/components/account/billing-status';
import '@/app/login/login.css';
import './billing.css';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Подписка · Lentaro', referrer: 'no-referrer' as const };
const moscowDate = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Moscow',
});

export default async function BillingPage() {
  if (readM2Features().kind !== 'ENFORCED') notFound();
  const user = await requireOwner();
  const config = process.env.LENTARO_BILLING_MODE === 'TEST' ? readCheckoutConfig() : null;
  const db = getDb();
  const mode = process.env.LENTARO_BILLING_MODE;
  const now = new Date();
  const access = mode === 'TEST' || mode === 'LIVE' ? await readBillingAccess(db, user.id, now, mode) : null;
  const owner = access?.mode === 'OWNER_LEGACY';
  const pending = config && access?.emailVerified && !owner
    ? await readOpenInvoices(db, user.id, config.mode, config.merchantLogin)
    : [];
  const payments = !owner && (mode === 'TEST' || mode === 'LIVE')
    ? await db.select({
      invId: billingInvoices.invId,
      amountKopeks: billingInvoices.amountKopeks,
      confirmedAt: billingPayments.confirmedAt,
      endsAt: billingPeriods.endsAt,
    }).from(billingInvoices)
      .innerJoin(billingPayments, eq(billingPayments.invoiceId, billingInvoices.id))
      .innerJoin(billingPeriods, eq(billingPeriods.paymentId, billingPayments.id))
      .where(and(eq(billingInvoices.userId, user.id), eq(billingInvoices.mode, mode), eq(billingInvoices.status, 'CONFIRMED')))
      .orderBy(desc(billingPayments.confirmedAt), desc(billingInvoices.invId)).limit(12)
    : [];

  return <main className="login-shell billing-shell"><section className="login-card billing-panel">
    <Link href="/#settings" className="billing-back">← Вернуться в кабинет</Link>
    <h1>Подписка Lentaro</h1>
    <BillingStatus access={access} now={now} testMode={mode === 'TEST'} />
    {!owner && (!config ? <p>Оплата временно недоступна.</p> :
      !access?.emailVerified ? <p>Для оплаты подтверди почту.</p> :
      pending.length > 1 ? <p role="alert">Открытые счета требуют сверки. Не оплачивай повторно.</p> :
      <BillingCheckout testMode={mode === 'TEST'}
        intent={{ purpose: access.mode === 'PAID' ? 'RENEW' : 'SUBSCRIBE', expectedPaidThrough: access.paidThrough }}
        initialInvoice={pending[0] ? toCheckoutInvoice(pending[0], config) : null} />)}
    {payments.length > 0 && <section aria-labelledby="billing-history">
      <h2 id="billing-history">{mode==='TEST'?'История проверок оплаты':'Последние оплаты'}</h2>
      <ul className="billing-history">
        {payments.map(payment => <li key={payment.invId.toString()}>
          <strong>Счёт №{payment.invId.toString()} · {(payment.amountKopeks / 100).toLocaleString('ru-RU')} ₽</strong>
          <span>{mode==='TEST'?'Проверка подтверждена':'Оплачен'} {moscowDate.format(payment.confirmedAt)} МСК</span>
          <span>{mode==='TEST'?'Проверочный период до':'Период до'} {moscowDate.format(payment.endsAt)} МСК</span>
        </li>)}
      </ul>
    </section>}
  </section></main>;
}

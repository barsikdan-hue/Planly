import Link from 'next/link';
import { notFound } from 'next/navigation';
import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '@/db/index';
import { billingInvoices, billingPayments, billingPeriods } from '@/db/schema';
import { readM2Features } from '@/lib/server/auth/account-config';
import { requireOwner } from '@/lib/server/auth/next-owner';
import { readBillingAccess } from '@/lib/server/billing/access';
import { readCheckoutConfig, toCheckoutInvoice } from '@/lib/server/billing/checkout';
import { BillingCheckout } from '@/components/account/billing-checkout';
import '@/app/login/login.css';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Подписка · Lentaro', referrer: 'no-referrer' as const };
const moscowDate = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Moscow',
});

export default async function BillingPage() {
  if (readM2Features().kind !== 'ENFORCED') notFound();
  const user = await requireOwner();
  const config = readCheckoutConfig();
  const db = getDb();
  const mode = process.env.LENTARO_BILLING_MODE;
  const access = mode === 'TEST' || mode === 'LIVE' ? await readBillingAccess(db, user.id, new Date(), mode) : null;
  const owner = access?.mode === 'OWNER_LEGACY';
  const [pending] = config && access?.emailVerified && !owner
    ? await db.select().from(billingInvoices).where(and(eq(billingInvoices.userId, user.id),
      eq(billingInvoices.mode, config.mode), eq(billingInvoices.merchantLogin, config.merchantLogin), eq(billingInvoices.status, 'PENDING')))
      .orderBy(desc(billingInvoices.createdAt), desc(billingInvoices.invId)).limit(1)
    : [];
  const paidThrough = access?.paidThrough && moscowDate.format(new Date(access.paidThrough));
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

  return <main className="login-shell"><section className="login-card">
    <h1>Подписка Lentaro</h1>
    {mode === 'TEST' && <p>Тестовый режим оплаты</p>}
    {owner && <p>Доступ владельца</p>}
    {!owner && access && <p>{access.mode === 'PAID' ? 'Подписка активна' : 'Оплаченный доступ не действует'}</p>}
    {!owner && paidThrough && <p>{access?.mode === 'PAID' ? 'Оплачено до' : 'Оплаченный период закончился'} {paidThrough} МСК</p>}
    {!owner && (!config ? <p>Оплата временно недоступна.</p> :
      !access?.emailVerified ? <p>Для оплаты подтверди почту.</p> :
      <BillingCheckout initialInvoice={pending ? toCheckoutInvoice(pending, config) : null} />)}
    {payments.length > 0 && <section aria-labelledby="billing-history">
      <h2 id="billing-history">Последние оплаты</h2>
      <ul className="billing-history">
        {payments.map(payment => <li key={payment.invId.toString()}>
          <strong>Счёт №{payment.invId.toString()} · {(payment.amountKopeks / 100).toLocaleString('ru-RU')} ₽</strong>
          <span>Оплачен {moscowDate.format(payment.confirmedAt)} МСК</span>
          <span>Период до {moscowDate.format(payment.endsAt)} МСК</span>
        </li>)}
      </ul>
    </section>}
    <nav className="account-links" aria-label="Навигация подписки"><Link href="/#settings">Вернуться в кабинет</Link></nav>
  </section></main>;
}

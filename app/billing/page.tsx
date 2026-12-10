import Link from 'next/link';
import { notFound } from 'next/navigation';
import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '@/db/index';
import { billingInvoices } from '@/db/schema';
import { readM2Features } from '@/lib/server/auth/account-config';
import { requireOwner } from '@/lib/server/auth/next-owner';
import { readBillingAccess } from '@/lib/server/billing/access';
import { readCheckoutConfig, toCheckoutInvoice } from '@/lib/server/billing/checkout';
import { BillingCheckout } from '@/components/account/billing-checkout';
import '@/app/login/login.css';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Подписка · Lentaro', referrer: 'no-referrer' as const };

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
      eq(billingInvoices.mode, config.mode), eq(billingInvoices.status, 'PENDING')))
      .orderBy(desc(billingInvoices.createdAt), desc(billingInvoices.invId)).limit(1)
    : [];
  const paidThrough = access?.paidThrough && new Intl.DateTimeFormat('ru-RU', {
    dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Moscow',
  }).format(new Date(access.paidThrough));

  return <main className="login-shell"><section className="login-card">
    <h1>Подписка Lentaro</h1>
    {mode === 'TEST' && <p>Тестовый режим оплаты</p>}
    {owner && <p>Доступ владельца</p>}
    {!owner && access && <p>{access.mode === 'PAID' ? 'Подписка активна' : 'Оплаченный доступ не действует'}</p>}
    {!owner && paidThrough && <p>{access?.mode === 'PAID' ? 'Оплачено до' : 'Оплаченный период закончился'} {paidThrough} МСК</p>}
    {!owner && (!config ? <p>Оплата временно недоступна.</p> :
      !access?.emailVerified ? <p>Для оплаты подтверди почту.</p> :
      <BillingCheckout initialInvoice={pending ? toCheckoutInvoice(pending, config) : null} />)}
    <nav className="account-links" aria-label="Навигация подписки"><Link href="/#settings">Вернуться в кабинет</Link></nav>
  </section></main>;
}

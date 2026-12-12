import type { BillingAccess } from '../../lib/contracts/billing';

const date = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Moscow',
});

export function BillingStatus({ access, now, testMode }: {
  access: BillingAccess | null;
  now: Date;
  testMode: boolean;
}) {
  const owner = access?.mode === 'OWNER_LEGACY';
  const active = access?.mode === 'PAID';
  const end = access?.paidThrough ? new Date(access.paidThrough) : null;
  const title = !access ? 'Статус доступа недоступен' : owner ? 'Доступ владельца'
    : active ? 'Подписка активна' : 'Оплаченный доступ не действует';
  return <>
    {testMode && <div className="billing-test">Тестовый режим оплаты</div>}
    <section className="billing-status" data-enabled={owner || active} aria-label="Доступ">
      <h2>{title}</h2>
      {owner && <p>Для этого аккаунта продление не требуется.</p>}
      {!owner && end && <p>{active ? 'Оплачено до' : end <= now ? 'Оплаченный период закончился' : 'Конец оплаченного периода'}{' '}
        <time dateTime={end.toISOString()}>{date.format(end)} МСК</time></p>}
      {access?.mode === 'READ_ONLY' && <p>Сейчас доступен только просмотр.</p>}
    </section>
  </>;
}

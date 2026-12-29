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
  const trial = access?.mode === 'TRIAL';
  const end = access?.paidThrough ? new Date(access.paidThrough) : null;
  const trialEnd = trial && access?.trialThrough ? new Date(access.trialThrough) : null;
  const title = !access ? 'Статус доступа недоступен' : owner ? 'Доступ владельца'
    : active ? 'Подписка активна' : trial ? 'Пробный доступ' : 'Оплаченный доступ не действует';
  return <>
    {testMode && <div className="billing-test">Тестовый режим оплаты</div>}
    <section className="billing-status" data-enabled={owner || active || trial} aria-label="Доступ">
      <h2>{title}</h2>
      {owner && <p>Для этого аккаунта продление не требуется.</p>}
      {trial && trialEnd && <p>Пробный доступ до <time dateTime={trialEnd.toISOString()}>{date.format(trialEnd)} МСК</time>. Это не оплаченный период. Если администратор ограничил доступ аккаунта, он может закончиться раньше.</p>}
      {!owner && !trial && end && <p>{active ? 'Оплачено до' : end <= now ? 'Оплаченный период закончился' : 'Конец оплаченного периода'}{' '}
        <time dateTime={end.toISOString()}>{date.format(end)} МСК</time></p>}
      {access?.mode === 'READ_ONLY' && <p>Сейчас доступен только просмотр.</p>}
    </section>
  </>;
}

import type { BillingMode } from '../../contracts/billing.ts';

const moscowClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Moscow',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function asMoscowWallTime(instant: Date): Date {
  const parts = moscowClock.formatToParts(instant);
  const number = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value);
  return new Date(Date.UTC(number('year'), number('month') - 1, number('day'),
    number('hour'), number('minute'), number('second'), instant.getUTCMilliseconds()));
}

export function nextPaidPeriod(confirmedAt: Date, previousEnd: Date | null, mode: BillingMode = 'LIVE'): { startsAt: Date; endsAt: Date } {
  const start = Math.max(confirmedAt.getTime(), previousEnd?.getTime() ?? -Infinity);
  if (!Number.isFinite(start)) throw new RangeError('Invalid billing period start');
  const startsAt = new Date(start);
  if (mode === 'TEST') {
    const endsAt = new Date(start + 30 * 86_400_000);
    if (!Number.isFinite(endsAt.getTime())) throw new RangeError('Invalid test billing period end');
    return { startsAt, endsAt };
  }
  const wallTime = asMoscowWallTime(startsAt);
  const day = wallTime.getUTCDate();
  wallTime.setUTCMonth(wallTime.getUTCMonth() + 1, 1);
  const lastDay = new Date(Date.UTC(wallTime.getUTCFullYear(), wallTime.getUTCMonth() + 1, 0)).getUTCDate();
  wallTime.setUTCDate(Math.min(day, lastDay));

  // Resolve the target month's offset rather than carrying the starting offset forward.
  const target = wallTime.getTime();
  const offset = asMoscowWallTime(wallTime).getTime() - target;
  const endsAt = new Date(target - offset);
  if (asMoscowWallTime(endsAt).getTime() !== target) throw new RangeError('Invalid Moscow billing period end');
  return { startsAt, endsAt };
}

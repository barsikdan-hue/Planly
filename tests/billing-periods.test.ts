import assert from 'node:assert/strict';
import test from 'node:test';
import { nextPaidPeriod } from '../lib/server/billing/periods.ts';

test('billing clamps to the last Moscow calendar day and preserves the local time', () => {
  for (const [start, end] of [
    ['2027-01-31T12:00:00+03:00', '2027-02-28T09:00:00.000Z'],
    ['2028-01-31T12:00:00+03:00', '2028-02-29T09:00:00.000Z'],
    ['2027-02-28T12:00:00+03:00', '2027-03-28T09:00:00.000Z'],
    ['2027-01-30T22:19:41.123Z', '2027-02-27T22:19:41.123Z'],
    ['2027-12-31T21:00:00Z', '2028-01-31T21:00:00.000Z'],
  ]) assert.equal(nextPaidPeriod(new Date(start), null).endsAt.toISOString(), end);
});

test('early renewal carries remaining time forward and late renewal starts on confirmation', () => {
  const prior = new Date('2027-02-28T09:00:00Z');
  const early = nextPaidPeriod(new Date('2027-02-01T00:00:00Z'), prior);
  assert.deepEqual(early, { startsAt: prior, endsAt: new Date('2027-03-28T09:00:00Z') });
  const confirmed = new Date('2027-03-01T00:00:00Z');
  assert.deepEqual(nextPaidPeriod(confirmed, prior), { startsAt: confirmed, endsAt: new Date('2027-04-01T00:00:00Z') });
  assert.throws(() => nextPaidPeriod(confirmed, new Date(NaN)), RangeError);
});

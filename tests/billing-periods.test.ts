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

test('TEST adds exactly 30 days from confirmation or the later paid-through boundary', () => {
  const first = nextPaidPeriod(new Date('2027-02-01T10:00:00Z'), null, 'TEST');
  assert.equal(first.endsAt.toISOString(), '2027-03-03T10:00:00.000Z');
  const early = nextPaidPeriod(new Date('2027-02-12T10:00:00Z'), first.endsAt, 'TEST');
  assert.deepEqual(early.startsAt, first.endsAt);
  assert.equal(early.endsAt.toISOString(), '2027-04-02T10:00:00.000Z');
  const resumed = nextPaidPeriod(new Date('2027-05-01T10:00:00Z'), early.endsAt, 'TEST');
  assert.equal(resumed.endsAt.toISOString(), '2027-05-31T10:00:00.000Z');
  assert.equal(nextPaidPeriod(first.startsAt, null, 'LIVE').endsAt.toISOString(), '2027-03-01T10:00:00.000Z');
});

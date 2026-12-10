import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { InvalidPaymentResult, verifyResult } from '../lib/server/billing/robokassa-result.ts';

const config = { mode: 'TEST', merchantLogin: 'fixture-store', hashAlgorithm: 'sha256', password2: 'synthetic-result-secret' } as const;
function signed(amount = '1000.000000', invoice = '231', mode = 'TEST', password = config.password2 as string) {
  const signature = createHash('sha256').update([amount, invoice, password, 'Shp_mode=' + mode].join(':')).digest('hex');
  return new URLSearchParams({ OutSum: amount, InvId: invoice, SignatureValue: signature, Shp_mode: mode }).toString();
}

test('ResultURL signs the original amount, invoice number and mode', () => {
  for (const amount of ['1000', '1000.00', '1000.000000']) {
    const result = verifyResult(signed(amount), config);
    assert.equal(result.amountKopeks, BigInt(100000));
    assert.equal(result.invId, BigInt(231));
    assert.equal(result.mode, 'TEST');
  }
  assert.throws(() => verifyResult(signed().replace('1000.000000', '1000.00'), config), InvalidPaymentResult);
  assert.throws(() => verifyResult(signed('1000', '231', 'LIVE'), config), InvalidPaymentResult);
  assert.throws(() => verifyResult(signed('1000', '231', 'TEST', 'synthetic-redirect-secret'), config), InvalidPaymentResult);
});

test('ResultURL rejects ambiguous inputs, fractional kopeks and out-of-range invoice IDs', () => {
  for (const callback of [
    signed() + '&OutSum=1', signed() + '&invid=231', signed() + '&Shp_extra=1',
    signed('1000.000001'), signed('1e3'), signed('-1000'), signed('1000', '9223372036854775808'),
    signed() + '&extra=' + 'x'.repeat(8192),
  ]) assert.throws(() => verifyResult(callback, config), InvalidPaymentResult);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readCheckoutConfig, toCheckoutInvoice } from '../lib/server/billing/checkout.ts';

test('checkout binds amount, invoice and mode without exposing merchant passwords', () => {
  const env = {
    LENTARO_BILLING_MODE: 'TEST', ROBOKASSA_MERCHANT_LOGIN: 'lentaro-fixture', ROBOKASSA_HASH_ALGORITHM: 'sha256',
    ROBOKASSA_TEST_PASSWORD1: 'checkout-secret', ROBOKASSA_TEST_PASSWORD2: 'result-secret',
  };
  const config = readCheckoutConfig(env);
  assert.ok(config);
  assert.equal(readCheckoutConfig({ ...env, LENTARO_BILLING_MODE: 'LIVE' }), null);
  const invoice = { id: 'fixture', invId: BigInt(123), userId: 'private-user-id', mode: 'TEST', operationId: 'fixture',
    requestHash: 'fixture', merchantLogin: 'lentaro-fixture', amountKopeks: 100000, currency: 'RUB', tariffVersion: 1, status: 'PENDING', createdAt: new Date() } as const;
  const dto = toCheckoutInvoice(invoice, config);
  assert.equal(dto.checkout?.fields.Description, 'Lentaro, доступ на 30 дней');
  assert.equal(dto.checkout?.action, 'https://auth.robokassa.ru/Merchant/Index.aspx');
  assert.equal(dto.checkout?.fields.IsTest, '1');
  assert.equal(dto.checkout?.fields.SignatureValue,
    createHash('sha256').update('lentaro-fixture:1000.00:123:checkout-secret:Shp_mode=TEST').digest('hex'));
  assert.doesNotMatch(JSON.stringify(dto), /checkout-secret|result-secret|private-user-id/);
  assert.equal(toCheckoutInvoice({ ...invoice, status: 'CONFIRMED' }, config).checkout, null);
  assert.throws(() => toCheckoutInvoice({ ...invoice, mode: 'LIVE' }, config));
  assert.throws(() => toCheckoutInvoice(invoice, { ...config, merchantLogin: 'replacement-store' }));
});

import { createHash } from 'node:crypto';
import type { billingInvoices } from '../../../db/schema.ts';
import type { BillingMode, InvoiceDto } from '../../contracts/billing.ts';
import { monthlyTariff } from './invoices.ts';
import { isMerchantLogin, isRobokassaHash, type RobokassaHash } from './robokassa-result.ts';

type CheckoutConfig = { mode: BillingMode; merchantLogin: string; hashAlgorithm: RobokassaHash; password1: string };

export function readCheckoutConfig(env: Record<string, string | undefined> = process.env): CheckoutConfig | null {
  const mode = env.LENTARO_BILLING_MODE;
  const merchantLogin = env.ROBOKASSA_MERCHANT_LOGIN ?? '';
  const hashAlgorithm = env.ROBOKASSA_HASH_ALGORITHM;
  if ((mode !== 'TEST' && mode !== 'LIVE') || !isMerchantLogin(merchantLogin) ||
      !isRobokassaHash(hashAlgorithm)) return null;
  const password1 = env[mode === 'TEST' ? 'ROBOKASSA_TEST_PASSWORD1' : 'ROBOKASSA_LIVE_PASSWORD1'];
  const password2 = env[mode === 'TEST' ? 'ROBOKASSA_TEST_PASSWORD2' : 'ROBOKASSA_LIVE_PASSWORD2'];
  if (!password1 || !password2 || password1 === password2) return null;
  return { mode, merchantLogin, hashAlgorithm, password1 };
}

export function toCheckoutInvoice(invoice: typeof billingInvoices.$inferSelect, config: CheckoutConfig): InvoiceDto {
  if (invoice.mode !== config.mode || invoice.merchantLogin !== config.merchantLogin || invoice.amountKopeks !== monthlyTariff.amountKopeks ||
      invoice.currency !== monthlyTariff.currency || invoice.tariffVersion !== monthlyTariff.tariffVersion) {
    throw new Error('BILLING_INVOICE_MISMATCH');
  }
  const invId = invoice.invId.toString();
  const data = { id: invoice.id, invId, mode: invoice.mode,
    amountKopeks: monthlyTariff.amountKopeks, currency: monthlyTariff.currency };
  if (invoice.status === 'CONFIRMED') return { ...data, status: 'PAID', checkout: null };

  const amount = '1000.00';
  const signature = createHash(config.hashAlgorithm)
    .update([config.merchantLogin, amount, invId, config.password1, 'Shp_mode=' + config.mode].join(':')).digest('hex');
  return { ...data, status: 'PENDING', checkout: {
    action: 'https://auth.robokassa.ru/Merchant/Index.aspx',
    fields: {
      MerchantLogin: config.merchantLogin, OutSum: amount, InvId: invId, Description: config.mode === 'TEST' ? 'Lentaro, доступ на 30 дней' : 'Lentaro, доступ на месяц',
      SignatureValue: signature, Shp_mode: config.mode, Encoding: 'utf-8',
      ...(config.mode === 'TEST' ? { IsTest: '1' } : {}),
    },
  } };
}

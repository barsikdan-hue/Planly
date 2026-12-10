import { PayloadLimitError, readBoundedText } from '../analytics/body.ts';
import { readM2Features } from '../auth/account-config.ts';
import { confirmInvoicePayment } from './confirm-payment.ts';
import { InvalidPaymentResult, isMerchantLogin, isRobokassaHash, verifyResult } from './robokassa-result.ts';

const headers = { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' };

export async function handleRobokassaResult(request: Request): Promise<Response> {
  const reply = (status: number, body: string) => new Response(body, { status, headers });
  const { kind } = readM2Features();
  const mode = process.env.LENTARO_BILLING_MODE;
  if (kind === 'LEGACY') return reply(404, 'Not found');
  if (kind !== 'ENFORCED' || (mode !== 'TEST' && mode !== 'LIVE')) return reply(503, 'Billing unavailable');

  const hashAlgorithm = process.env.ROBOKASSA_HASH_ALGORITHM;
  const merchantLogin = process.env.ROBOKASSA_MERCHANT_LOGIN;
  const password2 = process.env[mode === 'TEST' ? 'ROBOKASSA_TEST_PASSWORD2' : 'ROBOKASSA_LIVE_PASSWORD2'];
  if (!password2 || !isMerchantLogin(merchantLogin) || !isRobokassaHash(hashAlgorithm)) return reply(503, 'Billing unavailable');

  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    return reply(415, 'Unsupported content type');
  }
  let raw: string;
  try { raw = await readBoundedText(request.body, 8192); }
  catch (error) { return reply(error instanceof PayloadLimitError ? 413 : 400, 'Invalid request'); }

  try {
    const proof = verifyResult(raw, { mode, merchantLogin, hashAlgorithm, password2 });
    await confirmInvoicePayment(proof);
    return reply(200, 'OK' + proof.invId.toString());
  } catch (error) {
    if (error instanceof InvalidPaymentResult) return reply(400, 'Invalid payment result');
    return reply(503, 'Unable to confirm payment');
  }
}

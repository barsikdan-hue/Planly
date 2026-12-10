import { createHash, timingSafeEqual } from 'node:crypto';
import type { BillingMode } from '../../contracts/billing.ts';

const digestLengths = { md5: 32, sha256: 64, sha384: 96, sha512: 128 } as const;
export type RobokassaHash = keyof typeof digestLengths;

export function isRobokassaHash(value: string | undefined): value is RobokassaHash {
  return value !== undefined && Object.hasOwn(digestLengths, value);
}

export function isMerchantLogin(value: string | undefined): value is string {
  return value !== undefined && /^[a-z0-9._-]{1,128}$/i.test(value);
}

type ResultConfig = { mode: BillingMode; merchantLogin: string; hashAlgorithm: RobokassaHash; password2: string };

export class InvalidPaymentResult extends Error {
  constructor() { super('INVALID_PAYMENT_RESULT'); }
}

const proofBrand = Symbol('verified Robokassa result');
export type VerifiedPaymentProof = Readonly<{
  invId: bigint;
  amountKopeks: bigint;
  mode: BillingMode;
  merchantLogin: string;
  [proofBrand]: true;
}>;

export function verifyResult(raw: string, config: ResultConfig): VerifiedPaymentProof {
  const { mode, merchantLogin, hashAlgorithm, password2 } = config;
  if ((mode !== 'TEST' && mode !== 'LIVE') || !isMerchantLogin(merchantLogin) || !isRobokassaHash(hashAlgorithm) || !password2) {
    throw new Error('BILLING_CONFIG_UNAVAILABLE');
  }
  if (Buffer.byteLength(raw, 'utf8') > 8192) throw new InvalidPaymentResult();

  const fields = new URLSearchParams(raw);
  const seen = new Set<string>();
  for (const [key, value] of fields) {
    const normalized = key.toLowerCase();
    if (key.length > 64 || value.length > 1024 || seen.has(normalized) ||
        (normalized.startsWith('shp_') && key !== 'Shp_mode')) throw new InvalidPaymentResult();
    seen.add(normalized);
  }

  const amount = fields.get('OutSum') ?? '';
  const invoice = fields.get('InvId') ?? '';
  const signature = fields.get('SignatureValue') ?? '';
  const invoiceMode = fields.get('Shp_mode');
  if (!/^[1-9][0-9]{0,18}$/.test(invoice) || invoiceMode !== mode ||
      signature.length !== digestLengths[hashAlgorithm] || !/^[0-9a-f]+$/i.test(signature)) throw new InvalidPaymentResult();
  const invId = BigInt(invoice);
  if (invId > BigInt('9223372036854775807')) throw new InvalidPaymentResult();

  const match = /^([0-9]{1,12})(?:\.([0-9]{1,6}))?$/.exec(amount);
  if (!match) throw new InvalidPaymentResult();
  const fraction = (match[2] ?? '').padEnd(6, '0');
  if (fraction.slice(2) !== '0000') throw new InvalidPaymentResult();
  const amountKopeks = BigInt(match[1]) * BigInt(100) + BigInt(fraction.slice(0, 2));
  if (amountKopeks <= BigInt(0)) throw new InvalidPaymentResult();

  const expected = createHash(hashAlgorithm).update([amount, invoice, password2, 'Shp_mode=' + mode].join(':')).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new InvalidPaymentResult();
  return Object.freeze({ invId, amountKopeks, mode, merchantLogin, [proofBrand]: true as const });
}

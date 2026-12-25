import { z } from 'zod';
import type { TestEnrollmentReceipt } from './legal.ts';

export const testMarketingStatuses = ['UNRECORDED', 'DECLINED', 'TEST_RECORDED', 'WITHDRAWN'] as const;
export type TestMarketingStatus = typeof testMarketingStatuses[number];

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/).refine(value => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
});
const edition = z.object({ version: z.string().max(64).regex(/^test-/), hash: z.string().regex(/^[a-f0-9]{64}$/) });
const choice = edition.extend({ accepted: z.boolean(), at: date, scope: z.literal('TEST_NON_OPERATIVE') }).strict();
const stored = z.strictObject({
  terms: edition.extend({ accepted: z.literal(true) }).strict(),
  policy: edition.extend({ read: z.literal(true) }).strict(),
  source: z.enum(['registration', 'invitation']), basis: z.literal('TEST_CONTRACT'), at: date,
  consentVersion: z.literal('TEST_SEPARATE_CHOICES_V1'), pdConsent: choice, marketingConsent: choice,
  marketingWithdrawal: z.strictObject({ at: date, source: z.literal('self-service'), scope: z.literal('TEST_NON_OPERATIVE') }).optional(),
}).refine(value => value.pdConsent.at === value.at && value.marketingConsent.at === value.at &&
  (!value.marketingWithdrawal || (value.marketingConsent.accepted && value.marketingWithdrawal.at >= value.at)));

// Do not reinterpret legacy receipts as affirmative consent. A historical
// valid TEST opt-in can be withdrawn even after a fixture document is revised.
// This helper is not a permission to send messages, in any environment.
function parseReceipt(value: unknown): TestEnrollmentReceipt | null {
  const result = stored.safeParse(value);
  return result.success ? result.data : null;
}
function status(receipt: TestEnrollmentReceipt | null): TestMarketingStatus {
  if (!receipt) return 'UNRECORDED';
  if (!receipt.marketingConsent.accepted) return 'DECLINED';
  return receipt.marketingWithdrawal ? 'WITHDRAWN' : 'TEST_RECORDED';
}
export function testMarketingStatus(value: unknown): TestMarketingStatus { return status(parseReceipt(value)); }
export function withdrawTestMarketingReceipt(value: unknown, now = new Date()): { status: TestMarketingStatus; receipt: TestEnrollmentReceipt | null } {
  const receipt = parseReceipt(value);
  const current = status(receipt);
  if (!receipt || current !== 'TEST_RECORDED') return { status: current, receipt: null };
  const at = now.toISOString();
  if (at < receipt.at) throw new Error('Invalid TEST withdrawal time');
  return { status: 'WITHDRAWN', receipt: { ...receipt, marketingWithdrawal: { at, source: 'self-service', scope: 'TEST_NON_OPERATIVE' } } };
}

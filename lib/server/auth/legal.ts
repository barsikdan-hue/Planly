import { createHash } from 'node:crypto';
import { z } from 'zod';

function document(version: string, text: string) {
  return { version, text, hash: createHash('sha256').update(text, 'utf8').digest('hex') };
}

// No approved public editions yet. Only an explicitly enabled, isolated TEST database.
export function testLegalDocuments() {
  const env = process.env;
  if (env.LENTARO_LEGAL_FIXTURE !== 'true' || env.LENTARO_BILLING_MODE !== 'TEST') return null;
  try {
    const db = new URL(env.DATABASE_URL ?? '');
    const local = ['127.0.0.1', 'localhost'].includes(db.hostname) && db.pathname === '/planly_test';
    const ci = env.PLANLY_MULTIUSER_HTTP_TEST === 'isolated-ci' && db.hostname === 'postgres' &&
      db.pathname === '/planly' && env.OWNER_EMAIL?.endsWith('@example.test');
    if (!local && !ci) return null;
  } catch { return null; }
  return {
    terms: document('test-terms-1', 'TEST. Учебные условия. Только синтетические материалы. Публикации и покупки не выполняются.'),
    policy: document('test-policy-1', 'TEST. Для учебного аккаунта сохраняются тестовый адрес, хеш пароля и отметки о документах. Не вводите реальные данные.'),
    pdConsent: document('test-pd-consent-1', 'TEST. Отдельная добровольная учебная отметка согласия на обработку синтетических данных аккаунта только для проверки фиксации выбора. Не вводите реальные данные. Отказ не мешает создать учебный аккаунт. Отметка не является согласием на обработку реальных данных.'),
    marketingConsent: document('test-marketing-consent-2', 'TEST. Добровольная учебная отметка выбора информационных и рекламных сообщений на указанный TEST-email. Только фиксация выбора: реальные рассылки не выполняются. Отказ не влияет на доступ к учебному аккаунту. После входа учебную отметку можно отозвать на странице управления учебной отметкой. Отметка не является разрешением на реальные рассылки.'),
  };
}

// Existing enrollment API compatibility name stays TEST-only. Public approved
// document presentation is a separate module; never widen this alias.
export const legalDocuments = testLegalDocuments;

// Existing rows may contain only the original TEST terms/policy receipt. No retroactive consent.
type LegacyEnrollmentReceipt = Pick<ReturnType<typeof enrollmentReceipt>, 'terms' | 'policy' | 'source' | 'basis' | 'at'>;
export type TestEnrollmentReceipt = ReturnType<typeof enrollmentReceipt> & { marketingWithdrawal?: { at: string; source: 'self-service'; scope: 'TEST_NON_OPERATIVE' } };
export type EnrollmentReceipt = LegacyEnrollmentReceipt | TestEnrollmentReceipt;
export class LegalUnavailable extends Error {}

const edition = z.object({ version: z.string().max(64), hash: z.string().regex(/^[a-f0-9]{64}$/) });
export const evidence = z.strictObject({
  terms: edition.extend({ accepted: z.literal(true) }).strict(),
  policy: edition.extend({ read: z.literal(true) }).strict(),
  // Require an explicit boolean for each independent optional TEST choice; false is valid.
  pdConsent: edition.extend({ accepted: z.boolean() }).strict(),
  marketingConsent: edition.extend({ accepted: z.boolean() }).strict(),
}).refine(value => {
  const current = testLegalDocuments();
  return current && (['terms','policy','pdConsent','marketingConsent'] as const).every(k =>
    value[k].version === current[k].version && value[k].hash === current[k].hash);
});

export function enrollmentReceipt(input: unknown, source: 'registration' | 'invitation') {
  if (!testLegalDocuments()) throw new LegalUnavailable();
  const proof = evidence.parse(input);
  const at = new Date().toISOString();
  return {
    terms: proof.terms, policy: proof.policy, source, basis: 'TEST_CONTRACT' as const, at,
    consentVersion: 'TEST_SEPARATE_CHOICES_V1' as const,
    pdConsent: { ...proof.pdConsent, at, scope: 'TEST_NON_OPERATIVE' as const },
    marketingConsent: { ...proof.marketingConsent, at, scope: 'TEST_NON_OPERATIVE' as const },
  };
}

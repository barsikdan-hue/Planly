import { createHash } from 'node:crypto';
import { z } from 'zod';
import { acceptSyntheticInviteAllowed, acceptSyntheticRegistrationAllowed, readAcceptSyntheticScope } from './accept-synthetic-enrollment.ts';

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

// Separate protected accept pilot editions. These are never operative terms
// or a consent to real processing, payment or sending email.
export function acceptSyntheticLegalDocuments() {
  if (!readAcceptSyntheticScope()) return null;
  return {
    terms: document('test-accept-synthetic-terms-1', 'TEST · Закрытая учебная проверка Lentaro. Только один заранее разрешённый синтетический аккаунт. Реальные публикации, платежи и рассылки запрещены. Это не коммерческая оферта.'),
    policy: document('test-accept-synthetic-policy-1', 'TEST · Сохраняются только синтетический адрес, хеш пароля и учебные отметки. Не вводите реальные персональные данные. Подтверждение почты проверяется локально, без отправки письма.'),
    pdConsent: document('test-accept-synthetic-pd-1', 'TEST · Неоперативная учебная отметка. Она не является согласием на обработку реальных персональных данных и не требуется для создания учебного аккаунта.'),
    marketingConsent: document('test-accept-synthetic-marketing-1', 'TEST · Неоперативная учебная отметка. Реальные рекламные сообщения не отправляются, рассылка не разрешается. Отказ не влияет на доступ.'),
  };
}
export function displayedEnrollmentDocuments() {
  return testLegalDocuments() ?? acceptSyntheticLegalDocuments();
}


// Existing rows may contain only the original TEST terms/policy receipt. No retroactive consent.
type LegacyEnrollmentReceipt = Pick<ReturnType<typeof enrollmentReceipt>, 'terms' | 'policy' | 'source' | 'basis' | 'at'>;
export type TestEnrollmentReceipt = ReturnType<typeof enrollmentReceipt> & { marketingWithdrawal?: { at: string; source: 'self-service'; scope: 'TEST_NON_OPERATIVE' } };
export type EnrollmentReceipt = LegacyEnrollmentReceipt | TestEnrollmentReceipt;
export class LegalUnavailable extends Error {}

const edition = z.object({ version: z.string().max(64), hash: z.string().regex(/^[a-f0-9]{64}$/) });
export const legalEvidenceInput = z.strictObject({
  terms: edition.extend({ accepted: z.literal(true) }).strict(),
  policy: edition.extend({ read: z.literal(true) }).strict(),
  // Require an explicit boolean for each independent optional TEST choice; false is valid.
  pdConsent: edition.extend({ accepted: z.boolean() }).strict(),
  marketingConsent: edition.extend({ accepted: z.boolean() }).strict(),
});
type Documents = NonNullable<ReturnType<typeof testLegalDocuments>>;
function matchesDocuments(value: z.infer<typeof legalEvidenceInput>, current: Documents | null) {
  return !!current && (['terms','policy','pdConsent','marketingConsent'] as const).every(k =>
    value[k].version === current[k].version && value[k].hash === current[k].hash);
}
export const evidence = legalEvidenceInput.refine(value => matchesDocuments(value, testLegalDocuments()));


export function enrollmentReceipt(input: unknown, source: 'registration' | 'invitation') {
  if (!testLegalDocuments()) throw new LegalUnavailable();
  return makeReceipt(evidence.parse(input), source);
}

type SyntheticIntent = { source: 'registration'; email: string; ticket: unknown } |
  { source: 'invitation'; email: string; ownerEmail: string };
export function acceptSyntheticEnrollmentReceipt(input: unknown, intent: SyntheticIntent) {
  const scope=readAcceptSyntheticScope();
  const admitted=intent.source==='registration'
    ? acceptSyntheticRegistrationAllowed(scope,intent.email,intent.ticket)
    : acceptSyntheticInviteAllowed(scope,intent.email,intent.ownerEmail);
  if (!admitted) throw new LegalUnavailable();
  const current=acceptSyntheticLegalDocuments();
  if (!current) throw new LegalUnavailable();
  const proof=legalEvidenceInput.refine(value => matchesDocuments(value,current) && !value.pdConsent.accepted && !value.marketingConsent.accepted).parse(input);
  return makeReceipt(proof,intent.source);
}

function makeReceipt(proof: z.infer<typeof legalEvidenceInput>, source: 'registration' | 'invitation') {
  const at = new Date().toISOString();
  return {
    terms: proof.terms, policy: proof.policy, source, basis: 'TEST_CONTRACT' as const, at,
    consentVersion: 'TEST_SEPARATE_CHOICES_V1' as const,
    pdConsent: { ...proof.pdConsent, at, scope: 'TEST_NON_OPERATIVE' as const },
    marketingConsent: { ...proof.marketingConsent, at, scope: 'TEST_NON_OPERATIVE' as const },
  };
}

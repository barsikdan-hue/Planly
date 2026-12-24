import { createHash } from 'node:crypto';
import { z } from 'zod';

function document(version: string, text: string) {
  return { version, text, hash: createHash('sha256').update(text, 'utf8').digest('hex') };
}

// No approved public editions yet. Only an explicitly enabled, isolated TEST database.
export function legalDocuments() {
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
  };
}

export type EnrollmentReceipt = ReturnType<typeof enrollmentReceipt>;
export class LegalUnavailable extends Error {}

const edition = z.object({ version: z.string().max(64), hash: z.string().regex(/^[a-f0-9]{64}$/) });
export const evidence = z.strictObject({
  terms: edition.extend({ accepted: z.literal(true) }).strict(),
  policy: edition.extend({ read: z.literal(true) }).strict(),
}).refine(value => {
  const current = legalDocuments();
  return current && (['terms','policy'] as const).every(k =>
    value[k].version === current[k].version && value[k].hash === current[k].hash);
});

export function enrollmentReceipt(input: unknown, source: 'registration' | 'invitation') {
  if (!legalDocuments()) throw new LegalUnavailable();
  return { ...evidence.parse(input), source, basis: 'TEST_CONTRACT', at: new Date().toISOString() };
}

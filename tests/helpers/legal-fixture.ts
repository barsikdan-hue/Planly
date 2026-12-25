import { legalDocuments } from '../../lib/server/auth/legal.ts';

export function testEvidence() {
  process.env.LENTARO_BILLING_MODE = 'TEST';
  process.env.LENTARO_LEGAL_FIXTURE = 'true';
  const docs = legalDocuments();
  if (!docs) throw Error('Isolated TEST database required');
  return {
    terms: { version: docs.terms.version, hash: docs.terms.hash, accepted: true },
    policy: { version: docs.policy.version, hash: docs.policy.hash, read: true },
    pdConsent: { version: docs.pdConsent.version, hash: docs.pdConsent.hash, accepted: false },
    marketingConsent: { version: docs.marketingConsent.version, hash: docs.marketingConsent.hash, accepted: false },
  };
}

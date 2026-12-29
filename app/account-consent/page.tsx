import { notFound } from 'next/navigation';
import { TestMarketingConsent } from '@/components/account/test-marketing-consent';
import { testLegalDocuments } from '@/lib/server/auth/legal';
import '@/app/login/login.css';

export const dynamic = 'force-dynamic';
export const metadata = { referrer: 'no-referrer' as const };

export default function TestConsentPage() {
  if (!testLegalDocuments()) notFound();
  // No identity data is rendered here by the server; the protected endpoint
  // checks the active USER session and returns only their TEST choice state.
  return <TestMarketingConsent />;
}

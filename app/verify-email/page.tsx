import { notFound } from 'next/navigation';
import { VerifyEmailForm } from '@/components/account/verify-email-form';
import { readM2Features } from '@/lib/server/auth/account-config';
import '../login/login.css';

export const dynamic = 'force-dynamic';
export const metadata = { referrer: 'no-referrer' as const };

export default function VerifyEmailPage() {
  if (readM2Features().kind !== 'ENFORCED') notFound();
  return <VerifyEmailForm />;
}

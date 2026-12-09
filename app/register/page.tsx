import { notFound } from 'next/navigation';
import { PublicAccountForm } from '@/components/account/public-account-form';
import { readM2Features } from '@/lib/server/auth/account-config';
import '@/app/login/login.css';

export const dynamic = 'force-dynamic';
export const metadata = { referrer: 'no-referrer' as const };

export default function AccountFormPage() {
  if (readM2Features().kind !== 'ENFORCED') notFound();
  return <PublicAccountForm mode="register" />;
}

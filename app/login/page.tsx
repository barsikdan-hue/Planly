import { readM2Features } from '@/lib/server/auth/account-config';
import LoginForm from './login-form';

export const dynamic = 'force-dynamic';

export default function LoginPage() {
  return <LoginForm accountEnrollment={readM2Features().kind === 'ENFORCED'} />;
}

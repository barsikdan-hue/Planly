import { readM2Features } from '@/lib/server/auth/account-config';
import LoginForm from './login-form';
import PublicSupportLink from '../public-support-link';

export const dynamic = 'force-dynamic';

export default function LoginPage() {
  return <><LoginForm accountEnrollment={readM2Features().kind === 'ENFORCED'} support={<PublicSupportLink className="login-support" />} /><a href="/legal">Условия и политика</a></>;
}

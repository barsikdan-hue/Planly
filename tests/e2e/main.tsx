import { createRoot } from 'react-dom/client';
import PlannerApp from '../../components/planner/app';
import '../../app/globals.css';
import LoginForm from '../../app/login/login-form';
import { PublicAccountForm } from '../../components/account/public-account-form';
import { VerifyEmailForm } from '../../components/account/verify-email-form';

const routes = new Map([
  ['/login', <LoginForm key="login" />],
  ['/register', <PublicAccountForm key={window.location.pathname} mode="register" />],
  ['/forgot-password', <PublicAccountForm key={window.location.pathname} mode="reset" />],
  ['/verify-email/resend', <PublicAccountForm key={window.location.pathname} mode="resend" />],
  ['/verify-email', <VerifyEmailForm key="verify" />],
]);

createRoot(document.getElementById('root')!).render(routes.get(window.location.pathname) ?? <PlannerApp />);

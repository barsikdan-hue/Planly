import { createRoot } from 'react-dom/client';
import PlannerApp from '../../components/planner/app';
import '../../app/globals.css';
import LoginForm from '../../app/login/login-form';
import { PublicAccountForm } from '../../components/account/public-account-form';
import { VerifyEmailForm } from '../../components/account/verify-email-form';
import { BillingCheckout } from '../../components/account/billing-checkout';

const routes = new Map([
  ['/analytics-owner-fixture', <PlannerApp key="analytics-owner-fixture" collectionViewerId="feed-a" />],
  ['/pilot-billing', <PlannerApp key="pilot-billing" showBilling />],
  ['/login', <LoginForm key="login" />],
  ['/register', <PublicAccountForm key={window.location.pathname} mode="register" />],
  ['/forgot-password', <PublicAccountForm key={window.location.pathname} mode="reset" />],
  ['/verify-email/resend', <PublicAccountForm key={window.location.pathname} mode="resend" />],
  ['/verify-email', <VerifyEmailForm key="verify" />],
  ['/billing', <BillingCheckout testMode={true} key="billing" initialInvoice={null} intent={{ purpose: 'SUBSCRIBE', expectedPaidThrough: null }} />],
  ['/billing-renew', <BillingCheckout testMode={true} key="billing-renew" initialInvoice={null}
    intent={{ purpose: 'RENEW', expectedPaidThrough: '2027-01-18T14:04:00.000Z' }} />],
]);

createRoot(document.getElementById('root')!).render(routes.get(window.location.pathname) ?? <PlannerApp />);

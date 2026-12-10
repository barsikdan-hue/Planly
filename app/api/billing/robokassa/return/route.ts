import { readM2Features } from '../../../../../lib/server/auth/account-config.ts';

const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };

function returnToBilling() {
  const { kind } = readM2Features();
  if (kind === 'LEGACY') return new Response(null, { status: 404, headers });
  if (kind !== 'ENFORCED') return new Response(null, { status: 503, headers });
  // An external redirect carries no authority to alter the invoice or subscription.
  return new Response(null, { status: 303, headers: { ...headers, location: '/billing' } });
}

export const GET = returnToBilling;
export const POST = returnToBilling;

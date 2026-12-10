import { createAccountHandler } from '../../../../lib/server/auth/account-http.ts';

export const POST = createAccountHandler('requestReset');

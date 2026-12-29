export type BillingMode = 'TEST' | 'LIVE';

export type InvoiceIntent = {
  purpose: 'SUBSCRIBE' | 'RENEW';
  expectedPaidThrough: string | null;
};

export type BillingAccess = {
  mode: 'OWNER_LEGACY' | 'PAID' | 'TRIAL' | 'READ_ONLY';
  trialStartedAt?: string;
  trialThrough?: string;
  paidThrough: string | null;
  emailVerified: boolean;
};

export type InvoiceDto = {
  id: string;
  invId: string;
  mode: BillingMode;
  status: 'PENDING' | 'PAID';
  amountKopeks: 100000;
  currency: 'RUB';
  checkout: { action: string; fields: Record<string, string> } | null;
};

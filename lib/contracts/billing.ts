export type BillingMode = 'TEST' | 'LIVE';

export type InvoiceIntent = {
  purpose: 'SUBSCRIBE' | 'RENEW';
  expectedPaidThrough: string | null;
};

export type BillingAccess = {
  mode: 'OWNER_LEGACY' | 'PAID' | 'READ_ONLY';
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

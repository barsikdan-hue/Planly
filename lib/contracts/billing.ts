export type BillingMode = 'TEST' | 'LIVE';

export type BillingAccess = {
  mode: 'OWNER_LEGACY' | 'PAID' | 'READ_ONLY';
  paidThrough: string | null;
  emailVerified: boolean;
};

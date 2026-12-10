import { and, eq, sql } from 'drizzle-orm';
import { accountEmailVerifications, billingEntitlements, users } from '../../../db/schema.ts';
import type { BillingAccess, BillingMode } from '../../contracts/billing.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { getOwnerEmail } from '../env.ts';
import { readM2Features } from '../auth/account-config.ts';

export class BillingWriteDenied extends Error {
  readonly unavailable: boolean;
  constructor(unavailable: boolean) {
    super('BILLING_WRITE_DENIED');
    this.unavailable = unavailable;
  }
}

// The caller holds the user's row lock before touching any owned content.
export async function requireBillingWrite(tx: AuthTransaction, userId: string): Promise<void> {
  const { kind } = readM2Features();
  if (kind === 'LEGACY') return;
  const mode = process.env.LENTARO_BILLING_MODE;
  if (kind !== 'ENFORCED' || (mode !== 'TEST' && mode !== 'LIVE')) throw new BillingWriteDenied(true);
  const [clock] = await tx.select({ at: sql<Date>`clock_timestamp()`.mapWith(users.createdAt) })
    .from(users).where(eq(users.id, userId));
  if (!clock || (await readBillingAccess(tx, userId, clock.at, mode)).mode === 'READ_ONLY') {
    throw new BillingWriteDenied(false);
  }
}

export async function readBillingAccess(
  tx: Pick<AuthTransaction, 'select'>,
  userId: string,
  now: Date,
  mode: BillingMode,
): Promise<BillingAccess> {
  const readOnly: BillingAccess = { mode: 'READ_ONLY', paidThrough: null, emailVerified: false };
  if ((mode !== 'TEST' && mode !== 'LIVE') || !Number.isFinite(now.getTime())) return readOnly;

  const [user] = await tx.select({
    email: users.email, role: users.role, state: users.accessState, initialized: users.authInitialized,
    verifiedAt: accountEmailVerifications.verifiedAt, paidThrough: billingEntitlements.paidThrough,
  }).from(users)
    .leftJoin(accountEmailVerifications, eq(accountEmailVerifications.userId, users.id))
    .leftJoin(billingEntitlements, and(eq(billingEntitlements.userId, users.id), eq(billingEntitlements.mode, mode)))
    .where(eq(users.id, userId));
  if (!user) return readOnly;

  const details = {
    emailVerified: user.verifiedAt !== null,
    paidThrough: user.paidThrough?.toISOString() ?? null,
  };
  if (!user.initialized || user.state !== 'ACTIVE') return { ...details, mode: 'READ_ONLY' };
  if (user.role === 'ADMIN' && user.email === getOwnerEmail()) return { ...details, mode: 'OWNER_LEGACY' };
  const eligible = user.role === 'USER' && details.emailVerified && user.paidThrough !== null && now < user.paidThrough;
  return { ...details, mode: eligible ? 'PAID' : 'READ_ONLY' };
}

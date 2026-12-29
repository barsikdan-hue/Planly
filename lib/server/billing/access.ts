import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { accountEmailVerifications, billingEntitlements, billingPeriods, testTrialGrants, users } from '../../../db/schema.ts';
import type { BillingAccess, BillingMode } from '../../contracts/billing.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { getOwnerEmail } from '../env.ts';
import { readM2Features } from '../auth/account-config.ts';
import { subscriptionMode, trialActive, trialCovers } from './subscription-rules.ts';

export class BillingWriteDenied extends Error {
  readonly unavailable: boolean;
  constructor(unavailable: boolean) {
    super('BILLING_WRITE_DENIED');
    this.unavailable = unavailable;
  }
}

// The caller holds the user's row lock before touching any owned content.
export async function requireBillingWrite(tx: AuthTransaction, userId: string, publicationDueTimes: Date[] = []): Promise<void> {
  const { kind } = readM2Features();
  if (kind === 'LEGACY') return;
  const mode = process.env.LENTARO_BILLING_MODE;
  if (kind !== 'ENFORCED' || (mode !== 'TEST' && mode !== 'LIVE')) throw new BillingWriteDenied(true);
  const [clock] = await tx.select({ at: sql<Date>`clock_timestamp()`.mapWith(users.createdAt) })
    .from(users).where(eq(users.id, userId));
  if (!clock) throw new BillingWriteDenied(false);
  const access = await readBillingAccess(tx, userId, clock.at, mode);
  if (access.mode === 'READ_ONLY') throw new BillingWriteDenied(false);
  if (access.mode === 'OWNER_LEGACY') return;
  if (access.mode === 'TRIAL') {
    const start = new Date(access.trialStartedAt ?? ''), end = new Date(access.trialThrough ?? '');
    if (!trialActive(start,end,clock.at) || publicationDueTimes.some(due => !Number.isFinite(+due) || (due <= clock.at && !trialCovers(start,end,due,clock.at)))) throw new BillingWriteDenied(false);
    return;
  }

  // Early renewals form one uninterrupted range. A later payment cannot bridge a lapse.
  for (const dueAt of publicationDueTimes) {
    if (dueAt > clock.at) continue;
    const [period] = await tx.select({
      covered: sql<boolean>`range_agg(tstzrange(${billingPeriods.startsAt}, ${billingPeriods.endsAt}, '[)'))
        @> tstzrange(${dueAt.toISOString()}::timestamptz, ${clock.at.toISOString()}::timestamptz, '[]')`,
    }).from(billingPeriods).where(and(
      eq(billingPeriods.userId, userId), eq(billingPeriods.mode, mode),
      lte(billingPeriods.startsAt, clock.at), gt(billingPeriods.endsAt, dueAt),
    ));
    if (!period?.covered) throw new BillingWriteDenied(false);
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
  if (eligible) return { ...details, mode:'PAID' };
  // Free trials are TEST accept only. They are never paid entitlements.
  if (user.role==='USER' && details.emailVerified && mode==='TEST' && subscriptionMode()==='TEST') {
    const [trial]=await tx.select({startsAt:testTrialGrants.startsAt,endsAt:testTrialGrants.endsAt})
      .from(testTrialGrants).where(eq(testTrialGrants.userId,userId));
    if (trial && trialActive(trial.startsAt,trial.endsAt,now)) return {...details,mode: 'TRIAL',trialStartedAt:trial.startsAt.toISOString(),trialThrough:trial.endsAt.toISOString()};
  }
  return { ...details, mode:'READ_ONLY' };
}

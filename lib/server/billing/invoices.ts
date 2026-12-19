import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../../db/index.ts';
import { billingInvoices, users } from '../../../db/schema.ts';
import type { BillingMode, InvoiceIntent } from '../../contracts/billing.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { readBillingAccess } from './access.ts';
import { readAccountVerification } from '../auth/account-verification.ts';
import { ForbiddenError } from '../auth/access.ts';
import { getOwnerEmail } from '../env.ts';
import { isMerchantLogin } from './robokassa-result.ts';

export const monthlyTariff = { amountKopeks: 100000, currency: 'RUB', tariffVersion: 1 } as const;

export class BillingOperationConflict extends Error {
  constructor() { super('BILLING_OPERATION_CONFLICT'); }
}

export class BillingStateConflict extends Error {
  constructor() { super('BILLING_STATE_CHANGED'); }
}

export class BillingPendingReview extends Error {
  constructor() { super('BILLING_PENDING_REVIEW'); }
}

export function readOpenInvoices(
  db: Pick<AuthTransaction, 'select'>, userId: string, mode: BillingMode, merchantLogin: string,
) {
  return db.select().from(billingInvoices).where(and(
    eq(billingInvoices.userId, userId), eq(billingInvoices.mode, mode),
    eq(billingInvoices.merchantLogin, merchantLogin), eq(billingInvoices.status, 'PENDING'),
    eq(billingInvoices.tariffVersion, monthlyTariff.tariffVersion),
    eq(billingInvoices.amountKopeks, monthlyTariff.amountKopeks),
    eq(billingInvoices.currency, monthlyTariff.currency),
  )).limit(2);
}

export async function createMonthlyInvoice(
  userId: string, operationId: string, mode: BillingMode, merchantLogin: string, intent: InvoiceIntent,
) {
  const operation = z.string().uuid().parse(operationId).toLowerCase();
  if ((mode !== 'TEST' && mode !== 'LIVE') || !isMerchantLogin(merchantLogin)) throw new Error('BILLING_CONFIG_UNAVAILABLE');
  const requestHash = createHash('sha256').update(JSON.stringify([mode, merchantLogin, monthlyTariff])).digest('hex');

  return getDb().transaction(async tx => {
    const [user] = await tx.select({
      email: users.email, role: users.role, state: users.accessState, initialized: users.authInitialized,
    }).from(users).where(eq(users.id, userId)).for('update');
    if (!user || !user.initialized || user.role !== 'USER' || user.state !== 'ACTIVE' ||
        user.email === getOwnerEmail() || !await readAccountVerification(tx, userId)) throw new ForbiddenError();

    const [existing] = await tx.select().from(billingInvoices).where(and(
      eq(billingInvoices.userId, userId), eq(billingInvoices.mode, mode), eq(billingInvoices.operationId, operation),
    ));
    if (existing && existing.requestHash !== requestHash) throw new BillingOperationConflict();
    if (existing?.status === 'CONFIRMED') return existing;

    // Confirmation takes the same user lock before updating the access period.
    // An older tab (including one whose distinct key reused a pending invoice)
    // cannot create a new invoice once its view of the paid period is stale.
    const [clock] = await tx.select({ at: sql<Date>`clock_timestamp()`.mapWith(users.createdAt) })
      .from(users).where(eq(users.id, userId));
    if (!clock) throw new BillingStateConflict();
    const access = await readBillingAccess(tx, userId, clock.at, mode);
    if (intent.expectedPaidThrough !== access.paidThrough ||
        intent.purpose !== (access.mode === 'PAID' ? 'RENEW' : 'SUBSCRIBE')) {
      throw new BillingStateConflict();
    }

    const pending = await readOpenInvoices(tx, userId, mode, merchantLogin);
    if (pending.length > 1 || (existing && pending[0]?.id !== existing.id)) throw new BillingPendingReview();
    if (pending[0]) return pending[0];

    const [invoice] = await tx.insert(billingInvoices)
      .values({ userId, operationId: operation, mode, merchantLogin, requestHash, ...monthlyTariff }).returning();
    return invoice;
  });
}

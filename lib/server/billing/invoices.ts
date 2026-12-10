import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../../db/index.ts';
import { billingInvoices, users } from '../../../db/schema.ts';
import type { BillingMode } from '../../contracts/billing.ts';
import { readAccountVerification } from '../auth/account-verification.ts';
import { ForbiddenError } from '../auth/access.ts';
import { getOwnerEmail } from '../env.ts';
import { isMerchantLogin } from './robokassa-result.ts';

export const monthlyTariff = { amountKopeks: 100000, currency: 'RUB', tariffVersion: 1 } as const;

export class BillingOperationConflict extends Error {
  constructor() { super('BILLING_OPERATION_CONFLICT'); }
}

export async function createMonthlyInvoice(userId: string, operationId: string, mode: BillingMode, merchantLogin: string) {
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
    if (existing) {
      if (existing.requestHash !== requestHash) throw new BillingOperationConflict();
      return existing;
    }
    const [invoice] = await tx.insert(billingInvoices)
      .values({ userId, operationId: operation, mode, merchantLogin, requestHash, ...monthlyTariff }).returning();
    return invoice;
  });
}

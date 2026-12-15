import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { billingEntitlements, billingInvoices, billingPayments, billingPeriods, users } from '../../../db/schema.ts';
import { monthlyTariff } from './invoices.ts';
import { nextPaidPeriod } from './periods.ts';
import { InvalidPaymentResult, type VerifiedPaymentProof } from './robokassa-result.ts';

export async function confirmInvoicePayment(proof: VerifiedPaymentProof) {
  const match = and(eq(billingInvoices.invId, proof.invId), eq(billingInvoices.mode, proof.mode),
    eq(billingInvoices.merchantLogin, proof.merchantLogin));

  return getDb().transaction(async tx => {
    const [pointer] = await tx.select({ userId: billingInvoices.userId }).from(billingInvoices).where(match);
    if (!pointer) throw new InvalidPaymentResult();

    // Serialize all payment confirmations for this customer, even before an entitlement exists.
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, pointer.userId)).for('update');
    if (!user) throw new InvalidPaymentResult();
    const [entitlement] = await tx.select().from(billingEntitlements)
      .where(and(eq(billingEntitlements.userId, user.id), eq(billingEntitlements.mode, proof.mode))).for('update');
    const [invoice] = await tx.select().from(billingInvoices)
      .where(and(match, eq(billingInvoices.userId, user.id))).for('update');
    if (!invoice || BigInt(invoice.amountKopeks) !== proof.amountKopeks ||
        invoice.currency !== monthlyTariff.currency || invoice.tariffVersion !== monthlyTariff.tariffVersion) {
      throw new InvalidPaymentResult();
    }

    const [existing] = await tx.select({
      paymentId: billingPayments.id, startsAt: billingPeriods.startsAt, endsAt: billingPeriods.endsAt,
    }).from(billingPayments).innerJoin(billingPeriods, eq(billingPeriods.paymentId, billingPayments.id))
      .where(eq(billingPayments.invoiceId, invoice.id));
    if (existing && invoice.status === 'CONFIRMED') {
      return { invoiceId: invoice.id, paymentId: existing.paymentId, mode: invoice.mode,
        startsAt: existing.startsAt.toISOString(), endsAt: existing.endsAt.toISOString(), replayed: true };
    }
    if (existing || invoice.status !== 'PENDING') throw new Error('BILLING_LEDGER_INCONSISTENT');

    const [clock] = await tx.select({ at: sql<Date>`clock_timestamp()`.mapWith(billingPayments.confirmedAt) })
      .from(users).where(eq(users.id, user.id));
    const { startsAt, endsAt } = nextPaidPeriod(clock.at, entitlement?.paidThrough ?? null, invoice.mode);
    const scope = { userId: user.id, mode: invoice.mode };
    const [payment] = await tx.insert(billingPayments)
      .values({ ...scope, invoiceId: invoice.id, confirmedAt: clock.at }).returning({ id: billingPayments.id });
    await tx.insert(billingPeriods).values({ ...scope, paymentId: payment.id, startsAt, endsAt });
    await tx.insert(billingEntitlements).values({ ...scope, paidThrough: endsAt, updatedAt: clock.at })
      .onConflictDoUpdate({ target: [billingEntitlements.userId, billingEntitlements.mode],
        set: { paidThrough: endsAt, updatedAt: clock.at } });
    await tx.update(billingInvoices).set({ status: 'CONFIRMED' }).where(eq(billingInvoices.id, invoice.id));
    return { invoiceId: invoice.id, paymentId: payment.id, mode: invoice.mode,
      startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), replayed: false };
  });
}

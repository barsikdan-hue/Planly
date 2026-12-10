import { eq } from 'drizzle-orm';
import { accountEmailVerifications } from '../../../db/schema.ts';
import type { AuthTransaction } from './admin.ts';

export async function readAccountVerification(tx: Pick<AuthTransaction, 'select'>, userId: string): Promise<boolean> {
  const [verification] = await tx.select({ userId: accountEmailVerifications.userId })
    .from(accountEmailVerifications).where(eq(accountEmailVerifications.userId, userId)).limit(1);
  return Boolean(verification);
}

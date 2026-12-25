import { and, eq, inArray, isNull } from 'drizzle-orm';
import { accountActionTokens, accountMailOutbox, passwordResetTokens } from '../../../db/schema.ts';
import type { AuthTransaction } from './admin.ts';

export async function invalidatePendingAccountMail(tx: AuthTransaction, tokenIds: string[], now: Date) {
  if (!tokenIds.length) return;
  await tx.update(accountMailOutbox).set({ status: 'INVALIDATED', envelope: null, leaseUntil: null, updatedAt: now })
    .where(and(inArray(accountMailOutbox.tokenId, tokenIds), eq(accountMailOutbox.status, 'PENDING')));
}

// Call only after a successful password reset, in the same transaction holding
// the user's row lock. Issuing a link is not a successful reset.
export async function revokePasswordResetCapabilities(tx: AuthTransaction, userId: string, now: Date) {
  await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
  const previous = await tx.update(accountActionTokens).set({ consumedAt: now })
    .where(and(eq(accountActionTokens.userId, userId), eq(accountActionTokens.purpose, 'RESET_PASSWORD'), isNull(accountActionTokens.consumedAt)))
    .returning({ id: accountActionTokens.id });
  await invalidatePendingAccountMail(tx, previous.map(row => row.id), now);
}

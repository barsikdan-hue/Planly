import { createHash } from 'node:crypto';
import { and, asc, eq, gt, lte, or } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { accountActionTokens, accountMailOutbox, users } from '../../../db/schema.ts';
import type { MailTransport } from '../../contracts/account.ts';
import { readAccountMailKey } from './account-config.ts';
import { openAccountMail } from './mail-envelope.ts';
import { isReservedSyntheticEmail } from './accept-synthetic-enrollment.ts';

type Summary = { sent: number; failed: number; unknown: number };
type Options = {
  transport: MailTransport;
  limit: number;
  now: () => Date;
  signal?: AbortSignal;
  resolveKey?: (keyVersion: string) => Uint8Array;
};
type MailRow = typeof accountMailOutbox.$inferSelect;
const terminal = (status: 'SENT' | 'FAILED' | 'UNKNOWN' | 'INVALIDATED', now: Date) => ({
  status, envelope: null, leaseUntil: null, updatedAt: now,
});
const activeClaim = (row: MailRow) => and(eq(accountMailOutbox.id, row.id), eq(accountMailOutbox.status, 'SENDING'),
  eq(accountMailOutbox.leaseUntil, row.leaseUntil!));

function currentMailKey(keyVersion: string) {
  if (keyVersion !== process.env.ACCOUNT_MAIL_KEY_VERSION) throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  return readAccountMailKey();
}

async function claimPending(now: Date) {
  return getDb().transaction(async tx => {
    const [row] = await tx.select({ id: accountMailOutbox.id }).from(accountMailOutbox)
      .where(and(eq(accountMailOutbox.status, 'PENDING'), gt(accountMailOutbox.expiresAt, now)))
      .orderBy(asc(accountMailOutbox.createdAt), asc(accountMailOutbox.id)).limit(1).for('update', { skipLocked: true });
    if (!row) return undefined;
    const [claimed] = await tx.update(accountMailOutbox).set({
      status: 'SENDING', attempts: 1, leaseUntil: new Date(now.getTime() + 60_000), updatedAt: now,
    }).where(eq(accountMailOutbox.id, row.id)).returning();
    return claimed;
  });
}

async function startClaim(row: MailRow, options: Options) {
  return getDb().transaction(async tx => {
    // Same lock order as issuing and consuming account actions.
    const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, row.userId)).for('update');
    const [token] = await tx.select().from(accountActionTokens).where(eq(accountActionTokens.id, row.tokenId)).for('update');
    const [mail] = await tx.select().from(accountMailOutbox).where(activeClaim(row)).for('update');
    if (!mail) return undefined;
    const now = options.now();
    if (options.signal?.aborted) {
      await tx.update(accountMailOutbox).set({ status: 'PENDING', attempts: 0, leaseUntil: null, updatedAt: now })
        .where(activeClaim(row));
      return undefined;
    }
    if (!user || !token || !mail.envelope || token.consumedAt || token.expiresAt <= now ||
        mail.expiresAt <= now || !mail.leaseUntil || mail.leaseUntil <= now ||
        createHash('sha256').update(user.email.trim().toLowerCase()).digest('hex') !== mail.recipientHash) {
      await tx.update(accountMailOutbox).set(terminal('INVALIDATED', now)).where(activeClaim(row));
      return undefined;
    }
    // Reserved accept synthetic mail must never leave the process, even if a
    // worker is mistakenly started or the temporary gate has since expired.
    if (isReservedSyntheticEmail(user.email)) {
      await tx.update(accountMailOutbox).set(terminal('INVALIDATED', now)).where(activeClaim(row));
      return undefined;
    }
    let payload;
    try {
      payload = openAccountMail(mail.envelope, {
        userId: mail.userId, tokenId: mail.tokenId, purpose: mail.purpose,
        recipientHash: mail.recipientHash, expiresAt: mail.expiresAt.toISOString(),
      }, (options.resolveKey ?? currentMailKey)(mail.keyVersion));
      if (payload.id !== mail.id) throw new Error('INVALID_ACCOUNT_MAIL_ENVELOPE');
    } catch {
      await tx.update(accountMailOutbox).set(terminal('FAILED', now)).where(activeClaim(row));
      return { result: Promise.resolve('REJECTED' as const), recorded: true };
    }
    // Start the handoff while authorized. Commit the locks without waiting on SMTP.
    const result = Promise.resolve().then(() => options.transport.send(payload)).catch(() => 'UNKNOWN' as const);
    return { result, recorded: false };
  });
}

export async function dispatchAccountMailBatch(options: Options): Promise<Summary> {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new RangeError('Invalid account mail batch size');
  const summary: Summary = { sent: 0, failed: 0, unknown: 0 };
  if (options.signal?.aborted) return summary;
  const db = getDb(), now = options.now();
  const recovered = await db.update(accountMailOutbox).set(terminal('UNKNOWN', now)).where(and(
    eq(accountMailOutbox.status, 'SENDING'), or(lte(accountMailOutbox.leaseUntil, now), lte(accountMailOutbox.expiresAt, now)),
  )).returning({ id: accountMailOutbox.id });
  summary.unknown += recovered.length;
  await db.update(accountMailOutbox).set(terminal('INVALIDATED', now)).where(and(
    eq(accountMailOutbox.status, 'PENDING'), lte(accountMailOutbox.expiresAt, now)));
  for (let index = 0; index < options.limit && !options.signal?.aborted; index++) {
    const row = await claimPending(options.now());
    if (!row) break;
    const send = await startClaim(row, options);
    if (!send) continue;
    const result = await send.result;
    const status = result === 'ACCEPTED' ? 'SENT' : result === 'REJECTED' ? 'FAILED' : 'UNKNOWN';
    const recorded = send.recorded || (await db.update(accountMailOutbox).set(terminal(status, options.now()))
      .where(activeClaim(row)).returning({ id: accountMailOutbox.id })).length === 1;
    if (recorded) summary[status === 'SENT' ? 'sent' : status === 'FAILED' ? 'failed' : 'unknown']++;
  }
  return summary;
}

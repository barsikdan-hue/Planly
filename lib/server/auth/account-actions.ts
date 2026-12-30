import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, gt, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../../db/index.ts';
import { accountActionTokens, accountEmailVerifications, accountMailOutbox, sessions, userInvitations, users } from '../../../db/schema.ts';
import { enrollmentDisplayNameSchema, type AccountPurpose } from '../../contracts/account.ts';
import { getOwnerAuthEnv, getOwnerEmail } from '../env.ts';
import type { AuthTransaction } from './admin.ts';
import { readAccountVerification } from './account-verification.ts';
import { lockAccountEmail } from './account-email-lock.ts';
import { sealAccountMail } from './mail-envelope.ts';
import { hashOwnerPassword, verifyOwnerPassword } from './password.ts';
import { invalidatePendingAccountMail, revokePasswordResetCapabilities } from './reset-capabilities.ts';

import { acceptSyntheticEnrollmentReceipt, enrollmentReceipt } from './legal.ts';
import { isReservedSyntheticEmail, readAcceptSyntheticScope } from './accept-synthetic-enrollment.ts';
const emailInput = z.string().trim().email().max(320).transform(value => value.toLowerCase());
const passwordInput = z.string().min(12).max(128);
const tokenInput = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sameEmail = (email: string) => sql`lower(trim(${users.email})) = ${email}`;
type MailConfig = { origin: string; key: Uint8Array; keyVersion: string };
const accepted = { accepted: true } as const;

function isManagedUser(user: typeof users.$inferSelect | undefined): user is typeof users.$inferSelect {
  return Boolean(user?.authInitialized && user.role === 'USER' && user.email.trim().toLowerCase() !== getOwnerEmail());
}

// The caller holds the user's row lock, or is creating it in this transaction.
export async function queueAccountAction(tx: AuthTransaction, user: { id: string; email: string }, purpose: AccountPurpose, config: MailConfig) {
  const origin = new URL(config.origin);
  if (isReservedSyntheticEmail(user.email)) {
    const scope=readAcceptSyntheticScope();
    if (purpose!=='VERIFY_EMAIL' || scope?.email!==user.email.trim().toLowerCase() || config.origin!=='https://accept.lentaro.ru') throw new Error('ACCEPT_SYNTHETIC_MAIL_UNAVAILABLE');
  }
  const testOrigin = process.env.NODE_ENV === 'test' && origin.protocol === 'http:' &&
    ['127.0.0.1', 'localhost'].includes(origin.hostname);
  if ((!testOrigin && origin.protocol !== 'https:') || origin.origin !== config.origin ||
      !/^[A-Za-z0-9_-]{1,32}$/.test(config.keyVersion)) throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  const now = new Date();
  const previous = await tx.update(accountActionTokens).set({ consumedAt: now })
    .where(and(eq(accountActionTokens.userId, user.id), eq(accountActionTokens.purpose, purpose), isNull(accountActionTokens.consumedAt)))
    .returning({ id: accountActionTokens.id });
  await invalidatePendingAccountMail(tx, previous.map(row => row.id), now);
  const verify = purpose === 'VERIFY_EMAIL';
  const expiresAt = new Date(now.getTime() + (verify ? 1440 : 30) * 60_000);
  const id = randomUUID(), mailId = randomUUID(), token = randomBytes(32).toString('base64url');
  const recipientHash = digest(user.email.trim().toLowerCase());
  const link = new URL(verify ? '/verify-email' : '/reset-password', origin);
  link.hash = new URLSearchParams({ token }).toString();
  const subject = verify ? 'Подтверждение почты Lentaro' : 'Сброс пароля Lentaro';
  const envelope = sealAccountMail({ id: mailId, to: user.email, subject, text: `${subject}\n${link.href}` },
    { userId: user.id, tokenId: id, purpose, recipientHash, expiresAt: expiresAt.toISOString() }, config.key);
  await tx.insert(accountActionTokens).values({ id, userId: user.id, purpose, tokenHash: digest(token), expiresAt, createdAt: now });
  await tx.insert(accountMailOutbox).values({
    id: mailId, userId: user.id, tokenId: id, purpose, recipientHash, expiresAt, envelope,
    keyVersion: config.keyVersion, createdAt: now,
  });
}

export async function registerAccount(emailValue: string, passwordValue: string, config: MailConfig, legal: unknown, displayNameValue?: string, syntheticTicket?: unknown) {
  const email = emailInput.parse(emailValue);
  const displayName = enrollmentDisplayNameSchema.parse(displayNameValue);
  // Before KDF and once more inside the transaction, bind exact legal edition
  // and synthetic capability. Existing fixture calls remain unchanged.
  const synthetic=isReservedSyntheticEmail(email);
  if (synthetic) acceptSyntheticEnrollmentReceipt(legal,{source:'registration',email,ticket:syntheticTicket});
  const passwordHash = await hashOwnerPassword(passwordInput.parse(passwordValue));
  if (email === getOwnerEmail()) return accepted;
  return getDb().transaction(async tx => {
    await lockAccountEmail(tx, email);
    const [existing] = await tx.select({ id: users.id }).from(users).where(sameEmail(email)).limit(1);
    if (existing) return accepted;
    await tx.update(userInvitations).set({ status: 'EXPIRED' }).where(and(
      eq(userInvitations.email, email), eq(userInvitations.status, 'PENDING'), lte(userInvitations.expiresAt, new Date())));
    const [pending] = await tx.select({ id: userInvitations.id }).from(userInvitations)
      .where(and(eq(userInvitations.email, email), eq(userInvitations.status, 'PENDING'))).limit(1);
    if (pending) return accepted;
    const id = randomUUID();
    await tx.insert(users).values({ id, email, legalReceipt: synthetic ? acceptSyntheticEnrollmentReceipt(legal,{source:'registration',email,ticket:syntheticTicket}) : enrollmentReceipt(legal, 'registration'), displayName: displayName ?? email.split('@')[0].slice(0, 40), role: 'USER',
      accessState: 'ACTIVE', authInitialized: true, passwordHash });
    await queueAccountAction(tx, { id, email }, 'VERIFY_EMAIL', config);
    return accepted;
  });
}

export async function requestAccountMail(emailValue: string, purpose: AccountPurpose, config: MailConfig, password?: string) {
  const email = emailInput.parse(emailValue);
  if (isReservedSyntheticEmail(email)) return accepted;
  const [reference] = await getDb().select().from(users).where(sameEmail(email)).limit(1);
  if (purpose === 'VERIFY_EMAIL' && !await verifyOwnerPassword(passwordInput.parse(password),
    reference?.passwordHash ?? getOwnerAuthEnv().OWNER_PASSWORD_HASH)) return accepted;
  if (!isManagedUser(reference)) return accepted;
  return getDb().transaction(async tx => {
    const [user] = await tx.select().from(users).where(eq(users.id, reference.id)).for('update');
    if (!isManagedUser(user) || user.email.trim().toLowerCase() !== email) return accepted;
    const verified = await readAccountVerification(tx, user.id);
    if (purpose === 'VERIFY_EMAIL'
      ? verified || user.accessState !== 'ACTIVE' || user.passwordHash !== reference.passwordHash
      : !verified) return accepted;
    await queueAccountAction(tx, user, purpose, config);
    return accepted;
  });
}

export async function consumeAccountAction(purpose: AccountPurpose, rawToken: string, password?: string): Promise<'CONSUMED' | 'INVALID'> {
  const parsed = tokenInput.safeParse(rawToken);
  if (!parsed.success) return 'INVALID';
  const tokenHash = digest(parsed.data);
  const [reference] = await getDb().select().from(accountActionTokens).where(and(eq(accountActionTokens.tokenHash, tokenHash),
    eq(accountActionTokens.purpose, purpose), isNull(accountActionTokens.consumedAt), gt(accountActionTokens.expiresAt, new Date())));
  if (!reference) return 'INVALID';
  const passwordHash = purpose === 'RESET_PASSWORD' ? await hashOwnerPassword(passwordInput.parse(password)) : undefined;
  return getDb().transaction(async tx => {
    const [user] = await tx.select().from(users).where(eq(users.id, reference.userId)).for('update');
    if (!isManagedUser(user)) return 'INVALID';
    const now = new Date();
    const [token] = await tx.update(accountActionTokens).set({ consumedAt: now }).where(and(eq(accountActionTokens.id, reference.id),
      isNull(accountActionTokens.consumedAt), gt(accountActionTokens.expiresAt, now))).returning({ id: accountActionTokens.id });
    if (!token) return 'INVALID';
    await invalidatePendingAccountMail(tx, [token.id], now);
    if (passwordHash) {
      await tx.update(users).set({ passwordHash, sessionVersion: sql`${users.sessionVersion} + 1`, updatedAt: now }).where(eq(users.id, user.id));
      await tx.delete(sessions).where(eq(sessions.userId, user.id));
      await revokePasswordResetCapabilities(tx, user.id, now);
    } else {
      await tx.insert(accountEmailVerifications).values({ userId: user.id, verifiedAt: now }).onConflictDoNothing();
    }
    return 'CONSUMED';
  });
}

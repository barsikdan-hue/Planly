import { and, eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../../db/index.ts';
import { sessions, users } from '../../../db/schema.ts';
import { getOwnerEmail } from '../env.ts';
import { readBoundedJson } from '../analytics/body.ts';
import { ForbiddenError, rejectIdentityPayload, rejectIdentitySelectors } from './access.ts';
import { readAccountOrigin, readM2Features } from './account-config.ts';
import { readAccountVerification } from './account-verification.ts';
import { testLegalDocuments, LegalUnavailable } from './legal.ts';
import { requestCookie, UnauthorizedError } from './owner.ts';
import { SESSION_COOKIE_NAME, sessionTokenHash } from './session.ts';
import { testMarketingStatus, withdrawTestMarketingReceipt } from './test-marketing-choice.ts';

function requireFixture() {
  // The same existing isolated TEST document gate; never a LIVE consent API.
  if (!testLegalDocuments()) throw new LegalUnavailable();
  const features = readM2Features();
  if (features.kind === 'CONFIG_UNAVAILABLE') throw new Error('TEST_CONSENT_UNAVAILABLE');
  return features;
}
function requireWithdrawalOrigin(request: Request) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (!origin || origin === 'null' || (site !== null && site !== 'same-origin')) throw new ForbiddenError();
  // Match the existing same-origin mutation policy: browser fetch metadata
  // accounts for the reverse proxy's/internal Next listen URL. Without that
  // metadata, require the exact internal or validated configured origin.
  if (site === 'same-origin') return;
  let configured: string | undefined;
  try { configured = readAccountOrigin(); } catch { /* LEGACY fixture may have no public origin. */ }
  if (origin !== new URL(request.url).origin && origin !== configured) throw new ForbiddenError();
}

// Own authenticated TEST choice only. Withdrawal is a privacy operation, not
// permission to use paid features. Do not call requireApiOwner's general manual
// write gate or its legacy owner bootstrap; retain session/verification checks,
// take the existing user lifecycle lock before rechecking the session row.
export async function selfTestMarketingConsent(request: Request, withdraw: boolean) {
  requireFixture();
  rejectIdentitySelectors(request);
  if (new URL(request.url).search || request.method !== (withdraw ? 'POST' : 'GET')) throw new ForbiddenError();
  if (withdraw) {
    requireWithdrawalOrigin(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new ForbiddenError();
    const body = await readBoundedJson(request.body, 256);
    rejectIdentityPayload(body);
    z.strictObject({}).parse(body);
  }
  const rawToken = requestCookie(request, SESSION_COOKIE_NAME);
  if (!rawToken || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) throw new UnauthorizedError();
  const tokenHash = sessionTokenHash(rawToken);
  return getDb().transaction(async tx => {
    const [reference] = await tx.select({ userId: sessions.userId }).from(sessions).where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date()))).limit(1);
    if (!reference) throw new UnauthorizedError();
    const [user] = await tx.select({ id: users.id, email: users.email, role: users.role, authInitialized: users.authInitialized,
      accessState: users.accessState, sessionVersion: users.sessionVersion, legalReceipt: users.legalReceipt })
      .from(users).where(eq(users.id, reference.userId)).for('update');
    if (!user?.authInitialized || user.accessState !== 'ACTIVE') throw new UnauthorizedError();
    if (user.role !== 'USER' || user.email.trim().toLowerCase() === getOwnerEmail()) throw new ForbiddenError();
    const [session] = await tx.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.userId, user.id), eq(sessions.tokenHash, tokenHash),
      eq(sessions.sessionVersion, user.sessionVersion), gt(sessions.expiresAt, new Date()))).limit(1).for('update');
    if (!session) throw new UnauthorizedError();
    const features = requireFixture();
    if (features.kind === 'ENFORCED' && !await readAccountVerification(tx, user.id)) throw new UnauthorizedError();
    if (!withdraw) return { mode: 'TEST' as const, status: testMarketingStatus(user.legalReceipt) };
    const now = new Date();
    const result = withdrawTestMarketingReceipt(user.legalReceipt, now);
    if (result.receipt !== null) {
      requireFixture();
      const [updated] = await tx.update(users).set({ legalReceipt: result.receipt, updatedAt: now }).where(eq(users.id, user.id)).returning({ id: users.id });
      if (!updated) throw new UnauthorizedError();
    }
    // Never return the stored receipt, identity, hash or original documents.
    return { mode: 'TEST' as const, status: result.status };
  });
}

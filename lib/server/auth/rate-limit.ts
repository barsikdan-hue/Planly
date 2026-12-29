import { createHash, randomUUID } from 'node:crypto';
import { and, eq, lt, lte, or, sql } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { loginRateLimits } from '../../../db/schema.ts';

const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;

type LoginRate = { allowed: boolean; retryAfterSeconds: number };
export type LoginReservation = {
  keyHash: string;
  reservationId: string;
  windowStartedAt: Date;
  failedCount: number;
};
type LoginAdmission =
  | { allowed: true; retryAfterSeconds: 0; reservation: LoginReservation }
  | { allowed: false; retryAfterSeconds: number };

function keyHash(fingerprint: string): string {
  return createHash('sha256').update(fingerprint || 'unknown').digest('hex');
}

// Cheap pre-parse gate only. Never delete an expired snapshot: a concurrent
// reservation may already have established a new window for the same key.
export async function checkLoginRateLimit(
  fingerprint: string,
  now = new Date(),
): Promise<LoginRate> {
  const hash = keyHash(fingerprint);
  const [row] = await getDb().select().from(loginRateLimits).where(eq(loginRateLimits.keyHash, hash)).limit(1);
  if (!row) return { allowed: true, retryAfterSeconds: 0 };
  const endsAt = row.windowStartedAt.getTime() + WINDOW_MS;
  if (endsAt <= now.getTime() || row.failedCount < MAX_FAILURES) return { allowed: true, retryAfterSeconds: 0 };
  return {
    allowed: false,
    retryAfterSeconds: Math.max(1, Math.min(WINDOW_MS / 1000, Math.ceil((endsAt - now.getTime()) / 1000))),
  };
}

// Reserve BEFORE expensive password verification. The existing counter counts
// in-flight/unknown attempts conservatively until the current credential
// success resets it. PostgreSQL rechecks the conditional upsert on contention;
// no transaction or DB connection is held across the password verifier.
export async function reserveLoginAttempt(fingerprint: string, now = new Date()): Promise<LoginAdmission> {
  const hash = keyHash(fingerprint);
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const reservationId = randomUUID();
  const [granted] = await getDb()
    .insert(loginRateLimits)
    .values({ keyHash: hash, failedCount: 1, windowStartedAt: now, updatedAt: now, reservationId })
    .onConflictDoUpdate({
      target: loginRateLimits.keyHash,
      set: {
        failedCount: sql<number>`case when ${loginRateLimits.windowStartedAt} <= ${cutoff} then 1 else ${loginRateLimits.failedCount} + 1 end`,
        windowStartedAt: sql<Date>`case when ${loginRateLimits.windowStartedAt} <= ${cutoff} then ${now} else ${loginRateLimits.windowStartedAt} end`,
        updatedAt: now,
        reservationId,
      },
      setWhere: or(lte(loginRateLimits.windowStartedAt, cutoff), lt(loginRateLimits.failedCount, MAX_FAILURES)),
    }).returning({ keyHash: loginRateLimits.keyHash, reservationId: loginRateLimits.reservationId,
      windowStartedAt: loginRateLimits.windowStartedAt, failedCount: loginRateLimits.failedCount });
  if (!granted) {
    // The denial is authoritative for this request, even if a concurrent
    // successful credential clears the bucket before the readback.
    const latest = await checkLoginRateLimit(fingerprint, now);
    return { allowed: false, retryAfterSeconds: latest.allowed ? 1 : latest.retryAfterSeconds };
  }
  if (granted.keyHash !== hash || granted.reservationId !== reservationId ||
      granted.failedCount < 1 || granted.failedCount > MAX_FAILURES) throw new Error('Invalid login reservation receipt');
  return { allowed: true, retryAfterSeconds: 0, reservation: { ...granted, reservationId } };
}

// Credential success clears preceding admissions only if still the newest
// reservation. UUID is essential: a deleted and recreated same-ms bucket can
// repeat the original key, count and timestamps. A stale verifier must not
// erase newer work, even if its own credentials were valid.
export async function clearLoginFailures(reservation: LoginReservation): Promise<void> {
  await getDb().delete(loginRateLimits).where(and(
    eq(loginRateLimits.keyHash, reservation.keyHash),
    eq(loginRateLimits.reservationId, reservation.reservationId),
    eq(loginRateLimits.windowStartedAt, reservation.windowStartedAt),
    eq(loginRateLimits.failedCount, reservation.failedCount),
  ));
}

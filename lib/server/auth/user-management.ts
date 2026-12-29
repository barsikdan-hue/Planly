import { randomUUID } from 'node:crypto';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { z, ZodError } from 'zod';
import { users, accountDeletionTasks, accountEmailVerifications, billingEntitlements, billingInvoices, testTrialGrants } from '../../../db/schema.ts';
import { readM2Features } from './account-config.ts';
import { getOwnerEmail } from '../env.ts';
import { ForbiddenError, rejectIdentityPayload, setUserAccessStateInTransaction } from './access.ts';
import { withAdmin, type AuthTransaction } from './admin.ts';
import { withAuditedAdmin } from './admin-audit.ts';
import type { AdminAuditAction, AdminAuditMutationOutcome } from '../../contracts/admin-audit.ts';
import { manageableUser } from './managed-user-scope.ts';
import { hasManualAccess } from '../../manual-access.ts';
import { UnauthorizedError } from './owner.ts';
import { issuePasswordReset } from './password-reset.ts';
import { AccountDeletionConflictError, prepareAccountDeletion } from './account-deletion.ts';

export const managedUserActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['block', 'restore', 'unlimited', 'reset-password']) }).strict(),
  z.object({ action: z.literal('expire'), expiresAt: z.string().datetime({ offset: true }) }).strict(),
  z.object({ action: z.literal('delete'), confirmedEmail: z.string().trim().email().max(320).transform(email => email.toLowerCase()) }).strict(),
]);
const identityColumns = { id: users.id, email: users.email, displayName: users.displayName, accessState: users.accessState, accessExpiresAt: users.accessExpiresAt, createdAt: users.createdAt };
type ManagedIdentity = Pick<typeof users.$inferSelect, keyof typeof identityColumns>;
type ManagedBilling = { mode: 'TEST' | 'LIVE'; emailVerified: boolean; paidThrough: string | null; trialThrough?: string; pending: number; confirmed: number };
type AccessReason = 'ACCOUNT_BLOCKED' | 'MANUAL_ACCESS_EXPIRED' | 'BILLING_UNAVAILABLE' | 'EMAIL_UNVERIFIED' | 'SUBSCRIPTION_REQUIRED' | 'ALLOWED';
class UserNotFoundError extends Error {}

// Account eligibility does not verify a connected social account, queue, provider or delivery.
function effectiveAccess(user: ManagedIdentity, now: Date, features: ReturnType<typeof readM2Features>, billing?: ManagedBilling) {
  const reason: AccessReason = user.accessState !== 'ACTIVE' ? 'ACCOUNT_BLOCKED'
    : !hasManualAccess({ role: 'USER', accessExpiresAt: user.accessExpiresAt }, now) ? 'MANUAL_ACCESS_EXPIRED'
    : features.kind === 'LEGACY' ? 'ALLOWED'
    : !billing ? 'BILLING_UNAVAILABLE'
    : !billing.emailVerified ? 'EMAIL_UNVERIFIED'
    : !(billing.paidThrough && Date.parse(billing.paidThrough) > now.getTime()) && !(billing.trialThrough && Date.parse(billing.trialThrough) > now.getTime()) ? 'SUBSCRIPTION_REQUIRED'
    : 'ALLOWED';
  return { canPublish: reason === 'ALLOWED', reason };
}

// Read both list and mutation DTOs from the same authoritative, mode-scoped projection.
// Mutation caller holds the target lifecycle lock; a concurrent payment cannot change its entitlement mid-read.
async function managedUserViews(tx: AuthTransaction, managed: ManagedIdentity[]) {
  const features = readM2Features();
  const mode = process.env.LENTARO_BILLING_MODE;
  const now = new Date();
  if (features.kind !== 'ENFORCED' || (mode !== 'TEST' && mode !== 'LIVE') || !managed.length) {
    return managed.map(user => ({ ...user, effectiveAccess: effectiveAccess(user, now, features) }));
  }
  const ids = managed.map(user => user.id);
  const eligibility = await tx.select({
    userId: users.id, verifiedAt: accountEmailVerifications.verifiedAt, paidThrough: billingEntitlements.paidThrough,
  }).from(users)
    .leftJoin(accountEmailVerifications, eq(accountEmailVerifications.userId, users.id))
    .leftJoin(billingEntitlements, and(eq(billingEntitlements.userId, users.id), eq(billingEntitlements.mode, mode)))
    .where(inArray(users.id, ids));
  const totals = await tx.select({ userId: billingInvoices.userId, status: billingInvoices.status, count: count() })
    .from(billingInvoices).where(and(eq(billingInvoices.mode, mode), inArray(billingInvoices.userId, ids)))
    .groupBy(billingInvoices.userId, billingInvoices.status);
  // Trial rows are only considered on the isolated TEST accept origin.
  const trials = mode==='TEST' && process.env.PLANLY_PUBLIC_ORIGIN==='https://accept.lentaro.ru'
    ? await tx.select({userId:testTrialGrants.userId,startsAt:testTrialGrants.startsAt,endsAt:testTrialGrants.endsAt})
      .from(testTrialGrants).where(inArray(testTrialGrants.userId,ids)) : [];
  const trialByUser = new Map(trials.filter(row=>row.startsAt<=now&&now<row.endsAt).map(row=>[row.userId,row.endsAt.toISOString()]));
  const statuses = new Map(eligibility.map(row => [row.userId, row]));
  const counts = new Map(totals.map(row => [JSON.stringify([row.userId, row.status]), row.count]));
  return managed.map(user => {
    const status = statuses.get(user.id);
    // Missing source row is not a known zero or an unverified email.
    if (!status) return { ...user, effectiveAccess: effectiveAccess(user, now, features) };
    const billing: ManagedBilling = { mode, emailVerified: Boolean(status.verifiedAt),
      paidThrough: status.paidThrough?.toISOString() ?? null,
      pending: counts.get(JSON.stringify([user.id, 'PENDING'])) ?? 0,
      confirmed: counts.get(JSON.stringify([user.id, 'CONFIRMED'])) ?? 0 };
    const trialThrough=trialByUser.get(user.id); if (trialThrough) billing.trialThrough=trialThrough;
    return { ...user, billing, effectiveAccess: effectiveAccess(user, now, features, billing) };
  });
}

export async function listManagedUsers(request: Request) {
  return withAdmin(request, async (tx, actorId) => {
    const managed = await tx.select(identityColumns).from(users).where(manageableUser(undefined, actorId)).orderBy(desc(users.createdAt), users.id);
    const [deletions] = await tx.select({ count: count() }).from(accountDeletionTasks);
    return { pendingDeletionCount: deletions.count, users: await managedUserViews(tx, managed) };
  });
}

type ManagedUserMutationResult =
  | Awaited<ReturnType<typeof prepareAccountDeletion>>
  | ({ user: ManagedIdentity } & Awaited<ReturnType<typeof issuePasswordReset>>)
  | { user: Awaited<ReturnType<typeof managedUserViews>>[number] };

export async function changeManagedUserAccess(request: Request, id: string) {
  return withAuditedAdmin<ManagedUserMutationResult>(request, randomUUID(), async (tx, actorId) => {
    const body: unknown = await request.json();
    rejectIdentityPayload(body);
    const input = managedUserActionSchema.parse(body);
    const { action } = input;
    if (id === actorId) throw new ForbiddenError();
    // Only USER rows are eligible for the second lock. Two ADMINs targeting
    // one another never acquire each other's actor locks in reverse order.
    const [target] = await tx.select(identityColumns).from(users).where(manageableUser(id, actorId)).for('update');
    if (!target) {
      const [existing] = await tx.select({ role: users.role, email: users.email }).from(users).where(eq(users.id, id)).limit(1);
      if (existing && (existing.role === 'ADMIN' || existing.email.trim().toLowerCase() === getOwnerEmail())) throw new ForbiddenError();
      throw new UserNotFoundError();
    }
    const eventBase = { subjectId: target.id, reason: 'OWNER_REQUEST' as const };
    if (action === 'delete') {
      if (input.confirmedEmail !== target.email.trim().toLowerCase()) throw new ForbiddenError();
      // This transaction records the durable cleanup intent, not physical cleanup.
      const result = await prepareAccountDeletion(tx, target.id, target.email);
      return { result, event: { ...eventBase, action: 'USER_DELETE', outcome: 'CLEANUP_PENDING' } };
    }
    if (action === 'reset-password') {
      // Issuing a capability is not consuming it or changing the password.
      const result = { user: target, ...await issuePasswordReset(tx, target.id) };
      return { result, event: { ...eventBase, action: 'USER_RESET_PASSWORD', outcome: 'DB_COMMITTED' } };
    }
    let auditAction: AdminAuditAction;
    let outcome: AdminAuditMutationOutcome = 'DB_COMMITTED';
    if (action === 'expire' || action === 'unlimited') {
      auditAction = action === 'expire' ? 'USER_SET_EXPIRY' : 'USER_UNLIMITED';
      await tx.update(users).set({ accessExpiresAt: action === 'expire' ? new Date(input.expiresAt) : null, updatedAt: new Date() }).where(eq(users.id, target.id));
    } else {
      auditAction = action === 'block' ? 'USER_BLOCK' : 'USER_RESTORE';
      const accessState = action === 'block' ? 'BLOCKED' : 'ACTIVE';
      if (target.accessState === accessState) outcome = 'NO_CHANGE';
      await setUserAccessStateInTransaction(tx, target.id, accessState);
    }
    const [user] = await tx.select(identityColumns).from(users).where(eq(users.id, target.id));
    const [view] = await managedUserViews(tx, [user]);
    return { result: { user: view }, event: { ...eventBase, action: auditAction, outcome } };
  });
}

export function managedUserJson(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' } });
}
export function managedUserError(error: unknown) {
  if (error instanceof UnauthorizedError) return managedUserJson({ error: 'Unauthorized' }, 401);
  if (error instanceof ForbiddenError) return managedUserJson({ error: 'Forbidden' }, 403);
  if (error instanceof UserNotFoundError) return managedUserJson({ error: 'Пользователь не найден.' }, 404);
  if (error instanceof AccountDeletionConflictError) return managedUserJson({ error: error.message }, 409);
  if (error instanceof ZodError) return managedUserJson({ error: 'Проверьте действие.' }, 422);
  if (error instanceof SyntaxError) return managedUserJson({ error: 'Некорректный запрос.' }, 400);
  // Database errors may contain authentication data; never log or echo them.
  return managedUserJson({ error: 'Не удалось изменить доступ пользователя.' }, 500);
}
